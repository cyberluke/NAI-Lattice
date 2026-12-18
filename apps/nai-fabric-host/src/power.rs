//! Windows power & EcoQoS helper for battery-friendly background work.
//!
//! Reads `GetSystemPowerStatus` (cached for 5 s) to distinguish AC wall power,
//! DC battery power, and Windows Battery Saver / Energy Saver mode, and applies
//! `ThreadPowerThrottling` / `ProcessPowerThrottling` (EcoQoS) so background
//! host threads avoid boosting performance cores or draining laptop batteries.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const POWER_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PowerStatus {
    pub(crate) on_battery: bool,
    pub(crate) battery_saver: bool,
    pub(crate) has_battery: bool,
    pub(crate) charging: bool,
    pub(crate) battery_pct: Option<u8>,
    pub(crate) mode: &'static str,
    pub(crate) sampled_at_ms: u64,
}

impl Default for PowerStatus {
    fn default() -> Self {
        Self {
            on_battery: false,
            battery_saver: false,
            has_battery: false,
            charging: false,
            battery_pct: None,
            mode: "ac",
            sampled_at_ms: now_unix_ms(),
        }
    }
}

impl PowerStatus {
    pub(crate) fn to_json(self) -> Value {
        json!({
            "onBattery": self.on_battery,
            "batterySaver": self.battery_saver,
            "hasBattery": self.has_battery,
            "charging": self.charging,
            "batteryPct": self.battery_pct,
            "mode": self.mode,
            "sampledAt": self.sampled_at_ms,
        })
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn current() -> PowerStatus {
    static CACHE: OnceLock<Mutex<Option<(Instant, PowerStatus)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((at, status)) = guard.as_ref() {
            if at.elapsed() < POWER_CACHE_TTL {
                return *status;
            }
        }
    }
    let fresh = read_system_power_status();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), fresh));
    }
    fresh
}

pub(crate) fn adaptive_interval(ac_ms: u64, battery_ms: u64, saver_ms: u64) -> Duration {
    let status = current();
    if status.battery_saver {
        Duration::from_millis(saver_ms)
    } else if status.on_battery {
        Duration::from_millis(battery_ms)
    } else {
        Duration::from_millis(ac_ms)
    }
}

#[cfg(windows)]
fn read_system_power_status() -> PowerStatus {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    let mut raw = SYSTEM_POWER_STATUS::default();
    // SAFETY: `raw` is a POD struct initialized to zero.
    let ok = unsafe { GetSystemPowerStatus(&mut raw) }.is_ok();
    if !ok {
        return PowerStatus::default();
    }
    let has_battery = (raw.BatteryFlag & 128) == 0 && raw.BatteryFlag != 255;
    let on_battery = has_battery && raw.ACLineStatus == 0;
    let charging = has_battery && (raw.BatteryFlag & 8) != 0;
    let battery_saver = (raw.SystemStatusFlag & 1) != 0;
    let battery_pct = (has_battery && raw.BatteryLifePercent <= 100).then_some(raw.BatteryLifePercent);
    let mode = if battery_saver {
        "battery-saver"
    } else if on_battery {
        "battery"
    } else {
        "ac"
    };
    PowerStatus {
        on_battery,
        battery_saver,
        has_battery,
        charging,
        battery_pct,
        mode,
        sampled_at_ms: now_unix_ms(),
    }
}

#[cfg(not(windows))]
fn read_system_power_status() -> PowerStatus {
    PowerStatus::default()
}

/// Hint Windows scheduler to keep this background thread at EcoQoS (E-cores /
/// lower clock-boost aggressiveness) so idle/maintenance work preserves battery.
#[cfg(windows)]
pub(crate) fn enable_background_thread_eco_qos() {
    use std::ffi::c_void;
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadInformation, ThreadPowerThrottling,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE,
    };

    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
    };
    // SAFETY: `state` is a valid fixed-size Win32 struct for `ThreadPowerThrottling`.
    unsafe {
        let _ = SetThreadInformation(
            GetCurrentThread(),
            ThreadPowerThrottling,
            &state as *const _ as *const c_void,
            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

#[cfg(not(windows))]
pub(crate) fn enable_background_thread_eco_qos() {}

/// Toggle process-wide EcoQoS based on whether the machine is on battery/idle
/// vs actively serving on AC power.
#[cfg(windows)]
pub(crate) fn sync_process_eco_qos(enable_eco: bool) {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU8, Ordering};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE,
    };

    static LAST_STATE: AtomicU8 = AtomicU8::new(2);
    let desired = if enable_eco { 1u8 } else { 0u8 };
    if LAST_STATE.swap(desired, Ordering::Relaxed) == desired {
        return;
    }

    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: if enable_eco {
            PROCESS_POWER_THROTTLING_EXECUTION_SPEED
        } else {
            0
        },
    };
    // SAFETY: `state` is a valid fixed-size Win32 struct for `ProcessPowerThrottling`.
    unsafe {
        let _ = SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            &state as *const _ as *const c_void,
            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

#[cfg(not(windows))]
pub(crate) fn sync_process_eco_qos(_enable_eco: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn power_status_reports_coherent_mode_and_interval() {
        let status = current();
        assert!(matches!(status.mode, "ac" | "battery" | "battery-saver"));
        let interval = adaptive_interval(3_000, 10_000, 15_000);
        assert!(interval >= Duration::from_millis(3_000));
        assert!(interval <= Duration::from_millis(15_000));
    }
}
