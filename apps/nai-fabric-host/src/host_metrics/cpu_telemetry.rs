//! CPU topology, ISA capability and Windows PDH observability.
//!
//! Real sources only:
//!  - `GetLogicalProcessorInformationEx` for physical cores, efficiency
//!    classes, processor groups, NUMA nodes and cache relationships;
//!  - CPUID + XGETBV for hardware ISA support and OS-enabled register state;
//!  - the registry for the processor brand string, nominal MHz and microcode;
//!  - PDH `Processor Information` counters for per-core utility, actual
//!    frequency, parking status, performance-limit flags and scheduler load.
//!
//! An unavailable measurement is `null` with an explicit availability reason.
//! CPUID support is not execution evidence; the runtime-selection and
//! execution columns remain `null` until a cooperating inference runtime
//! publishes bounded matrix telemetry.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::{w, PCWSTR};
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
    PdhGetFormattedCounterValue, PdhOpenQueryW, PDH_FMT_COUNTERVALUE, PDH_FMT_COUNTERVALUE_ITEM_W,
    PDH_FMT_DOUBLE, PDH_MORE_DATA,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_BINARY,
    REG_DWORD, REG_SZ, REG_VALUE_TYPE,
};
use windows::Win32::System::SystemInformation::{
    GetLogicalProcessorInformationEx, GROUP_AFFINITY, LOGICAL_PROCESSOR_RELATIONSHIP,
    PROCESSOR_CACHE_TYPE, SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX,
};
use windows::Win32::System::Threading::{GetActiveProcessorCount, GetActiveProcessorGroupCount};

const ALL_PROCESSOR_GROUPS: u16 = 65535;

#[derive(Debug, Clone, Default)]
struct Identity {
    vendor: Option<String>,
    name: Option<String>,
    architecture: Option<String>,
    family: Option<u32>,
    model: Option<u32>,
    stepping: Option<u32>,
    microcode_revision: Option<String>,
    base_frequency_mhz: Option<u32>,
    source: String,
}

#[derive(Debug, Clone)]
struct CoreStatic {
    index: u32,
    group: u16,
    efficiency_class: u8,
    /// CPUID leaf 0x1A core type: 0x40 performance, 0x20 efficiency.
    core_type: Option<u8>,
    logical: Vec<u32>,
}

#[derive(Debug, Clone)]
struct CacheStatic {
    level: u8,
    kind: String,
    size_bytes: u64,
    logical: Vec<u32>,
}

#[derive(Debug, Clone)]
struct ClassStatic {
    id: String,
    label: String,
    efficiency_class: u8,
    physical_cores: u32,
    logical: Vec<u32>,
    core_indices: Vec<usize>,
}

#[derive(Debug, Clone, Default)]
struct Topology {
    physical_cores: Option<u32>,
    logical_processors: Option<u32>,
    processor_groups: Option<u16>,
    numa_nodes: Option<u32>,
    hybrid: bool,
    base_frequency_mhz: Option<u32>,
    cores: Vec<CoreStatic>,
    caches: Vec<CacheStatic>,
    classes: Vec<ClassStatic>,
    source: String,
}

#[derive(Debug, Clone)]
struct IsaEntry {
    id: &'static str,
    label: &'static str,
    hardware: Option<bool>,
    os_enabled: Option<bool>,
}

#[derive(Debug, Clone, Default)]
struct Isa {
    entries: Vec<IsaEntry>,
    source: String,
    notes: Vec<String>,
    avx2: Option<bool>,
    avx_vnni: Option<bool>,
    avx512: Option<bool>,
}

#[derive(Debug, Clone, Default)]
struct StaticCpu {
    identity: Identity,
    topology: Topology,
    isa: Isa,
}

static STATIC_CPU: OnceLock<StaticCpu> = OnceLock::new();

fn static_cpu() -> &'static StaticCpu {
    STATIC_CPU.get_or_init(|| {
        let (identity, base_frequency_mhz) = read_identity();
        let topology = read_topology(base_frequency_mhz);
        let isa = read_isa();
        StaticCpu {
            identity,
            topology,
            isa,
        }
    })
}

fn read_identity() -> (Identity, Option<u32>) {
    let mut identity = Identity {
        architecture: Some(std::env::consts::ARCH.to_string()),
        source: "windows-registry+cpuid".to_string(),
        ..Identity::default()
    };
    let mut base_frequency_mhz = None;

    // SAFETY: the key is a fixed, read-only HKLM subkey. Every output buffer is
    // sized from the first RegQueryValueExW call before being filled.
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, w!("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0"), 0, KEY_READ, &mut key).0 == 0 {
            identity.name = read_reg_string(key, w!("ProcessorNameString"));
            identity.base_frequency_mhz = read_reg_u32(key, w!("~MHz"));
            base_frequency_mhz = identity.base_frequency_mhz;
            identity.microcode_revision = read_reg_binary(key, w!("Update Revision"))
                .and_then(|bytes| format_microcode(&bytes));
            let _ = RegCloseKey(key);
        }
    }

    if identity.name.is_none() {
        identity.name = std::env::var("PROCESSOR_IDENTIFIER").ok();
    }
    if identity.name.is_none() {
        identity.name = cpuid_brand();
    }
    if let Some([_, ebx, ecx, edx]) = cpuid(0, 0) {
        identity.vendor = Some(ascii_vendor(ebx, edx, ecx));
    }
    if let Some([signature, _, _, _]) = cpuid(1, 0) {
        identity.family = Some(family(signature));
        identity.model = Some(model(signature));
        identity.stepping = Some(signature & 0xf);
    }
    identity.base_frequency_mhz = base_frequency_mhz;
    (identity, base_frequency_mhz)
}

