//! Windows-native hardware telemetry used by [`super::host_metrics`].
//!
//! The host needs the same first-class GPU/NPU surface for Intel hardware that
//! NVIDIA already gets from `nvidia-smi`. This module is deliberately limited
//! to real, measured Windows sources:
//!
//!  - DXGI adapter enumeration (name, vendor/device id, LUID, memory capacity),
//!  - PDH `GPU Engine` utilization and `GPU Adapter Memory` counters
//!    (vendor-neutral WDDM counters; `engtype_neural` is the Intel NPU),
//!  - Level Zero Sysman temperature for Intel GPUs (Arc/Iris Xe),
//!  - ToolHelp module inspection of the active NPU process + file version
//!    resources for the real OpenVINO runtime/compiler identity.
//!
//! Nothing is synthesized. A missing counter/API is surfaced as `None` and the
//! caller turns it into a per-metric availability reason.

use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use windows::core::{s, w, Interface, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, FARPROC};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIAdapter3, IDXGIFactory1, DXGI_ADAPTER_DESC1,
    DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_MEMORY_SEGMENT_GROUP, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
    DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO,
};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W, TH32CS_SNAPMODULE,
    TH32CS_SNAPMODULE32,
};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
    PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_MORE_DATA,
};

/// Intel's PCI vendor id.
pub(crate) const INTEL_VENDOR_ID: u32 = 0x8086;
/// NVIDIA's PCI vendor id.
pub(crate) const NVIDIA_VENDOR_ID: u32 = 0x10de;

/// One real DXGI WDDM budget sample. `usage` is the calling process's usage,
/// never the system-wide GPU usage (PDH owns that measurement).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct MemoryBudget {
    pub(crate) budget: u64,
    pub(crate) usage: u64,
    pub(crate) available_for_reservation: u64,
    pub(crate) current_reservation: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AdapterBudgets {
    /// DXGI_MEMORY_SEGMENT_GROUP_LOCAL. On an integrated Intel GPU this is the
    /// unified-memory WDDM budget (the large shared pool), not the 128 MiB
    /// dedicated aperture reported by DXGI_ADAPTER_DESC1.
    pub(crate) local: Option<MemoryBudget>,
    /// DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL (shared system memory for a dGPU).
    pub(crate) non_local: Option<MemoryBudget>,
}

/// One real DXGI display adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WindowsAdapter {
    pub(crate) name: String,
    pub(crate) vendor_id: u32,
    pub(crate) device_id: u32,
    /// PCI subsystem id/revision from DXGI. These narrow the PNP mapping, but
    /// identical cards still share the tuple and must remain ambiguous.
    pub(crate) subsys_id: u32,
    pub(crate) revision: u32,
    pub(crate) dedicated_video_memory: u64,
    pub(crate) dedicated_system_memory: u64,
    pub(crate) shared_system_memory: u64,
    /// PDH-compatible LUID, e.g. `luid_0x00000000_0x0001f0eb`. This is a
    /// per-boot/session identity, not a persistent hardware id.
    pub(crate) luid: String,
    pub(crate) budgets: AdapterBudgets,
    pub(crate) software: bool,
}

/// Per-adapter memory counters read from PDH.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AdapterMemory {
    pub(crate) dedicated_used: Option<u64>,
    pub(crate) shared_used: Option<u64>,
}

/// One live PDH sample, already aggregated per adapter LUID.
#[derive(Debug, Clone, Default)]
pub(crate) struct PdhSnapshot {
    /// Whether the PDH query itself was opened and collected.
    pub(crate) query_ok: bool,
    /// Busiest non-neural engine percentage per adapter LUID.
    pub(crate) gpu_utilization: HashMap<String, f64>,
    /// Neural-engine percentage per adapter LUID (the Windows NPU engine).
    pub(crate) npu_utilization: HashMap<String, f64>,
    /// Adapter memory counters per adapter LUID.
    pub(crate) memory: HashMap<String, AdapterMemory>,
    /// PIDs that owned a non-zero neural engine sample, busiest first.
    pub(crate) neural_pids: Vec<(u32, f64)>,
}

/// Level Zero Sysman temperature result.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum TemperatureReading {
    Measured { celsius: f64, sensors: u32 },
    Unavailable { reason: String },
}

impl TemperatureReading {
    pub(crate) fn celsius(&self) -> Option<f64> {
        match self {
            Self::Measured { celsius, .. } if celsius.is_finite() => Some(*celsius),
            _ => None,
        }
    }
}

/// A module loaded by another process, used to identify the real NPU runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LoadedModule {
    pub(crate) name: String,
    pub(crate) path: PathBuf,
}

