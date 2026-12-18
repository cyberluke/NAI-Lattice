//! Host telemetry for `GET /lattice/api/host-metrics` (DASHBOARD_API §8).
//!
//! Real sources, no synthesis:
//!  - NVIDIA GPU: `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`,
//!    executed directly (no shell) with a short bounded wait.
//!  - Intel and other Windows GPUs: DXGI adapter identity/memory, PDH
//!    `GPU Engine` utilization and `GPU Adapter Memory` counters, plus Level
//!    Zero Sysman temperature for Intel GPUs.
//!  - Intel NPU: the Windows PDH `engtype_neural` engine for utilization/memory,
//!    PNP/DriverStore identity, and the loaded OpenVINO runtime/compiler modules
//!    of the active NPU process for the real compiler/runtime identity.
//!  - CPU: `GetSystemTimes` deltas between two samples.
//!  - Memory: `GlobalMemoryStatusEx`.
//!
//! One process-wide sampler behind a mutex caches the payload for at most
//! [`SAMPLE_TTL`] (2 s, contract §8). The static device inventory probe runs in
//! the background so the first host-metrics request never blocks on PowerShell;
//! until it finishes, measured DXGI/PDH devices are still served and metadata
//! that genuinely is not known yet is reported as unavailable, never invented.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

mod cpu_telemetry;
mod lusi_discovery;
mod matrix_telemetry;
mod process_telemetry;
mod windows_telemetry;

use windows_telemetry::{
    AdapterBudgets, AdapterMemory, MemoryBudget, PdhSnapshot, TemperatureReading, WindowsAdapter,
    INTEL_VENDOR_ID, NVIDIA_VENDOR_ID,
};

/// Contract §8 minimum sample interval on AC power; scales up on battery /
/// Battery Saver so laptops are never polled at 2s when unplugged.
const SAMPLE_TTL: Duration = Duration::from_secs(3);
const SAMPLE_TTL_BATTERY_MS: u64 = 10_000;
const SAMPLE_TTL_SAVER_MS: u64 = 15_000;
const IDLE_SAMPLER_WINDOW_AC_MS: u64 = 20_000;
const IDLE_SAMPLER_WINDOW_BATTERY_MS: u64 = 30_000;

static LAST_CONSUMER_READ_MS: AtomicU64 = AtomicU64::new(0);
static SAMPLER_WAKE: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();

fn sampler_wake() -> &'static (Mutex<bool>, Condvar) {
    SAMPLER_WAKE.get_or_init(|| (Mutex::new(false), Condvar::new()))
}

fn effective_sample_ttl() -> Duration {
    crate::power::adaptive_interval(
        SAMPLE_TTL.as_millis() as u64,
        SAMPLE_TTL_BATTERY_MS,
        SAMPLE_TTL_SAVER_MS,
    )
}

fn mark_consumer_active() {
    let now = crate::now_unix_ms().max(0) as u64;
    let prev = LAST_CONSUMER_READ_MS.swap(now, Ordering::Relaxed);
    let p = crate::power::current();
    crate::power::sync_process_eco_qos(p.on_battery || p.battery_saver);
    // Wake the sampler if it was parked idle.
    let idle_window = if p.on_battery || p.battery_saver {
        IDLE_SAMPLER_WINDOW_BATTERY_MS
    } else {
        IDLE_SAMPLER_WINDOW_AC_MS
    };
    if now.saturating_sub(prev) > idle_window {
        let (lock, cvar) = sampler_wake();
        if let Ok(mut woken) = lock.lock() {
            *woken = true;
            cvar.notify_all();
        }
    }
}

/// The GPU probe is a bounded subprocess on non-Windows hosts; on Windows
/// NVIDIA metrics come from in-process `nvml.dll`.
#[cfg(not(windows))]
const GPU_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

/// The inventory probe is a one-time background PowerShell process; the
/// timeout is generous because it reads PNP + DriverStore metadata, but it
/// never blocks a host-metrics request.
const INVENTORY_TIMEOUT: Duration = Duration::from_secs(12);

#[cfg(not(windows))]
const NVIDIA_QUERY: &[&str] = &[
    "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
    "--format=csv,noheader,nounits",
];

/// Windows samples are 100 ns ticks, as reported by `GetSystemTimes`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CpuTimes {
    idle: u64,
    kernel: u64,
    user: u64,
}

/// One real GPU reading from `nvidia-smi`. Optional fields stay `None` when the
/// driver reports `[N/A]` — never a synthesized zero.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct GpuSample {
    pub(crate) name: String,
    pub(crate) utilization_pct: Option<f64>,
    pub(crate) memory_used_bytes: u64,
    pub(crate) memory_total_bytes: u64,
    pub(crate) temperature_c: Option<f64>,
}

/// A Windows display adapter discovered by WMI (driver/status metadata).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdapterInfo {
    pub(crate) name: String,
    pub(crate) vendor: Option<String>,
    pub(crate) driver: Option<String>,
    pub(crate) status: Option<String>,
    /// Persistent PNP device instance id. Unlike a DXGI LUID this survives a
    /// reboot/driver restart for integrated devices; null when Windows did not
    /// report it.
    pub(crate) pnp_device_id: Option<String>,
    /// Architecture family only when the active Intel display-driver INF names
    /// the device section (e.g. `ARLS_IG` -> Arrow Lake-S).
    pub(crate) architecture_family: Option<String>,
    pub(crate) architecture_code: Option<String>,
    pub(crate) architecture_source: Option<String>,
}

/// A Windows `ComputeAccelerator` (e.g. Intel AI Boost), including the compiler
/// identity published by its active DriverStore package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NpuInfo {
    pub(crate) name: String,
    pub(crate) status: Option<String>,
    pub(crate) driver: Option<String>,
    pub(crate) instance_id: Option<String>,
    pub(crate) compiler_version: Option<String>,
    pub(crate) compiler_loader_version: Option<String>,
    pub(crate) compiler_source: Option<String>,
    pub(crate) firmware_images: Vec<String>,
    pub(crate) runtime_version: Option<String>,
    pub(crate) runtime_plugin_version: Option<String>,
    pub(crate) runtime_source: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DeviceInventory {
    pub(crate) adapters: Vec<AdapterInfo>,
    pub(crate) npu: Vec<NpuInfo>,
}

#[derive(Debug, Clone, Default)]
struct WindowsSample {
    adapters: Vec<WindowsAdapter>,
    pdh: PdhSnapshot,
    temperature: Option<TemperatureReading>,
}

/// DXGI QueryVideoMemoryInfo is scoped to the calling process. Keep that
/// identity explicit so no consumer can read the budget as system-wide usage.
#[derive(Debug, Clone, PartialEq, Eq)]
struct BudgetProcess {
    pid: u32,
    name: Option<String>,
}

fn budget_process() -> BudgetProcess {
    BudgetProcess {
        pid: std::process::id(),
        name: std::env::current_exe().ok().and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        }),
    }
}

#[derive(Debug, Clone, Default)]
struct NpuRuntimeInfo {
    runtime_version: Option<String>,
    runtime_plugin_version: Option<String>,
    runtime_source: Option<String>,
    /// Compiler present in the active NPU DriverStore package (installed).
    installed_compiler_version: Option<String>,
    installed_compiler_loader_version: Option<String>,
    installed_compiler_source: Option<String>,
    /// Compiler module actually loaded in the observed NPU process. This is a
    /// separate state and is never back-filled from the installed package.
    loaded_compiler_version: Option<String>,
    loaded_compiler_loader_version: Option<String>,
    loaded_compiler_source: Option<String>,
    process_error: Option<String>,
}

static INVENTORY: OnceLock<DeviceInventory> = OnceLock::new();
static INVENTORY_STARTED: AtomicBool = AtomicBool::new(false);

struct Sampler {
    last_sample: Option<Instant>,
    cached: Option<Value>,
    prev_cpu: Option<CpuTimes>,
}

static SAMPLER: Mutex<Sampler> = Mutex::new(Sampler {
    last_sample: None,
    cached: None,
    prev_cpu: None,
});

/// Publishable latest snapshot, readable without taking the sampler lock.
/// This is what request threads consume; a slow `nvidia-smi`/PDH probe can
/// never make a toolbar poll wait or pile up a second probe.
static LATEST: Mutex<Option<(Instant, Value)>> = Mutex::new(None);
static SAMPLER_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn latest_snapshot(max_age: Option<Duration>) -> Option<Value> {
    let guard = match LATEST.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let (at, value) = guard.as_ref()?;
    if max_age.map_or(true, |age| at.elapsed() < age) {
        Some(value.clone())
    } else {
        None
    }
}

/// Start the demand-driven, power-aware background hardware sampler.
///
/// While an active dashboard or widget consumer has polled recently, it keeps
/// the cached snapshot warm at the power-appropriate cadence (`3 s` AC, `10 s`
/// battery, `15 s` Battery Saver). When idle (no recent consumer), it parks on
/// a `Condvar` and places the process into EcoQoS — zero PDH/DXGI/NVML work.
pub(crate) fn start_sampler() {
    if SAMPLER_STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("host-metrics-sampler".into())
        .spawn(|| {
            crate::power::enable_background_thread_eco_qos();
            // Collect an initial baseline once on startup so the first
            // `/host-metrics` request already has a valid CPU delta.
            let _ = refresh_sample();
            loop {
                let p = crate::power::current();
                let ttl = effective_sample_ttl();
                let idle_window = if p.on_battery || p.battery_saver {
                    IDLE_SAMPLER_WINDOW_BATTERY_MS
                } else {
                    IDLE_SAMPLER_WINDOW_AC_MS
                };
                let now = crate::now_unix_ms().max(0) as u64;
                let last_read = LAST_CONSUMER_READ_MS.load(Ordering::Relaxed);
                let active_consumer = last_read > 0 && now.saturating_sub(last_read) <= idle_window;

                if active_consumer {
                    crate::power::sync_process_eco_qos(p.on_battery || p.battery_saver);
                    let _ = refresh_sample();
                    std::thread::sleep(ttl);
                } else {
                    crate::power::sync_process_eco_qos(true);
                    let (lock, cvar) = sampler_wake();
                    if let Ok(mut woken) = lock.lock() {
                        while !*woken {
                            let guard = cvar.wait(woken);
                            woken = match guard {
                                Ok(g) => g,
                                Err(poisoned) => poisoned.into_inner(),
                            };
                        }
                        *woken = false;
                    }
                }
            }
        });
    if let Err(error) = spawned {
        SAMPLER_STARTED.store(false, std::sync::atomic::Ordering::SeqCst);
        tracing::warn!(%error, "host metrics sampler could not start");
    }
}

fn refresh_sample() -> Value {
    let ttl = effective_sample_ttl();
    let mut sampler = match SAMPLER.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::WouldBlock) => {
            if let Some(value) = latest_snapshot(None) {
                return value;
            }
            match SAMPLER.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            }
        }
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
    };
    if let (Some(at), Some(cached)) = (sampler.last_sample, sampler.cached.as_ref()) {
        if at.elapsed() < ttl {
            return cached.clone();
        }
    }
    let payload = sample(&mut sampler);
    let now = Instant::now();
    sampler.last_sample = Some(now);
    sampler.cached = Some(payload.clone());
    if let Ok(mut latest) = LATEST.lock() {
        *latest = Some((now, payload.clone()));
    }
    payload
}