fn read_topology(base_frequency_mhz: Option<u32>) -> Topology {
    let mut topology = Topology {
        processor_groups: Some(unsafe { GetActiveProcessorGroupCount() }),
        base_frequency_mhz,
        source: "windows:GetLogicalProcessorInformationEx+pdh".to_string(),
        ..Topology::default()
    };

    let mut cores: Vec<CoreStatic> = Vec::new();
    for_each_relation(0, |record| {
        let processor = unsafe { &record.Anonymous.Processor };
        if processor.GroupCount == 0 {
            return;
        }
        let masks = unsafe {
            std::slice::from_raw_parts(
                processor.GroupMask.as_ptr(),
                processor.GroupCount as usize,
            )
        };
        let logical = masks.iter().flat_map(logical_from_affinity).collect::<Vec<_>>();
        if logical.is_empty() {
            return;
        }
        let core_type = if masks[0].Group == 0 {
            probe_core_type(logical[0])
        } else {
            None
        };
        cores.push(CoreStatic {
            index: cores.len() as u32,
            group: masks[0].Group,
            efficiency_class: processor.EfficiencyClass,
            core_type,
            logical,
        });
    });
    cores.sort_by_key(|core| core.logical.first().copied().unwrap_or(u32::MAX));
    for (index, core) in cores.iter_mut().enumerate() {
        core.index = index as u32;
    }
    topology.physical_cores = (!cores.is_empty()).then_some(cores.len() as u32);
    topology.logical_processors = if cores.is_empty() {
        unsafe { Some(GetActiveProcessorCount(ALL_PROCESSOR_GROUPS)) }
    } else {
        Some(cores.iter().map(|core| core.logical.len() as u32).sum())
    };

    let mut numa_nodes = 0u32;
    for_each_relation(1, |_| {
        numa_nodes += 1;
    });
    topology.numa_nodes = (numa_nodes > 0).then_some(numa_nodes);

    let mut caches: Vec<CacheStatic> = Vec::new();
    for_each_relation(2, |record| {
        let cache = unsafe { &record.Anonymous.Cache };
        if cache.GroupCount == 0 {
            return;
        }
        let masks = unsafe {
            std::slice::from_raw_parts(
                &cache.Anonymous.GroupMask as *const GROUP_AFFINITY,
                cache.GroupCount as usize,
            )
        };
        let logical = masks.iter().flat_map(logical_from_affinity).collect::<Vec<_>>();
        caches.push(CacheStatic {
            level: cache.Level,
            kind: cache_kind(cache.Type).to_string(),
            size_bytes: cache.CacheSize as u64,
            logical,
        });
    });
    caches.sort_by_key(|cache| (cache.level, cache.size_bytes, cache.logical.first().copied()));
    topology.caches = caches;

    let core_types: std::collections::BTreeSet<u8> =
        cores.iter().filter_map(|core| core.core_type).collect();
    topology.hybrid = core_types.len() > 1
        || cores
            .iter()
            .map(|core| core.efficiency_class)
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            > 1;
    topology.classes = build_classes(&cores, topology.hybrid);
    topology.cores = cores;
    topology
}

fn build_classes(cores: &[CoreStatic], hybrid: bool) -> Vec<ClassStatic> {
    let typed = cores.iter().any(|core| core.core_type.is_some());
    let mut grouped: BTreeMap<String, ClassStatic> = BTreeMap::new();
    for (index, core) in cores.iter().enumerate() {
        let (key, id, label) = if !hybrid {
            ("standard".to_string(), "standard".to_string(), "Standard".to_string())
        } else if typed {
            match core.core_type {
                Some(0x40) => ("p".to_string(), "p".to_string(), "Performance".to_string()),
                Some(0x20) => ("e".to_string(), "e".to_string(), "Efficiency".to_string()),
                _ => (
                    format!("class-{}", core.efficiency_class),
                    format!("class-{}", core.efficiency_class),
                    format!("Efficiency class {}", core.efficiency_class),
                ),
            }
        } else {
            (
                format!("class-{}", core.efficiency_class),
                format!("class-{}", core.efficiency_class),
                format!("Efficiency class {}", core.efficiency_class),
            )
        };
        let entry = grouped.entry(key).or_insert_with(|| ClassStatic {
            id,
            label,
            efficiency_class: core.efficiency_class,
            physical_cores: 0,
            logical: Vec::new(),
            core_indices: Vec::new(),
        });
        entry.physical_cores += 1;
        entry.core_indices.push(index);
        entry.logical.extend(core.logical.iter().copied());
    }
    let mut classes: Vec<ClassStatic> = grouped.into_values().collect();
    classes.sort_by_key(|class| match class.id.as_str() {
        "p" => 0,
        "e" => 1,
        "standard" => 2,
        _ => 3,
    });
    classes
}

fn probe_core_type(logical: u32) -> Option<u8> {
    #[cfg(target_arch = "x86_64")]
    {
        if logical >= 64 {
            return None;
        }
        // This is a measurement-only probe on the host's sampling thread. It
        // pins that thread for one CPUID instruction and restores the previous
        // affinity immediately; it never changes an inference process.
        unsafe {
            let thread = windows::Win32::System::Threading::GetCurrentThread();
            let previous = windows::Win32::System::Threading::SetThreadAffinityMask(
                thread,
                1usize << logical,
            );
            if previous == 0 {
                return None;
            }
            let raw = cpuid(0x1a, 0);
            // Intel CPUID leaf 0x1A reports the core type in EAX[31:24]:
            // 0x40 performance, 0x20 efficiency.
            let kind = raw.map(|value| ((value[0] >> 24) & 0xff) as u8);
            let _ = windows::Win32::System::Threading::SetThreadAffinityMask(thread, previous);
            match kind {
                Some(0x20) => Some(0x20),
                Some(0x40) => Some(0x40),
                _ => None,
            }
        }
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        let _ = logical;
        None
    }
}

fn for_each_relation(
    relationship: i32,
    mut f: impl FnMut(&SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX),
) {
    let Some((buffer, length)) = relation_buffer(relationship) else {
        return;
    };
    let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr() as *const u8, length) };
    const RECORD_HEADER: usize = 8; // Relationship (4) + Size (4)
    let mut offset = 0usize;
    while offset + RECORD_HEADER <= bytes.len() {
        // SAFETY: the buffer is API-owned and each record starts at `offset`;
        // `Size` advances by the variable-length API record size, which can be
        // smaller than the Rust union's compile-time size.
        let record = unsafe {
            &*(bytes.as_ptr().add(offset) as *const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX)
        };
        let size = record.Size as usize;
        if size < RECORD_HEADER || offset + size > bytes.len() {
            break;
        }
        f(record);
        offset += size;
    }
}