/// Enumerate real DXGI adapters (cached behind the power-aware cooldown so
/// battery mode avoids recreating `IDXGIFactory1` on rapid reads).
pub(crate) fn adapters() -> Vec<WindowsAdapter> {
    static ADAPTER_CACHE: OnceLock<Mutex<Option<(Instant, Vec<WindowsAdapter>)>>> = OnceLock::new();
    let cache = ADAPTER_CACHE.get_or_init(|| Mutex::new(None));
    let min_interval = crate::power::adaptive_interval(2_500, 9_500, 14_500);
    if let Ok(guard) = cache.lock() {
        if let Some((at, ref cached)) = *guard {
            if at.elapsed() < min_interval {
                return cached.clone();
            }
        }
    }
    let mut out = Vec::new();
    // SAFETY: CreateDXGIFactory1 returns a valid COM interface; EnumAdapters1
    // is walked until DXGI_ERROR_NOT_FOUND; every returned description is POD.
    unsafe {
        let factory: IDXGIFactory1 = match CreateDXGIFactory1() {
            Ok(factory) => factory,
            Err(_) => return out,
        };
        let mut index = 0u32;
        loop {
            let adapter = match factory.EnumAdapters1(index) {
                Ok(adapter) => adapter,
                Err(_) => break,
            };
            let desc: DXGI_ADAPTER_DESC1 = match adapter.GetDesc1() {
                Ok(desc) => desc,
                Err(_) => {
                    index += 1;
                    continue;
                }
            };
            let budgets = AdapterBudgets {
                local: query_budget(&adapter, DXGI_MEMORY_SEGMENT_GROUP_LOCAL),
                non_local: query_budget(&adapter, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL),
            };
            out.push(adapter_from_desc(&desc, budgets));
            index += 1;
        }
    }
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), out.clone()));
    }
    out
}

