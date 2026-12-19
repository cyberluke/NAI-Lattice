//! Autonomous enterprise self-healing supervisor for NAI Lattice.
//!
//! Blast radius: strictly confined to `%LOCALAPPDATA%\NAI\Lattice` (or the
//! configured `NAI_LATTICE_ROOT` + its parent base). Never deletes canonical
//! `v1/ledger` or `v1/cas` objects, never touches `active.json`,
//! `previous.json`, pinned runtimes, or non-Lattice directories.
//!
//! Capabilities:
//! 1. Startup derived-store guard: if `v1/hot` (SurrealKV) or a derived JSON
//!    read-model is corrupted and blocks `LatticeRuntime::open`, quarantines the
//!    corrupt derived directory/file (`.corrupt-<ts>`) and reopens cleanly so
//!    projections rebuild from the untouched canonical `v1/ledger`.
//! 2. Periodic & pressure-triggered background healing:
//!    - Rotates oversized runtime logs (`host-restart.log` > 10 MiB).
//!    - Runs shared `nai_lattice_storage::apply_safe_prune` (stale logs, temp
//!      files, expired `backups/` & `backup/` entries, audit rotation).
//!    - Prunes superseded, unpinned, non-rollback runtimes beyond `runtime_keep`
//!      when storage pressure is `elevated`/`critical` or `force == true`.
//!    - Automatically compresses plain sealed ledger segments in place with
//!      `NAIZ` + Zstd (atomic temp write, fsync, full frame/hash readback).
//!    - Prunes derived `DurableTemporalJournal` rows older than the retained hot
//!      tail (`NAI_LATTICE_JOURNAL_RETAIN_EVENTS`, default 65,536) and runs
//!      `SurrealKV` full-range compaction (`compact_hotstore`) when `v1/hot`
//!      exceeds thresholds or storage pressure is elevated/critical.
//!    - Cleans up expired `active.segment.corrupt-*.tail` quarantine artifacts
//!      older than `backup_days` (never touching `active.segment` itself).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use nai_lattice_ledger::compression::{
    compress_sealed_in_place, is_compressed_file, load_dictionary, CompressionOptions, SealedCodec,
};
use nai_lattice_runtime::lifecycle::LockInspection;
use nai_lattice_runtime::{LatticeRuntime, RuntimeConfig, RuntimeError};
use nai_lattice_storage::{
    append_self_heal_audit, apply_prune_items, apply_safe_prune, reclaim_decision,
    superseded_runtime_prune_plan, Paths, ReclaimDecision, StorageConfig,
};
use serde::Serialize;
use serde_json::Value;

const DEFAULT_INTERVAL_SECS: u64 = 300;
const INITIAL_DELAY_SECS: u64 = 20;
const RESTART_LOG_MAX_BYTES: u64 = 10 * 1024 * 1024;
const HOT_COMPACT_SST_THRESHOLD: usize = 16;
const HOT_COMPACT_PRESSURE_SST_THRESHOLD: usize = 4;
const HOT_COMPACT_WAL_THRESHOLD_BYTES: u64 = 128 * 1024 * 1024;
const HOT_COMPACT_PRUNE_THRESHOLD: usize = 4_096;
const DEFAULT_JOURNAL_RETAIN_EVENTS: usize = 65_536;

static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static LAST_REPORT: OnceLock<RwLock<Option<SelfHealReport>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfHealReport {
    pub schema: u32,
    pub ran_unix_ms: u64,
    pub duration_ms: u64,
    pub reason: String,
    pub skipped: Option<String>,
    pub pressure_before: String,
    pub pressure_after: String,
    pub used_bytes_before: u64,
    pub used_bytes_after: u64,
    pub hot_bytes_before: u64,
    pub hot_bytes_after: u64,
    pub logs_rotated: usize,
    pub safe_prune_items: usize,
    pub safe_prune_bytes: u64,
    pub runtimes_pruned: usize,
    pub runtimes_bytes: u64,
    pub segments_compressed: usize,
    pub segment_bytes_saved: u64,
    pub read_model_pruned: usize,
    pub index_pruned: usize,
    pub journal_events_pruned: usize,
    pub hot_compacted: bool,
    pub quarantine_tails_pruned: usize,
    pub quarantine_bytes_freed: u64,
    pub errors: Vec<String>,
}