/// Contract §8 payload. A fresh snapshot is returned without touching the
/// sampler mutex. If a sample is already in flight, request threads get the
/// last known snapshot instead of blocking or duplicating work.
pub(crate) fn host_metrics() -> Value {
    mark_consumer_active();
    let ttl = effective_sample_ttl();
    if let Some(value) = latest_snapshot(Some(ttl)) {
        return value;
    }
    refresh_sample()
}

/// Startup probe used by `main.rs` to decide whether `gpu_metrics` is a real
/// capability of this host. One bounded `nvidia-smi` run plus a DXGI adapter
/// enumeration; no cache needed.
pub(crate) fn gpu_available() -> bool {
    !nvidia_smi_samples().is_empty()
        || windows_telemetry::adapters()
            .iter()
            .any(is_real_windows_adapter)
}

/// True when an Intel GPU is present through DXGI.
pub(crate) fn intel_gpu_available() -> bool {
    windows_telemetry::adapters()
        .iter()
        .any(|adapter| adapter.vendor_id == INTEL_VENDOR_ID && is_real_windows_adapter(adapter))
}

/// True when Windows exposes the NPU's neural engine counter. This is the real
/// capability check for the conditional `npu_metrics` host feature.
pub(crate) fn npu_available() -> bool {
    windows_telemetry::pdh_neural_available()
}

/// Start the one-time static device inventory in the background. Called once by
/// `main.rs`; a host-metrics request never waits for PowerShell.
pub(crate) fn start_inventory_probe() {
    if INVENTORY_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("host-device-inventory".into())
        .spawn(|| {
            let inventory = match probe_inventory() {
                Some(inventory) => inventory,
                None => {
                    tracing::warn!(
                        "device inventory probe returned no PowerShell/JSON result; Intel/NPU metadata will be unavailable"
                    );
                    DeviceInventory::default()
                }
            };
            let _ = INVENTORY.set(inventory);
        });
    if let Err(error) = spawned {
        tracing::warn!(%error, "device inventory probe could not start");
        let _ = INVENTORY.set(DeviceInventory::default());
    }
    start_sampler();
}

fn inventory() -> Option<&'static DeviceInventory> {
    INVENTORY.get()
}

/// One measured sample. CPU utilization is `None` until a previous CPU sample
/// exists (the first call has no delta baseline).
fn sample(sampler: &mut Sampler) -> Value {
    let current_cpu = cpu_times();
    let utilization = match (sampler.prev_cpu, current_cpu) {
        (Some(prev), Some(cur)) => cpu_utilization(prev, cur),
        _ => None,
    };
    if current_cpu.is_some() {
        sampler.prev_cpu = current_cpu;
    }
    let memory = memory_status();
    let gpus = nvidia_smi_samples();
    let windows = windows_sample();
    let power_status = crate::power::current();
    let total_mem_bytes = memory.map(|(total, _)| total);
    let proc_report = process_telemetry::sample_processes(total_mem_bytes);
    let mut doc = payload_full(
        crate::now_unix_ms(),
        utilization,
        memory,
        &gpus,
        &windows,
        inventory(),
    );
    if let Some(obj) = doc.as_object_mut() {
        let mem_used = memory.map(|(total, avail)| total.saturating_sub(avail));
        let gpu_ref = obj.get("gpu");
        let gpu_name = gpu_ref.and_then(|g| g.get("name")).and_then(Value::as_str);
        let gpu_pct = gpu_ref
            .and_then(|g| g.get("utilizationPct"))
            .and_then(Value::as_f64);
        let gpu_mem_used = gpu_ref
            .and_then(|g| g.get("memoryUsedBytes"))
            .and_then(Value::as_u64);
        let gpu_mem_total = gpu_ref
            .and_then(|g| g.get("memoryTotalBytes"))
            .and_then(Value::as_u64);
        let gpu_temp = gpu_ref
            .and_then(|g| g.get("temperatureC"))
            .and_then(Value::as_f64);
        let resources = process_telemetry::build_resource_summary(
            utilization,
            mem_used,
            total_mem_bytes,
            gpu_name,
            gpu_pct,
            gpu_mem_used,
            gpu_mem_total,
            gpu_temp,
            power_status,
            &proc_report,
        );
        obj.insert("power".to_string(), power_status.to_json());
        obj.insert("resources".to_string(), resources);
    }
    doc
}

fn windows_sample() -> WindowsSample {
    let adapters = windows_telemetry::adapters();
    let has_intel = adapters
        .iter()
        .any(|adapter| adapter.vendor_id == INTEL_VENDOR_ID && is_real_windows_adapter(adapter));
    let pdh = windows_telemetry::sample_pdh();
    let temperature = has_intel.then(windows_telemetry::intel_temperature);
    WindowsSample {
        adapters,
        pdh,
        temperature,
    }
}

/// The original single-GPU shape, kept for internal/test callers.
fn payload(
    generated_at: i64,
    cpu_utilization_pct: Option<f64>,
    memory: Option<(u64, u64)>,
    gpu: Option<&GpuSample>,
) -> Value {
    let gpus: Vec<GpuSample> = gpu.cloned().into_iter().collect();
    payload_full(
        generated_at,
        cpu_utilization_pct,
        memory,
        &gpus,
        &WindowsSample::default(),
        None,
    )
}

/// §8 payload with every measured device. `gpu` stays the primary NVIDIA sample
/// for older readers; when no NVIDIA GPU exists it falls back to the first
/// measured Windows adapter. `gpus` lists all real adapters and `npu` the
/// accelerator.
fn payload_full(
    generated_at: i64,
    cpu_utilization_pct: Option<f64>,
    memory: Option<(u64, u64)>,
    nvidia_gpus: &[GpuSample],
    windows: &WindowsSample,
    inventory: Option<&DeviceInventory>,
) -> Value {
    let mut devices: Vec<Value> = Vec::new();
    let mut measured_windows: Vec<(usize, &WindowsAdapter)> = Vec::new();
    let inventory_index = inventory.map(inventory_by_pci_identity).unwrap_or_default();
    let peer_counts = dxgi_peer_counts(windows);
    let process = budget_process();

    for (index, gpu) in nvidia_gpus.iter().enumerate() {
        devices.push(gpu_device_json(
            index,
            gpu,
            windows,
            nvidia_gpus.len(),
            generated_at,
            inventory,
            &process,
        ));
    }

    for (index, adapter) in windows.adapters.iter().enumerate() {
        if !is_real_windows_adapter(adapter) || adapter.vendor_id == NVIDIA_VENDOR_ID {
            continue;
        }
        let mapping = resolve_adapter_mapping(adapter, inventory, &inventory_index, &peer_counts);
        measured_windows.push((index, adapter));
        devices.push(windows_device_json(
            index,
            adapter,
            windows,
            generated_at,
            mapping,
            &process,
        ));
    }

    // If DXGI enumeration failed entirely, retain the old generic adapter rows
    // from the inventory so a real adapter is never silently dropped. They do
    // not pretend to have metrics.
    if measured_windows.is_empty() {
        if let Some(inventory) = inventory {
            for adapter in &inventory.adapters {
                if !is_real_adapter(&adapter.name)
                    || vendor_of(&adapter.name) == "nvidia"
                    || windows
                        .adapters
                        .iter()
                        .any(|window| window.name.eq_ignore_ascii_case(&adapter.name))
                {
                    continue;
                }
                let has_driver = adapter.driver.is_some();
                let has_identity = adapter.pnp_device_id.is_some();
                let has_architecture = adapter.architecture_family.is_some();
                let unavailable = Some("DXGI/PDH telemetry is unavailable for this adapter");
                devices.push(json!({
                    "id": format!("windows-{}", slug(&adapter.name)),
                    "vendor": adapter.vendor.as_deref().unwrap_or_else(|| vendor_of(&adapter.name)),
                    "name": adapter.name,
                    "source": "windows",
                    "backend": "windows-inventory",
                    "utilizationPct": Value::Null,
                    "memoryUsedBytes": Value::Null,
                    "memoryTotalBytes": Value::Null,
                    "memoryCapacityBytes": Value::Null,
                    "memoryCapacitySource": "unavailable",
                    "memoryCapacityScope": "unavailable",
                    "memoryUsedScope": "unavailable",
                    "memoryBudgetBytes": Value::Null,
                    "memoryBudgetSegment": Value::Null,
                    "memoryBudgetSource": "unavailable",
                    "memoryBudgetScope": Value::Null,
                    "memoryBudgetProcessId": Value::Null,
                    "memoryBudgetProcessName": Value::Null,
                    "memoryKind": Value::Null,
                    "temperatureC": Value::Null,
                    "driverVersion": adapter.driver,
                    "status": adapter.status,
                    "pnpDeviceId": adapter.pnp_device_id.clone(),
                    "persistentId": adapter.pnp_device_id,
                    "identityMapping": "unmatched",
                    "identityMappingReason": "DXGI/PDH telemetry is unavailable for this adapter; no adapter identity can be mapped",
                    "architectureFamily": adapter.architecture_family,
                    "architectureCode": adapter.architecture_code,
                    "architectureSource": adapter.architecture_source,
                    "sampledAt": generated_at,
                    "detail": "DXGI/PDH telemetry is unavailable for this adapter; only its Windows inventory row is known.",
                    "availability": {
                        "utilizationPct": availability_json("unavailable", "windows", unavailable),
                        "memory": availability_json("unavailable", "windows", unavailable),
                        "memoryCapacity": availability_json("unavailable", "windows", unavailable),
                        "memoryBudget": availability_json("unavailable", "windows", unavailable),
                        "temperature": availability_json("unavailable", "windows", Some("no temperature collector is available for this adapter")),
                        "driver": availability_json(if has_driver { "measured" } else { "unavailable" }, "windows", if has_driver { None } else { Some("Windows display inventory did not report a driver version") }),
                        "architecture": availability_json(if has_architecture { "measured" } else { "unavailable" }, "intel-display-inf", if has_architecture { None } else { Some("the active display driver did not name an architectural family for this device") }),
                        "identity": availability_json(if has_identity { "measured" } else { "unavailable" }, "windows-pnp", if has_identity { None } else { Some("Windows PnP did not report a persistent device instance id") }),
                    },
                }));
            }
        }
    }

    let primary = nvidia_gpus.first().map(|gpu| gpu_json(gpu)).or_else(|| {
        measured_windows
            .first()
            .map(|(_, adapter)| legacy_windows_gpu_json(adapter, windows))
    });

    let npu = inventory
        .and_then(|inventory| inventory.npu.first())
        .map(|npu| npu_json(npu, windows, generated_at));

    let has_windows = !measured_windows.is_empty()
        || inventory
            .map(|inventory| !inventory.adapters.is_empty() || !inventory.npu.is_empty())
            .unwrap_or(false);
    let source = match (nvidia_gpus.is_empty(), has_windows) {
        (false, true) => "nvidia-smi+windows",
        (false, false) => "nvidia-smi",
        (true, true) => "windows",
        (true, false) => "none",
    };
    json!({
        "schema": 1,
        "generatedAt": generated_at,
        "source": source,
        "cpu": cpu_telemetry::cpu_metrics(cpu_utilization_pct),
        "memory": memory
            .map(|(total, available)| json!({
                "totalBytes": total,
                "availableBytes": available,
            }))
            .unwrap_or(Value::Null),
        "gpu": primary.unwrap_or(Value::Null),
        "gpus": devices,
        "npu": npu.unwrap_or(Value::Null),
        "lusi": lusi_discovery::lusi_metrics(),
    })
}