fn adapter_from_desc(desc: &DXGI_ADAPTER_DESC1, budgets: AdapterBudgets) -> WindowsAdapter {
    WindowsAdapter {
        name: wide_to_string(&desc.Description),
        vendor_id: desc.VendorId,
        device_id: desc.DeviceId,
        subsys_id: desc.SubSysId,
        revision: desc.Revision,
        dedicated_video_memory: desc.DedicatedVideoMemory as u64,
        dedicated_system_memory: desc.DedicatedSystemMemory as u64,
        shared_system_memory: desc.SharedSystemMemory as u64,
        luid: format!(
            "luid_0x{:08x}_0x{:08x}",
            desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart
        ),
        budgets,
        software: (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0,
    }
}

/// Query the WDDM budget for one memory segment. DXGI documents this as a
/// per-process budget, so the caller must never present it as system-wide
/// capacity or occupancy.
fn query_budget(adapter: &IDXGIAdapter1, group: DXGI_MEMORY_SEGMENT_GROUP) -> Option<MemoryBudget> {
    let adapter3 = adapter.cast::<IDXGIAdapter3>().ok()?;
    let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
    // SAFETY: adapter3 is a valid IDXGIAdapter3 and info is a writable POD.
    if unsafe { adapter3.QueryVideoMemoryInfo(0, group, &mut info) }.is_err() {
        return None;
    }
    Some(MemoryBudget {
        budget: info.Budget,
        usage: info.CurrentUsage,
        available_for_reservation: info.AvailableForReservation,
        current_reservation: info.CurrentReservation,
    })
}

fn wide_to_string(buf: &[u16]) -> String {
    let end = buf
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

/// One PDH sample. The first call collects twice (PDH rate counters need a
/// baseline); later calls reuse the interval since the previous collect, bounded
/// by a power-aware cooldown so battery mode avoids rapid wildcard PDH sweeps.
pub(crate) fn sample_pdh() -> PdhSnapshot {
    static PDH_CACHE: OnceLock<Mutex<Option<(Instant, PdhSnapshot)>>> = OnceLock::new();
    let cache = PDH_CACHE.get_or_init(|| Mutex::new(None));
    let min_interval = crate::power::adaptive_interval(2_500, 9_500, 14_500);
    if let Ok(c) = cache.lock() {
        if let Some((at, ref cached)) = *c {
            if at.elapsed() < min_interval {
                return cached.clone();
            }
        }
    }
    let mut guard = match PDH.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_none() {
        *guard = PdhState::open();
    }
    let Some(state) = guard.as_mut() else {
        return PdhSnapshot::default();
    };
    // SAFETY: `state.query` is an open PDH query; counters were added when the
    // state was created. The query is only closed when the state is dropped
    // (the process-wide mutex keeps it alive for the host lifetime).
    unsafe {
        if PdhCollectQueryData(state.query) != 0 {
            return PdhSnapshot::default();
        }
        if !state.initialized {
            std::thread::sleep(Duration::from_millis(120));
            if PdhCollectQueryData(state.query) != 0 {
                return PdhSnapshot::default();
            }
            state.initialized = true;
        }
        let mut snapshot = build_snapshot(
            &read_counter_array(state.utilization),
            &read_counter_array(state.dedicated),
            &read_counter_array(state.shared),
        );
        snapshot.query_ok = true;
        if let Ok(mut c) = cache.lock() {
            *c = Some((Instant::now(), snapshot.clone()));
        }
        snapshot
    }
}

/// True when Windows exposes a neural engine counter (an NPU is present and
/// measurable). Used for the conditional `npu_metrics` host feature.
pub(crate) fn pdh_neural_available() -> bool {
    !sample_pdh().npu_utilization.is_empty()
}

struct PdhState {
    query: isize,
    utilization: isize,
    dedicated: isize,
    shared: isize,
    initialized: bool,
}

impl PdhState {
    fn open() -> Option<Self> {
        // SAFETY: all handles are written by PDH into local variables; each
        // path is a valid wide NUL-terminated string. English counter names
        // keep the probe working on localized Windows installations.
        unsafe {
            let mut query = 0isize;
            if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
                return None;
            }
            let mut utilization = 0isize;
            let mut dedicated = 0isize;
            let mut shared = 0isize;
            let paths: [(&PCWSTR, *mut isize); 3] = [
                (
                    &w!("\\GPU Engine(*)\\Utilization Percentage"),
                    &mut utilization,
                ),
                (
                    &w!("\\GPU Adapter Memory(*)\\Dedicated Usage"),
                    &mut dedicated,
                ),
                (&w!("\\GPU Adapter Memory(*)\\Shared Usage"), &mut shared),
            ];
            for (path, counter) in paths {
                if PdhAddEnglishCounterW(query, *path, 0, counter) != 0 {
                    let _ = PdhCloseQuery(query);
                    return None;
                }
            }
            Some(Self {
                query,
                utilization,
                dedicated,
                shared,
                initialized: false,
            })
        }
    }
}

impl Drop for PdhState {
    fn drop(&mut self) {
        // SAFETY: the query is still open and this is the only owner.
        unsafe {
            let _ = PdhCloseQuery(self.query);
        }
    }
}

static PDH: Mutex<Option<PdhState>> = Mutex::new(None);

/// Read one wildcard counter as `(instance name, double value)` rows.
///
/// # Safety
/// `counter` must belong to an open PDH query.
unsafe fn read_counter_array(counter: isize) -> Vec<(String, f64)> {
    let mut size = 0u32;
    let mut count = 0u32;
    let mut status =
        PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, None);
    if status == 0 && count == 0 {
        return Vec::new();
    }
    if status != PDH_MORE_DATA {
        return Vec::new();
    }
    if size == 0 || count == 0 {
        return Vec::new();
    }

    // PDH writes item structs with pointers into the buffer. Use u64 words so
    // the allocation is pointer-aligned (Vec<u8> only guarantees alignment 1).
    let mut buffer: Vec<u64> = vec![0; (size as usize).div_ceil(8)];
    let items = buffer.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
    status =
        PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, Some(items));
    if status != 0 {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(count as usize);
    for index in 0..count as usize {
        let item = &*items.add(index);
        // PDH_CSTATUS_VALID_DATA = 0, PDH_CSTATUS_NEW_DATA = 1. Both are
        // usable; anything else is a failed/invalid counter value.
        if item.FmtValue.CStatus > 1 {
            continue;
        }
        let value = item.FmtValue.Anonymous.doubleValue;
        if !value.is_finite() {
            continue;
        }
        let Some(name) = wide_ptr_to_string(item.szName.0) else {
            continue;
        };
        out.push((name, value));
    }
    out
}

/// Convert a NUL-terminated UTF-16 pointer into a String without trusting a
/// length supplied by the counter provider.
///
/// # Safety
/// `ptr` must be null or point to a readable NUL-terminated UTF-16 string.
unsafe fn wide_ptr_to_string(ptr: *mut u16) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    while len < 4096 && *ptr.add(len) != 0 {
        len += 1;
    }
    if len == 0 || len == 4096 {
        return None;
    }
    Some(String::from_utf16_lossy(std::slice::from_raw_parts(
        ptr, len,
    )))
}

#[derive(Debug, Clone, PartialEq)]
struct EngineInstance {
    /// Some PDH providers publish no `pid_` prefix. Keep it optional, matching
    /// the Files NaiEngineCounters contract; only process-attributed samples
    /// can feed the NPU process-module provenance lookup.
    pid: Option<u32>,
    luid: String,
    engine_index: u32,
    engine_type: String,
}