fn report_store() -> &'static RwLock<Option<SelfHealReport>> {
    LAST_REPORT.get_or_init(|| RwLock::new(None))
}

pub fn last_report_json() -> Value {
    let guard = report_store().read().unwrap_or_else(|p| p.into_inner());
    match guard.as_ref() {
        Some(report) => serde_json::to_value(report).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

/// Startup self-healing guard: if `LatticeRuntime::open` fails because the
/// derived `v1/hot` SurrealKV store or a derived JSON read-model is corrupted,
/// quarantine ONLY that derived artifact (never `v1/ledger` or `v1/cas`) and
/// reopen so projections rebuild from the canonical ledger.
pub fn open_runtime_with_self_heal(config: RuntimeConfig) -> Result<LatticeRuntime, RuntimeError> {
    match LatticeRuntime::open(config.clone()) {
        Ok(rt) => Ok(rt),
        Err(first_err) => {
            let msg = first_err.to_string();
            let hot_corrupt = matches!(first_err, RuntimeError::HotStore(_))
                || msg.contains("hotstore:")
                || msg.contains("hot:")
                || msg.contains("SurrealKV")
                || msg.contains("temporal journal")
                || msg.contains("multi-dim")
                || msg.contains("read model")
                || msg.contains("graph backend");
            if !hot_corrupt {
                return Err(first_err);
            }
            let ts = now_unix_ms();
            let mut quarantined: Vec<String> = Vec::new();
            let hot_dir = config.root.join("hot");
            if hot_dir.exists() {
                let q = config.root.join(format!("hot.corrupt-{ts}"));
                if std::fs::rename(&hot_dir, &q).is_ok() {
                    quarantined.push(q.display().to_string());
                }
            }
            for derived in ["read-model.json", "multi-dim-index.json", "memory-graph.json"] {
                let p = config.root.join(derived);
                if p.exists() && is_corrupt_json_file(&p) {
                    let q = config.root.join(format!("{derived}.corrupt-{ts}"));
                    if std::fs::rename(&p, &q).is_ok() {
                        quarantined.push(q.display().to_string());
                    }
                }
            }
            if quarantined.is_empty() {
                return Err(first_err);
            }
            tracing::warn!(
                error = %msg,
                ?quarantined,
                "quarantined corrupted derived Lattice store(s); rebuilding from canonical ledger"
            );
            let paths = Paths::from_root(config.root.clone());
            let _ = append_self_heal_audit(
                &paths,
                &serde_json::json!({
                    "phase": "startup_quarantine",
                    "error": msg,
                    "quarantined": quarantined,
                }),
            );
            LatticeRuntime::open(config)
        }
    }
}

fn is_corrupt_json_file(path: &Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    serde_json::from_slice::<Value>(&bytes).is_err()
}

/// Start the autonomous background self-healing supervisor thread.
pub fn start(rt: Arc<LatticeRuntime>) {
    let interval_secs = configured_interval_secs();
    let _ = std::thread::Builder::new()
        .name("lattice-self-heal".to_string())
        .spawn(move || {
            crate::power::enable_background_thread_eco_qos();
            std::thread::sleep(Duration::from_secs(INITIAL_DELAY_SECS));
            loop {
                let report = run_pass(&rt, "scheduled", false);
                if report.skipped.is_none()
                    && (report.segments_compressed > 0
                        || report.hot_compacted
                        || report.safe_prune_bytes > 0
                        || report.runtimes_bytes > 0
                        || !report.errors.is_empty())
                {
                    tracing::info!(
                        pressure_before = %report.pressure_before,
                        pressure_after = %report.pressure_after,
                        used_before = report.used_bytes_before,
                        used_after = report.used_bytes_after,
                        segments_compressed = report.segments_compressed,
                        segment_bytes_saved = report.segment_bytes_saved,
                        journal_events_pruned = report.journal_events_pruned,
                        hot_compacted = report.hot_compacted,
                        safe_prune_bytes = report.safe_prune_bytes,
                        runtimes_pruned = report.runtimes_pruned,
                        errors = ?report.errors,
                        "lattice self-heal pass completed"
                    );
                }
                let power = crate::power::current();
                let sleep_secs = if power.on_battery || power.battery_saver {
                    interval_secs.saturating_mul(3).max(900)
                } else {
                    interval_secs
                };
                std::thread::sleep(Duration::from_secs(sleep_secs));
            }
        });
}

/// Trigger an immediate self-healing pass (e.g., from `/lattice/api/storage/heal`).
pub fn trigger_now(rt: &Arc<LatticeRuntime>, reason: &str, force: bool) -> SelfHealReport {
    run_pass(rt, reason, force)
}

pub fn run_pass(rt: &LatticeRuntime, reason: &str, force: bool) -> SelfHealReport {
    let started = std::time::Instant::now();
    let ran_unix_ms = now_unix_ms();
    let paths = Paths::from_root(rt.config.root.clone());
    let cfg = StorageConfig::default();

    let status_before = rt.storage_status_snapshot(true);
    let pressure_before = status_str(&status_before, "pressure");
    let used_bytes_before = status_u64(&status_before, &["usedBytes"]);
    let hot_bytes_before = status_u64(&status_before, &["classes", "hot"]);

    let mut report = SelfHealReport {
        schema: 1,
        ran_unix_ms,
        duration_ms: 0,
        reason: reason.to_string(),
        skipped: None,
        pressure_before: pressure_before.clone(),
        pressure_after: pressure_before.clone(),
        used_bytes_before,
        used_bytes_after: used_bytes_before,
        hot_bytes_before,
        hot_bytes_after: hot_bytes_before,
        logs_rotated: 0,
        safe_prune_items: 0,
        safe_prune_bytes: 0,
        runtimes_pruned: 0,
        runtimes_bytes: 0,
        segments_compressed: 0,
        segment_bytes_saved: 0,
        read_model_pruned: 0,
        index_pruned: 0,
        journal_events_pruned: 0,
        hot_compacted: false,
        quarantine_tails_pruned: 0,
        quarantine_bytes_freed: 0,
        errors: Vec::new(),
    };

    if IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        report.skipped = Some("self-heal pass already in progress".to_string());
        report.duration_ms = started.elapsed().as_millis() as u64;
        return report;
    }

    struct ResetFlag;
    impl Drop for ResetFlag {
        fn drop(&mut self) {
            IN_FLIGHT.store(false, Ordering::Release);
        }
    }
    let _guard = ResetFlag;

    match rt.maintenance().inspect() {
        LockInspection::Live(_) | LockInspection::Unreadable { .. } => {
            report.skipped = Some("external maintenance lock is active".to_string());
            report.duration_ms = started.elapsed().as_millis() as u64;
            return report;
        }
        LockInspection::Absent | LockInspection::Expired(_) => {}
    }

    // 1. Live log rotation for host-restart.log in <base>.
    let restart_log = paths.base.join("host-restart.log");
    match rotate_log_if_oversized(&restart_log, RESTART_LOG_MAX_BYTES) {
        Ok(true) => report.logs_rotated += 1,
        Ok(false) => {}
        Err(err) => report.errors.push(format!("rotate host-restart.log: {err}")),
    }

    // 2. Always enforce safe retention (expired logs, backups, audit) and
    // superseded runtime cleanup (beyond active + rollback + runtime_keep + pins).
    let under_pressure = force || matches!(reclaim_decision(&status_before), ReclaimDecision::Prune);
    match apply_safe_prune(&paths, &cfg, false) {
        Ok(prune) => {
            report.safe_prune_items = prune.items;
            report.safe_prune_bytes = prune.bytes_freed;
        }
        Err(err) => report.errors.push(format!("safe_prune: {err}")),
    }

    match superseded_runtime_prune_plan(&paths, &cfg) {
        Ok(items) if !items.is_empty() => {
            let extra = serde_json::json!({ "source": "self_heal", "reason": reason });
            match apply_prune_items(&paths, &cfg, &items, false, Some(&extra)) {
                Ok(prune) => {
                    report.runtimes_pruned = prune.items;
                    report.runtimes_bytes = prune.bytes_freed;
                }
                Err(err) => report.errors.push(format!("runtime_prune: {err}")),
            }
        }
        Ok(_) => {}
        Err(err) => {
            // Missing active.json is expected in fresh test sandboxes that have
            // never deployed a runtime artifact; keep production strict.
            if paths.base.join("active.json").exists() {
                report.errors.push(format!("runtime_prune_plan: {err}"));
            }
        }
    }

    // 3. Always compress plain sealed ledger segments with NAIZ + Zstd.
    let sealed_dir = paths.root.join("ledger").join("sealed");
    if sealed_dir.is_dir() {
        let dictionary = load_dictionary(&paths.base);
        let options = CompressionOptions {
            codec: SealedCodec::Zstd,
            dictionary,
            ..Default::default()
        };
        let mut segments = Vec::new();
        collect_segment_files(&sealed_dir, 0, &mut segments);
        segments.sort();
        for seg_path in segments {
            if !is_older_than_secs(&seg_path, 10) {
                continue;
            }
            match is_compressed_file(&seg_path) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(err) => {
                    report
                        .errors
                        .push(format!("inspect {}: {err}", seg_path.display()));
                    continue;
                }
            }
            match compress_sealed_in_place(&seg_path, &options) {
                Ok(cr) => {
                    report.segments_compressed += 1;
                    report.segment_bytes_saved = report
                        .segment_bytes_saved
                        .saturating_add(cr.source_bytes.saturating_sub(cr.envelope_bytes));
                }
                Err(err) => {
                    report
                        .errors
                        .push(format!("compress {}: {err}", seg_path.display()));
                }
            }
        }
    }

    // 4. Derived operational pruning (old-release historical entries + tail cap)
    // and gated SurrealKV compaction. Canonical `v1/ledger` stays intact.
    let hot_dir = paths.root.join("hot");
    let sst_count = count_sst_files(&hot_dir);
    let wal_bytes = sum_wal_bytes(&hot_dir);
    let retain = configured_journal_retain_events();
    let release_cutoff_ms = historical_prune_cutoff_ms(&paths, &cfg);
    let pruned = match rt.prune_historical_before(release_cutoff_ms, retain) {
        Ok((rm_pruned, idx_pruned, journal_pruned)) => {
            report.read_model_pruned = rm_pruned;
            report.index_pruned = idx_pruned;
            report.journal_events_pruned = journal_pruned;
            journal_pruned
        }
        Err(err) => {
            report.errors.push(format!("prune_historical_before: {err}"));
            0
        }
    };
    let needs_compact = force
        || pruned >= HOT_COMPACT_PRUNE_THRESHOLD
        || sst_count > HOT_COMPACT_SST_THRESHOLD
        || wal_bytes > HOT_COMPACT_WAL_THRESHOLD_BYTES
        || (under_pressure && sst_count > HOT_COMPACT_PRESSURE_SST_THRESHOLD);
    if needs_compact {
        match rt.compact_hotstore() {
            Ok(()) => report.hot_compacted = true,
            Err(err) => report.errors.push(format!("compact_hotstore: {err}")),
        }
    }

    // 5. Expired `active.segment.corrupt-*.tail` quarantine files (> backup_days).
    let active_dir = paths.root.join("ledger").join("active");
    let (q_count, q_bytes) = prune_expired_quarantine_tails(&active_dir, cfg.backup_days);
    report.quarantine_tails_pruned = q_count;
    report.quarantine_bytes_freed = q_bytes;

    let status_after = rt.storage_status_snapshot(true);
    crate::lattice_dashboard::invalidate_summary_cache();
    report.pressure_after = status_str(&status_after, "pressure");
    report.used_bytes_after = status_u64(&status_after, &["usedBytes"]);
    report.hot_bytes_after = status_u64(&status_after, &["classes", "hot"]);
    report.duration_ms = started.elapsed().as_millis() as u64;

    if force
        || report.logs_rotated > 0
        || report.safe_prune_items > 0
        || report.runtimes_pruned > 0
        || report.segments_compressed > 0
        || report.read_model_pruned > 0
        || report.index_pruned > 0
        || report.journal_events_pruned > 0
        || report.hot_compacted
        || report.quarantine_tails_pruned > 0
    {
        if let Ok(detail) = serde_json::to_value(&report) {
            let _ = append_self_heal_audit(&paths, &detail);
        }
    }

    {
        let mut guard = report_store().write().unwrap_or_else(|p| p.into_inner());
        *guard = Some(report.clone());
    }
    report
}