fn gpu_device_json(
    index: usize,
    gpu: &GpuSample,
    windows: &WindowsSample,
    nvidia_count: usize,
    generated_at: i64,
    inventory: Option<&DeviceInventory>,
    process: &BudgetProcess,
) -> Value {
    let temperature_reason = gpu
        .temperature_c
        .is_none()
        .then_some("nvidia-smi reported no temperature for this GPU");
    let candidates: Vec<&AdapterInfo> = inventory
        .map(|inventory| {
            inventory
                .adapters
                .iter()
                .filter(|adapter| vendor_of(&adapter.name) == "nvidia")
                .collect()
        })
        .unwrap_or_default();
    let mapping = if inventory.is_none() {
        AdapterMapping::Unmatched {
            reason: "Windows display inventory is still being collected; no persistent identity is assigned".into(),
        }
    } else if nvidia_count == 1 && candidates.len() == 1 {
        AdapterMapping::Unique(candidates[0])
    } else if candidates.is_empty() {
        AdapterMapping::Unmatched {
            reason: "no Windows PNP NVIDIA display device matched this nvidia-smi GPU".into(),
        }
    } else {
        AdapterMapping::Ambiguous {
            reason: format!(
                "{} nvidia-smi GPU(s) and {} Windows PNP NVIDIA device(s) are present; this nvidia-smi query has no stable PNP discriminator, so no identity is assigned by enumeration order",
                nvidia_count,
                candidates.len()
            ),
        }
    };
    let info = mapping.info();
    let identity_mapping = mapping.state();
    let identity_reason = mapping.reason().map(str::to_string);
    let driver = info.and_then(|adapter| adapter.driver.clone());
    let pnp_device_id = info.and_then(|adapter| adapter.pnp_device_id.clone());
    let driver_reason = if driver.is_some() {
        None
    } else {
        identity_reason.as_deref().or(Some(
            "Windows display inventory did not report this NVIDIA driver version",
        ))
    };
    let dxgi_matches: Vec<&WindowsAdapter> = if nvidia_count == 1 {
        windows
            .adapters
            .iter()
            .filter(|adapter| {
                adapter.vendor_id == NVIDIA_VENDOR_ID
                    && adapter.name.eq_ignore_ascii_case(&gpu.name)
            })
            .collect()
    } else {
        Vec::new()
    };
    let budget = if dxgi_matches.len() == 1 {
        dxgi_matches[0].budgets.local
    } else {
        None
    };
    let budget_reason = budget.is_none().then_some(
        "DXGI QueryVideoMemoryInfo did not expose a unique local WDDM budget for this NVIDIA adapter",
    );
    let architecture_reason = identity_reason.as_deref().or(Some(
        "architecture family mapping is implemented for Intel display drivers only",
    ));
    let detail = detail_from_reasons(&[
        ("temperature", temperature_reason),
        ("driver", driver_reason),
        ("memory budget", budget_reason),
        ("identity", identity_reason.as_deref()),
    ]);
    let has_driver = driver.is_some();
    let has_identity = info.is_some() && pnp_device_id.is_some();
    let has_budget = budget.is_some();
    json!({
        "id": format!("nvidia-{index}"),
        "vendor": "nvidia",
        "name": gpu.name,
        "source": "nvidia-smi",
        "backend": if cfg!(windows) { "nvml+dxgi-budget" } else { "nvidia-smi+dxgi-budget" },
        "utilizationPct": gpu.utilization_pct.map(number_value).unwrap_or(Value::Null),
        "memoryUsedBytes": gpu.memory_used_bytes,
        // Legacy alias: nvidia-smi total is capacity; the WDDM budget is separate.
        "memoryTotalBytes": gpu.memory_total_bytes,
        "memoryCapacityBytes": gpu.memory_total_bytes,
        "memoryCapacitySource": "nvidia-smi:device-capacity",
        "memoryCapacityScope": "adapter",
        "memoryUsedScope": "device-wide",
        "memoryBudgetBytes": budget.map(|value| value.budget),
        "memoryBudgetUsageBytes": budget.map(|value| value.usage),
        "memoryBudgetSegment": budget.map(|_| "local"),
        "memoryBudgetSource": "dxgi-query-video-memory-info:calling-process",
        "memoryBudgetScope": "calling-process",
        "memoryBudgetProcessId": process.pid,
        "memoryBudgetProcessName": process.name,
        "memoryKind": "dedicated",
        "dedicatedMemoryUsedBytes": gpu.memory_used_bytes,
        "dedicatedMemoryTotalBytes": gpu.memory_total_bytes,
        "sharedMemoryUsedBytes": Value::Null,
        "sharedMemoryTotalBytes": Value::Null,
        "temperatureC": gpu.temperature_c.map(number_value).unwrap_or(Value::Null),
        "driverVersion": driver,
        "status": Value::Null,
        "pnpDeviceId": pnp_device_id,
        "persistentId": info.and_then(|adapter| adapter.pnp_device_id.clone()),
        "identityMapping": identity_mapping,
        "identityMappingReason": identity_reason,
        "architectureFamily": Value::Null,
        "architectureCode": Value::Null,
        "architectureSource": Value::Null,
        "sampledAt": generated_at,
        "detail": detail,
        "availability": {
            "utilizationPct": availability_json("measured", "nvidia-smi", None),
            // nvidia-smi memory.used is device-wide, not the per-process DXGI budget.
            "memory": availability_json("measured", "nvidia-smi:device-wide", None),
            "memoryCapacity": availability_json("measured", "nvidia-smi:device-capacity", None),
            "memoryBudget": availability_json(if has_budget { "measured" } else { "unavailable" }, "dxgi-query-video-memory-info:calling-process", budget_reason),
            "temperature": availability_json(if gpu.temperature_c.is_some() { "measured" } else { "unavailable" }, "nvidia-smi", temperature_reason),
            "driver": availability_json(if has_driver { "measured" } else { "unavailable" }, "windows-inventory:unique-pnp", driver_reason),
            "architecture": availability_json("unavailable", "intel-display-inf", architecture_reason),
            "identity": availability_json(if has_identity { "measured" } else { "unavailable" }, "windows-pnp:unique", identity_reason.as_deref()),
        },
    })
}

fn windows_device_json(
    index: usize,
    adapter: &WindowsAdapter,
    windows: &WindowsSample,
    generated_at: i64,
    mapping: AdapterMapping<'_>,
    process: &BudgetProcess,
) -> Value {
    let vendor = vendor_of_adapter(adapter);
    let identity_mapping = mapping.state();
    let identity_reason = mapping.reason().map(str::to_string);
    let driver_info = mapping.info();
    let driver_version = driver_info.and_then(|info| info.driver.clone());
    let status = driver_info
        .and_then(|info| info.status.clone())
        .or_else(|| Some("present".into()));
    let pnp_device_id = driver_info.and_then(|info| info.pnp_device_id.clone());
    let architecture_family = driver_info.and_then(|info| info.architecture_family.clone());
    let architecture_code = driver_info.and_then(|info| info.architecture_code.clone());
    let architecture_source = driver_info.and_then(|info| info.architecture_source.clone());

    let utilization = windows.pdh.gpu_utilization.get(&adapter.luid).copied();
    let utilization_reason = if utilization.is_some() {
        None
    } else if windows.pdh.query_ok {
        Some("PDH GPU Engine exposed no utilization instance for this adapter")
    } else {
        Some("PDH GPU Engine query is unavailable on this host")
    };

    let memory = choose_memory(adapter, windows.pdh.memory.get(&adapter.luid).copied());
    let memory_state = match (memory.used.is_some(), memory.total.is_some()) {
        (true, true) => "measured",
        (true, false) | (false, true) => "partial",
        (false, false) => "unavailable",
    };
    let memory_reason = memory.reason.as_deref();

    let (temperature_c, temperature_source, temperature_reason) = if vendor == "intel" {
        match windows.temperature.as_ref() {
            Some(TemperatureReading::Measured { celsius, .. }) => {
                (Some(*celsius), "level-zero-sysman", None)
            }
            Some(TemperatureReading::Unavailable { reason }) => {
                (None, "level-zero-sysman", Some(reason.as_str()))
            }
            None => (
                None,
                "level-zero-sysman",
                Some("Level Zero Sysman temperature was not sampled for this Intel GPU"),
            ),
        }
    } else {
        (
            None,
            "windows",
            Some("temperature collection is not implemented for this vendor on this host"),
        )
    };

    let driver_reason = if driver_version.is_some() {
        None
    } else {
        identity_reason.as_deref().or(Some(
            "Windows display inventory did not report a driver version for this adapter",
        ))
    };
    let architecture_reason = if architecture_family.is_some() {
        None
    } else {
        identity_reason.as_deref().or(if architecture_code.is_some() {
            Some("the active Intel display driver INF section is not mapped to a known architecture family")
        } else {
            Some("the active display driver did not name an architectural family for this device")
        })
    };

    let memory_budget = memory.budget;
    let memory_budget_reason = if memory_budget.is_some() {
        None
    } else {
        Some("DXGI QueryVideoMemoryInfo did not expose a WDDM budget for this memory segment")
    };
    let has_memory_budget = memory_budget.is_some();
    let has_memory_capacity = memory.total.is_some();
    let detail = detail_from_reasons(&[
        ("utilization", utilization_reason),
        ("memory", memory_reason),
        ("memory budget", memory_budget_reason),
        ("temperature", temperature_reason),
        ("driver", driver_reason),
        ("architecture", architecture_reason),
        ("identity", identity_reason.as_deref()),
    ]);
    let has_driver = driver_version.is_some();
    let has_architecture = architecture_family.is_some();
    let has_pnp_identity = pnp_device_id.is_some();

    json!({
        "id": format!("{}-{}-{index}", vendor, slug(&adapter.name)),
        "vendor": vendor,
        "name": adapter.name,
        "source": "pdh+dxgi",
        "backend": if vendor == "intel" { "windows-pdh+dxgi+level-zero" } else { "windows-pdh+dxgi" },
        "utilizationPct": utilization.map(number_value).unwrap_or(Value::Null),
        "memoryUsedBytes": memory.used,
        // Legacy alias: this is capacity, never the dynamic WDDM budget.
        "memoryTotalBytes": memory.total,
        "memoryCapacityBytes": memory.total,
        "memoryCapacitySource": memory.capacity_source,
        "memoryCapacityScope": "adapter",
        "memoryUsedScope": "system-wide",
        "memoryBudgetBytes": memory_budget.map(|budget| budget.budget),
        "memoryBudgetUsageBytes": memory_budget.map(|budget| budget.usage),
        "memoryBudgetSegment": memory.budget_segment,
        "memoryBudgetSource": memory.budget_source,
        "memoryBudgetScope": "calling-process",
        "memoryBudgetProcessId": process.pid,
        "memoryBudgetProcessName": process.name,
        "memoryKind": memory.kind,
        "dedicatedMemoryUsedBytes": memory.dedicated_used,
        "dedicatedMemoryTotalBytes": memory.dedicated_total,
        "sharedMemoryUsedBytes": memory.shared_used,
        "sharedMemoryTotalBytes": memory.shared_total,
        "sharedMemoryBudgetBytes": if memory.kind == Some("shared") {
            memory_budget.map(|budget| budget.budget)
        } else {
            None
        },
        "temperatureC": temperature_c.map(number_value).unwrap_or(Value::Null),
        "driverVersion": driver_version,
        "status": status,
        "pnpDeviceId": pnp_device_id,
        "persistentId": driver_info.and_then(|info| info.pnp_device_id.clone()),
        "identityMapping": identity_mapping,
        "identityMappingReason": identity_reason,
        "architectureFamily": architecture_family,
        "architectureCode": architecture_code,
        "architectureSource": architecture_source,
        "sampledAt": generated_at,
        "detail": detail,
        "availability": {
            "utilizationPct": availability_json(if utilization.is_some() { "measured" } else { "unavailable" }, "pdh-gpu-engine", utilization_reason),
            "memory": availability_json(memory_state, "pdh-gpu-adapter-memory:system-wide", memory_reason),
            "memoryCapacity": availability_json(if has_memory_capacity { "measured" } else { "unavailable" }, memory.capacity_source, if has_memory_capacity { None } else { Some("DXGI did not report this memory capacity") }),
            "memoryBudget": availability_json(if has_memory_budget { "measured" } else { "unavailable" }, "dxgi-query-video-memory-info:calling-process", memory_budget_reason),
            "temperature": availability_json(if temperature_c.is_some() { "measured" } else { "unavailable" }, temperature_source, temperature_reason),
            "driver": availability_json(if has_driver { "measured" } else { "unavailable" }, "windows-inventory:unique-pnp", driver_reason),
            "architecture": availability_json(if has_architecture { "measured" } else { "unavailable" }, "intel-display-inf", architecture_reason),
            "identity": availability_json(if has_pnp_identity { "measured" } else { "unavailable" }, "windows-pnp:unique", if has_pnp_identity { None } else { Some(identity_reason.as_deref().unwrap_or("Windows PnP did not report a persistent device instance id")) }),
        },
    })
}