/// Parse a PDH GPU Engine instance name, for example:
/// `pid_25648_luid_0x00000000_0x0001fddb_phys_0_eng_0_engtype_neural`.
fn parse_engine_instance(name: &str) -> Option<EngineInstance> {
    let (pid, rest) = if let Some(rest) = name.strip_prefix("pid_") {
        let (pid, rest) = rest.split_once("_luid_")?;
        (Some(pid.parse().ok()?), rest)
    } else {
        (None, name.strip_prefix("luid_")?)
    };
    let (luid, rest) = rest.split_once("_phys_")?;
    let luid = normalize_luid(luid)?;
    let (_, eng) = rest.split_once("_eng_")?;
    let (engine_index, engine_type) = eng.split_once("_engtype_")?;
    let engine_index: u32 = engine_index.parse().ok()?;
    Some(EngineInstance {
        pid,
        luid,
        engine_index,
        engine_type: engine_type.to_ascii_lowercase(),
    })
}

/// Parse `luid_0x..._phys_N` adapter-memory instance names.
fn parse_memory_instance(name: &str) -> Option<String> {
    let rest = name.strip_prefix("luid_")?;
    let (luid, _) = rest.split_once("_phys_")?;
    normalize_luid(luid)
}

fn normalize_luid(high_low: &str) -> Option<String> {
    let (high, low) = high_low.split_once('_')?;
    let high = high.strip_prefix("0x")?;
    let low = low.strip_prefix("0x")?;
    let high = u32::from_str_radix(high, 16).ok()?;
    let low = u32::from_str_radix(low, 16).ok()?;
    Some(format!("luid_0x{high:08x}_0x{low:08x}"))
}

/// Aggregate PDH rows with the semantics verified against the existing
/// `Files.App` `NaiEngineCounters.Aggregate` implementation and its tests:
/// process instances on the *same* engine are summed, then the adapter's
/// busiest engine is the GPU percentage. Engine types are not summed (that
/// would double-count concurrent 3D/copy/compute work); values are capped to
/// 0..100. NPU `engtype_neural` rows are aggregated separately.
fn build_snapshot(
    utilization_rows: &[(String, f64)],
    dedicated_rows: &[(String, f64)],
    shared_rows: &[(String, f64)],
) -> PdhSnapshot {
    let mut snapshot = PdhSnapshot::default();
    let mut engines: HashMap<(String, u32, String), f64> = HashMap::new();
    let mut neural: HashMap<(String, u32), f64> = HashMap::new();
    let mut neural_pids: Vec<(u32, f64)> = Vec::new();

    for (name, value) in utilization_rows {
        let Some(sample) = parse_engine_instance(name) else {
            continue;
        };
        if sample.engine_type == "neural" {
            *neural
                .entry((sample.luid.clone(), sample.engine_index))
                .or_default() += *value;
            if *value > 0.0 {
                if let Some(pid) = sample.pid {
                    neural_pids.push((pid, *value));
                }
            }
        } else {
            *engines
                .entry((sample.luid, sample.engine_index, sample.engine_type))
                .or_default() += *value;
        }
    }

    for ((luid, _), value) in neural {
        let value = round_one_decimal(value.clamp(0.0, 100.0));
        snapshot
            .npu_utilization
            .entry(luid)
            .and_modify(|current| *current = current.max(value))
            .or_insert(value);
    }
    for ((luid, _, _), value) in engines {
        let value = round_one_decimal(value.clamp(0.0, 100.0));
        snapshot
            .gpu_utilization
            .entry(luid)
            .and_modify(|current| *current = current.max(value))
            .or_insert(value);
    }

    neural_pids.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    neural_pids.dedup_by_key(|(pid, _)| *pid);
    snapshot.neural_pids = neural_pids;

    for (name, value) in dedicated_rows {
        let Some(luid) = parse_memory_instance(name) else {
            continue;
        };
        let bytes = value.max(0.0).round() as u64;
        let entry = snapshot.memory.entry(luid).or_default();
        entry.dedicated_used = Some(entry.dedicated_used.unwrap_or(0).max(bytes));
    }
    for (name, value) in shared_rows {
        let Some(luid) = parse_memory_instance(name) else {
            continue;
        };
        let bytes = value.max(0.0).round() as u64;
        let entry = snapshot.memory.entry(luid).or_default();
        entry.shared_used = Some(entry.shared_used.unwrap_or(0).max(bytes));
    }
    snapshot
}