fn rotate_log_if_oversized(path: &Path, max_bytes: u64) -> Result<bool, String> {
    let Ok(md) = std::fs::symlink_metadata(path) else {
        return Ok(false);
    };
    if !md.is_file() || md.len() <= max_bytes {
        return Ok(false);
    }
    let rotated = path.with_extension("log.1");
    let _ = std::fs::remove_file(&rotated);
    std::fs::rename(path, &rotated).map_err(|e| format!("{e}"))?;
    Ok(true)
}

fn collect_segment_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(md) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if md.is_dir() {
            collect_segment_files(&path, depth + 1, out);
        } else if md.is_file()
            && path.extension().and_then(|e| e.to_str()) == Some("segment")
        {
            out.push(path);
        }
    }
}

fn historical_prune_cutoff_ms(paths: &Paths, cfg: &StorageConfig) -> i64 {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let retention_cutoff = now_ms.saturating_sub((cfg.logs_days as i64).saturating_mul(86_400_000));
    let active_installed_ms = std::fs::read_to_string(paths.base.join("active.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.get("installed_at_unix_ms").and_then(|x| x.as_i64()))
        .unwrap_or(0);
    active_installed_ms.max(retention_cutoff)
}

fn count_sst_files(hot_dir: &Path) -> usize {
    let sst_dir = hot_dir.join("sstables");
    let target = if sst_dir.is_dir() {
        sst_dir.as_path()
    } else {
        hot_dir
    };
    let Ok(entries) = std::fs::read_dir(target) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.path()
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("sst"))
        })
        .count()
}

