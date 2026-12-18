//! Lightweight native per-process CPU & memory attribution and plain-English
//! workstation resource advisor.
//!
//! Uses `CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS)` +
//! `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `GetProcessTimes` +
//! `K32GetProcessMemoryInfo` in-process (< 2 ms), with zero `powershell.exe`,
//! `wmic.exe`, or `cmd.exe` child-process spawns.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::power::PowerStatus;

#[derive(Debug, Clone)]
pub(crate) struct ProcessGroupConsumer {
    pub(crate) exe: String,
    pub(crate) label: String,
    pub(crate) category: &'static str,
    pub(crate) process_count: usize,
    pub(crate) cpu_pct: f64,
    pub(crate) memory_bytes: u64,
    pub(crate) memory_pct: Option<f64>,
    pub(crate) pids: Vec<u32>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ProcessReport {
    pub(crate) state: &'static str,
    pub(crate) reason: Option<String>,
    pub(crate) total_process_count: usize,
    pub(crate) total_attributed_cpu_pct: f64,
    pub(crate) sample_duration_ms: f64,
    pub(crate) top_consumers: Vec<ProcessGroupConsumer>,
}

struct PrevSnapshot {
    taken_at: Instant,
    /// `(pid, create_time_100ns) -> total_cpu_100ns`
    times: HashMap<(u32, u64), u64>,
}

static PREV_PROC_TIMES: OnceLock<Mutex<Option<PrevSnapshot>>> = OnceLock::new();

fn friendly_process_meta(exe_lower: &str) -> (String, &'static str) {
    match exe_lower {
        "cicc.exe" | "nvcc.exe" | "ptxas.exe" | "cl.exe" | "link.exe" | "rustc.exe"
        | "cargo.exe" | "msbuild.exe" | "lld.exe" => (
            format!("Compiler ({exe_lower})"),
            "Compiler / Build",
        ),
        "node.exe" => ("Node.js".to_string(), "Runtime / Dev Server"),
        "bun.exe" => ("Bun Runtime".to_string(), "Runtime / MCP"),
        "deno.exe" => ("Deno Runtime".to_string(), "Runtime / Build"),
        "python.exe" | "pythonw.exe" => ("Python".to_string(), "AI / Script"),
        "code - insiders.exe" => ("VS Code Insiders".to_string(), "Editor"),
        "code.exe" => ("VS Code".to_string(), "Editor"),
        "kilo.exe" => ("Kilo Agent".to_string(), "AI Agent"),
        "msedge.exe" => ("Microsoft Edge".to_string(), "Browser"),
        "chrome.exe" => ("Google Chrome".to_string(), "Browser"),
        "msedgewebview2.exe" => ("WebView2".to_string(), "App View"),
        "nai-fabric-host.exe" => ("NAI Lattice".to_string(), "NAI Stack"),
        "nai-os.exe" => ("NAI OS".to_string(), "NAI Stack"),
        "beehive-server.exe" | "llama-server.exe" => ("Local AI Engine".to_string(), "AI Engine"),
        "lusi.host.exe" | "lusi-engine.exe" | "aion_chat_shim.exe" => {
            ("LUSI AI Service".to_string(), "AI Engine")
        }
        "svchost.exe" | "audiodg.exe" => ("Windows Audio & Services".to_string(), "Windows System"),
        "msmpeng.exe" => ("Windows Defender".to_string(), "Windows Security"),
        "searchindexer.exe" => ("Windows Search Indexer".to_string(), "Windows System"),
        "explorer.exe" | "dwm.exe" => ("Windows Desktop Shell".to_string(), "Windows System"),
        "windowsterminal.exe" | "pwsh.exe" | "powershell.exe" | "cmd.exe" => {
            (format!("Shell ({exe_lower})"), "Terminal")
        }
        _ => {
            let clean = exe_lower.strip_suffix(".exe").unwrap_or(exe_lower);
            (clean.to_string(), "Application")
        }
    }
}

#[cfg(windows)]
pub(crate) fn sample_processes(total_memory_bytes: Option<u64>) -> ProcessReport {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows::Win32::System::SystemInformation::{GetSystemInfo, SYSTEM_INFO};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    #[inline]
    fn ft_to_u64(ft: FILETIME) -> u64 {
        ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
    }

    let started = Instant::now();
    let mut sys_info = SYSTEM_INFO::default();
    // SAFETY: POD struct initialized to zero.
    unsafe { GetSystemInfo(&mut sys_info) };
    let logical_cpus = (sys_info.dwNumberOfProcessors as f64).max(1.0);

    // SAFETY: TH32CS_SNAPPROCESS enumerates process entries cleanly and the handle is closed.
    let snap = match unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) } {
        Ok(h) => h,
        Err(err) => {
            return ProcessReport {
                state: "unavailable",
                reason: Some(format!("CreateToolhelp32Snapshot failed: {err}")),
                ..Default::default()
            };
        }
    };

    struct RawProc {
        pid: u32,
        exe: String,
        create_100ns: u64,
        cpu_100ns: u64,
        ws_bytes: u64,
    }

    let mut raw_procs = Vec::with_capacity(256);
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };

    unsafe {
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                if pid != 0 && pid != 4 {
                    let len = entry
                        .szExeFile
                        .iter()
                        .position(|c| *c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let exe = OsString::from_wide(&entry.szExeFile[..len])
                        .to_string_lossy()
                        .to_string();

                    let mut create_100ns = 0u64;
                    let mut cpu_100ns = 0u64;
                    let mut ws_bytes = 0u64;
                    if let Ok(proc_handle) =
                        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                    {
                        let mut c_ft = FILETIME::default();
                        let mut e_ft = FILETIME::default();
                        let mut k_ft = FILETIME::default();
                        let mut u_ft = FILETIME::default();
                        if GetProcessTimes(proc_handle, &mut c_ft, &mut e_ft, &mut k_ft, &mut u_ft)
                            .is_ok()
                        {
                            create_100ns = ft_to_u64(c_ft);
                            cpu_100ns = ft_to_u64(k_ft).saturating_add(ft_to_u64(u_ft));
                        }
                        let mut mem = PROCESS_MEMORY_COUNTERS {
                            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                            ..Default::default()
                        };
                        if K32GetProcessMemoryInfo(
                            proc_handle,
                            &mut mem,
                            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                        )
                        .as_bool()
                        {
                            ws_bytes = mem.WorkingSetSize as u64;
                        }
                        let _ = CloseHandle(proc_handle);
                    }
                    raw_procs.push(RawProc {
                        pid,
                        exe,
                        create_100ns,
                        cpu_100ns,
                        ws_bytes,
                    });
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(HANDLE(snap.0));
    }

    let now = Instant::now();
    let total_process_count = raw_procs.len();
    let mut new_times = HashMap::with_capacity(raw_procs.len());
    for p in &raw_procs {
        if p.create_100ns > 0 {
            new_times.insert((p.pid, p.create_100ns), p.cpu_100ns);
        }
    }

    let prev_lock = PREV_PROC_TIMES.get_or_init(|| Mutex::new(None));
    let mut prev_guard = prev_lock.lock().unwrap_or_else(|e| e.into_inner());
    let prev_opt = prev_guard.take();
    let elapsed_100ns = prev_opt
        .as_ref()
        .map(|prev| now.saturating_duration_since(prev.taken_at).as_secs_f64() * 10_000_000.0)
        .unwrap_or(0.0);

    #[derive(Default)]
    struct GroupAcc {
        exe: String,
        process_count: usize,
        cpu_pct: f64,
        memory_bytes: u64,
        pids: Vec<u32>,
    }

    let mut groups: HashMap<String, GroupAcc> = HashMap::new();
    let mut total_attributed_cpu_pct = 0.0f64;

    for p in raw_procs {
        let cpu_pct = if elapsed_100ns >= 1_000_000.0 && p.create_100ns > 0 {
            if let Some(prev_cpu) = prev_opt
                .as_ref()
                .and_then(|prev| prev.times.get(&(p.pid, p.create_100ns)).copied())
            {
                let delta = p.cpu_100ns.saturating_sub(prev_cpu) as f64;
                ((delta / (elapsed_100ns * logical_cpus)) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            }
        } else {
            0.0
        };
        total_attributed_cpu_pct += cpu_pct;

        let key = p.exe.to_ascii_lowercase();
        let acc = groups.entry(key).or_insert_with(|| GroupAcc {
            exe: p.exe.clone(),
            ..Default::default()
        });
        acc.process_count += 1;
        acc.cpu_pct += cpu_pct;
        acc.memory_bytes = acc.memory_bytes.saturating_add(p.ws_bytes);
        if acc.pids.len() < 8 {
            acc.pids.push(p.pid);
        }
    }

    *prev_guard = Some(PrevSnapshot {
        taken_at: now,
        times: new_times,
    });
    drop(prev_guard);

    let mut consumers: Vec<ProcessGroupConsumer> = groups
        .into_iter()
        .map(|(key, acc)| {
            let (label, category) = friendly_process_meta(&key);
            let memory_pct = total_memory_bytes
                .filter(|&tot| tot > 0)
                .map(|tot| ((acc.memory_bytes as f64 / tot as f64) * 1000.0).round() / 10.0);
            ProcessGroupConsumer {
                exe: acc.exe,
                label,
                category,
                process_count: acc.process_count,
                cpu_pct: (acc.cpu_pct * 10.0).round() / 10.0,
                memory_bytes: acc.memory_bytes,
                memory_pct,
                pids: acc.pids,
            }
        })
        .collect();

    // Rank primarily by CPU % when active CPU exists, breaking ties by memory.
    consumers.sort_by(|a, b| {
        let a_score = a.cpu_pct * 4.0 + a.memory_pct.unwrap_or(0.0);
        let b_score = b.cpu_pct * 4.0 + b.memory_pct.unwrap_or(0.0);
        b_score
            .total_cmp(&a_score)
            .then_with(|| b.memory_bytes.cmp(&a.memory_bytes))
    });
    consumers.truncate(15);

    ProcessReport {
        state: "measured",
        reason: if prev_opt.is_none() {
            Some("Collecting initial baseline; CPU shares populate on the next sample.".into())
        } else {
            None
        },
        total_process_count,
        total_attributed_cpu_pct: (total_attributed_cpu_pct.min(100.0) * 10.0).round() / 10.0,
        sample_duration_ms: (started.elapsed().as_secs_f64() * 100.0).round() / 100.0,
        top_consumers: consumers,
    }
}

#[cfg(not(windows))]
pub(crate) fn sample_processes(_total_memory_bytes: Option<u64>) -> ProcessReport {
    ProcessReport {
        state: "unavailable",
        reason: Some("Per-process resource attribution is implemented for Windows hosts.".into()),
        ..Default::default()
    }
}

fn format_gb(bytes: u64) -> String {
    let gb = bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    if gb >= 10.0 {
        format!("{gb:.1} GB")
    } else if gb >= 0.1 {
        format!("{gb:.2} GB")
    } else {
        let mb = bytes as f64 / (1024.0 * 1024.0);
        format!("{mb:.0} MB")
    }
}

pub(crate) fn build_resource_summary(
    cpu_pct: Option<f64>,
    mem_used: Option<u64>,
    mem_total: Option<u64>,
    gpu_name: Option<&str>,
    gpu_pct: Option<f64>,
    gpu_mem_used: Option<u64>,
    gpu_mem_total: Option<u64>,
    gpu_temp_c: Option<f64>,
    power: PowerStatus,
    proc_report: &ProcessReport,
) -> Value {
    let cpu_round = cpu_pct.map(|v| v.round() as u64);
    let mem_pct = match (mem_used, mem_total) {
        (Some(u), Some(t)) if t > 0 => Some(((u as f64 / t as f64) * 1000.0).round() / 10.0),
        _ => None,
    };

    let mut by_cpu: Vec<&ProcessGroupConsumer> = proc_report.top_consumers.iter().collect();
    by_cpu.sort_by(|a, b| b.cpu_pct.total_cmp(&a.cpu_pct));
    let top_cpu: Vec<&ProcessGroupConsumer> =
        by_cpu.into_iter().filter(|c| c.cpu_pct >= 0.5).take(3).collect();

    let mut by_mem: Vec<&ProcessGroupConsumer> = proc_report.top_consumers.iter().collect();
    by_mem.sort_by(|a, b| b.memory_bytes.cmp(&a.memory_bytes));
    let top_mem: Vec<&ProcessGroupConsumer> = by_mem.into_iter().take(2).collect();

    let headline = match (cpu_round, top_cpu.first(), power.on_battery) {
        (Some(c), Some(top), _) if c >= 80 => format!(
            "Heavy CPU load ({c}%) — led by {} ({:.1}%)",
            top.label, top.cpu_pct
        ),
        (Some(c), Some(top), _) if c >= 35 => format!(
            "Moderate activity ({c}% CPU) — {} is using {:.1}%",
            top.label, top.cpu_pct
        ),
        (Some(c), _, true) => {
            let pct_txt = power
                .battery_pct
                .map(|p| format!("{p}% battery"))
                .unwrap_or_else(|| "battery power".to_string());
            format!("Quiet on {pct_txt} ({c}% CPU) — eco polling active")
        }
        (Some(c), _, false) => format!("Workstation is quiet ({c}% CPU)"),
        _ => "Workstation resource overview".to_string(),
    };

    let mut sentences: Vec<String> = Vec::new();
    match (cpu_round, top_cpu.is_empty()) {
        (Some(c), false) => {
            let drivers = top_cpu
                .iter()
                .map(|item| {
                    if item.process_count > 1 {
                        format!(
                            "{} ({:.1}% across {} processes)",
                            item.label, item.cpu_pct, item.process_count
                        )
                    } else {
                        format!("{} ({:.1}%)", item.label, item.cpu_pct)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            sentences.push(format!(
                "Processor usage is {c}%, driven mainly by {drivers}."
            ));
        }
        (Some(c), true) => {
            sentences.push(format!(
                "Processor usage is {c}% with no single app dominating right now."
            ));
        }
        _ => {}
    }

    if let (Some(u), Some(t), Some(pct)) = (mem_used, mem_total, mem_pct) {
        if let Some(mem_leader) = top_mem.first() {
            let proc_note = if mem_leader.process_count > 1 {
                format!(" across {} processes", mem_leader.process_count)
            } else {
                String::new()
            };
            sentences.push(format!(
                "Memory is at {pct:.0}% ({} of {} used), with {} using {}{}.",
                format_gb(u),
                format_gb(t),
                mem_leader.label,
                format_gb(mem_leader.memory_bytes),
                proc_note
            ));
        } else {
            sentences.push(format!(
                "Memory is at {pct:.0}% ({} of {} used).",
                format_gb(u),
                format_gb(t)
            ));
        }
    }

    if let Some(name) = gpu_name {
        let mut parts = Vec::new();
        if let Some(load) = gpu_pct {
            parts.push(format!("{:.0}% load", load));
        }
        if let (Some(u), Some(t)) = (gpu_mem_used, gpu_mem_total) {
            if t > 0 {
                parts.push(format!("{} / {} VRAM", format_gb(u), format_gb(t)));
            }
        }
        if let Some(temp) = gpu_temp_c {
            parts.push(format!("{:.0} °C", temp));
        }
        if !parts.is_empty() {
            sentences.push(format!("{name}: {}.", parts.join(", ")));
        }
    }

    if power.battery_saver {
        sentences.push(format!(
            "Windows Battery Saver is active ({}) — NAI Lattice has reduced background sampling to save battery.",
            power
                .battery_pct
                .map(|p| format!("{p}%"))
                .unwrap_or_else(|| "on battery".into())
        ));
    } else if power.on_battery {
        sentences.push(format!(
            "Running on battery ({}) — NAI Lattice uses eco power throttling and slower polling.",
            power
                .battery_pct
                .map(|p| format!("{p}%"))
                .unwrap_or_else(|| "DC".into())
        ));
    } else {
        sentences.push("Plugged into wall power (AC); background tasks run at eco priority when idle.".to_string());
    }

    let sampled_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let top_json: Vec<Value> = proc_report
        .top_consumers
        .iter()
        .map(|item| {
            json!({
                "exe": item.exe,
                "label": item.label,
                "category": item.category,
                "processCount": item.process_count,
                "cpuPct": item.cpu_pct,
                "memoryBytes": item.memory_bytes,
                "memoryPct": item.memory_pct,
                "pids": item.pids,
            })
        })
        .collect();

    json!({
        "state": proc_report.state,
        "reason": proc_report.reason,
        "sampledAt": sampled_at,
        "sampleDurationMs": proc_report.sample_duration_ms,
        "headline": headline,
        "plainEnglish": sentences.join(" "),
        "highlights": sentences,
        "totalProcessCount": proc_report.total_process_count,
        "totalAttributedCpuPct": proc_report.total_attributed_cpu_pct,
        "topProcesses": top_json,
        "totals": {
            "cpuPct": cpu_pct,
            "memoryUsedBytes": mem_used,
            "memoryTotalBytes": mem_total,
            "memoryPct": mem_pct,
            "gpuName": gpu_name,
            "gpuPct": gpu_pct,
            "gpuMemoryUsedBytes": gpu_mem_used,
            "gpuMemoryTotalBytes": gpu_mem_total,
            "gpuTempC": gpu_temp_c,
            "powerMode": power.mode,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_processes_and_build_summary_produce_plain_english_without_panic() {
        let first = sample_processes(Some(64 * 1024 * 1024 * 1024));
        assert_eq!(first.state, "measured");
        assert!(first.total_process_count > 0);
        let summary = build_resource_summary(
            Some(42.0),
            Some(16 * 1024 * 1024 * 1024),
            Some(64 * 1024 * 1024 * 1024),
            Some("NVIDIA GeForce RTX 4090"),
            Some(18.0),
            Some(4 * 1024 * 1024 * 1024),
            Some(24 * 1024 * 1024 * 1024),
            Some(46.0),
            PowerStatus {
                on_battery: true,
                battery_saver: false,
                has_battery: true,
                charging: false,
                battery_pct: Some(72),
                mode: "battery",
                sampled_at_ms: 1,
            },
            &first,
        );
        assert!(summary["plainEnglish"]
            .as_str()
            .unwrap()
            .contains("Running on battery (72%)"));
        assert!(summary["topProcesses"].is_array());
    }
}