struct MemoryChoice {
    used: Option<u64>,
    total: Option<u64>,
    kind: Option<&'static str>,
    dedicated_used: Option<u64>,
    dedicated_total: Option<u64>,
    shared_used: Option<u64>,
    shared_total: Option<u64>,
    /// Capacity source: DXGI adapter description. Never the WDDM budget.
    capacity_source: &'static str,
    /// Dynamic WDDM budget for the primary pool. This is a per-process budget,
    /// not system-wide usage or hardware capacity.
    budget: Option<MemoryBudget>,
    budget_segment: Option<&'static str>,
    budget_source: &'static str,
    reason: Option<String>,
}

/// Choose the adapter's primary memory pool honestly:
///  - discrete adapters (>= 1 GiB dedicated) report dedicated VRAM,
///  - integrated adapters report shared system memory when that is what WDDM
///    actually uses,
///  - missing counters stay `None` with a reason instead of a fabricated zero.
fn choose_memory(adapter: &WindowsAdapter, memory: Option<AdapterMemory>) -> MemoryChoice {
    let memory = memory.unwrap_or_default();
    let dedicated_total =
        (adapter.dedicated_video_memory > 0).then_some(adapter.dedicated_video_memory);
    let shared_total = (adapter.shared_system_memory > 0).then_some(adapter.shared_system_memory);
    let dedicated_used = memory.dedicated_used;
    let shared_used = memory.shared_used;
    let discrete = adapter.dedicated_video_memory >= 1024 * 1024 * 1024;

    let (used, total, kind) =
        if dedicated_total.is_some() && (discrete || dedicated_used.unwrap_or(0) > 0) {
            (dedicated_used, dedicated_total, Some("dedicated"))
        } else if shared_used.is_some() || shared_total.is_some() {
            (shared_used, shared_total, Some("shared"))
        } else if dedicated_total.is_some() {
            (dedicated_used, dedicated_total, Some("dedicated"))
        } else {
            (None, None, None)
        };

    let reason = if used.is_some() && total.is_some() {
        None
    } else if used.is_some() || total.is_some() {
        Some("only one side of the memory pool is exposed; used/capacity is incomplete".into())
    } else {
        Some("neither DXGI capacity nor PDH adapter memory was available".into())
    };

    // WDDM budget semantics verified against the existing NAI implementations:
    // DXGI QueryVideoMemoryInfo is per-process. On an integrated Intel GPU the
    // LOCAL segment is the unified-memory budget (the large shared pool), while
    // NON_LOCAL is zero; on a dGPU LOCAL is dedicated VRAM and NON_LOCAL is the
    // shared system-memory pool.
    let integrated =
        adapter.dedicated_video_memory < 1024 * 1024 * 1024 && adapter.shared_system_memory > 0;
    let (budget, budget_segment) = match kind {
        Some("shared") if integrated => (adapter.budgets.local, Some("local-unified")),
        Some("shared") => (adapter.budgets.non_local, Some("non-local")),
        Some("dedicated") => (adapter.budgets.local, Some("local")),
        _ => (None, None),
    };
    let capacity_source = match kind {
        Some("dedicated") => "dxgi-dedicated-capacity",
        Some("shared") => "dxgi-shared-capacity",
        _ => "unavailable",
    };

    MemoryChoice {
        used,
        total,
        kind,
        dedicated_used,
        dedicated_total,
        shared_used,
        shared_total,
        capacity_source,
        budget,
        budget_segment,
        budget_source: "dxgi-query-video-memory-info:calling-process",
        reason,
    }
}

fn legacy_windows_gpu_json(adapter: &WindowsAdapter, windows: &WindowsSample) -> Value {
    let memory = choose_memory(adapter, windows.pdh.memory.get(&adapter.luid).copied());
    let temperature = if adapter.vendor_id == INTEL_VENDOR_ID {
        windows
            .temperature
            .as_ref()
            .and_then(TemperatureReading::celsius)
    } else {
        None
    };
    json!({
        "name": adapter.name,
        "utilizationPct": windows.pdh.gpu_utilization.get(&adapter.luid).copied().map(number_value).unwrap_or(Value::Null),
        "memoryUsedBytes": memory.used,
        "memoryTotalBytes": memory.total,
        "temperatureC": temperature.map(number_value).unwrap_or(Value::Null),
    })
}

fn npu_json(npu: &NpuInfo, windows: &WindowsSample, generated_at: i64) -> Value {
    let npu_luid = windows
        .pdh
        .npu_utilization
        .iter()
        .max_by(|a, b| a.1.total_cmp(b.1))
        .map(|(luid, _)| luid.clone());
    let utilization = npu_luid
        .as_ref()
        .and_then(|luid| windows.pdh.npu_utilization.get(luid).copied());
    let memory = npu_luid
        .as_ref()
        .and_then(|luid| windows.pdh.memory.get(luid).copied())
        .unwrap_or_default();
    let memory_used = memory.shared_used.or(memory.dedicated_used);
    let memory_kind = if memory.shared_used.is_some() {
        Some("shared")
    } else if memory.dedicated_used.is_some() {
        Some("dedicated")
    } else {
        None
    };

    let runtime = npu_runtime_info(&windows.pdh, npu);
    let utilization_reason = if utilization.is_some() {
        None
    } else if windows.pdh.query_ok {
        Some("PDH GPU Engine did not expose an engtype_neural instance for this NPU")
    } else {
        Some("PDH GPU Engine query is unavailable on this host")
    };
    let memory_reason = if memory_used.is_some() {
        Some("NPU memory total is not exposed by Windows; used bytes are measured through PDH GPU Adapter Memory")
    } else {
        Some("PDH GPU Adapter Memory exposed no allocation row for this NPU")
    };
    let driver_reason: Option<&str> = npu
        .driver
        .is_none()
        .then_some("Windows PnP did not report the NPU driver version");
    let installed_compiler_reason: Option<&str> = if runtime.installed_compiler_version.is_some() {
        None
    } else {
        Some("no installed NPU compiler was found in the active DriverStore package")
    };
    let loaded_compiler_reason: Option<&str> = if runtime.loaded_compiler_version.is_some() {
        None
    } else {
        Some(
            "openvino_intel_npu_compiler.dll was not loaded in the active NPU process at the sample time",
        )
    };
    // Per-model compiled-model provenance is owned by LUSI execution telemetry.
    // This host does not instrument inference and must not relabel installed or
    // merely-loaded compiler identity as model compilation.
    let model_compiler_reason: &str =
        "model-specific NPU compiler provenance is owned by LUSI execution telemetry; the host does not instrument inference";
    let runtime_reason: Option<&str> = if runtime.runtime_version.is_some() {
        None
    } else {
        Some(
            runtime
                .process_error
                .as_deref()
                .unwrap_or("no active NPU process was observed; runtime identity was not measured"),
        )
    };
    let firmware_reason = if npu.firmware_images.is_empty() {
        Some("Windows PnP does not publish an NPU firmware version")
    } else {
        Some(
            "Windows PnP does not publish an NPU firmware version; the active driver package ships firmware images",
        )
    };
    let memory_capacity_reason =
        "NPU memory capacity is not exposed by Windows adapter-memory counters";
    let memory_budget_reason = "NPU has no DXGI/WDDM memory segment or budget exposed to this host";
    let pnp_device_id = npu.instance_id.clone();
    let has_driver = npu.driver.is_some();
    let has_runtime = runtime.runtime_version.is_some();
    let has_installed_compiler = runtime.installed_compiler_version.is_some();
    let has_loaded_compiler = runtime.loaded_compiler_version.is_some();
    let has_identity = pnp_device_id.is_some();

    json!({
        "id": "npu-0",
        "vendor": "intel",
        "name": npu.name,
        "source": "pnp+pdh",
        "backend": "windows-pdh+openvino-process",
        "status": npu.status,
        "luid": npu_luid,
        "pnpDeviceId": pnp_device_id,
        "persistentId": npu.instance_id,
        "identityMapping": if has_identity { "unique" } else { "unmatched" },
        "identityMappingReason": if has_identity {
            None
        } else {
            Some("Windows PnP did not report an NPU device instance id")
        },
        "utilizationPct": utilization.map(number_value).unwrap_or(Value::Null),
        "memoryUsedBytes": memory_used,
        "memoryUsedScope": "system-wide",
        // Legacy alias: null because Windows exposes no NPU capacity.
        "memoryTotalBytes": Value::Null,
        "memoryCapacityBytes": Value::Null,
        "memoryCapacitySource": "unavailable",
        "memoryCapacityScope": "unavailable",
        "memoryBudgetBytes": Value::Null,
        "memoryBudgetSegment": Value::Null,
        "memoryBudgetSource": "unavailable",
        "memoryBudgetScope": Value::Null,
        "memoryBudgetProcessId": Value::Null,
        "memoryBudgetProcessName": Value::Null,
        "memoryKind": memory_kind,
        "driverVersion": npu.driver,
        "firmwareVersion": Value::Null,
        "firmwareImages": npu.firmware_images,
        "runtimeVersion": runtime.runtime_version,
        "runtimePluginVersion": runtime.runtime_plugin_version,
        "runtimeSource": runtime.runtime_source,
        // Installed, loaded and per-model compilation are three distinct states.
        "installedCompilerVersion": runtime.installed_compiler_version.clone(),
        "installedCompilerLoaderVersion": runtime.installed_compiler_loader_version.clone(),
        "installedCompilerSource": runtime.installed_compiler_source.clone(),
        "loadedCompilerVersion": runtime.loaded_compiler_version,
        "loadedCompilerLoaderVersion": runtime.loaded_compiler_loader_version,
        "loadedCompilerSource": runtime.loaded_compiler_source,
        "modelCompilerProvenanceOwner": "lusi-execution-telemetry",
        "modelCompilerType": Value::Null,
        "modelCompilerVersion": Value::Null,
        "modelCompilerDriverVersion": Value::Null,
        "modelCompilerSource": Value::Null,
        // Deprecated compatibility aliases: installed compiler only. New
        // consumers must use installed/loaded/modelCompiler fields.
        "compilerVersion": runtime.installed_compiler_version,
        "compilerLoaderVersion": runtime.installed_compiler_loader_version,
        "compilerSource": runtime.installed_compiler_source,
        "sampledAt": generated_at,
        "detail": Value::Null,
        "availability": {
            "utilizationPct": availability_json(if utilization.is_some() { "measured" } else { "unavailable" }, "pdh-gpu-engine:neural", utilization_reason),
            "memory": availability_json(if memory_used.is_some() { "partial" } else { "unavailable" }, "pdh-gpu-adapter-memory", memory_reason),
            "memoryCapacity": availability_json("unavailable", "windows-pnp", Some(memory_capacity_reason)),
            "memoryBudget": availability_json("unavailable", "dxgi-query-video-memory-info", Some(memory_budget_reason)),
            "driver": availability_json(if has_driver { "measured" } else { "unavailable" }, "windows-pnp", driver_reason),
            "runtime": availability_json(if has_runtime { "measured" } else { "unavailable" }, "openvino-process", runtime_reason),
            "compilerInstalled": availability_json(if has_installed_compiler { "measured" } else { "unavailable" }, "intel-npu-driver", installed_compiler_reason),
            "compilerLoaded": availability_json(if has_loaded_compiler { "measured" } else { "unavailable" }, "openvino-process", loaded_compiler_reason),
            "compilerModel": availability_json("unavailable", "lusi-execution-telemetry", Some(model_compiler_reason)),
            // Compatibility alias: installed compiler, explicitly labelled.
            "compiler": availability_json(if has_installed_compiler { "measured" } else { "unavailable" }, "intel-npu-driver-installed", installed_compiler_reason),
            "firmware": availability_json("unavailable", "windows-pnp", firmware_reason),
            "identity": availability_json(if has_identity { "measured" } else { "unavailable" }, "windows-pnp", if has_identity { None } else { Some("Windows PnP did not report a persistent NPU device instance id") }),
            "sample": availability_json("measured", "host-clock", None),
        },
    })
}

