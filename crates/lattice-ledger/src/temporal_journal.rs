//! Durable incremental temporal projection journal.
//!
//! The canonical ledger remains authoritative. This journal stores only the
//! compact indexed metadata plus canonical evidence references
//! (`namespace` + `runtime_sequence`); it never copies the full payload.
//!
//! Publication protocol:
//! 1. all event/time/dimension keys are written in one `HotStore::write_batch`;
//! 2. only after that batch returns `Ok` is the compact checkpoint written;
//! 3. recovery replays the event keys, so a crash between 1 and 2 merely
//!    re-applies idempotent keys and never loses evidence.

use std::sync::Arc;
use std::time::Instant;

use nai_lattice_hotstore::{HotKey, HotStore, HotValue};
use serde::{Deserialize, Serialize};

use crate::multi_dim::EventMeta;
use crate::LedgerError;

pub const JOURNAL_SCHEMA: u32 = 2;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RecoveryReport {
    pub pages: u64,
    pub events: u64,
    pub bytes: u64,
    pub checkpoint_ms: f64,
    pub scan_ms: f64,
    pub decode_ms: f64,
    pub apply_ms: f64,
    pub total_ms: f64,
    pub checkpoint_applied_sequence: u64,
    pub checkpoint_indexed_events: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JournalCheckpoint {
    pub schema: u32,
    pub applied_sequence: u64,
    pub indexed_events: u64,
    pub first_ts_ms: Option<i64>,
    pub last_ts_ms: Option<i64>,
    pub updated_at_ms: i64,
    pub state: String,
    pub last_error: Option<String>,
}

impl Default for JournalCheckpoint {
    fn default() -> Self {
        Self {
            schema: JOURNAL_SCHEMA,
            applied_sequence: 0,
            indexed_events: 0,
            first_ts_ms: None,
            last_ts_ms: None,
            updated_at_ms: 0,
            state: "BUILDING".to_string(),
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredMeta {
    #[serde(rename = "s")]
    seq: u64,
    #[serde(rename = "eid", default)]
    event_id: Option<String>,
    #[serde(rename = "t")]
    ts_ms: i64,
    #[serde(rename = "i")]
    ingest_ts_ms: i64,
    #[serde(rename = "n")]
    namespace: String,
    #[serde(rename = "e", default)]
    entity_id: Option<String>,
    #[serde(rename = "y")]
    event_type: String,
    #[serde(rename = "p")]
    producer_app: String,
    #[serde(rename = "c", default)]
    correlation_id: Option<String>,
    #[serde(rename = "co", default)]
    component: Option<String>,
    #[serde(rename = "l", default)]
    level: Option<String>,
    #[serde(rename = "o", default)]
    operation: Option<String>,
    #[serde(rename = "tr", default)]
    trace_id: Option<String>,
    #[serde(rename = "sp", default)]
    span_id: Option<String>,
    #[serde(rename = "rq", default)]
    request_id: Option<String>,
    #[serde(rename = "ca", default)]
    caller: Option<String>,
    #[serde(rename = "ce", default)]
    callee: Option<String>,
    #[serde(rename = "m", default)]
    message: Option<String>,
}

impl From<&EventMeta> for StoredMeta {
    fn from(meta: &EventMeta) -> Self {
        Self {
            seq: meta.seq,
            event_id: meta.event_id.clone(),
            ts_ms: meta.ts_ms,
            ingest_ts_ms: meta.ingest_ts_ms,
            namespace: meta.namespace.clone(),
            entity_id: meta.entity_id.clone(),
            event_type: meta.event_type.clone(),
            producer_app: meta.producer_app.clone(),
            correlation_id: meta.correlation_id.clone(),
            component: meta.component.clone(),
            level: meta.level.clone(),
            operation: meta.operation.clone(),
            trace_id: meta.trace_id.clone(),
            span_id: meta.span_id.clone(),
            request_id: meta.request_id.clone(),
            caller: meta.caller.clone(),
            callee: meta.callee.clone(),
            message: meta.message.clone(),
        }
    }
}

impl StoredMeta {
    fn into_meta(self) -> EventMeta {
        EventMeta {
            seq: self.seq,
            event_id: self.event_id,
            ts_ms: self.ts_ms,
            ingest_ts_ms: self.ingest_ts_ms,
            namespace: self.namespace,
            entity_id: self.entity_id,
            event_type: self.event_type,
            producer_app: self.producer_app,
            correlation_id: self.correlation_id,
            component: self.component,
            level: self.level,
            operation: self.operation,
            trace_id: self.trace_id,
            span_id: self.span_id,
            request_id: self.request_id,
            caller: self.caller,
            callee: self.callee,
            message: self.message,
            record: None,
        }
    }
}

pub struct DurableTemporalJournal {
    store: Arc<dyn HotStore>,
    prefix: String,
}

impl std::fmt::Debug for DurableTemporalJournal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DurableTemporalJournal")
            .field("prefix", &self.prefix)
            .finish()
    }
}

impl DurableTemporalJournal {
    pub fn new(store: Arc<dyn HotStore>, prefix: impl Into<String>) -> Self {
        Self {
            store,
            prefix: prefix.into().trim_end_matches('/').to_string(),
        }
    }

    fn key(&self, suffix: &str) -> HotKey {
        HotKey(format!("{}/{}", self.prefix, suffix).into_bytes())
    }

    fn checkpoint_key(&self) -> HotKey {
        self.key("checkpoint")
    }

    pub fn latest_checkpoint(&self) -> Result<JournalCheckpoint, LedgerError> {
        match self
            .store
            .get(&self.checkpoint_key())
            .map_err(|error| LedgerError::Projection(format!("projection checkpoint: {error}")))?
        {
            Some(value) => serde_json::from_slice(&value.0)
                .map_err(|error| LedgerError::Projection(format!("projection checkpoint: {error}"))),
            None => Ok(JournalCheckpoint::default()),
        }
    }

    /// Persist a delta. The batch is published before the checkpoint; the
    /// checkpoint therefore never claims records whose index keys did not commit.
    pub fn append(&self, metas: &[EventMeta]) -> Result<JournalCheckpoint, LedgerError> {
        if metas.is_empty() {
            return self.latest_checkpoint();
        }
        let previous = self.latest_checkpoint().unwrap_or_default();
        let mut ops: Vec<(HotKey, Option<HotValue>)> = Vec::with_capacity(metas.len() * 12);
        for meta in metas {
            let stored = StoredMeta::from(meta);
            let bytes = serde_json::to_vec(&stored).map_err(|error| {
                LedgerError::Projection(format!("projection meta encode: {error}"))
            })?;
            let seq = format!("{:016x}", meta.seq);
            // Only the compact per-event metadata is written. The former
            // `time/` and `dim/` keys were never read — recovery and every
            // query dimension come from the in-memory index restored from
            // these event rows — so writing them was 11x write amplification
            // that made the 10M gate compaction-bound.
            ops.push((self.key(&format!("event/{seq}")), Some(HotValue(bytes))));
        }
        self.store
            .write_batch(&ops)
            .map_err(|error| LedgerError::Projection(format!("projection batch: {error}")))?;
        self.store
            .flush()
            .map_err(|error| LedgerError::Projection(format!("projection flush: {error}")))?;

        let first = metas.iter().map(|meta| meta.ts_ms).min();
        let last = metas.iter().map(|meta| meta.ts_ms).max();
        let checkpoint = JournalCheckpoint {
            schema: JOURNAL_SCHEMA,
            applied_sequence: metas
                .iter()
                .map(|meta| meta.seq)
                .max()
                .unwrap_or(previous.applied_sequence)
                .max(previous.applied_sequence),
            indexed_events: previous.indexed_events + metas.len() as u64,
            first_ts_ms: match (previous.first_ts_ms, first) {
                (Some(left), Some(right)) => Some(left.min(right)),
                (left, right) => left.or(right),
            },
            last_ts_ms: match (previous.last_ts_ms, last) {
                (Some(left), Some(right)) => Some(left.max(right)),
                (left, right) => left.or(right),
            },
            updated_at_ms: now_ms(),
            state: "READY".to_string(),
            last_error: None,
        };
        let bytes = serde_json::to_vec(&checkpoint)
            .map_err(|error| LedgerError::Projection(format!("projection checkpoint encode: {error}")))?;
        self.store
            .put(&self.checkpoint_key(), &HotValue(bytes))
            .map_err(|error| LedgerError::Projection(format!("projection checkpoint: {error}")))?;
        self.store
            .flush()
            .map_err(|error| LedgerError::Projection(format!("projection flush: {error}")))?;
        Ok(checkpoint)
    }

    /// Load the compact indexed metadata. Payloads are fetched from the
    /// canonical ledger by `(namespace, runtime_sequence)` at query time.
    ///
    /// This compatibility path materializes all metadata. The durable index
    /// uses `recover_stream` instead so a 10M replay keeps one page in memory.
    pub fn recover(&self) -> Result<(Vec<EventMeta>, JournalCheckpoint), LedgerError> {
        let mut metas = Vec::new();
        let (checkpoint, _) = self.recover_stream(|page| {
            metas.extend_from_slice(page);
            Ok(())
        })?;
        metas.sort_by_key(|meta| meta.seq);
        Ok((metas, checkpoint))
    }

    /// Stream recovery pages directly into a caller-owned projection. This is
    /// the bounded path used by `MultiDimIndex::open_durable`: memory is one
    /// page, not the full event set, and the durable checkpoint is read once.
    pub fn recover_stream<F>(
        &self,
        mut apply: F,
    ) -> Result<(JournalCheckpoint, RecoveryReport), LedgerError>
    where
        F: FnMut(&[EventMeta]) -> Result<(), LedgerError>,
    {
        const RECOVERY_PAGE: usize = 10_000;
        let total_started = Instant::now();
        let checkpoint_started = Instant::now();
        let checkpoint = self.latest_checkpoint()?;
        let checkpoint_ms = checkpoint_started.elapsed().as_secs_f64() * 1_000.0;
        let mut report = RecoveryReport {
            checkpoint_ms,
            checkpoint_applied_sequence: checkpoint.applied_sequence,
            checkpoint_indexed_events: checkpoint.indexed_events,
            ..RecoveryReport::default()
        };

        let prefix = format!("{}/event/", self.prefix).into_bytes();
        let end = prefix_end(&prefix);
        let mut start = prefix;
        loop {
            let scan_started = Instant::now();
            let page = self
                .store
                .scan_range(&HotKey(start.clone()), Some(&HotKey(end.clone())), RECOVERY_PAGE)
                .map_err(|error| {
                    LedgerError::Projection(format!("projection recovery range: {error}"))
                })?;
            report.scan_ms += scan_started.elapsed().as_secs_f64() * 1_000.0;
            if page.is_empty() {
                break;
            }

            let decode_started = Instant::now();
            let mut batch = Vec::with_capacity(page.len());
            for (_key, value) in &page {
                let stored: StoredMeta = serde_json::from_slice(&value.0).map_err(|error| {
                    LedgerError::Projection(format!("projection recovery meta: {error}"))
                })?;
                report.bytes = report.bytes.saturating_add(value.0.len() as u64);
                batch.push(stored.into_meta());
            }
            report.decode_ms += decode_started.elapsed().as_secs_f64() * 1_000.0;

            let apply_started = Instant::now();
            apply(&batch)?;
            report.apply_ms += apply_started.elapsed().as_secs_f64() * 1_000.0;
            report.pages = report.pages.saturating_add(1);
            report.events = report.events.saturating_add(batch.len() as u64);

            let Some(last) = page.last().map(|(key, _)| key.0.clone()) else {
                break;
            };
            if last <= start {
                break;
            }
            start = last;
            // `scan_range` is inclusive; resume strictly after the last key.
            start.push(0);
            if start >= end {
                break;
            }
        }
        report.total_ms = total_started.elapsed().as_secs_f64() * 1_000.0;
        Ok((checkpoint, report))
    }
}

/// Exclusive upper bound for `[prefix .. prefix+1)` scanning.
fn prefix_end(prefix: &[u8]) -> Vec<u8> {
    let mut end = prefix.to_vec();
    for index in (0..end.len()).rev() {
        if end[index] < 0xFF {
            end[index] += 1;
            end.truncate(index + 1);
            return end;
        }
    }
    vec![0xFF; prefix.len() + 1]
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}