fn relation_buffer(relationship: i32) -> Option<(Vec<u64>, usize)> {
    let mut length = 0u32;
    // SAFETY: a null buffer asks for the required size; the second call uses an
    // aligned u64 allocation so the API can write the record structures.
    unsafe {
        let first = GetLogicalProcessorInformationEx(
            LOGICAL_PROCESSOR_RELATIONSHIP(relationship),
            None,
            &mut length,
        );
        if length == 0 {
            #[cfg(test)]
            eprintln!("relation {relationship}: first call failed: {first:?}");
            return None;
        }
        let mut buffer = vec![0u64; (length as usize).div_ceil(8)];
        let second = GetLogicalProcessorInformationEx(
            LOGICAL_PROCESSOR_RELATIONSHIP(relationship),
            Some(buffer.as_mut_ptr() as *mut _),
            &mut length,
        );
        if second.is_err() {
            #[cfg(test)]
            eprintln!("relation {relationship}: second call failed: {second:?} len={length}");
            return None;
        }
        Some((buffer, length as usize))
    }
}

fn logical_from_affinity(affinity: &GROUP_AFFINITY) -> Vec<u32> {
    let mut out = Vec::new();
    let mut mask = affinity.Mask;
    while mask != 0 {
        let bit = mask.trailing_zeros();
        out.push(affinity.Group as u32 * 64 + bit);
        mask &= mask - 1;
    }
    out
}

fn cache_kind(kind: PROCESSOR_CACHE_TYPE) -> &'static str {
    match kind.0 {
        0 => "unified",
        1 => "instruction",
        2 => "data",
        3 => "trace",
        _ => "unknown",
    }
}

fn read_isa() -> Isa {
    let Some(leaf1) = cpuid(1, 0) else {
        return Isa {
            source: "cpuid+xgetbv".to_string(),
            notes: vec!["CPUID is unavailable on this architecture".to_string()],
            ..Isa::default()
        };
    };
    let leaf7 = cpuid(7, 0).unwrap_or([0; 4]);
    let leaf7_1 = cpuid(7, 1).unwrap_or([0; 4]);
    let max_leaf = cpuid(0, 0).map(|v| v[0]).unwrap_or(0);
    let has_leaf7 = max_leaf >= 7;
    let edx = leaf1[3];
    let ecx = leaf1[2];
    let ebx7 = if has_leaf7 { leaf7[1] } else { 0 };
    let ecx7 = if has_leaf7 { leaf7[2] } else { 0 };
    let edx7 = if has_leaf7 { leaf7[3] } else { 0 };
    let eax71 = leaf7_1[0];
    let edx71 = leaf7_1[3];
    let osxsave = ecx & (1 << 27) != 0;
    let xcr0 = if osxsave { xgetbv(0).unwrap_or(0) } else { 0 };
    let avx_os = osxsave && xcr0 & 0x6 == 0x6;
    let avx512_os = avx_os && xcr0 & 0xe6 == 0xe6;
    let amx_os = avx_os && xcr0 & (0x3 << 17) == (0x3 << 17);

    let entries = vec![
        isa("sse", "SSE", edx & (1 << 25) != 0, Some(true)),
        isa("sse2", "SSE2", edx & (1 << 26) != 0, Some(true)),
        isa("sse3", "SSE3", ecx & 1 != 0, Some(true)),
        isa("ssse3", "SSSE3", ecx & (1 << 9) != 0, Some(true)),
        isa("sse4_1", "SSE4.1", ecx & (1 << 19) != 0, Some(true)),
        isa("sse4_2", "SSE4.2", ecx & (1 << 20) != 0, Some(true)),
        isa("avx", "AVX", ecx & (1 << 28) != 0, Some(avx_os)),
        isa("avx2", "AVX2", ebx7 & (1 << 5) != 0, Some(avx_os)),
        isa("fma", "FMA", ecx & (1 << 12) != 0, Some(avx_os)),
        isa("f16c", "F16C", ecx & (1 << 29) != 0, Some(avx_os)),
        isa("bmi1", "BMI1", ebx7 & (1 << 3) != 0, Some(true)),
        isa("bmi2", "BMI2", ebx7 & (1 << 8) != 0, Some(true)),
        isa("avx_vnni", "AVX-VNNI", has_leaf7 && eax71 & (1 << 4) != 0, Some(avx_os)),
        isa(
            "avx_vnni_int8",
            "AVX-VNNI-INT8",
            has_leaf7 && edx71 & (1 << 4) != 0,
            Some(avx_os),
        ),
        isa("avx512f", "AVX-512F", ebx7 & (1 << 16) != 0, Some(avx512_os)),
        isa("avx512dq", "AVX-512DQ", ebx7 & (1 << 17) != 0, Some(avx512_os)),
        isa("avx512bw", "AVX-512BW", ebx7 & (1 << 30) != 0, Some(avx512_os)),
        isa("avx512vl", "AVX-512VL", ebx7 & (1 << 31) != 0, Some(avx512_os)),
        isa(
            "avx512_vnni",
            "AVX-512 VNNI",
            has_leaf7 && ecx7 & (1 << 11) != 0,
            Some(avx512_os),
        ),
        isa(
            "amx_tile",
            "AMX-TILE",
            has_leaf7 && edx7 & (1 << 24) != 0,
            Some(amx_os),
        ),
        isa(
            "amx_int8",
            "AMX-INT8",
            has_leaf7 && edx7 & (1 << 25) != 0,
            Some(amx_os),
        ),
        isa(
            "amx_bf16",
            "AMX-BF16",
            has_leaf7 && edx7 & (1 << 22) != 0,
            Some(amx_os),
        ),
    ];
    let avx512 = entries
        .iter()
        .filter(|entry| entry.id.starts_with("avx512"))
        .all(|entry| entry.hardware != Some(false) && entry.os_enabled != Some(false));
    Isa {
        avx2: Some(ebx7 & (1 << 5) != 0 && avx_os),
        avx_vnni: Some(has_leaf7 && eax71 & (1 << 4) != 0 && avx_os),
        avx512: Some(avx512),
        entries,
        source: "cpuid+xgetbv".to_string(),
        notes: vec![
            "Hardware and OS-enabled states are capability evidence, not execution evidence."
                .to_string(),
            "Runtime kernel selection and retired instructions remain unmeasured until a producer publishes matrix telemetry.".to_string(),
        ],
    }
}