/// Static NPU compiler identity plus the real loaded OpenVINO modules of the
/// active NPU process. Installed and loaded compilers are separate states: the
/// DriverStore package never back-fills the loaded state. Per-model compilation
/// metadata is owned by the OpenVINO compiled model and is reported separately
/// as unavailable by `npu_json`.
fn npu_runtime_info(pdh: &PdhSnapshot, npu: &NpuInfo) -> NpuRuntimeInfo {
    static CACHE: Mutex<Option<(Instant, u32, NpuRuntimeInfo)>> = Mutex::new(None);

    let mut info = NpuRuntimeInfo {
        runtime_version: npu.runtime_version.clone(),
        runtime_plugin_version: npu.runtime_plugin_version.clone(),
        runtime_source: npu.runtime_source.clone(),
        installed_compiler_version: npu.compiler_version.clone(),
        installed_compiler_loader_version: npu.compiler_loader_version.clone(),
        installed_compiler_source: npu.compiler_source.clone(),
        loaded_compiler_version: None,
        loaded_compiler_loader_version: None,
        loaded_compiler_source: None,
        process_error: None,
    };

    let pid = pdh
        .neural_pids
        .iter()
        .find(|(pid, value)| *pid != 4 && *value > 0.0)
        .map(|(pid, _)| *pid)
        .or_else(|| {
            pdh.neural_pids
                .iter()
                .find(|(pid, _)| *pid != 4)
                .map(|(pid, _)| *pid)
        });
    let Some(pid) = pid else {
        return info;
    };

    if let Ok(cache) = CACHE.lock() {
        if let Some((at, cached_pid, cached)) = cache.as_ref() {
            if *cached_pid == pid && at.elapsed() < Duration::from_secs(10) {
                return cached.clone();
            }
        }
    }

    let modules = windows_telemetry::process_modules(pid);
    if modules.is_empty() {
        info.process_error = Some(format!(
            "OpenVINO runtime identity could not be read from PID {pid} (module inspection unavailable)"
        ));
    } else {
        let find = |needle: &str| {
            modules
                .iter()
                .find(|module| module.name.eq_ignore_ascii_case(needle))
        };
        let mut found_runtime = false;
        if let Some(module) = find("openvino.dll") {
            info.runtime_version = windows_telemetry::file_version(&module.path);
            info.runtime_source = Some(format!("PID {pid} loaded {}", module.path.display()));
            found_runtime = true;
        }
        if let Some(module) = find("openvino_intel_npu_plugin.dll") {
            info.runtime_plugin_version = windows_telemetry::file_version(&module.path);
            if info.runtime_source.is_none() {
                info.runtime_source = Some(format!("PID {pid} loaded {}", module.path.display()));
            }
            found_runtime = true;
        }
        if let Some(module) = find("openvino_intel_npu_compiler_loader.dll") {
            info.loaded_compiler_loader_version = windows_telemetry::file_version(&module.path);
        }
        if let Some(module) = find("openvino_intel_npu_compiler.dll") {
            if let Some(version) = windows_telemetry::file_version(&module.path) {
                info.loaded_compiler_version = Some(version);
                info.loaded_compiler_source =
                    Some(format!("PID {pid} loaded {}", module.path.display()));
            }
        }
        if !found_runtime {
            info.process_error = Some(format!(
                "PID {pid} owned neural engine samples but did not load an OpenVINO runtime at the sample time"
            ));
        }
    }

    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some((Instant::now(), pid, info.clone()));
    }
    info
}

/// Exact PCI identity exposed by both DXGI and a PNP display device. A matching
/// tuple still does not identify one card when identical cards exist; it is a
/// candidate key, never an assignment key by enumeration order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct PciIdentity {
    vendor: u32,
    device: u32,
    subsys: u32,
    revision: u32,
}

impl PciIdentity {
    fn label(self) -> String {
        format!(
            "{:04X}:{:04X}:{:08X}:{:02X}",
            self.vendor, self.device, self.subsys, self.revision
        )
    }
}

fn adapter_pci_identity(adapter: &WindowsAdapter) -> PciIdentity {
    PciIdentity {
        vendor: adapter.vendor_id,
        device: adapter.device_id,
        subsys: adapter.subsys_id,
        revision: adapter.revision,
    }
}

fn hex_field(text: &str, marker: &str, len: usize) -> Option<u32> {
    let tail = text.split(marker).nth(1)?;
    u32::from_str_radix(tail.get(..len)?, 16).ok()
}

/// Parse `PCI\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06`. ROOT/virtual display
/// devices intentionally return None.
fn pnp_pci_identity(pnp: &str) -> Option<PciIdentity> {
    let upper = pnp.to_ascii_uppercase();
    Some(PciIdentity {
        vendor: hex_field(&upper, "VEN_", 4)?,
        device: hex_field(&upper, "DEV_", 4)?,
        subsys: hex_field(&upper, "SUBSYS_", 8)?,
        revision: hex_field(&upper, "REV_", 2)?,
    })
}

fn inventory_by_pci_identity<'a>(
    inventory: &'a DeviceInventory,
) -> HashMap<PciIdentity, Vec<&'a AdapterInfo>> {
    let mut map: HashMap<PciIdentity, Vec<&AdapterInfo>> = HashMap::new();
    for adapter in &inventory.adapters {
        if let Some(identity) = adapter.pnp_device_id.as_deref().and_then(pnp_pci_identity) {
            map.entry(identity).or_default().push(adapter);
        }
    }
    map
}

fn dxgi_peer_counts(windows: &WindowsSample) -> HashMap<PciIdentity, usize> {
    let mut counts: HashMap<PciIdentity, usize> = HashMap::new();
    for adapter in &windows.adapters {
        if is_real_windows_adapter(adapter) {
            *counts.entry(adapter_pci_identity(adapter)).or_insert(0) += 1;
        }
    }
    counts
}

#[derive(Debug)]
enum AdapterMapping<'a> {
    Unique(&'a AdapterInfo),
    Ambiguous { reason: String },
    Unmatched { reason: String },
}

impl<'a> AdapterMapping<'a> {
    fn state(&self) -> &'static str {
        match self {
            Self::Unique(_) => "unique",
            Self::Ambiguous { .. } => "ambiguous",
            Self::Unmatched { .. } => "unmatched",
        }
    }

    fn reason(&self) -> Option<&str> {
        match self {
            Self::Unique(_) => None,
            Self::Ambiguous { reason } | Self::Unmatched { reason } => Some(reason.as_str()),
        }
    }

    fn info(&self) -> Option<&'a AdapterInfo> {
        match self {
            Self::Unique(info) => Some(*info),
            Self::Ambiguous { .. } | Self::Unmatched { .. } => None,
        }
    }
}

/// Resolve a DXGI adapter to a PNP device only when the relationship is
/// unambiguous: exactly one PNP candidate for the exact PCI identity and
/// exactly one DXGI adapter with that identity. Multiple identical cards or
/// virtual/indirect clones remain `ambiguous`/`unmatched`; they are never
/// assigned by DXGI enumeration order.
fn resolve_adapter_mapping<'a>(
    adapter: &WindowsAdapter,
    inventory: Option<&'a DeviceInventory>,
    by_identity: &HashMap<PciIdentity, Vec<&'a AdapterInfo>>,
    peers: &HashMap<PciIdentity, usize>,
) -> AdapterMapping<'a> {
    if inventory.is_none() {
        return AdapterMapping::Unmatched {
            reason: "Windows display inventory is still being collected; no persistent identity is assigned"
                .into(),
        };
    }
    let identity = adapter_pci_identity(adapter);
    let candidates = by_identity.get(&identity);
    let candidate_count = candidates.map_or(0, Vec::len);
    let peer_count = peers.get(&identity).copied().unwrap_or(1);
    if candidate_count == 1 && peer_count == 1 {
        if let Some(info) = candidates.and_then(|items| items.first().copied()) {
            return AdapterMapping::Unique(info);
        }
    }
    if candidate_count == 0 {
        return AdapterMapping::Unmatched {
            reason: format!(
                "no Windows PNP display device matched PCI identity {}",
                identity.label()
            ),
        };
    }
    AdapterMapping::Ambiguous {
        reason: format!(
            "{} DXGI adapter(s) and {} PNP device(s) share PCI identity {}; DXGI exposes no stable per-device serial, so no persistent identity is assigned by enumeration order",
            peer_count,
            candidate_count,
            identity.label()
        ),
    }
}

fn availability_json(state: &str, source: &str, reason: Option<&str>) -> Value {
    json!({
        "state": state,
        "source": source,
        "reason": reason,
    })
}