fn round_one_decimal(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Level Zero Sysman temperature for Intel GPUs. The result is cached for 5 s;
/// a missing loader/sensor is an honest unavailable reason, not a fake value.
pub(crate) fn intel_temperature() -> TemperatureReading {
    static CACHE: Mutex<Option<(Instant, TemperatureReading)>> = Mutex::new(None);
    let mut guard = match CACHE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some((at, reading)) = guard.as_ref() {
        if at.elapsed() < Duration::from_secs(5) {
            return reading.clone();
        }
    }
    let reading = query_intel_temperature();
    *guard = Some((Instant::now(), reading.clone()));
    reading
}

fn query_intel_temperature() -> TemperatureReading {
    let Some(api) = ze_api() else {
        return TemperatureReading::Unavailable {
            reason: "Level Zero loader (ze_loader.dll) is not available on this host".into(),
        };
    };

    // SAFETY: every pointer is either null for a count query or a valid
    // writable array whose length was returned by the immediately preceding
    // count query. All handles stay valid for the duration of this function.
    unsafe {
        if (api.init)(0) != 0 {
            return TemperatureReading::Unavailable {
                reason: "Level Zero Sysman initialization failed".into(),
            };
        }
        let drivers = enumerate_handles(|count, handles| (api.driver_get)(count, handles));
        if drivers.is_empty() {
            return TemperatureReading::Unavailable {
                reason: "Level Zero Sysman exposed no drivers".into(),
            };
        }

        let mut best: Option<f64> = None;
        let mut sensor_count = 0u32;
        for driver in drivers {
            let devices =
                enumerate_handles(|count, handles| (api.device_get)(driver, count, handles));
            for device in devices {
                let Some((device_type, vendor_id, _name)) = level_zero_device_info(api, device)
                else {
                    continue;
                };
                if device_type != 1 || vendor_id != INTEL_VENDOR_ID {
                    continue;
                }
                let sensors =
                    enumerate_handles(|count, handles| (api.temp_sensors)(device, count, handles));
                for sensor in sensors {
                    let mut temperature = 0.0f64;
                    if (api.temp_state)(sensor, &mut temperature) == 0 && temperature.is_finite() {
                        sensor_count += 1;
                        best = Some(best.map_or(temperature, |current| current.max(temperature)));
                    }
                }
            }
        }

        match best {
            Some(celsius) => TemperatureReading::Measured {
                celsius: round_one_decimal(celsius),
                sensors: sensor_count,
            },
            None if sensor_count == 0 => TemperatureReading::Unavailable {
                reason: "Level Zero Sysman exposed 0 temperature sensors for this Intel GPU".into(),
            },
            None => TemperatureReading::Unavailable {
                reason: "Level Zero Sysman temperature sensors did not return a reading".into(),
            },
        }
    }
}

/// Enumerate an opaque Level Zero handle array with the standard two-call
/// count/fill contract.
///
/// # Safety
/// The callback must follow the Level Zero `zes*Get`/`zes*Enum*` contract.
unsafe fn enumerate_handles(fetch: impl Fn(*mut u32, *mut *mut c_void) -> i32) -> Vec<*mut c_void> {
    let mut count = 0u32;
    if fetch(&mut count, std::ptr::null_mut()) != 0 || count == 0 {
        return Vec::new();
    }
    let mut handles = vec![std::ptr::null_mut::<c_void>(); count as usize];
    if fetch(&mut count, handles.as_mut_ptr()) != 0 {
        return Vec::new();
    }
    handles.truncate(count as usize);
    handles
}

/// Read the fixed Level Zero device-properties prefix we need (type, vendor,
/// name). The full Sysman struct is larger; a zeroed 4 KiB buffer is a safe
/// upper bound for the driver write and avoids depending on trailing fields.
///
/// # Safety
/// `device` must be a valid Sysman device handle.
unsafe fn level_zero_device_info(api: &ZeApi, device: *mut c_void) -> Option<(i32, u32, String)> {
    let mut buffer = [0u8; 4096];
    // ZES_STRUCTURE_TYPE_DEVICE_PROPERTIES = 0x1 at offset 0; pNext at offset 8.
    std::ptr::write_unaligned(buffer.as_mut_ptr() as *mut i32, 1);
    std::ptr::write_unaligned(
        buffer.as_mut_ptr().add(8) as *mut *mut c_void,
        std::ptr::null_mut(),
    );
    if (api.device_properties)(device, buffer.as_mut_ptr() as *mut c_void) != 0 {
        return None;
    }
    // zes_device_properties_t starts with stype/pNext (16 bytes), then the
    // embedded ze_device_properties_t. Inside that embedded struct: type @+16,
    // vendorId @+20, name @+112 (stype 4 + padding 4 + pNext 8 precede type).
    let core = buffer.as_ptr().add(16);
    let device_type = std::ptr::read_unaligned(core.add(16) as *const i32);
    let vendor_id = std::ptr::read_unaligned(core.add(20) as *const u32);
    let name_ptr = core.add(112) as *const u16;
    let mut len = 0usize;
    while len < 256 && *name_ptr.add(len) != 0 {
        len += 1;
    }
    let name = String::from_utf16_lossy(std::slice::from_raw_parts(name_ptr, len));
    Some((device_type, vendor_id, name))
}

struct ZeApi {
    init: unsafe extern "system" fn(u32) -> i32,
    driver_get: unsafe extern "system" fn(*mut u32, *mut *mut c_void) -> i32,
    device_get: unsafe extern "system" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32,
    device_properties: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
    temp_sensors: unsafe extern "system" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32,
    temp_state: unsafe extern "system" fn(*mut c_void, *mut f64) -> i32,
}

static ZE_API: OnceLock<Option<ZeApi>> = OnceLock::new();

fn ze_api() -> Option<&'static ZeApi> {
    ZE_API.get_or_init(load_ze_api).as_ref()
}

