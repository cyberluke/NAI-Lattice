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

use nai_lattice_hotstore::{HotKey, HotStore, HotValue};
use serde::{Deserialize, Serialize};

use crate::multi_dim::EventMeta;
use crate::LedgerError;

pub const JOURNAL_SCHEMA: u32 = 2;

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
            ops.push((self.key(&format!("event/{seq}")), Some(HotValue(bytes))));
            ops.push((
                self.key(&format!("time/{:016x}/{seq}", meta.ts_ms as u64)),
                Some(HotValue(Vec::new())),
            ));
            for (dimension, value) in dimension_values(meta) {
                let encoded = hex(value.as_bytes());
                ops.push((
                    self.key(&format!(
                        "dim/{dimension}/{encoded}/{:016x}/{seq}",
                        meta.ts_ms as u64
                    )),
                    Some(HotValue(Vec::new())),
                ));
            }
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
    pub fn recover(&self) -> Result<(Vec<EventMeta>, JournalCheckpoint), LedgerError> {
        let prefix = format!("{}/event/", self.prefix);
        let keys = self
            .store
            .scan_prefix(prefix.as_bytes())
            .map_err(|error| LedgerError::Projection(format!("projection recovery keys: {error}")))?;
        let mut metas = Vec::with_capacity(keys.len());
        for key in keys {
            let Some(value) = self
                .store
                .get(&key)
                .map_err(|error| LedgerError::Projection(format!("projection recovery read: {error}")))?
            else {
                continue;
            };
            let stored: StoredMeta = serde_json::from_slice(&value.0).map_err(|error| {
                LedgerError::Projection(format!("projection recovery meta: {error}"))
            })?;
            metas.push(stored.into_meta());
        }
        metas.sort_by_key(|meta| meta.seq);
        let checkpoint = self.latest_checkpoint()?;
        Ok((metas, checkpoint))
    }
}

fn dimension_values(meta: &EventMeta) -> Vec<(&'static str, &str)> {
    let mut values = vec![
        ("namespace", meta.namespace.as_str()),
        ("event_type", meta.event_type.as_str()),
        ("producer", meta.producer_app.as_str()),
    ];
    if let Some(value) = meta.entity_id.as_deref() {
        values.push(("entity", value));
    }
    if let Some(value) = meta.correlation_id.as_deref() {
        values.push(("correlation", value));
    }
    if let Some(value) = meta.component.as_deref() {
        values.push(("component", value));
    }
    if let Some(value) = meta.level.as_deref() {
        values.push(("level", value));
    }
    if let Some(value) = meta.operation.as_deref() {
        values.push(("operation", value));
    }
    if let Some(value) = meta.trace_id.as_deref() {
        values.push(("trace", value));
    }
    if let Some(value) = meta.span_id.as_deref() {
        values.push(("span", value));
    }
    if let Some(value) = meta.request_id.as_deref() {
        values.push(("request", value));
    }
    if let Some(value) = meta.caller.as_deref() {
        values.push(("caller", value));
    }
    if let Some(value) = meta.callee.as_deref() {
        values.push(("callee", value));
    }
    values
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0F) as usize] as char);
    }
    out
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