fn isa(id: &'static str, label: &'static str, hardware: bool, os_enabled: Option<bool>) -> IsaEntry {
    IsaEntry {
        id,
        label,
        hardware: Some(hardware),
        os_enabled: if hardware { os_enabled } else { Some(false) },
    }
}

#[derive(Debug, Clone, Default)]
struct CpuPdhSample {
    processor_time: HashMap<u32, f64>,
    utility: HashMap<u32, f64>,
    frequency_mhz: HashMap<u32, f64>,
    maximum_pct: HashMap<u32, f64>,
    parking: HashMap<u32, f64>,
    limit_flags: HashMap<u32, f64>,
    context_switches: Option<f64>,
    processor_queue: Option<f64>,
}

struct CpuPdhState {
    query: isize,
    processor_time: isize,
    utility: isize,
    frequency: isize,
    maximum: isize,
    parking: isize,
    limit: isize,
    context_switches: isize,
    processor_queue: isize,
    initialized: bool,
}

impl CpuPdhState {
    fn open() -> Option<Self> {
        // SAFETY: PDH writes handles into locals; every path is a valid wide
        // NUL-terminated string. The utility counter is required; optional
        // counters remain 0 when this Windows build does not publish them.
        unsafe {
            let mut query = 0isize;
            if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
                return None;
            }
            let mut processor_time = 0isize;
            let mut utility = 0isize;
            let mut frequency = 0isize;
            let mut maximum = 0isize;
            let mut parking = 0isize;
            let mut limit = 0isize;
            let mut context_switches = 0isize;
            let mut processor_queue = 0isize;
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\% Processor Time"),
                0,
                &mut processor_time,
            );
            if PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\% Processor Utility"),
                0,
                &mut utility,
            ) != 0
            {
                let _ = PdhCloseQuery(query);
                return None;
            }
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\Actual Frequency"),
                0,
                &mut frequency,
            );
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\% of Maximum Frequency"),
                0,
                &mut maximum,
            );
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\Parking Status"),
                0,
                &mut parking,
            );
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(*)\\Performance Limit Flags"),
                0,
                &mut limit,
            );
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\System\\Context Switches/sec"),
                0,
                &mut context_switches,
            );
            let _ = PdhAddEnglishCounterW(
                query,
                w!("\\System\\Processor Queue Length"),
                0,
                &mut processor_queue,
            );
            Some(Self {
                query,
                processor_time,
                utility,
                frequency,
                maximum,
                parking,
                limit,
                context_switches,
                processor_queue,
                initialized: false,
            })
        }
    }
}

impl Drop for CpuPdhState {
    fn drop(&mut self) {
        // SAFETY: this query is still open and has a single owner.
        unsafe {
            let _ = PdhCloseQuery(self.query);
        }
    }
}

static CPU_PDH: Mutex<Option<CpuPdhState>> = Mutex::new(None);
static CPU_PDH_CACHE: Mutex<Option<(std::time::Instant, CpuPdhSample)>> = Mutex::new(None);

fn sample_cpu_pdh() -> Option<CpuPdhSample> {
    let min_interval = crate::power::adaptive_interval(2_500, 9_500, 14_500);
    if let Ok(cache) = CPU_PDH_CACHE.lock() {
        if let Some((at, ref cached)) = *cache {
            if at.elapsed() < min_interval {
                return Some(cached.clone());
            }
        }
    }
    let mut guard = match CPU_PDH.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_none() {
        *guard = CpuPdhState::open();
    }
    let state = guard.as_mut()?;
    // SAFETY: the query is open and the counters were added during open().
    unsafe {
        if PdhCollectQueryData(state.query) != 0 {
            return None;
        }
        if !state.initialized {
            std::thread::sleep(Duration::from_millis(120));
            if PdhCollectQueryData(state.query) != 0 {
                return None;
            }
            state.initialized = true;
        }
        let mut sample = CpuPdhSample::default();
        sample.processor_time = instance_map(read_counter_array(state.processor_time));
        sample.utility = instance_map(read_counter_array(state.utility));
        sample.frequency_mhz = instance_map(read_counter_array(state.frequency));
        sample.maximum_pct = instance_map(read_counter_array(state.maximum));
        sample.parking = instance_map(read_counter_array(state.parking));
        sample.limit_flags = instance_map(read_counter_array(state.limit));
        sample.context_switches = read_counter_value(state.context_switches);
        sample.processor_queue = read_counter_value(state.processor_queue);
        if let Ok(mut cache) = CPU_PDH_CACHE.lock() {
            *cache = Some((std::time::Instant::now(), sample.clone()));
        }
        Some(sample)
    }
}

fn instance_map(rows: Vec<(String, f64)>) -> HashMap<u32, f64> {
    let mut out = HashMap::new();
    for (name, value) in rows {
        let Some((group, number)) = name.split_once(',') else {
            continue;
        };
        let (Ok(group), Ok(number)) = (group.trim().parse::<u16>(), number.trim().parse::<u32>())
        else {
            continue;
        };
        out.insert(group as u32 * 64 + number, value);
    }
    out
}

/// Read one wildcard PDH counter as `(instance, value)` rows.
unsafe fn read_counter_array(counter: isize) -> Vec<(String, f64)> {
    if counter == 0 {
        return Vec::new();
    }
    let mut size = 0u32;
    let mut count = 0u32;
    let mut status =
        PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, None);
    if status == 0 && count == 0 {
        return Vec::new();
    }
    if status != PDH_MORE_DATA || size == 0 || count == 0 {
        return Vec::new();
    }
    let mut buffer: Vec<u64> = vec![0; (size as usize).div_ceil(8)];
    let items = buffer.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
    status = PdhGetFormattedCounterArrayW(
        counter,
        PDH_FMT_DOUBLE,
        &mut size,
        &mut count,
        Some(items),
    );
    if status != 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count as usize);
    for index in 0..count as usize {
        let item = &*items.add(index);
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

unsafe fn read_counter_value(counter: isize) -> Option<f64> {
    if counter == 0 {
        return None;
    }
    let mut value = PDH_FMT_COUNTERVALUE::default();
    if PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, None, &mut value) != 0 {
        return None;
    }
    if value.CStatus > 1 {
        return None;
    }
    let number = unsafe { value.Anonymous.doubleValue };
    number.is_finite().then_some(number)
}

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