fn load_ze_api() -> Option<ZeApi> {
    // SAFETY: the loader module stays loaded for the host lifetime; each
    // exported symbol is transmuted only after GetProcAddress returned Some.
    unsafe {
        let module = LoadLibraryW(w!("ze_loader.dll")).ok()?;
        let resolve = |name: windows::core::PCSTR| -> FARPROC { GetProcAddress(module, name) };
        Some(ZeApi {
            init: std::mem::transmute(resolve(s!("zesInit"))?),
            driver_get: std::mem::transmute(resolve(s!("zesDriverGet"))?),
            device_get: std::mem::transmute(resolve(s!("zesDeviceGet"))?),
            device_properties: std::mem::transmute(resolve(s!("zesDeviceGetProperties"))?),
            temp_sensors: std::mem::transmute(resolve(s!("zesDeviceEnumTemperatureSensors"))?),
            temp_state: std::mem::transmute(resolve(s!("zesTemperatureGetState"))?),
        })
    }
}

/// Enumerate another process's loaded modules. Access can legitimately fail
/// for protected/elevated processes; the caller falls back to installed
/// driver identity and reports that provenance honestly.
pub(crate) fn process_modules(pid: u32) -> Vec<LoadedModule> {
    if pid == 0 {
        return Vec::new();
    }
    // SAFETY: the snapshot handle is checked; MODULEENTRY32W is zeroed with its
    // documented dwSize; the handle is closed on every path.
    unsafe {
        let snapshot = match CreateToolhelp32Snapshot(
            windows::Win32::System::Diagnostics::ToolHelp::CREATE_TOOLHELP_SNAPSHOT_FLAGS(
                TH32CS_SNAPMODULE.0 | TH32CS_SNAPMODULE32.0,
            ),
            pid,
        ) {
            Ok(snapshot) => snapshot,
            Err(_) => return Vec::new(),
        };
        let mut out = Vec::new();
        let mut entry: MODULEENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as u32;
        if Module32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let name = wide_to_string(&entry.szModule);
                if !name.is_empty() {
                    let path = wide_to_string(&entry.szExePath);
                    out.push(LoadedModule {
                        name,
                        path: PathBuf::from(path),
                    });
                }
                if Module32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        out
    }
}

/// One real NVIDIA GPU reading queried directly via in-process NVML (`nvml.dll`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NvmlGpuSample {
    pub(crate) name: String,
    pub(crate) utilization_pct: Option<f64>,
    pub(crate) memory_used_bytes: u64,
    pub(crate) memory_total_bytes: u64,
    pub(crate) temperature_c: Option<f64>,
}

#[repr(C)]
#[derive(Default)]
struct NvmlUtilization {
    gpu: u32,
    memory: u32,
}

#[repr(C)]
#[derive(Default)]
struct NvmlMemory {
    total: u64,
    free: u64,
    used: u64,
}

struct NvmlApi {
    init: unsafe extern "C" fn() -> i32,
    device_get_count: unsafe extern "C" fn(*mut u32) -> i32,
    device_get_handle_by_index: unsafe extern "C" fn(u32, *mut *mut c_void) -> i32,
    device_get_name: unsafe extern "C" fn(*mut c_void, *mut c_char, u32) -> i32,
    device_get_utilization_rates: unsafe extern "C" fn(*mut c_void, *mut NvmlUtilization) -> i32,
    device_get_memory_info: unsafe extern "C" fn(*mut c_void, *mut NvmlMemory) -> i32,
    device_get_temperature: unsafe extern "C" fn(*mut c_void, u32, *mut u32) -> i32,
}

// SAFETY: `NvmlApi` holds plain function pointers into the process-global
// `nvml.dll` module, which stays loaded for the host's lifetime and is
// documented as thread-safe by NVIDIA NVML.
unsafe impl Send for NvmlApi {}
unsafe impl Sync for NvmlApi {}

static NVML_API: OnceLock<Option<NvmlApi>> = OnceLock::new();

fn nvml_api() -> Option<&'static NvmlApi> {
    NVML_API.get_or_init(load_nvml_api).as_ref()
}

fn load_nvml_module() -> Option<windows::Win32::Foundation::HMODULE> {
    use std::os::windows::ffi::OsStrExt;
    unsafe {
        if let Ok(module) = LoadLibraryW(w!("nvml.dll")) {
            return Some(module);
        }
        let program_files = std::env::var_os("ProgramFiles")?;
        let candidate = PathBuf::from(program_files)
            .join("NVIDIA Corporation")
            .join("NVSMI")
            .join("nvml.dll");
        if !candidate.is_file() {
            return None;
        }
        let wide: Vec<u16> = candidate
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        LoadLibraryW(PCWSTR(wide.as_ptr())).ok()
    }
}

