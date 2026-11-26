//! P0.6 — real durable 10-million-event gate.
//!
//! This writes every event through the production journal
//! (`MultiDimIndex::open_durable` -> `DurableTemporalJournal` -> SurrealKV),
//! then queries through the production index path. It is not an in-memory
//! simulation and it does not extrapolate from 100k.
//!
//! Ignored by default because it is a long-running gate. Run:
//!
//! ```text
//! $env:NAI_SCALE_EVENTS=10000000
//! $env:CARGO_TARGET_DIR='target\x04-lifecycle'
//! cargo test -p nai-lattice-ledger --test scale_10m --release -- --ignored --nocapture
//! ```
//!
//! `NAI_SCALE_EVENTS` (default 10_000_000), `NAI_SCALE_BATCH` (default 10_000),
//! `NAI_SCALE_DIR` (database parent directory) control the run.

use std::sync::Arc;
use std::time::{Duration, Instant};

use nai_lattice_core::{CanonicalEvent, EventId};
use nai_lattice_hotstore_surrealkv::{SurrealKvHotStore, SurrealKvOptions};
use nai_lattice_ledger::multi_dim::{EventQuery, MultiDimIndex};

const PREFIX: &str = "projection/observability/v1";
const DAY_MS: i64 = 86_400_000;

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

fn event(seq: u64, span_ms: i64) -> CanonicalEvent {
    let component = format!("comp-{}", seq % 32);
    let level = match seq % 100 {
        0..=89 => "info",
        90..=98 => "warn",
        _ => "error",
    };
    let payload = serde_json::json!({
        "ts_ms": span_ms,
        "component": component,
        "level": level,
        "operation": format!("op-{}", seq % 8),
        "message": format!("scale event {seq}"),
    });
    CanonicalEvent {
        event_id: EventId {
            raw: format!("scale-{seq:016}"),
        },
        runtime_sequence: seq,
        timestamp_utc_ms: span_ms,
        device_id: Default::default(),
        producer_app: "scale-producer".to_string(),
        producer_version: "1".to_string(),
        namespace: "observability.log.v1".to_string(),
        entity_id: None,
        event_type: "log.record".to_string(),
        schema_version: 1,
        correlation_id: None,
        causation_id: None,
        payload_type: "application/json".to_string(),
        payload_bytes: serde_json::to_vec(&payload).unwrap(),
        artifact_refs: Vec::new(),
        previous_hash: None,
        frame_hash: None,
    }
}

fn percentile(samples: &mut [u128], percentile: f64) -> u128 {
    samples.sort_unstable();
    if samples.is_empty() {
        return 0;
    }
    let rank = ((samples.len() - 1) as f64 * percentile.clamp(0.0, 1.0)).round() as usize;
    samples[rank]
}

fn dir_bytes(root: &std::path::Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(path) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&path) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                stack.push(entry.path());
            } else {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    total
}

fn working_set_bytes() -> Option<u64> {
    let pid = std::process::id();
    let script = format!(
        "(Get-Process -Id {pid} -ErrorAction SilentlyContinue).WorkingSet64"
    );
    let output = std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    String::from_utf8(output.stdout)
        .ok()?
        .trim()
        .parse()
        .ok()
}