fn sum_wal_bytes(hot_dir: &Path) -> u64 {
    let wal_dir = hot_dir.join("wal");
    let Ok(entries) = std::fs::read_dir(&wal_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|e| std::fs::symlink_metadata(e.path()).ok())
        .filter(|md| md.is_file())
        .map(|md| md.len())
        .sum()
}

fn is_older_than_secs(path: &Path, secs: u64) -> bool {
    let Ok(md) = std::fs::symlink_metadata(path) else {
        return false;
    };
    let Ok(modified) = md.modified() else {
        return false;
    };
    modified
        .elapsed()
        .map(|elapsed| elapsed >= Duration::from_secs(secs))
        .unwrap_or(false)
}

fn prune_expired_quarantine_tails(active_dir: &Path, backup_days: u32) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(active_dir) else {
        return (0, 0);
    };
    let cutoff = Duration::from_secs((backup_days as u64).saturating_mul(86_400));
    let mut count = 0usize;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        // Strict prefix/suffix guard: NEVER touch active.segment.
        if !(name.starts_with("active.segment.corrupt-") && name.ends_with(".tail")) {
            continue;
        }
        let Ok(md) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !md.is_file() {
            continue;
        }
        let expired = md
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age >= cutoff);
        if expired {
            let len = md.len();
            if std::fs::remove_file(&path).is_ok() {
                count += 1;
                bytes = bytes.saturating_add(len);
            }
        }
    }
    (count, bytes)
}