fn load_nvml_api() -> Option<NvmlApi> {
    // SAFETY: `nvml.dll` remains loaded for the host's lifetime; every symbol
    // is checked non-null via `GetProcAddress` before transmute, and `nvmlInit`
    // is called once before returning the table.
    unsafe {
        let module = load_nvml_module()?;
        let resolve = |name: windows::core::PCSTR| -> FARPROC { GetProcAddress(module, name) };
        let init: unsafe extern "C" fn() -> i32 = std::mem::transmute(
            resolve(s!("nvmlInit_v2")).or_else(|| resolve(s!("nvmlInit")))?,
        );
        let api = NvmlApi {
            init,
            device_get_count: std::mem::transmute(
                resolve(s!("nvmlDeviceGetCount_v2")).or_else(|| resolve(s!("nvmlDeviceGetCount")))?,
            ),
            device_get_handle_by_index: std::mem::transmute(
                resolve(s!("nvmlDeviceGetHandleByIndex_v2"))
                    .or_else(|| resolve(s!("nvmlDeviceGetHandleByIndex")))?,
            ),
            device_get_name: std::mem::transmute(resolve(s!("nvmlDeviceGetName"))?),
            device_get_utilization_rates: std::mem::transmute(resolve(s!(
                "nvmlDeviceGetUtilizationRates"
            ))?),
            device_get_memory_info: std::mem::transmute(resolve(s!("nvmlDeviceGetMemoryInfo"))?),
            device_get_temperature: std::mem::transmute(resolve(s!("nvmlDeviceGetTemperature"))?),
        };
        if (api.init)() != 0 {
            return None;
        }
        Some(api)
    }
}

/// Query every NVIDIA GPU directly via in-process `nvml.dll` with zero
/// child-process (`nvidia-smi.exe` / `conhost.exe`) spawns.
pub(crate) fn nvml_samples() -> Vec<NvmlGpuSample> {
    const NVML_SUCCESS: i32 = 0;
    const NVML_ERROR_UNINITIALIZED: i32 = 1;
    const NVML_TEMPERATURE_GPU: u32 = 0;

    let Some(api) = nvml_api() else {
        return Vec::new();
    };
    // SAFETY: `api` pointers come from a live initialized `nvml.dll` module
    // and every stack buffer passed across FFI has explicit capacity.
    unsafe {
        let mut count = 0u32;
        let mut rc = (api.device_get_count)(&mut count);
        if rc == NVML_ERROR_UNINITIALIZED {
            if (api.init)() != NVML_SUCCESS {
                return Vec::new();
            }
            rc = (api.device_get_count)(&mut count);
        }
        if rc != NVML_SUCCESS || count == 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(count as usize);
        for index in 0..count {
            let mut handle: *mut c_void = std::ptr::null_mut();
            if (api.device_get_handle_by_index)(index, &mut handle) != NVML_SUCCESS
                || handle.is_null()
            {
                continue;
            }
            let mut name_buf = [0u8; 128];
            if (api.device_get_name)(
                handle,
                name_buf.as_mut_ptr() as *mut c_char,
                name_buf.len() as u32,
            ) != NVML_SUCCESS
            {
                continue;
            }
            name_buf[name_buf.len() - 1] = 0;
            let name = CStr::from_ptr(name_buf.as_ptr() as *const c_char)
                .to_string_lossy()
                .trim()
                .to_string();
            if name.is_empty() {
                continue;
            }

            let mut mem = NvmlMemory::default();
            if (api.device_get_memory_info)(handle, &mut mem) != NVML_SUCCESS || mem.total == 0 {
                continue;
            }

            let mut util = NvmlUtilization::default();
            let utilization_pct =
                ((api.device_get_utilization_rates)(handle, &mut util) == NVML_SUCCESS)
                    .then_some(util.gpu as f64);

            let mut temp = 0u32;
            let temperature_c =
                ((api.device_get_temperature)(handle, NVML_TEMPERATURE_GPU, &mut temp)
                    == NVML_SUCCESS)
                    .then_some(temp as f64);

            out.push(NvmlGpuSample {
                name,
                utilization_pct,
                memory_used_bytes: mem.used,
                memory_total_bytes: mem.total,
                temperature_c,
            });
        }
        out
    }
}