fn detail_from_reasons(reasons: &[(&str, Option<&str>)]) -> Option<String> {
    let parts: Vec<String> = reasons
        .iter()
        .filter_map(|(label, reason)| reason.map(|reason| format!("{label}: {reason}")))
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

fn is_real_windows_adapter(adapter: &WindowsAdapter) -> bool {
    !adapter.software && is_real_adapter(&adapter.name)
}

fn vendor_of_adapter(adapter: &WindowsAdapter) -> &'static str {
    match adapter.vendor_id {
        INTEL_VENDOR_ID => "intel",
        NVIDIA_VENDOR_ID => "nvidia",
        0x1002 => "amd",
        _ => "other",
    }
}

fn gpu_json(gpu: &GpuSample) -> Value {
    json!({
        "name": gpu.name,
        "utilizationPct": gpu.utilization_pct.map(number_value).unwrap_or(Value::Null),
        "memoryUsedBytes": gpu.memory_used_bytes,
        "memoryTotalBytes": gpu.memory_total_bytes,
        "temperatureC": gpu.temperature_c.map(number_value).unwrap_or(Value::Null),
    })
}

/// Integers stay integers in JSON (`5`, not `5.0`), as the contract example
/// shows; genuine fractions survive (`12.5`).
fn number_value(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

/// CPU busy fraction from two cumulative `GetSystemTimes` snapshots.
/// `kernel` already contains `idle`, so total = kernel + user.
fn cpu_utilization(prev: CpuTimes, cur: CpuTimes) -> Option<f64> {
    let idle = cur.idle.checked_sub(prev.idle)?;
    let kernel = cur.kernel.checked_sub(prev.kernel)?;
    let user = cur.user.checked_sub(prev.user)?;
    let total = kernel.saturating_add(user);
    if total == 0 {
        return None;
    }
    let busy = total.saturating_sub(idle);
    let pct = (busy as f64 / total as f64) * 100.0;
    Some((pct.clamp(0.0, 100.0) * 10.0).round() / 10.0)
}

#[cfg(windows)]
fn cpu_times() -> Option<CpuTimes> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::GetSystemTimes;

    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: three valid, writable FILETIME pointers for the call duration.
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).ok()? };
    Some(CpuTimes {
        idle: filetime_ticks(idle),
        kernel: filetime_ticks(kernel),
        user: filetime_ticks(user),
    })
}

#[cfg(not(windows))]
fn cpu_times() -> Option<CpuTimes> {
    None
}

#[cfg(windows)]
fn filetime_ticks(ft: windows::Win32::Foundation::FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

#[cfg(windows)]
fn memory_status() -> Option<(u64, u64)> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    // SAFETY: MEMORYSTATUSEX is a plain POD struct; zero-initializing it and
    // setting `dwLength` is the Win32-documented call contract.
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: `status` is a valid, correctly-sized MEMORYSTATUSEX.
    unsafe { GlobalMemoryStatusEx(&mut status).ok()? };
    (status.ullTotalPhys > 0).then_some((status.ullTotalPhys, status.ullAvailPhys))
}

#[cfg(not(windows))]
fn memory_status() -> Option<(u64, u64)> {
    None
}