fn status_str(status: &Value, key: &str) -> String {
    status
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string()
}

fn status_u64(status: &Value, path: &[&str]) -> u64 {
    let mut cur = status;
    for seg in path {
        cur = match cur.get(*seg) {
            Some(v) => v,
            None => return 0,
        };
    }
    cur.as_u64().unwrap_or(0)
}

fn configured_interval_secs() -> u64 {
    std::env::var("NAI_LATTICE_SELF_HEAL_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&v| (30..=3600).contains(&v))
        .unwrap_or(DEFAULT_INTERVAL_SECS)
}

fn configured_journal_retain_events() -> usize {
    std::env::var("NAI_LATTICE_JOURNAL_RETAIN_EVENTS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&v| (10_000..=500_000).contains(&v))
        .unwrap_or(DEFAULT_JOURNAL_RETAIN_EVENTS)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nai_lattice_core::{CanonicalEvent, Durability, EventId, GlobalId};
    use nai_lattice_ledger::segment::SegmentWriter;
    use nai_lattice_ledger::{Ledger, LedgerConfig};
    use std::sync::Mutex;

    static TEST_SERIAL: Mutex<()> = Mutex::new(());

    #[test]
    fn self_heal_compresses_sealed_segments_and_prunes_journal_and_compacts_hot() {
        let _serial = TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("v1");
        std::fs::create_dir_all(&root).unwrap();

        // Create a valid sealed segment via Ledger + SegmentWriter::seal.
        {
            let rt_tmp = tokio::runtime::Runtime::new().unwrap();
            rt_tmp.block_on(async {
                let ledger = Ledger::open(LedgerConfig {
                    root: root.clone(),
                    ..Default::default()
                })
                .unwrap();
                for i in 0..40 {
                    let ev = CanonicalEvent {
                        event_id: EventId::uuid_v7(),
                        runtime_sequence: 0,
                        timestamp_utc_ms: 1_700_000_000_000 + i,
                        device_id: uuid::Uuid::nil(),
                        producer_app: "test".into(),
                        producer_version: "1".into(),
                        namespace: "test.ns".into(),
                        entity_id: Some(GlobalId::entity("test", "ent-1")),
                        event_type: "test.ev".into(),
                        schema_version: 1,
                        correlation_id: None,
                        causation_id: None,
                        payload_type: "application/json".into(),
                        payload_bytes: serde_json::to_vec(&serde_json::json!({
                            "msg": "repetitive payload for zstd compression",
                            "i": i
                        }))
                        .unwrap(),
                        artifact_refs: vec![],
                        previous_hash: None,
                        frame_hash: None,
                    };
                    ledger.append(ev, Durability::Durable).await.unwrap();
                }
            });
        }
        let active = root.join("ledger").join("active").join("active.segment");
        let _footer = SegmentWriter::open(&active).unwrap().seal().unwrap();
        let sealed_dir = root.join("ledger").join("sealed").join("2026").join("12").join("03");
        std::fs::create_dir_all(&sealed_dir).unwrap();
        let sealed_path = sealed_dir.join("00000000000000000001-test.segment");
        std::fs::rename(&active, &sealed_path).unwrap();

        // Age the sealed segment slightly > 10s so self-heal picks it up.
        let sealed = vec![sealed_path];
        let old = SystemTime::now() - Duration::from_secs(60);
        for seg in &sealed {
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(seg) {
                let _ = f.set_modified(old);
            }
            assert!(!is_compressed_file(seg).unwrap());
        }

        let rt = Arc::new(
            open_runtime_with_self_heal(RuntimeConfig {
                root: root.clone(),
                ..Default::default()
            })
            .unwrap(),
        );

        let report = run_pass(&rt, "test", true);
        assert_eq!(report.skipped, None);
        assert!(report.errors.is_empty(), "errors: {:?}", report.errors);
        assert_eq!(report.segments_compressed, sealed.len());
        assert!(report.hot_compacted);
        for seg in &sealed {
            assert!(is_compressed_file(seg).unwrap(), "expected NAIZ: {}", seg.display());
        }
    }

    #[test]
    fn startup_quarantines_corrupt_derived_json_without_touching_ledger() {
        let _serial = TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("v1");
        std::fs::create_dir_all(root.join("ledger")).unwrap();
        std::fs::write(root.join("memory-graph.json"), b"{corrupt json").unwrap();
        let rt = open_runtime_with_self_heal(RuntimeConfig {
            root: root.clone(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(rt.health()["state"], "healthy");
    }

    #[test]
    fn self_heal_prunes_old_release_historical_entries_and_superseded_runtimes_without_pressure() {
        let _serial = TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().to_path_buf();
        let root = base.join("v1");
        std::fs::create_dir_all(&root).unwrap();

        // Seed superseded runtimes: active=0.1.40, previous=0.1.39, plus 3 older
        // unpinned versions beyond runtime_keep=2 => oldest (0.1.36) must prune.
        let runtime_root = base.join("runtime");
        for ver in ["0.1.36", "0.1.37", "0.1.38", "0.1.39", "0.1.40"] {
            let vdir = runtime_root.join(ver);
            std::fs::create_dir_all(&vdir).unwrap();
            std::fs::write(vdir.join("nai-fabric-host.exe"), vec![b'x'; 1024]).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }

        let rt = Arc::new(
            LatticeRuntime::open(RuntimeConfig {
                root: root.clone(),
                ..Default::default()
            })
            .unwrap(),
        );

        let old_batch = serde_json::json!({
            "namespace": "observability.log.v1",
            "events": [
                {"event_type": "log.record", "payload": {"level": "error", "component": "@seelen/fancy-toolbar", "message": "old release error"}},
                {"event_type": "log.record", "payload": {"level": "warn", "component": "NAI_OS::widgets", "message": "old release warn"}}
            ]
        });
        rt.dispatch(
            "event.append_batch",
            &serde_json::to_vec(&old_batch).unwrap(),
            "self-heal-test",
            None,
        )
        .unwrap();

        // Wait until the release install timestamp strictly follows the old-release events.
        std::thread::sleep(Duration::from_millis(20));
        let release_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        std::thread::sleep(Duration::from_millis(20));

        std::fs::write(
            base.join("active.json"),
            serde_json::json!({
                "version": "0.1.40",
                "installed_at_unix_ms": release_ms,
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            base.join("previous.json"),
            serde_json::json!({ "version": "0.1.39" }).to_string(),
        )
        .unwrap();

        let new_batch = serde_json::json!({
            "namespace": "observability.log.v1",
            "events": [
                {"event_type": "log.record", "payload": {"level": "info", "component": "nai-lattice", "message": "current release info"}}
            ]
        });
        rt.dispatch(
            "event.append_batch",
            &serde_json::to_vec(&new_batch).unwrap(),
            "self-heal-test",
            None,
        )
        .unwrap();

        let hwm = rt.health()["ledger_high_water_mark"].as_u64().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while rt.read_model.applied_sequence() < hwm
            || rt.multi_dim_index.applied_sequence() < hwm
        {
            assert!(std::time::Instant::now() < deadline, "projection catch-up timeout");
            std::thread::sleep(Duration::from_millis(25));
        }

        let report = run_pass(&rt, "test", false);
        assert!(report.errors.is_empty(), "errors: {:?}", report.errors);
        assert_eq!(report.runtimes_pruned, 1);
        assert!(!runtime_root.join("0.1.36").exists(), "oldest superseded runtime must be pruned");
        assert!(runtime_root.join("0.1.39").exists(), "rollback target must remain");
        assert!(runtime_root.join("0.1.40").exists(), "active runtime must remain");

        assert!(report.read_model_pruned >= 2);
        assert!(report.index_pruned >= 2);
        assert!(report.journal_events_pruned >= 2);

        // Live tail stays anchored on the current release without falling back to pre-release ledger rows.
        let tail_raw = rt
            .dispatch(
                "event.read_range",
                &serde_json::to_vec(&serde_json::json!({ "tail": true, "limit": 50 })).unwrap(),
                "self-heal-test",
                None,
            )
            .unwrap();
        let tail_val: Value = serde_json::from_slice(&tail_raw).unwrap();
        let tail_events = tail_val["events"].as_array().unwrap();
        assert!(!tail_events.iter().any(|e| {
            let msg = e["payload"]["message"].as_str().unwrap_or("");
            msg == "old release error" || msg == "old release warn"
        }));
        assert!(tail_events.iter().any(|e| {
            e["payload"]["message"].as_str() == Some("current release info")
        }));
    }
}