struct PmuProbe {
    state: &'static str,
    reason: String,
}

static PMU_PROBE: OnceLock<PmuProbe> = OnceLock::new();

fn pmu_probe() -> &'static PmuProbe {
    PMU_PROBE.get_or_init(|| {
        // A bounded capability probe, not a profiling session. If Windows PDH
        // exposes an instructions-retired/IPC counter on this machine, it is
        // named; otherwise the PMU section is explicitly unavailable.
        // SAFETY: the query and counters are local; every string is NUL
        // terminated.
        unsafe {
            let mut query = 0isize;
            if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
                return PmuProbe {
                    state: "unavailable",
                    reason: "PDH query could not be opened".to_string(),
                };
            }
            let mut instructions = 0isize;
            let mut ipc = 0isize;
            let instructions_ok = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(_Total)\\Instructions Retired"),
                0,
                &mut instructions,
            ) == 0;
            let ipc_ok = PdhAddEnglishCounterW(
                query,
                w!("\\Processor Information(_Total)\\IPC"),
                0,
                &mut ipc,
            ) == 0;
            let _ = PdhCloseQuery(query);
            if instructions_ok || ipc_ok {
                PmuProbe {
                    state: "partial",
                    reason: "Windows PDH advertises a hardware counter path, but no bounded PMC session is active".to_string(),
                }
            } else {
                PmuProbe {
                    state: "unavailable",
                    reason: "Windows PDH exposes no Instructions Retired/IPC counter; Intel PMU ETW collection is not configured. VBS/Hyper-V were not modified.".to_string(),
                }
            }
        }
    })
}

fn cpuid(leaf: u32, sub: u32) -> Option<[u32; 4]> {
    #[cfg(target_arch = "x86_64")]
    {
        // SAFETY: CPUID is unconditionally available on x86_64.
        let result = core::arch::x86_64::__cpuid_count(leaf, sub);
        Some([result.eax, result.ebx, result.ecx, result.edx])
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        let _ = (leaf, sub);
        None
    }
}

fn xgetbv(index: u32) -> Option<u64> {
    #[cfg(target_arch = "x86_64")]
    {
        // SAFETY: XGETBV is available when CPUID.1:ECX.OSXSAVE is set; the
        // capability check happens in read_isa before the result is trusted.
        let (eax, edx): (u32, u32);
        unsafe {
            core::arch::asm!("xgetbv", in("ecx") index, out("eax") eax, out("edx") edx);
        }
        Some(((edx as u64) << 32) | eax as u64)
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        let _ = index;
        None
    }
}