/// Run `nvidia-smi` once and return its stdout (non-Windows fallback).
#[cfg(not(windows))]
fn run_nvidia_smi() -> Option<String> {
    use std::process::{Command, Stdio};

    let mut command = Command::new("nvidia-smi");
    command
        .args(NVIDIA_QUERY)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let deadline = Instant::now() + GPU_PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut text = String::new();
                use std::io::Read as _;
                child.stdout.take()?.read_to_string(&mut text).ok()?;
                return Some(text);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The first GPU sample (legacy single-GPU helper).
#[allow(dead_code)]
fn nvidia_smi_sample() -> Option<GpuSample> {
    nvidia_smi_samples().into_iter().next()
}

/// Every real NVIDIA GPU reported on this host. On Windows this queries
/// `nvml.dll` directly in-process (zero `nvidia-smi.exe` / `conhost.exe`
/// child-process spawns on the 2 s sampler cadence).
fn nvidia_smi_samples() -> Vec<GpuSample> {
    #[cfg(windows)]
    {
        windows_telemetry::nvml_samples()
            .into_iter()
            .map(|gpu| GpuSample {
                name: gpu.name,
                utilization_pct: gpu.utilization_pct,
                memory_used_bytes: gpu.memory_used_bytes,
                memory_total_bytes: gpu.memory_total_bytes,
                temperature_c: gpu.temperature_c,
            })
            .collect()
    }
    #[cfg(not(windows))]
    {
        run_nvidia_smi()
            .map(|text| {
                text.lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .filter_map(parse_nvidia_smi_line)
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Parse the first non-empty line (the first GPU) of `nvidia-smi` CSV output.
#[cfg(any(not(windows), test))]
fn parse_nvidia_smi(raw: &str) -> Option<GpuSample> {
    raw.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .and_then(parse_nvidia_smi_line)
}

/// `name, utilization.gpu, memory.used, memory.total, temperature.gpu`
/// (`nounits` => utilization is %, memory is MiB, temperature is °C).
#[cfg(any(not(windows), test))]
fn parse_nvidia_smi_line(line: &str) -> Option<GpuSample> {
    let parts: Vec<&str> = line.split(',').map(str::trim).collect();
    if parts.len() < 5 {
        return None;
    }
    // A GPU name may itself contain a comma; only the four metrics are fixed.
    let split = parts.len() - 4;
    let name = parts[..split].join(", ");
    if name.is_empty() {
        return None;
    }
    let utilization_pct = parse_smi_number(parts[split]);
    let memory_used_bytes = mib_to_bytes(parse_smi_number(parts[split + 1])?);
    let memory_total_bytes = mib_to_bytes(parse_smi_number(parts[split + 2])?);
    if memory_total_bytes == 0 {
        return None;
    }
    let temperature_c = parse_smi_number(parts[split + 3]);
    Some(GpuSample {
        name,
        utilization_pct,
        memory_used_bytes,
        memory_total_bytes,
        temperature_c,
    })
}

/// `[N/A]`, `[Not Supported]`, empty or non-finite driver values are unknown,
/// not zero.
#[cfg(any(not(windows), test))]
fn parse_smi_number(raw: &str) -> Option<f64> {
    let text = raw.trim();
    if text.is_empty() || text.starts_with('[') {
        return None;
    }
    text.parse::<f64>().ok().filter(|value| value.is_finite())
}

#[cfg(any(not(windows), test))]
fn mib_to_bytes(mib: f64) -> u64 {
    (mib.max(0.0) * 1024.0 * 1024.0).round() as u64
}

const INVENTORY_SCRIPT: &str = include_str!("../scripts/host-device-inventory.ps1");

fn probe_inventory() -> Option<DeviceInventory> {
    // The reusable source lives in apps/nai-fabric-host/scripts and is embedded
    // with include_str!. Run it via -File from a per-process temp copy so the
    // 7 KiB multi-line script never depends on Windows command-line quoting.
    let path = std::env::temp_dir().join(format!(
        "nai-lattice-host-inventory-{}.ps1",
        std::process::id()
    ));
    if std::fs::write(&path, INVENTORY_SCRIPT).is_err() {
        return None;
    }
    let result = run_inventory_probe(&path).and_then(|text| parse_inventory(&text));
    let _ = std::fs::remove_file(&path);
    result
}

fn run_inventory_probe(path: &std::path::Path) -> Option<String> {
    for exe in ["powershell.exe", "pwsh.exe"] {
        if let Some(text) = run_inventory_with(exe, path) {
            return Some(text);
        }
    }
    None
}

fn run_inventory_with(exe: &str, path: &std::path::Path) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new(exe);
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().ok()?;
    let deadline = Instant::now() + INVENTORY_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut text = String::new();
                use std::io::Read as _;
                child.stdout.take()?.read_to_string(&mut text).ok()?;
                return Some(text);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn parse_inventory(text: &str) -> Option<DeviceInventory> {
    let value: Value = serde_json::from_str(text.trim()).ok()?;
    let mut out = DeviceInventory::default();
    let compiler = text_field(&value, "npuCompiler");
    let compiler_loader = text_field(&value, "npuCompilerLoader");
    let firmware = array_or_one(value.get("npuFirmware"))
        .into_iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();

    for item in array_or_one(value.get("adapters")) {
        let name = item
            .get("Name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let Some(name) = name else { continue };
        if !is_real_adapter(name)
            || out
                .adapters
                .iter()
                .any(|a| a.name.eq_ignore_ascii_case(name))
        {
            continue;
        }
        let vendor = item
            .get("AdapterCompatibility")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| vendor_of(value).to_string())
            .or_else(|| Some(vendor_of(name).to_string()));
        out.adapters.push(AdapterInfo {
            name: name.to_string(),
            vendor,
            driver: text_field(item, "DriverVersion"),
            status: text_field(item, "Status"),
            pnp_device_id: text_field(item, "PNPDeviceID"),
            architecture_family: text_field(item, "ArchitectureFamily"),
            architecture_code: text_field(item, "ArchitectureCode"),
            architecture_source: text_field(item, "ArchitectureSource"),
        });
    }
    for item in array_or_one(value.get("npu")) {
        let name = item
            .get("FriendlyName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let Some(name) = name else { continue };
        out.npu.push(NpuInfo {
            name: name.to_string(),
            status: text_field(item, "Status"),
            driver: text_field(item, "DriverVersion"),
            instance_id: text_field(item, "InstanceId"),
            compiler_version: compiler.clone(),
            compiler_loader_version: compiler_loader.clone(),
            compiler_source: compiler
                .as_ref()
                .map(|_| "Intel NPU driver package (openvino_intel_npu_compiler.dll)".to_string()),
            firmware_images: firmware.clone(),
            runtime_version: None,
            runtime_plugin_version: None,
            runtime_source: None,
        });
    }
    Some(out)
}

fn text_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn array_or_one(value: Option<&Value>) -> Vec<&Value> {
    match value {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(item) => vec![item],
        None => Vec::new(),
    }
}

fn is_real_adapter(name: &str) -> bool {
    let lower = name.to_lowercase();
    !lower.is_empty()
        && !lower.contains("virtual")
        && !lower.contains("meta")
        && !lower.contains("remote")
        && !lower.contains("basic display")
        && !lower.contains("basic render")
}

fn vendor_of(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if lower.contains("nvidia") {
        "nvidia"
    } else if lower.contains("intel") {
        "intel"
    } else if lower.contains("amd") || lower.contains("radeon") {
        "amd"
    } else {
        "other"
    }
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const RTX_LINE: &str = "NVIDIA GeForce RTX 4090, 5, 2807, 23028, 54";

    fn intel_adapter() -> WindowsAdapter {
        WindowsAdapter {
            name: "Intel(R) Graphics".into(),
            vendor_id: INTEL_VENDOR_ID,
            device_id: 0x7d67,
            subsys_id: 0x88EF1043,
            revision: 0x06,
            dedicated_video_memory: 128 * 1024 * 1024,
            dedicated_system_memory: 0,
            shared_system_memory: 16 * 1024 * 1024 * 1024,
            luid: "luid_0x00000000_0x0001f0eb".into(),
            budgets: AdapterBudgets {
                local: Some(MemoryBudget {
                    budget: 108_521_603_072,
                    usage: 0,
                    available_for_reservation: 0,
                    current_reservation: 0,
                }),
                non_local: Some(MemoryBudget {
                    budget: 0,
                    usage: 0,
                    available_for_reservation: 0,
                    current_reservation: 0,
                }),
            },
            software: false,
        }
    }

    fn npu_info() -> NpuInfo {
        NpuInfo {
            name: "Intel(R) AI Boost".into(),
            status: Some("OK".into()),
            driver: Some("32.0.100.5540".into()),
            instance_id: Some("PCI\\VEN_8086&DEV_AD1D".into()),
            compiler_version: Some("2026.4.0.1".into()),
            compiler_loader_version: Some("2026.4.0.1".into()),
            compiler_source: Some(
                "Intel NPU driver package (openvino_intel_npu_compiler.dll)".into(),
            ),
            firmware_images: vec!["npu27_firmware.bin".into()],
            runtime_version: None,
            runtime_plugin_version: None,
            runtime_source: None,
        }
    }

    #[test]
    fn nvidia_smi_line_maps_to_contract_fields() {
        let gpu = parse_nvidia_smi_line(RTX_LINE).expect("real 4090 line");
        assert_eq!(gpu.name, "NVIDIA GeForce RTX 4090");
        assert_eq!(gpu.utilization_pct, Some(5.0));
        assert_eq!(gpu.memory_used_bytes, 2807 * 1024 * 1024);
        assert_eq!(gpu.memory_total_bytes, 23028 * 1024 * 1024);
        assert_eq!(gpu.temperature_c, Some(54.0));

        let two = format!("{RTX_LINE}\nNVIDIA GeForce RTX 3060, 1, 100, 12288, 40\n");
        let first = parse_nvidia_smi(&two).expect("first GPU");
        assert_eq!(first.name, "NVIDIA GeForce RTX 4090");
    }

    #[test]
    fn nvidia_smi_unknown_metrics_stay_null_never_zero() {
        let gpu = parse_nvidia_smi_line("NVIDIA L40S, [N/A], 1024, 46068, [Not Supported]")
            .expect("name and memory are real");
        assert_eq!(gpu.utilization_pct, None);
        assert_eq!(gpu.temperature_c, None);
        assert_eq!(gpu.memory_used_bytes, 1024 * 1024 * 1024);
        assert_eq!(gpu.memory_total_bytes, 46068 * 1024 * 1024);
    }

    #[test]
    fn nvidia_smi_malformed_or_absent_yields_none() {
        assert!(parse_nvidia_smi("").is_none());
        assert!(parse_nvidia_smi("   \n\n").is_none());
        assert!(parse_nvidia_smi("only, four, fields, here").is_none());
        assert!(parse_nvidia_smi("NVIDIA X, 5, nope, 1024, 50").is_none());
        assert!(parse_nvidia_smi("NVIDIA X, 5, 10, 0, 50").is_none());
    }

    #[test]
    fn cpu_utilization_uses_kernel_plus_user_and_idle_delta() {
        let prev = CpuTimes {
            idle: 1_000,
            kernel: 2_000,
            user: 1_000,
        };
        let cur = CpuTimes {
            idle: 1_500,
            kernel: 2_600,
            user: 1_400,
        };
        assert_eq!(cpu_utilization(prev, cur), Some(50.0));

        let idle = CpuTimes {
            idle: 2_000,
            kernel: 3_000,
            user: 1_000,
        };
        assert_eq!(cpu_utilization(prev, idle), Some(0.0));

        let busy = CpuTimes {
            idle: 1_000,
            kernel: 2_500,
            user: 1_500,
        };
        assert_eq!(cpu_utilization(prev, busy), Some(100.0));

        assert_eq!(cpu_utilization(prev, prev), None);
        let backwards = CpuTimes {
            idle: 500,
            kernel: 1_000,
            user: 500,
        };
        assert_eq!(cpu_utilization(prev, backwards), None);
    }

    #[test]
    fn payload_matches_the_frozen_shape_with_a_gpu() {
        let gpu = GpuSample {
            name: "NVIDIA GeForce RTX 4090".into(),
            utilization_pct: Some(5.0),
            memory_used_bytes: 2_807_037_952,
            memory_total_bytes: 24_142_446_592,
            temperature_c: Some(54.0),
        };
        let out = payload(
            1_764_000_000_000,
            Some(12.5),
            Some((68_559_708_160, 41_234_567_890)),
            Some(&gpu),
        );
        assert_eq!(out["schema"], 1);
        assert_eq!(out["generatedAt"], 1_764_000_000_000i64);
        assert_eq!(out["source"], "nvidia-smi");
        assert_eq!(out["cpu"]["utilizationPct"], 12.5);
        assert_eq!(out["memory"]["totalBytes"], 68_559_708_160u64);
        assert_eq!(out["memory"]["availableBytes"], 41_234_567_890u64);
        assert_eq!(out["gpu"]["name"], "NVIDIA GeForce RTX 4090");
        assert_eq!(
            out["gpu"]["utilizationPct"], 5,
            "whole percent stays an int"
        );
        assert_eq!(out["gpu"]["memoryUsedBytes"], 2_807_037_952u64);
        assert_eq!(out["gpu"]["memoryTotalBytes"], 24_142_446_592u64);
        assert_eq!(out["gpu"]["temperatureC"], 54);
    }

    #[test]
    fn payload_without_gpu_or_baseline_is_null_not_fabricated() {
        let out = payload(1_764_000_000_000, None, None, None);
        assert_eq!(out["schema"], 1);
        assert_eq!(out["source"], "none");
        assert_eq!(out["cpu"]["utilizationPct"], Value::Null);
        assert_eq!(out["memory"], Value::Null);
        assert_eq!(out["gpu"], Value::Null);
        assert_eq!(
            out.as_object().map(|o| o.len()),
            Some(9),
            "§8 keys plus the additive gpus/npu/lusi inventory"
        );
        for key in [
            "schema",
            "generatedAt",
            "source",
            "cpu",
            "memory",
            "gpu",
            "gpus",
            "npu",
            "lusi",
        ] {
            assert!(out.get(key).is_some(), "payload exposes {key}");
        }
    }

    #[test]
    fn payload_with_a_gpu_but_no_cpu_or_memory_is_honest() {
        let gpu = GpuSample {
            name: "NVIDIA L40S".into(),
            utilization_pct: None,
            memory_used_bytes: 1_073_741_824,
            memory_total_bytes: 48_318_382_080,
            temperature_c: None,
        };
        let out = payload(7, None, None, Some(&gpu));
        assert_eq!(out["source"], "nvidia-smi");
        assert_eq!(out["cpu"]["utilizationPct"], Value::Null);
        assert_eq!(out["memory"], Value::Null);
        assert_eq!(out["gpu"]["utilizationPct"], Value::Null);
        assert_eq!(out["gpu"]["temperatureC"], Value::Null);
    }

    #[test]
    fn nvidia_smi_samples_reads_every_gpu_line() {
        let raw = format!("{RTX_LINE}\nNVIDIA L40S, 1, 1024, 46068, 40\n");
        let samples: Vec<GpuSample> = raw
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .filter_map(parse_nvidia_smi_line)
            .collect();
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[1].name, "NVIDIA L40S");
    }

    #[test]
    fn payload_lists_every_adapter_and_the_npu() {
        let gpu = GpuSample {
            name: "NVIDIA GeForce RTX 4090".into(),
            utilization_pct: Some(0.0),
            memory_used_bytes: 1,
            memory_total_bytes: 2,
            temperature_c: Some(58.5),
        };
        let inventory = DeviceInventory {
            adapters: vec![
                AdapterInfo {
                    name: "Intel(R) Graphics".into(),
                    vendor: Some("intel".into()),
                    driver: Some("32.0".into()),
                    status: Some("OK".into()),
                    pnp_device_id: Some(
                        "PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10".into(),
                    ),
                    architecture_family: Some("Arrow Lake-S".into()),
                    architecture_code: Some("ARLS".into()),
                    architecture_source: Some(
                        "Intel display driver INF (oem6.inf) section ARLS_IG".into(),
                    ),
                },
                AdapterInfo {
                    name: "Meta Virtual Monitor".into(),
                    vendor: Some("other".into()),
                    driver: None,
                    status: None,
                    pnp_device_id: None,
                    architecture_family: None,
                    architecture_code: None,
                    architecture_source: None,
                },
                AdapterInfo {
                    name: "NVIDIA GeForce RTX 4090".into(),
                    vendor: Some("nvidia".into()),
                    driver: None,
                    status: None,
                    pnp_device_id: Some(
                        "PCI\\VEN_10DE&DEV_2684&SUBSYS_F29710B0&REV_A1\\4&29C98C66&0&0030".into(),
                    ),
                    architecture_family: None,
                    architecture_code: None,
                    architecture_source: None,
                },
            ],
            npu: vec![npu_info()],
        };
        let mut pdh = PdhSnapshot {
            query_ok: true,
            ..Default::default()
        };
        pdh.gpu_utilization
            .insert("luid_0x00000000_0x0001f0eb".into(), 37.5);
        pdh.memory.insert(
            "luid_0x00000000_0x0001f0eb".into(),
            AdapterMemory {
                dedicated_used: Some(0),
                shared_used: Some(4_884_463_616),
            },
        );
        let windows = WindowsSample {
            adapters: vec![
                intel_adapter(),
                WindowsAdapter {
                    name: "Meta Virtual Monitor".into(),
                    vendor_id: 0x1234,
                    device_id: 0,
                    subsys_id: 0,
                    revision: 0,
                    dedicated_video_memory: 0,
                    dedicated_system_memory: 0,
                    shared_system_memory: 0,
                    luid: "luid_0x00000000_0x00000001".into(),
                    budgets: AdapterBudgets::default(),
                    software: false,
                },
                WindowsAdapter {
                    name: "NVIDIA GeForce RTX 4090".into(),
                    vendor_id: NVIDIA_VENDOR_ID,
                    device_id: 0x2684,
                    subsys_id: 0xF29710B0,
                    revision: 0xA1,
                    dedicated_video_memory: 24 * 1024 * 1024 * 1024,
                    dedicated_system_memory: 0,
                    shared_system_memory: 0,
                    luid: "luid_0x00000000_0x0001a89a".into(),
                    budgets: AdapterBudgets::default(),
                    software: false,
                },
            ],
            pdh,
            temperature: Some(TemperatureReading::Unavailable {
                reason: "Level Zero Sysman exposed 0 temperature sensors for this Intel GPU".into(),
            }),
        };
        let out = payload_full(1, Some(10.0), None, &[gpu], &windows, Some(&inventory));
        assert_eq!(out["source"], "nvidia-smi+windows");
        let devices = out["gpus"].as_array().expect("gpus array");
        assert_eq!(
            devices.len(),
            2,
            "nvidia + intel; virtual and duplicate nvidia skipped"
        );
        let intel = devices
            .iter()
            .find(|device| device["vendor"] == "intel")
            .expect("intel device");
        assert_eq!(intel["name"], "Intel(R) Graphics");
        assert_eq!(intel["utilizationPct"], 37.5);
        assert_eq!(intel["memoryKind"], "shared");
        assert_eq!(intel["memoryUsedBytes"], 4_884_463_616u64);
        assert_eq!(intel["temperatureC"], Value::Null);
        assert_eq!(intel["availability"]["temperature"]["state"], "unavailable");
        assert!(intel["availability"]["temperature"]["reason"]
            .as_str()
            .unwrap()
            .contains("0 temperature sensors"));
        assert_eq!(intel["driverVersion"], "32.0");
        assert_eq!(intel["identityMapping"], "unique");
        assert_eq!(intel["architectureFamily"], "Arrow Lake-S");
        assert_eq!(intel["architectureCode"], "ARLS");
        assert_eq!(
            intel["persistentId"],
            "PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10"
        );
        assert_eq!(intel["memoryCapacityBytes"], 16 * 1024 * 1024 * 1024u64);
        assert_eq!(intel["memoryBudgetBytes"], 108_521_603_072u64);
        assert_eq!(intel["memoryBudgetSegment"], "local-unified");
        assert_eq!(out["npu"]["name"], "Intel(R) AI Boost");
        assert_eq!(out["npu"]["status"], "OK");
        assert_eq!(out["npu"]["installedCompilerVersion"], "2026.4.0.1");
        assert_eq!(
            out["npu"]["modelCompilerProvenanceOwner"],
            "lusi-execution-telemetry"
        );
        assert_eq!(out["npu"]["memoryBudgetScope"], Value::Null);
        assert_eq!(out["npu"]["compilerVersion"], "2026.4.0.1");
        assert_eq!(out["npu"]["loadedCompilerVersion"], Value::Null);
        assert_eq!(out["npu"]["modelCompilerVersion"], Value::Null);
        assert_eq!(out["npu"]["driverVersion"], "32.0.100.5540");
        assert_eq!(
            out["npu"]["availability"]["compilerInstalled"]["state"],
            "measured"
        );
        assert_eq!(
            out["npu"]["availability"]["compilerLoaded"]["state"],
            "unavailable"
        );
        assert_eq!(
            out["npu"]["availability"]["compilerModel"]["state"],
            "unavailable"
        );
        assert_eq!(
            out["npu"]["availability"]["firmware"]["state"],
            "unavailable"
        );
    }

    #[test]
    fn identical_gpu_identity_remains_ambiguous_not_ordered() {
        let pnp_one = "PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10";
        let pnp_two = "PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&11";
        let inventory = DeviceInventory {
            adapters: vec![
                AdapterInfo {
                    name: "Intel(R) Graphics".into(),
                    vendor: Some("intel".into()),
                    driver: Some("32.0".into()),
                    status: Some("OK".into()),
                    pnp_device_id: Some(pnp_one.into()),
                    architecture_family: Some("Arrow Lake-S".into()),
                    architecture_code: Some("ARLS".into()),
                    architecture_source: Some(
                        "Intel display driver INF (oem6.inf) section ARLS_IG".into(),
                    ),
                },
                AdapterInfo {
                    name: "Intel(R) Graphics".into(),
                    vendor: Some("intel".into()),
                    driver: Some("32.0".into()),
                    status: Some("OK".into()),
                    pnp_device_id: Some(pnp_two.into()),
                    architecture_family: Some("Arrow Lake-S".into()),
                    architecture_code: Some("ARLS".into()),
                    architecture_source: Some(
                        "Intel display driver INF (oem6.inf) section ARLS_IG".into(),
                    ),
                },
            ],
            npu: vec![],
        };
        let mut second = intel_adapter();
        second.luid = "luid_0x00000000_0x0001f0ec".into();
        let windows = WindowsSample {
            adapters: vec![intel_adapter(), second],
            ..Default::default()
        };
        let out = payload_full(1, None, None, &[], &windows, Some(&inventory));
        let devices = out["gpus"].as_array().expect("gpus array");
        assert_eq!(devices.len(), 2);
        for device in devices {
            assert_eq!(device["identityMapping"], "ambiguous");
            assert_eq!(device["persistentId"], Value::Null);
            assert_eq!(device["pnpDeviceId"], Value::Null);
            assert_eq!(device["driverVersion"], Value::Null);
            assert_eq!(device["architectureFamily"], Value::Null);
            assert!(device["identityMappingReason"]
                .as_str()
                .unwrap()
                .contains("share PCI identity"));
            assert_eq!(device["availability"]["identity"]["state"], "unavailable");
            assert_eq!(device["memoryBudgetScope"], "calling-process");
            assert_eq!(
                device["memoryBudgetProcessId"],
                Value::from(std::process::id())
            );
        }
    }

    #[test]
    fn npu_utilization_and_shared_memory_are_first_class() {
        let npu = npu_info();
        let mut pdh = PdhSnapshot {
            query_ok: true,
            ..Default::default()
        };
        pdh.npu_utilization
            .insert("luid_0x00000000_0x0001fddb".into(), 55.1);
        pdh.memory.insert(
            "luid_0x00000000_0x0001fddb".into(),
            AdapterMemory {
                dedicated_used: Some(0),
                shared_used: Some(1_685_561_344),
            },
        );
        // Use a deliberately absent PID so the unit test never depends on a
        // live NPU process/module state on the test machine.
        pdh.neural_pids = vec![(999_999, 55.12)];
        let windows = WindowsSample {
            pdh,
            ..Default::default()
        };
        let out = npu_json(&npu, &windows, 42);
        assert_eq!(out["utilizationPct"], 55.1);
        assert_eq!(out["memoryUsedBytes"], 1_685_561_344u64);
        assert_eq!(out["memoryKind"], "shared");
        assert_eq!(out["memoryTotalBytes"], Value::Null);
        assert_eq!(out["memoryCapacityBytes"], Value::Null);
        assert_eq!(out["memoryBudgetBytes"], Value::Null);
        assert_eq!(out["availability"]["memory"]["state"], "partial");
        assert_eq!(out["availability"]["memoryBudget"]["state"], "unavailable");
        assert_eq!(out["sampledAt"], 42);
        assert_eq!(out["installedCompilerVersion"], "2026.4.0.1");
        assert_eq!(out["compilerVersion"], "2026.4.0.1");
        assert_eq!(out["loadedCompilerVersion"], Value::Null);
        assert_eq!(out["modelCompilerVersion"], Value::Null);
    }

    #[test]
    fn choose_memory_prefers_discrete_vram_and_integrated_shared_memory() {
        let discrete = WindowsAdapter {
            name: "Intel(R) Arc(TM) A770 Graphics".into(),
            vendor_id: INTEL_VENDOR_ID,
            device_id: 0x56a0,
            subsys_id: 0,
            revision: 0,
            dedicated_video_memory: 16 * 1024 * 1024 * 1024,
            dedicated_system_memory: 0,
            shared_system_memory: 16 * 1024 * 1024 * 1024,
            luid: "luid_0x00000000_0x00000002".into(),
            budgets: AdapterBudgets {
                local: Some(MemoryBudget {
                    budget: 22_900_899_840,
                    usage: 8 * 1024 * 1024 * 1024,
                    available_for_reservation: 0,
                    current_reservation: 0,
                }),
                non_local: Some(MemoryBudget {
                    budget: 108_521_603_072,
                    usage: 0,
                    available_for_reservation: 0,
                    current_reservation: 0,
                }),
            },
            software: false,
        };
        let memory = choose_memory(
            &discrete,
            Some(AdapterMemory {
                dedicated_used: Some(8 * 1024 * 1024 * 1024),
                shared_used: Some(64 * 1024 * 1024),
            }),
        );
        assert_eq!(memory.kind, Some("dedicated"));
        assert_eq!(memory.used, Some(8 * 1024 * 1024 * 1024));
        assert_eq!(memory.total, Some(16 * 1024 * 1024 * 1024));
        assert_eq!(memory.budget_segment, Some("local"));
        assert_eq!(
            memory.budget.map(|value| value.budget),
            Some(22_900_899_840)
        );

        let integrated = choose_memory(
            &intel_adapter(),
            Some(AdapterMemory {
                dedicated_used: Some(0),
                shared_used: Some(4_884_463_616),
            }),
        );
        assert_eq!(integrated.kind, Some("shared"));
        assert_eq!(integrated.used, Some(4_884_463_616));
        assert_eq!(integrated.total, Some(16 * 1024 * 1024 * 1024));
        assert_eq!(integrated.budget_segment, Some("local-unified"));
        assert_eq!(
            integrated.budget.map(|value| value.budget),
            Some(108_521_603_072),
            "iGPU local budget is the unified-memory budget, not NON_LOCAL"
        );
    }

    #[test]
    fn parse_inventory_accepts_arrays_single_objects_and_npu_metadata() {
        let single = r#"{"adapters":{"Name":"Intel(R) Graphics","DriverVersion":"1","Status":"OK","AdapterCompatibility":"Intel Corporation","PNPDeviceID":"PCI\\VEN_8086&DEV_7D67&SUBSYS_88EF1043&REV_06\\3&11583659&0&10","ArchitectureFamily":"Arrow Lake-S","ArchitectureCode":"ARLS","ArchitectureSource":"Intel display driver INF (oem6.inf) section ARLS_IG"},"npu":{"FriendlyName":"Intel(R) AI Boost","Status":"OK","DriverVersion":"32.0.100.5540"},"npuCompiler":"2026.4.0.1","npuCompilerLoader":"2026.4.0.1","npuFirmware":["npu27_firmware.bin"]}"#;
        let inv = parse_inventory(single).expect("single objects");
        assert_eq!(inv.adapters.len(), 1);
        assert_eq!(inv.adapters[0].vendor.as_deref(), Some("intel"));
        assert_eq!(
            inv.adapters[0].architecture_family.as_deref(),
            Some("Arrow Lake-S")
        );
        assert_eq!(inv.adapters[0].architecture_code.as_deref(), Some("ARLS"));
        assert_eq!(
            pnp_pci_identity(inv.adapters[0].pnp_device_id.as_deref().unwrap()),
            Some(PciIdentity {
                vendor: 0x8086,
                device: 0x7d67,
                subsys: 0x88EF1043,
                revision: 0x06,
            })
        );
        assert_eq!(inv.npu.len(), 1);
        assert_eq!(inv.npu[0].compiler_version.as_deref(), Some("2026.4.0.1"));
        assert_eq!(inv.npu[0].driver.as_deref(), Some("32.0.100.5540"));
        assert_eq!(inv.npu[0].firmware_images, vec!["npu27_firmware.bin"]);
        let arrays = r#"{"adapters":[{"Name":"Intel(R) Graphics","Status":"OK"},{"Name":"Virtual Desktop Monitor"}],"npu":[]}"#;
        let inv = parse_inventory(arrays).expect("arrays");
        assert_eq!(inv.adapters.len(), 1, "virtual monitor filtered");
        assert!(inv.npu.is_empty());
        assert_eq!(
            pnp_pci_identity("PCI\\VEN_10DE&DEV_2684&SUBSYS_F29710B0&REV_A1\\4&29C98C66&0&0030"),
            Some(PciIdentity {
                vendor: 0x10de,
                device: 0x2684,
                subsys: 0xF29710B0,
                revision: 0xA1,
            })
        );
        assert_eq!(pnp_pci_identity("ROOT\\DISPLAY\\0000"), None);
    }

    #[test]
    fn availability_json_keeps_measured_and_unavailable_distinct() {
        let measured = availability_json("measured", "pdh", None);
        assert_eq!(measured["state"], "measured");
        assert_eq!(measured["reason"], Value::Null);
        let unavailable = availability_json("unavailable", "pnp", Some("not exposed"));
        assert_eq!(unavailable["reason"], "not exposed");
        assert_eq!(
            detail_from_reasons(&[("temperature", Some("no sensor"))]).as_deref(),
            Some("temperature: no sensor")
        );
    }
}
