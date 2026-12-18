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

    /// Recover ONLY the newest `max_events` journal rows into a caller-owned
    /// projection. This is the bounded-hot-window startup path: an always-on
    /// host must not replay 192k+ rows into RAM merely to expose a 4k/32k query
    /// window. Full history remains durable in the journal; older rows are not
    /// loaded unless a future explicit historical rebuild asks for them.
    ///
    /// Falls back to full `recover_stream` when the checkpoint is absent or the
    /// caller requests an unbounded index.
    pub fn recover_tail<F>(
        &self,
        max_events: usize,
        mut apply: F,
    ) -> Result<(JournalCheckpoint, RecoveryReport), LedgerError>
    where
        F: FnMut(&[EventMeta]) -> Result<(), LedgerError>,
    {
        if max_events == 0 || max_events == usize::MAX {
            return self.recover_stream(apply);
        }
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
        if checkpoint.applied_sequence == 0 {
            return self.recover_stream(apply);
        }
        let start_seq = checkpoint
            .applied_sequence
            .saturating_sub(max_events as u64)
            .saturating_add(1);
        let prefix = format!("{}/event/", self.prefix).into_bytes();
        let end = prefix_end(&prefix);
        let start = self.key(&format!("event/{start_seq:016x}"));
        let scan_started = Instant::now();
        let page = self
            .store
            .scan_range(&start, Some(&HotKey(end)), max_events)
            .map_err(|error| {
                LedgerError::Projection(format!("projection tail recovery range: {error}"))
            })?;
        report.scan_ms = scan_started.elapsed().as_secs_f64() * 1_000.0;
        let decode_started = Instant::now();
        let mut batch = Vec::with_capacity(page.len());
        for (_key, value) in &page {
            let stored: StoredMeta = serde_json::from_slice(&value.0).map_err(|error| {
                LedgerError::Projection(format!("projection tail recovery meta: {error}"))
            })?;
            report.bytes = report.bytes.saturating_add(value.0.len() as u64);
            batch.push(stored.into_meta());
        }
        report.decode_ms = decode_started.elapsed().as_secs_f64() * 1_000.0;
        let apply_started = Instant::now();
        apply(&batch)?;
        report.apply_ms = apply_started.elapsed().as_secs_f64() * 1_000.0;
        report.pages = 1;
        report.events = batch.len() as u64;
        report.total_ms = total_started.elapsed().as_secs_f64() * 1_000.0;
        Ok((checkpoint, report))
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

    /// Prune derived `event/<seq>` rows older than the newest `retain_events`
    /// sequences from the HotStore — plus any legacy `time/` and `dim/` keys
    /// left behind by older versions — while preserving `checkpoint` and newer
    /// keys. Canonical events remain untouched in `v1/ledger`.
    pub fn prune_keeping_tail(&self, retain_events: usize) -> Result<usize, LedgerError> {
        self.prune_keeping_tail_or_before(retain_events, None)
    }

    /// Prune derived `event/<seq>` rows older than `retain_events` OR with
    /// `ingest_ts_ms < before_ingest_ms` (prior-release historical rows), plus
    /// any legacy `time/` and `dim/` keys. Preserves `checkpoint` and `v1/ledger`.
    pub fn prune_keeping_tail_or_before(
        &self,
        retain_events: usize,
        before_ingest_ms: Option<i64>,
    ) -> Result<usize, LedgerError> {
        let checkpoint = self.latest_checkpoint()?;
        if checkpoint.applied_sequence == 0 {
            return Ok(0);
        }
        let cutoff_seq = checkpoint
            .applied_sequence
            .saturating_sub(retain_events as u64);
        let mut deleted = 0usize;
        if cutoff_seq > 0 {
            let prefix = format!("{}/event/", self.prefix).into_bytes();
            let end_exclusive = self.key(&format!("event/{cutoff_seq:016x}"));
            deleted = deleted.saturating_add(self.delete_range(prefix, end_exclusive)?);
        }
        if let Some(ts_cutoff) = before_ingest_ms.filter(|ts| *ts > 0) {
            deleted = deleted.saturating_add(
                self.delete_before_ingest_ms(ts_cutoff, checkpoint.applied_sequence)?,
            );
        }
        // Reclaim legacy 11x write-amplification keys (`time/` and `dim/`)
        // that older runtime versions wrote alongside `event/`.
        for legacy_sub in ["time/", "dim/"] {
            let prefix = format!("{}/{}", self.prefix, legacy_sub).into_bytes();
            let end_exclusive = HotKey(prefix_end(&prefix));
            deleted = deleted.saturating_add(self.delete_range(prefix, end_exclusive)?);
        }
        if deleted > 0 {
            let _ = self.store.flush();
        }
        Ok(deleted)
    }

    fn delete_before_ingest_ms(
        &self,
        ts_cutoff: i64,
        max_seq: u64,
    ) -> Result<usize, LedgerError> {
        const BATCH: usize = 500;
        let prefix = format!("{}/event/", self.prefix).into_bytes();
        let end_exclusive = self.key(&format!("event/{:016x}", max_seq.saturating_add(1)));
        let mut start = prefix;
        let mut deleted = 0usize;
        loop {
            let page = self
                .store
                .scan_range(&HotKey(start.clone()), Some(&end_exclusive), BATCH)
                .map_err(|error| LedgerError::Projection(format!("journal release prune scan: {error}")))?;
            if page.is_empty() {
                break;
            }
            let Some(last_key) = page.last().map(|(k, _)| k.0.clone()) else {
                break;
            };
            let n = page.len();
            let mut ops: Vec<(HotKey, Option<HotValue>)> = Vec::new();
            let mut saw_newer = false;
            for (key, value) in page {
                let stored: StoredMeta = serde_json::from_slice(&value.0).map_err(|error| {
                    LedgerError::Projection(format!("journal release prune meta: {error}"))
                })?;
                if stored.ingest_ts_ms < ts_cutoff {
                    ops.push((key, None));
                } else {
                    saw_newer = true;
                }
            }
            if !ops.is_empty() {
                let count = ops.len();
                self.store
                    .write_batch(&ops)
                    .map_err(|error| LedgerError::Projection(format!("journal release prune batch: {error}")))?;
                deleted = deleted.saturating_add(count);
            }
            // `ingest_ts_ms` is monotonically non-decreasing with sequence; once
            // a page hits the active release timestamp, stop scanning.
            if saw_newer || n < BATCH {
                break;
            }
            start = last_key;
            start.push(0);
            if start >= end_exclusive.0 {
                break;
            }
        }
        Ok(deleted)
    }

    fn delete_range(&self, mut start: Vec<u8>, end_exclusive: HotKey) -> Result<usize, LedgerError> {
        const BATCH: usize = 2_000;
        let mut deleted = 0usize;
        loop {
            let page = self
                .store
                .scan_range(&HotKey(start.clone()), Some(&end_exclusive), BATCH)
                .map_err(|error| LedgerError::Projection(format!("journal prune scan: {error}")))?;
            if page.is_empty() {
                break;
            }
            let Some(last_key) = page.last().map(|(k, _)| k.0.clone()) else {
                break;
            };
            let ops: Vec<(HotKey, Option<HotValue>)> =
                page.into_iter().map(|(key, _)| (key, None)).collect();
            let n = ops.len();
            self.store
                .write_batch(&ops)
                .map_err(|error| LedgerError::Projection(format!("journal prune batch: {error}")))?;
            deleted = deleted.saturating_add(n);
            if n < BATCH {
                break;
            }
            start = last_key;
            start.push(0);
            if start >= end_exclusive.0 {
                break;
            }
        }
        Ok(deleted)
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

#[cfg(test)]
mod tests {
    use super::*;
    use nai_lattice_hotstore::HotStoreError;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    #[derive(Debug, Default)]
    struct MemHotStore(Mutex<BTreeMap<Vec<u8>, Vec<u8>>>);

    impl HotStore for MemHotStore {
        fn get(&self, key: &HotKey) -> Result<Option<HotValue>, HotStoreError> {
            Ok(self.0.lock().unwrap().get(&key.0).cloned().map(HotValue))
        }
        fn put(&self, key: &HotKey, value: &HotValue) -> Result<(), HotStoreError> {
            self.0.lock().unwrap().insert(key.0.clone(), value.0.clone());
            Ok(())
        }
        fn delete(&self, key: &HotKey) -> Result<bool, HotStoreError> {
            Ok(self.0.lock().unwrap().remove(&key.0).is_some())
        }
        fn exists(&self, key: &HotKey) -> Result<bool, HotStoreError> {
            Ok(self.0.lock().unwrap().contains_key(&key.0))
        }
        fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<HotKey>, HotStoreError> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .map(HotKey)
                .collect())
        }
        fn scan_range(
            &self,
            start: &HotKey,
            end_exclusive: Option<&HotKey>,
            limit: usize,
        ) -> Result<Vec<(HotKey, HotValue)>, HotStoreError> {
            let guard = self.0.lock().unwrap();
            let mut out = Vec::new();
            for (k, v) in guard.range(start.0.clone()..) {
                if let Some(end) = end_exclusive {
                    if k >= &end.0 {
                        break;
                    }
                }
                out.push((HotKey(k.clone()), HotValue(v.clone())));
                if out.len() >= limit {
                    break;
                }
            }
            Ok(out)
        }
        fn write_batch(&self, ops: &[(HotKey, Option<HotValue>)]) -> Result<(), HotStoreError> {
            let mut guard = self.0.lock().unwrap();
            for (k, v) in ops {
                match v {
                    Some(val) => {
                        guard.insert(k.0.clone(), val.0.clone());
                    }
                    None => {
                        guard.remove(&k.0);
                    }
                }
            }
            Ok(())
        }
    }

    #[test]
    fn prune_keeping_tail_reclaims_old_events_and_legacy_time_dim_keys() {
        let store = Arc::new(MemHotStore::default());
        let journal = DurableTemporalJournal::new(store.clone(), "multi-dim");
        let metas: Vec<EventMeta> = (1..=10)
            .map(|seq| EventMeta {
                seq,
                event_id: None,
                ts_ms: 1_700_000_000_000 + seq as i64,
                ingest_ts_ms: 1_700_000_000_000 + seq as i64,
                namespace: "observability.log.v1".to_string(),
                entity_id: None,
                event_type: "log.record".to_string(),
                producer_app: "test".to_string(),
                correlation_id: None,
                component: None,
                level: None,
                operation: None,
                trace_id: None,
                span_id: None,
                request_id: None,
                caller: None,
                callee: None,
                message: None,
                record: None,
            })
            .collect();
        journal.append(&metas).unwrap();
        // Inject legacy `time/` and `dim/` keys as older versions did.
        store
            .put(&HotKey(b"multi-dim/time/0001".to_vec()), &HotValue(b"1".to_vec()))
            .unwrap();
        store
            .put(&HotKey(b"multi-dim/dim/ns/0001".to_vec()), &HotValue(b"1".to_vec()))
            .unwrap();

        let pruned = journal.prune_keeping_tail(4).unwrap();
        // Applied=10, retain=4 => cutoff_seq=6 => deletes seq 1..=5 (5) + 2 legacy keys = 7.
        assert_eq!(pruned, 7);
        assert!(store.scan_prefix(b"multi-dim/time/").unwrap().is_empty());
        assert!(store.scan_prefix(b"multi-dim/dim/").unwrap().is_empty());
        assert!(store.exists(&HotKey(b"multi-dim/checkpoint".to_vec())).unwrap());
        assert_eq!(store.scan_prefix(b"multi-dim/event/").unwrap().len(), 5);
    }

    #[test]
    fn prune_keeping_tail_or_before_drops_pre_release_rows() {
        let store = Arc::new(MemHotStore::default());
        let journal = DurableTemporalJournal::new(store.clone(), "multi-dim");
        let metas: Vec<EventMeta> = (1..=6)
            .map(|seq| EventMeta {
                seq,
                event_id: None,
                ts_ms: if seq <= 4 { 1_000 } else { 5_000 },
                ingest_ts_ms: if seq <= 4 { 1_000 } else { 5_000 },
                namespace: "observability.log.v1".to_string(),
                entity_id: None,
                event_type: "log.record".to_string(),
                producer_app: "test".to_string(),
                correlation_id: None,
                component: None,
                level: None,
                operation: None,
                trace_id: None,
                span_id: None,
                request_id: None,
                caller: None,
                callee: None,
                message: None,
                record: None,
            })
            .collect();
        journal.append(&metas).unwrap();

        let pruned = journal
            .prune_keeping_tail_or_before(100, Some(3_000))
            .unwrap();
        assert_eq!(pruned, 4);
        assert!(store.exists(&HotKey(b"multi-dim/checkpoint".to_vec())).unwrap());
        assert_eq!(store.scan_prefix(b"multi-dim/event/").unwrap().len(), 2);
    }
}