fn cpuid_brand() -> Option<String> {
    let mut bytes = Vec::with_capacity(48);
    for leaf in [0x8000_0002u32, 0x8000_0003, 0x8000_0004] {
        let value = cpuid(leaf, 0)?;
        for word in value {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
    }
    let end = bytes.iter().position(|&byte| byte == 0).unwrap_or(bytes.len());
    let brand = String::from_utf8_lossy(&bytes[..end]).trim().to_string();
    (!brand.is_empty()).then_some(brand)
}

fn ascii_vendor(ebx: u32, edx: u32, ecx: u32) -> String {
    let mut bytes = Vec::with_capacity(12);
    for word in [ebx, edx, ecx] {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    String::from_utf8_lossy(&bytes).trim().to_string()
}

fn family(eax: u32) -> u32 {
    let base = (eax >> 8) & 0xf;
    if base == 0xf {
        base + ((eax >> 20) & 0xff)
    } else {
        base
    }
}

fn model(eax: u32) -> u32 {
    let base = (eax >> 4) & 0xf;
    if family(eax) == 6 || family(eax) == 0xf {
        base + (((eax >> 16) & 0xf) << 4)
    } else {
        base
    }
}

unsafe fn read_reg_string(key: HKEY, name: PCWSTR) -> Option<String> {
    let mut kind = REG_VALUE_TYPE::default();
    let mut size = 0u32;
    if RegQueryValueExW(key, name, None, Some(&mut kind), None, Some(&mut size)).0 != 0
        || kind != REG_SZ
        || size == 0
    {
        return None;
    }
    let mut buffer = vec![0u8; size as usize];
    if RegQueryValueExW(
        key,
        name,
        None,
        Some(&mut kind),
        Some(buffer.as_mut_ptr()),
        Some(&mut size),
    )
    .0
        != 0
    {
        return None;
    }
    let words = std::slice::from_raw_parts(buffer.as_ptr() as *const u16, size as usize / 2);
    let end = words.iter().position(|&word| word == 0).unwrap_or(words.len());
    let value = String::from_utf16_lossy(&words[..end]).trim().to_string();
    (!value.is_empty()).then_some(value)
}

unsafe fn read_reg_u32(key: HKEY, name: PCWSTR) -> Option<u32> {
    let mut kind = REG_VALUE_TYPE::default();
    let mut size = 0u32;
    if RegQueryValueExW(key, name, None, Some(&mut kind), None, Some(&mut size)).0 != 0
        || kind != REG_DWORD
        || size < 4
    {
        return None;
    }
    let mut buffer = [0u8; 4];
    if RegQueryValueExW(
        key,
        name,
        None,
        Some(&mut kind),
        Some(buffer.as_mut_ptr()),
        Some(&mut size),
    )
    .0
        != 0
    {
        return None;
    }
    Some(u32::from_le_bytes(buffer))
}

unsafe fn read_reg_binary(key: HKEY, name: PCWSTR) -> Option<Vec<u8>> {
    let mut kind = REG_VALUE_TYPE::default();
    let mut size = 0u32;
    if RegQueryValueExW(key, name, None, Some(&mut kind), None, Some(&mut size)).0 != 0
        || kind != REG_BINARY
        || size == 0
    {
        return None;
    }
    let mut buffer = vec![0u8; size as usize];
    if RegQueryValueExW(
        key,
        name,
        None,
        Some(&mut kind),
        Some(buffer.as_mut_ptr()),
        Some(&mut size),
    )
    .0
        != 0
    {
        return None;
    }
    buffer.truncate(size as usize);
    Some(buffer)
}

fn format_microcode(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > 8 {
        return None;
    }
    let mut value = 0u64;
    for (index, byte) in bytes.iter().enumerate().take(8) {
        value |= (*byte as u64) << (index * 8);
    }
    Some(format!("0x{value:x}"))
}

#[derive(Debug, Clone)]
struct CoreSample {
    index: u32,
    group: u16,
    efficiency_class: u8,
    class_id: String,
    class_label: String,
    logical: Vec<u32>,
    utilization_pct: Option<f64>,
    utility_pct: Option<f64>,
    frequency_mhz: Option<f64>,
    maximum_pct: Option<f64>,
    parked: Option<bool>,
    limit_flags: Option<f64>,
}

fn average_for(values: &HashMap<u32, f64>, logical: &[u32]) -> Option<f64> {
    let mut sum = 0.0;
    let mut count = 0usize;
    for logical in logical {
        if let Some(value) = values.get(logical) {
            sum += value;
            count += 1;
        }
    }
    (count > 0).then_some(sum / count as f64)
}

fn max_for(values: &HashMap<u32, f64>, logical: &[u32]) -> Option<f64> {
    logical
        .iter()
        .filter_map(|logical| values.get(logical).copied())
        .reduce(f64::max)
}

fn build_core_samples(
    topology: &Topology,
    dynamic: Option<&CpuPdhSample>,
) -> Vec<CoreSample> {
    let class_by_core: HashMap<usize, &ClassStatic> = topology
        .classes
        .iter()
        .flat_map(|class| class.core_indices.iter().map(move |index| (*index, class)))
        .collect();
    topology
        .cores
        .iter()
        .map(|core| {
            let class = class_by_core.get(&(core.index as usize));
            let utility_pct = dynamic.and_then(|sample| average_for(&sample.utility, &core.logical));
            let utilization_pct = dynamic
                .and_then(|sample| average_for(&sample.processor_time, &core.logical))
                .or_else(|| utility_pct.map(|value| value.clamp(0.0, 100.0)));
            CoreSample {
                index: core.index,
                group: core.group,
                efficiency_class: core.efficiency_class,
                class_id: class.map(|value| value.id.clone()).unwrap_or_else(|| "standard".into()),
                class_label: class
                    .map(|value| value.label.clone())
                    .unwrap_or_else(|| "Standard".into()),
                logical: core.logical.clone(),
                utilization_pct,
                utility_pct,
                frequency_mhz: dynamic
                    .and_then(|sample| average_for(&sample.frequency_mhz, &core.logical)),
                maximum_pct: dynamic
                    .and_then(|sample| max_for(&sample.maximum_pct, &core.logical)),
                parked: dynamic.and_then(|sample| {
                    average_for(&sample.parking, &core.logical).map(|value| value >= 0.5)
                }),
                limit_flags: dynamic
                    .and_then(|sample| max_for(&sample.limit_flags, &core.logical)),
            }
        })
        .collect()
}

fn opportunities(
    samples: &[CoreSample],
    utilization: Option<f64>,
    matrix_items: Vec<Value>,
) -> Value {
    let mut items: Vec<Value> = matrix_items;
    let p_cores: Vec<&CoreSample> = samples.iter().filter(|core| core.class_id == "p").collect();
    let e_cores: Vec<&CoreSample> = samples.iter().filter(|core| core.class_id == "e").collect();
    let parked_p = p_cores
        .iter()
        .filter(|core| core.parked == Some(true))
        .count();
    let e_utility = e_cores
        .iter()
        .filter_map(|core| core.utilization_pct)
        .collect::<Vec<_>>();
    let e_avg = (!e_utility.is_empty())
        .then(|| e_utility.iter().sum::<f64>() / e_utility.len() as f64);
    if parked_p > 0
        && utilization.unwrap_or(0.0) > 15.0
        && e_avg.unwrap_or(0.0) > 15.0
    {
        items.push(json!({
            "id": "scheduling.parked-p-cores",
            "title": "P-core capacity parked while E-cores are active",
            "classification": "suspected",
            "kind": "scheduling",
            "evidence": format!(
                "{parked_p} P-core(s) parked; E-core average utility {:.1}%; system utility {:.1}%",
                e_avg.unwrap_or(0.0),
                utilization.unwrap_or(0.0)
            ),
            "impact": "Could reduce latency-critical inference throughput if workers are confined to E-cores.",
            "source": "pdh:Processor Information + windows topology",
        }));
    }
    let throttled = samples
        .iter()
        .filter(|core| {
            core.utilization_pct.unwrap_or(0.0) > 50.0
                && core.maximum_pct.map(|value| value > 0.0 && value < 80.0).unwrap_or(false)
        })
        .count();
    if throttled > 0 {
        items.push(json!({
            "id": "frequency.capped-under-load",
            "title": "Frequency cap observed on busy cores",
            "classification": "observed",
            "kind": "frequency",
            "evidence": format!("{throttled} busy core(s) below 80% of maximum frequency"),
            "impact": "A power/thermal limit may be constraining inference throughput; compare pinned-core runs.",
            "source": "pdh:Processor Information / % of Maximum Frequency",
        }));
    }
    let p_utility: Vec<f64> = p_cores.iter().filter_map(|core| core.utilization_pct).collect();
    let p_avg = (!p_utility.is_empty()).then(|| p_utility.iter().sum::<f64>() / p_utility.len() as f64);
    if let (Some(p_avg), Some(e_avg)) = (p_avg, e_avg) {
        if e_avg > p_avg + 25.0 && e_avg > 40.0 {
            items.push(json!({
                "id": "scheduling.e-core-over-residency",
                "title": "Execution residency skewed toward E-cores",
                "classification": "suspected",
                "kind": "scheduling",
                "evidence": format!("P-core average {p_avg:.1}% vs E-core average {e_avg:.1}% utility"),
                "impact": "Verify worker affinity and CPU Sets; P-core capacity is under-used in this sample.",
                "source": "pdh:Processor Information + windows topology",
            }));
        }
    }
    json!({
        "state": if items.is_empty() && samples.is_empty() { "unavailable" } else { "measured" },
        "items": items,
        "reason": if items.is_empty() {
            if samples.is_empty() {
                Value::String("Per-core counters are unavailable on this host".into())
            } else {
                Value::String("No evidence-backed opportunity in this sampling window".into())
            }
        } else {
            Value::Null
        },
        "source": "pdh:Processor Information + windows topology + nai.matrix.telemetry.v1",
        "sampledAt": crate::now_unix_ms(),
    })
}

/// Build the complete `cpu` object for `GET /lattice/api/host-metrics`.
pub(crate) fn cpu_metrics(utilization_pct: Option<f64>) -> Value {
    let started = Instant::now();
    let static_cpu = static_cpu();
    let dynamic = sample_cpu_pdh();
    let sample_duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    let samples = build_core_samples(&static_cpu.topology, dynamic.as_ref());
    let pmu = pmu_probe();
    let counters_ok = dynamic.is_some();
    let matrix_report = super::matrix_telemetry::report();
    let matrix_state = matrix_report
        .json
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("unavailable")
        .to_string();
    let matrix_reason = matrix_report
        .json
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let matrix_source = matrix_report
        .json
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("producer-file")
        .to_string();

    let class_json: Vec<Value> = static_cpu
        .topology
        .classes
        .iter()
        .map(|class| {
            let members: Vec<&CoreSample> = samples
                .iter()
                .filter(|core| core.class_id == class.id)
                .collect();
            let utility = members
                .iter()
                .filter_map(|core| core.utilization_pct)
                .collect::<Vec<_>>();
            let frequency = members
                .iter()
                .filter_map(|core| core.frequency_mhz)
                .collect::<Vec<_>>();
            json!({
                "id": class.id,
                "label": class.label,
                "efficiencyClass": class.efficiency_class,
                "physicalCores": class.physical_cores,
                "logicalProcessors": class.logical,
                "coreIndices": class.core_indices,
                "utilizationPct": (!utility.is_empty()).then(|| utility.iter().sum::<f64>() / utility.len() as f64),
                "utilityPct": (!members.is_empty()).then(|| {
                    let values: Vec<f64> = members.iter().filter_map(|core| core.utility_pct).collect();
                    (!values.is_empty()).then(|| values.iter().sum::<f64>() / values.len() as f64)
                }).flatten(),
                "frequencyMhz": (!frequency.is_empty()).then(|| frequency.iter().sum::<f64>() / frequency.len() as f64),
            })
        })
        .collect();

    let core_json: Vec<Value> = samples
        .iter()
        .map(|core| {
            json!({
                "index": core.index,
                "group": core.group,
                "efficiencyClass": core.efficiency_class,
                "class": core.class_id,
                "classLabel": core.class_label,
                "logicalProcessor": core.logical.first().copied(),
                "logicalProcessors": core.logical,
                "utilizationPct": core.utilization_pct,
                "utilityPct": core.utility_pct,
                "frequencyMhz": core.frequency_mhz,
                "maxFrequencyPct": core.maximum_pct,
                "parked": core.parked,
                "performanceLimitFlags": core.limit_flags,
            })
        })
        .collect();

    let cache_json: Vec<Value> = static_cpu
        .topology
        .caches
        .iter()
        .map(|cache| {
            json!({
                "level": cache.level,
                "type": cache.kind,
                "sizeBytes": cache.size_bytes,
                "logicalProcessors": cache.logical,
            })
        })
        .collect();

    let isa_json: Vec<Value> = static_cpu
        .isa
        .entries
        .iter()
        .map(|entry| {
            json!({
                "id": entry.id,
                "label": entry.label,
                "hardware": entry.hardware,
                "osEnabled": entry.os_enabled,
                "runtimeSelected": Value::Null,
                "runtimeExecuted": Value::Null,
            })
        })
        .collect();

    let measurements = json!({
        "processorTime": {
            "state": if counters_ok { "measured" } else { "unavailable" },
            "source": "pdh:Processor Information(*)\\% Processor Time",
            "reason": if counters_ok { Value::Null } else { Value::String("PDH per-core processor-time counter is unavailable".into()) },
        },
        "processorUtility": {
            "state": if counters_ok { "measured" } else { "unavailable" },
            "source": "pdh:Processor Information(*)\\% Processor Utility",
            "reason": if counters_ok { Value::Null } else { Value::String("PDH per-core utility counter is unavailable".into()) },
        },
        "frequency": {
            "state": if counters_ok && !dynamic.as_ref().map(|sample| sample.frequency_mhz.is_empty()).unwrap_or(true) { "measured" } else { "unavailable" },
            "source": "pdh:Processor Information(*)\\Actual Frequency",
            "reason": if counters_ok && !dynamic.as_ref().map(|sample| sample.frequency_mhz.is_empty()).unwrap_or(true) { Value::Null } else { Value::String("Windows did not expose Actual Frequency for this processor".into()) },
        },
        "parkingStatus": {
            "state": if counters_ok && !dynamic.as_ref().map(|sample| sample.parking.is_empty()).unwrap_or(true) { "measured" } else { "unavailable" },
            "source": "pdh:Processor Information(*)\\Parking Status",
            "reason": Value::Null,
        },
        "performanceLimitFlags": {
            "state": if counters_ok && !dynamic.as_ref().map(|sample| sample.limit_flags.is_empty()).unwrap_or(true) { "measured" } else { "unavailable" },
            "source": "pdh:Processor Information(*)\\Performance Limit Flags",
            "reason": Value::Null,
        },
        "contextSwitches": {
            "state": if dynamic.as_ref().and_then(|sample| sample.context_switches).is_some() { "measured" } else { "unavailable" },
            "source": "pdh:System\\Context Switches/sec",
            "reason": if dynamic.as_ref().and_then(|sample| sample.context_switches).is_some() { Value::Null } else { Value::String("PDH system context-switch counter is unavailable".into()) },
        },
        "processorQueue": {
            "state": if dynamic.as_ref().and_then(|sample| sample.processor_queue).is_some() { "measured" } else { "unavailable" },
            "source": "pdh:System\\Processor Queue Length",
            "reason": if dynamic.as_ref().and_then(|sample| sample.processor_queue).is_some() { Value::Null } else { Value::String("PDH processor-queue counter is unavailable".into()) },
        },
    });

    let identity_ok = static_cpu.identity.name.is_some() || static_cpu.identity.vendor.is_some();
    let topology_ok = static_cpu.topology.physical_cores.is_some();
    let isa_ok = !static_cpu.isa.entries.is_empty();
    let mut availability = serde_json::Map::new();
    availability.insert(
        "identity".into(),
        json!({"state": if identity_ok { "measured" } else { "unavailable" }, "source": static_cpu.identity.source, "reason": if identity_ok { Value::Null } else { Value::String("Windows registry/CPUID identity is unavailable".into()) }}),
    );
    availability.insert(
        "topology".into(),
        json!({"state": if topology_ok { "measured" } else { "unavailable" }, "source": static_cpu.topology.source, "reason": if topology_ok { Value::Null } else { Value::String("GetLogicalProcessorInformationEx returned no core records".into()) }}),
    );
    availability.insert(
        "perCoreUtilization".into(),
        json!({"state": if counters_ok { "partial" } else { "unavailable" }, "source": "pdh:Processor Information", "reason": if counters_ok { Value::Null } else { Value::String("Per-core PDH utility is unavailable".into()) }}),
    );
    availability.insert(
        "isa".into(),
        json!({"state": if isa_ok { "measured" } else { "unavailable" }, "source": static_cpu.isa.source, "reason": if isa_ok { Value::Null } else { Value::String("CPUID is unavailable".into()) }}),
    );
    availability.insert(
        "pmu".into(),
        json!({"state": pmu.state, "source": "windows-pdh-pmc-probe", "reason": pmu.reason}),
    );
    availability.insert(
        "matrixTelemetry".into(),
        json!({"state": matrix_state, "source": matrix_source, "reason": matrix_reason}),
    );
    availability.insert(
        "processResidency".into(),
        json!({"state": "unavailable", "source": "etw-scheduler", "reason": "Per-thread P/E residency requires an opt-in ETW scheduler session; profiling is disabled"}),
    );

    json!({
        "utilizationPct": utilization_pct,
        "identity": {
            "vendor": static_cpu.identity.vendor,
            "name": static_cpu.identity.name,
            "architecture": static_cpu.identity.architecture,
            "family": static_cpu.identity.family,
            "model": static_cpu.identity.model,
            "stepping": static_cpu.identity.stepping,
            "microcodeRevision": static_cpu.identity.microcode_revision,
            "baseFrequencyMhz": static_cpu.identity.base_frequency_mhz,
            "source": static_cpu.identity.source,
        },
        "topology": {
            "physicalCores": static_cpu.topology.physical_cores,
            "logicalProcessors": static_cpu.topology.logical_processors,
            "processorGroups": static_cpu.topology.processor_groups,
            "numaNodes": static_cpu.topology.numa_nodes,
            "hybrid": static_cpu.topology.hybrid,
            "baseFrequencyMhz": static_cpu.topology.base_frequency_mhz,
            "classes": class_json,
            "cores": core_json,
            "caches": cache_json,
            "source": static_cpu.topology.source,
        },
        "isa": {
            "summary": {
                "avx2": static_cpu.isa.avx2,
                "avxVnni": static_cpu.isa.avx_vnni,
                "avx512": static_cpu.isa.avx512,
            },
            "entries": isa_json,
            "runtime": {
                "state": "unavailable",
                "source": "nai.matrix.telemetry.v1",
                "reason": "No runtime kernel-selection telemetry is connected",
            },
            "source": static_cpu.isa.source,
            "notes": static_cpu.isa.notes,
        },
        "counters": {
            "state": if counters_ok { "partial" } else { "unavailable" },
            "source": "pdh:Processor Information",
            "sampledAt": crate::now_unix_ms(),
            "sampleDurationMs": sample_duration_ms,
            "measurements": measurements,
            "scheduler": {
                "contextSwitchesPerSec": dynamic.as_ref().and_then(|sample| sample.context_switches),
                "processorQueueLength": dynamic.as_ref().and_then(|sample| sample.processor_queue),
            },
            "pmu": {
                "state": pmu.state,
                "source": "windows-pdh-pmc-probe",
                "reason": pmu.reason,
            },
        },
        "processes": {
            "state": "unavailable",
            "source": "etw-scheduler",
            "reason": "Per-process/thread P/E residency and migrations require an opt-in ETW scheduler session; no affinity changes are made by Lattice.",
        },
        "matrix": matrix_report.json,
        "opportunities": opportunities(&samples, utilization_pct, matrix_report.opportunities),
        "availability": availability,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn topology_probe_returns_core_records() {
        let (buffer, length) = relation_buffer(0).expect("processor core relation buffer");
        eprintln!("processor-core relation bytes={length}");
        let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr() as *const u8, length) };
        let record =
            unsafe { &*(bytes.as_ptr() as *const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX) };
        eprintln!(
            "first relationship={:?} size={} flags={} efficiency={} groups={} mask={:x}",
            record.Relationship,
            record.Size,
            unsafe { record.Anonymous.Processor.Flags },
            unsafe { record.Anonymous.Processor.EfficiencyClass },
            unsafe { record.Anonymous.Processor.GroupCount },
            unsafe { record.Anonymous.Processor.GroupMask[0].Mask },
        );
        assert!(length >= 48);
        let topology = read_topology(Some(3686));
        eprintln!(
            "cores={:?} logical={:?} classes={:?}",
            topology.physical_cores, topology.logical_processors, topology.classes
        );
        assert!(topology.physical_cores.unwrap_or(0) > 0);
    }
}