#[test]
#[ignore = "long-running 10M durable scale gate"]
fn ten_million_durable_events() {
    let total = env_u64("NAI_SCALE_EVENTS", 10_000_000);
    let batch = env_u64("NAI_SCALE_BATCH", 10_000).max(1);
    let dir = match std::env::var("NAI_SCALE_DIR") {
        Ok(base) => {
            std::fs::create_dir_all(&base).expect("create scale base dir");
            tempfile::tempdir_in(base).expect("temp dir under NAI_SCALE_DIR")
        }
        Err(_) => tempfile::tempdir().unwrap(),
    };
    let db = dir.path().join("db");

    // Spread the dataset over 24h so a 15-minute window is a real index slice.
    let step_ms = (DAY_MS / total.max(1) as i64).max(1);
    let base_ms = 1_700_000_000_000i64;

    let store: Arc<dyn nai_lattice_hotstore::HotStore> = Arc::new(
        SurrealKvHotStore::open(SurrealKvOptions::new(db.clone())).expect("open store"),
    );
    let index = MultiDimIndex::open_durable(store.clone(), PREFIX);

    let ingest_started = Instant::now();
    let mut seq = 0u64;
    while seq < total {
        let end = (seq + batch).min(total);
        let page: Vec<CanonicalEvent> = (seq..end)
            .map(|seq| event(seq + 1, base_ms + (seq as i64) * step_ms))
            .collect();
        index
            .sync(move |_after| Ok(page))
            .expect("journal append page");
        seq = end;
        if seq % (batch * 10) == 0 || seq == total {
            eprintln!("ingested {seq}/{total} in {:?}", ingest_started.elapsed());
        }
    }
    index.checkpoint().expect("final checkpoint");
    let ingest_elapsed = ingest_started.elapsed();
    let db_bytes_after_ingest = dir_bytes(&db);
    let working_set_after_ingest = working_set_bytes();

    // Warm queries over the last 15 minutes (a real time-window slice).
    let window_start = base_ms + (total as i64 - 1) * step_ms - 15 * 60 * 1_000;
    let window_end = base_ms + (total as i64 - 1) * step_ms;
    let mut window_samples = Vec::with_capacity(200);
    let mut component_samples = Vec::with_capacity(200);
    let mut count = 0usize;
    for _ in 0..200 {
        let started = Instant::now();
        let hits = index.query(&EventQuery {
            since_ms: Some(window_start),
            until_ms: Some(window_end),
            limit: 1_000,
            ..Default::default()
        });
        window_samples.push(started.elapsed().as_nanos());
        count = hits.len();
        let started = Instant::now();
        let _ = index.query(&EventQuery {
            since_ms: Some(window_start),
            until_ms: Some(window_end),
            component: Some("comp-7".to_string()),
            limit: 1_000,
            ..Default::default()
        });
        component_samples.push(started.elapsed().as_nanos());
    }
    let window_p50 = percentile(&mut window_samples, 0.50);
    let window_p99 = percentile(&mut window_samples, 0.99);
    let component_p99 = percentile(&mut component_samples, 0.99);

    // Cold restart: drop the in-memory index and recover from the durable
    // journal, then time the first query. Store opening, checkpoint loading,
    // scan, decode and index-apply phases are measured separately.
    drop(index);
    drop(store);
    let store_open_started = Instant::now();
    let store: Arc<dyn nai_lattice_hotstore::HotStore> = Arc::new(
        SurrealKvHotStore::open(SurrealKvOptions::new(db.clone())).expect("reopen store"),
    );
    let store_open_ms = store_open_started.elapsed().as_secs_f64() * 1_000.0;
    let recover_started = Instant::now();
    let index = MultiDimIndex::open_durable(store.clone(), PREFIX);
    let recover_elapsed = recover_started.elapsed();
    let recovery = index.recovery_report().cloned();
    let cold_started = Instant::now();
    let cold_hits = index.query(&EventQuery {
        since_ms: Some(window_start),
        until_ms: Some(window_end),
        limit: 1_000,
        ..Default::default()
    });
    let cold_query = cold_started.elapsed();
    let applied = index.applied_sequence();
    let db_bytes_after_recover = dir_bytes(&db);
    let working_set_after_recover = working_set_bytes();
    let projection_ready = recovery
        .as_ref()
        .map(|report| report.events == total && applied == total)
        .unwrap_or(false);

    let report = serde_json::json!({
        "gate": "P0.6-10M-durable",
        "events": total,
        "batch": batch,
        "ingest_s": ingest_elapsed.as_secs_f64(),
        "ingest_events_per_s": total as f64 / ingest_elapsed.as_secs_f64().max(f64::EPSILON),
        "db_bytes_after_ingest": db_bytes_after_ingest,
        "db_bytes_after_recover": db_bytes_after_recover,
        "working_set_bytes_after_ingest": working_set_after_ingest,
        "working_set_bytes_after_recover": working_set_after_recover,
        "applied_sequence": applied,
        "store_open_ms": store_open_ms,
        "recover_s": recover_elapsed.as_secs_f64(),
        "recovery_pages": recovery.as_ref().map(|r| r.pages),
        "recovery_events": recovery.as_ref().map(|r| r.events),
        "recovery_bytes": recovery.as_ref().map(|r| r.bytes),
        "recovery_checkpoint_ms": recovery.as_ref().map(|r| r.checkpoint_ms),
        "recovery_scan_ms": recovery.as_ref().map(|r| r.scan_ms),
        "recovery_decode_ms": recovery.as_ref().map(|r| r.decode_ms),
        "recovery_apply_ms": recovery.as_ref().map(|r| r.apply_ms),
        "recovery_total_ms": recovery.as_ref().map(|r| r.total_ms),
        "recovery_checkpoint_applied_sequence": recovery.as_ref().map(|r| r.checkpoint_applied_sequence),
        "recovery_checkpoint_indexed_events": recovery.as_ref().map(|r| r.checkpoint_indexed_events),
        "projection_ready": projection_ready,
        "cold_query_ms": cold_query.as_secs_f64() * 1_000.0,
        "cold_hits": cold_hits.len(),
        "window_hits": count,
        "window_query_p50_us": window_p50 as f64 / 1_000.0,
        "window_query_p99_us": window_p99 as f64 / 1_000.0,
        "component_query_p99_us": component_p99 as f64 / 1_000.0,
        "records_per_second_note": "one durable batch + WAL flush per page",
    });
    println!("{}", report);

    assert_eq!(applied, total, "cursor did not reach the end of the dataset");
    assert!(projection_ready, "recovery did not rebuild the complete projection");
    assert!(count > 0, "warm window query returned no indexed events");
    assert!(!cold_hits.is_empty(), "cold query returned no indexed events");
    assert!(recover_elapsed < Duration::from_secs(1_800));
}