/// File version resource (`major.minor.build.revision`) for a real DLL/EXE.
pub(crate) fn file_version(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    if wide.len() < 2 {
        return None;
    }
    // SAFETY: `wide` is NUL-terminated; the version buffer is allocated with
    // the exact size returned by the API; VerQueryValue points inside it.
    unsafe {
        let file = PCWSTR(wide.as_ptr());
        let size = GetFileVersionInfoSizeW(file, None);
        if size == 0 {
            return None;
        }
        let mut buffer = vec![0u8; size as usize];
        if GetFileVersionInfoW(file, 0, size, buffer.as_mut_ptr() as *mut c_void).is_err() {
            return None;
        }
        let mut value: *mut c_void = std::ptr::null_mut();
        let mut value_len = 0u32;
        if !VerQueryValueW(
            buffer.as_ptr() as *const c_void,
            w!("\\"),
            &mut value,
            &mut value_len,
        )
        .as_bool()
            || value.is_null()
            || value_len < 16
        {
            return None;
        }
        let fixed = value as *const u32;
        let ms = *fixed.add(2);
        let ls = *fixed.add(3);
        Some(format!(
            "{}.{}.{}.{}",
            ms >> 16,
            ms & 0xffff,
            ls >> 16,
            ls & 0xffff
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gpu_and_npu_pdh_instances() {
        let gpu =
            parse_engine_instance("pid_54884_luid_0x00000000_0x0001f0eb_phys_0_eng_0_engtype_3d")
                .expect("real Intel GPU instance");
        assert_eq!(gpu.pid, Some(54884));
        assert_eq!(gpu.luid, "luid_0x00000000_0x0001f0eb");
        assert_eq!(gpu.engine_index, 0);
        assert_eq!(gpu.engine_type, "3d");

        let npu = parse_engine_instance(
            "pid_25648_luid_0x00000000_0x0001fddb_phys_0_eng_0_engtype_neural",
        )
        .expect("real NPU instance");
        assert_eq!(npu.pid, Some(25648));
        assert_eq!(npu.engine_type, "neural");
        assert!(parse_engine_instance("not-a-counter").is_none());

        // Some providers omit the process prefix; the engine still aggregates,
        // but it cannot contribute a PID to NPU provenance.
        let no_pid =
            parse_engine_instance("luid_0x00000000_0x0001f0eb_phys_0_eng_2_engtype_compute")
                .expect("no-pid instance");
        assert_eq!(no_pid.pid, None);
        assert_eq!(no_pid.engine_index, 2);
        assert_eq!(no_pid.engine_type, "compute");
    }

    #[test]
    fn aggregates_process_rows_per_engine_and_keeps_npu_separate() {
        let utilization = vec![
            (
                "pid_100_luid_0x00000000_0x0001f0eb_phys_0_eng_0_engtype_3d".to_string(),
                12.5,
            ),
            (
                "pid_200_luid_0x00000000_0x0001f0eb_phys_0_eng_0_engtype_3d".to_string(),
                7.5,
            ),
            (
                "pid_100_luid_0x00000000_0x0001f0eb_phys_0_eng_1_engtype_compute".to_string(),
                44.0,
            ),
            (
                "pid_25648_luid_0x00000000_0x0001fddb_phys_0_eng_0_engtype_neural".to_string(),
                55.12,
            ),
        ];
        let snapshot = build_snapshot(&utilization, &[], &[]);
        assert_eq!(
            snapshot.gpu_utilization["luid_0x00000000_0x0001f0eb"], 44.0,
            "busiest engine wins; processes on the same engine sum"
        );
        assert_eq!(snapshot.npu_utilization["luid_0x00000000_0x0001fddb"], 55.1);
        assert_eq!(snapshot.neural_pids, vec![(25648, 55.12)]);
    }

    #[test]
    fn parses_adapter_memory_instances_and_chooses_per_kind_max() {
        assert_eq!(
            parse_memory_instance("luid_0x00000000_0x0001f0eb_phys_0").as_deref(),
            Some("luid_0x00000000_0x0001f0eb")
        );
        let snapshot = build_snapshot(
            &[],
            &[("luid_0x00000000_0x0001f0eb_phys_0".to_string(), 0.0)],
            &[
                (
                    "luid_0x00000000_0x0001f0eb_phys_0".to_string(),
                    4_884_463_616.0,
                ),
                (
                    "luid_0x00000000_0x0001fddb_phys_0".to_string(),
                    1_685_561_344.0,
                ),
            ],
        );
        assert_eq!(
            snapshot.memory["luid_0x00000000_0x0001f0eb"].shared_used,
            Some(4_884_463_616)
        );
        assert_eq!(
            snapshot.memory["luid_0x00000000_0x0001fddb"].shared_used,
            Some(1_685_561_344)
        );
    }

    #[test]
    fn nvml_samples_query_does_not_fail_or_panic() {
        let samples = nvml_samples();
        for gpu in &samples {
            assert!(!gpu.name.is_empty());
            assert!(gpu.memory_total_bytes > 0);
            assert!(gpu.memory_used_bytes <= gpu.memory_total_bytes);
            if let Some(util) = gpu.utilization_pct {
                assert!((0.0..=100.0).contains(&util));
            }
        }
    }
}
