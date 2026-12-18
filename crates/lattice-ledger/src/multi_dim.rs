//! Multi-dimensional datalake index — a materialized CQRS projection over the
//! canonical event ledger (CTO-architecture sign-off, 2026-11-18): SurrealKV /
//! the event store stays authoritative; query accelerators live as READ-side
//! projections with their own bulkhead lock, never in the write-path append
//! mutex. Each dimension is a sorted key (B-tree) mapping a dimension value +
//! sequence into the shared event metadata, so first-class queries by
//! time-range / namespace / entity / type / producer / correlation run without
//! scanning the whole ledger.
//!
//! Durability: an atomic checkpoint persists `applied_high_water` + the key
//! sets. On restart we resume replay from the durable cursor (O(restart-delta),
//! not a cold full scan). Replay is idempotent: `sync` only ever ingests events
//! with `runtime_sequence > applied_high_water`, so a retry never duplicates.
//!
//! CTO guardrails honoured here:
//! - every lookup uses the projection's OWN `RwLock`/`Mutex` (bulkhead);
//! - we never lock the ledger append path;
//! - the key sets are owned BY this read model, so "remove a read index out of
//!   the write-path ActiveWriter mutex" (#3) stays true by construction.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use nai_lattice_core::CanonicalEvent;
use nai_lattice_hotstore::HotStore;
use crate::temporal_journal::{DurableTemporalJournal, RecoveryReport};
use crate::LedgerError;

/// A lightweight, queryable projection of the canonical events we index.
///
/// We deliberately store only the fields needed for cross-dimension lookups and
/// cursor recovery (the full payload stays authoritative in the ledger). This
/// keeps the snapshot delta tiny and the replay cheap.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct EventMeta {
    pub seq: u64,
    #[serde(default)]
    pub event_id: Option<String>,
    /// Source event timestamp in ms (fallback to ingestion time if the record has no
    /// append timestamp). This is the analytical ordering key.
    pub ts_ms: i64,
    /// Ledger ingestion timestamp; never invents producer time.
    #[serde(default)]
    pub ingest_ts_ms: i64,
    pub namespace: String,
    pub entity_id: Option<String>,
    pub event_type: String,
    pub producer_app: String,
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub component: Option<String>,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub operation: Option<String>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub span_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub caller: Option<String>,
    #[serde(default)]
    pub callee: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    /// Canonical payload bytes decoded as JSON. The ledger remains
    /// authoritative; this is the indexed read copy returned to the dashboard.
    #[serde(default)]
    pub record: Option<serde_json::Value>,
}

/// A per-dimension key row: ts_ms -> append-ordered seqs of events that fall on
/// that (dim-key, ts) pair. Keeping ts as the B-tree order key makes the hot
/// "newest N for a key" query O(log rows + N) instead of collecting every match
/// and re-sorting (which a flat seq-set forced — the 250x scanner in the first
/// benchmark run). Values within a single ts are in append (seq) order.
type DimRow = BTreeMap<i64, Vec<u64>>;

/// Serialized checkpoint: the durable cursor + the key sets. Written atomically
/// (tmp + rename) so a crash never leaves a torn index.
const PROJECTION_SCHEMA_VERSION: u32 = 2;

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct Checkpoint {
    #[serde(default)]
    schema_version: u32,
    applied_high_water: u64,
    // dimension -> (key -> ts-ordered seq rows)
    by_namespace: BTreeMap<String, DimRow>,
    by_entity: BTreeMap<String, DimRow>,
    by_event_type: BTreeMap<String, DimRow>,
    by_producer: BTreeMap<String, DimRow>,
    by_correlation: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_component: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_level: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_operation: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_trace: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_span: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_request: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_caller: BTreeMap<String, DimRow>,
    #[serde(default)]
    by_callee: BTreeMap<String, DimRow>,
    // time bucket (5-min) -> ts-ordered seq rows; enables pure time-range scans
    by_time_bucket: BTreeMap<u64, DimRow>,
    // seq -> metadata (shared across all dimensions)
    events: BTreeMap<u64, EventMeta>,
    /// Approximate resident bytes of the retained hot window (metadata +
    /// dimension rows). Recomputed after recovery/pruning; used to enforce the
    /// byte budget independently of the event cap.
    #[serde(default)]
    approx_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dimension {
    Namespace,
    Entity,
    EventType,
    Producer,
    Correlation,
    Component,
    Level,
    Operation,
    Trace,
    Span,
    Request,
    Caller,
    Callee,
}

/// Compound indexed query. Empty string filters are treated as absent.
#[derive(Debug, Clone, Default)]
pub struct EventQuery {
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub after_seq: Option<u64>,
    pub limit: usize,
    pub namespace: Option<String>,
    /// Namespace allow-list for merged dashboard reads.
    pub namespaces: Option<Vec<String>>,
    pub entity_id: Option<String>,
    pub producer: Option<String>,
    pub correlation_id: Option<String>,
    pub component: Option<String>,
    /// Minimum severity (trace..error), matching the dashboard contract.
    pub level_min: Option<String>,
    pub event_type: Option<String>,
    pub operation: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub request_id: Option<String>,
    pub caller: Option<String>,
    pub callee: Option<String>,
    pub q: Option<String>,
}

/// Exact bucketed aggregation request. A window (`since_ms` + `until_ms`) is
/// mandatory; the caller owns the display resolution via `bucket_ms`.
#[derive(Debug, Clone, Default)]
pub struct AggregationQuery {
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub bucket_ms: i64,
    pub namespace: Option<String>,
    pub component: Option<String>,
    pub event_type: Option<String>,
    pub operation: Option<String>,
    pub level_min: Option<String>,
    pub group_by: Option<Dimension>,
    pub max_buckets: usize,
    pub max_groups: usize,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct AggregationBucket {
    pub bucket_start_ms: i64,
    pub bucket_end_ms: i64,
    pub count: u64,
    pub error_count: u64,
    pub warn_count: u64,
    /// Events whose ingestion time was after this bucket closed. They are
    /// still counted in their source-time bucket.
    pub late_count: u64,
    pub first_ts_ms: Option<i64>,
    pub last_ts_ms: Option<i64>,
    /// False for an explicit zero bucket; the range is still represented.
    pub observed: bool,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct AggregationGroup {
    pub key: String,
    pub count: u64,
    pub error_count: u64,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct AggregationResult {
    pub schema: u32,
    pub from_ms: i64,
    pub until_ms: i64,
    pub bucket_ms: i64,
    pub total: u64,
    pub error_count: u64,
    pub warn_count: u64,
    pub late_events: u64,
    pub applied_sequence: u64,
    /// True: counts come from the exact materialized index, not a sample.
    pub exact: bool,
    pub truncated: bool,
    /// Always null until canonical events index a duration field. Declared
    /// explicitly instead of shipping a guessed or sampled percentile.
    pub latency: Option<serde_json::Value>,
    pub buckets: Vec<AggregationBucket>,
    pub groups: Vec<AggregationGroup>,
}

impl Dimension {
    pub fn from_wire(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "namespace" => Some(Self::Namespace),
            "entity" | "entity_id" => Some(Self::Entity),
            "event_type" | "type" => Some(Self::EventType),
            "producer" => Some(Self::Producer),
            "correlation" | "correlation_id" => Some(Self::Correlation),
            "component" => Some(Self::Component),
            "level" | "severity" => Some(Self::Level),
            "operation" => Some(Self::Operation),
            "trace" | "trace_id" => Some(Self::Trace),
            "span" | "span_id" => Some(Self::Span),
            "request" | "request_id" => Some(Self::Request),
            "caller" => Some(Self::Caller),
            "callee" => Some(Self::Callee),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Namespace => "namespace",
            Self::Entity => "entity",
            Self::EventType => "event_type",
            Self::Producer => "producer",
            Self::Correlation => "correlation",
            Self::Component => "component",
            Self::Level => "level",
            Self::Operation => "operation",
            Self::Trace => "trace",
            Self::Span => "span",
            Self::Request => "request",
            Self::Caller => "caller",
            Self::Callee => "callee",
        }
    }
}

fn level_rank(level: &str) -> i32 {
    match level {
        "trace" => 0,
        "debug" => 1,
        "info" => 2,
        "warn" => 3,
        "error" => 4,
        _ => -1,
    }
}

/// A 5-minute quantum for the time dimension.
const TIME_BUCKET_MS: i64 = 300_000;

fn time_bucket(ts_ms: i64) -> u64 {
    (ts_ms.div_euclid(TIME_BUCKET_MS).max(0)) as u64
}

fn non_empty_str(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn json_str(value: Option<&serde_json::Value>) -> Option<String> {
    non_empty_str(value.and_then(serde_json::Value::as_str))
}

/// Build the indexed read copy from one canonical event.
///
/// Source time is the producer `ts_ms` when recorded; the ledger append time is
/// retained separately as `ingest_ts_ms`. This is what makes late/out-of-order
/// evidence land in its real historical interval instead of the ingestion time.
fn apply_meta(cp: &mut Checkpoint, meta: &EventMeta) {
    let seq = meta.seq;
    let ts = meta.ts_ms;
    cp.events.insert(seq, meta.clone());
    cp.by_namespace
        .entry(meta.namespace.clone())
        .or_default()
        .entry(ts)
        .or_insert_with(Vec::new)
        .push(seq);
    if let Some(value) = &meta.entity_id {
        cp.by_entity.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    cp.by_event_type
        .entry(meta.event_type.clone())
        .or_default()
        .entry(ts)
        .or_insert_with(Vec::new)
        .push(seq);
    cp.by_producer
        .entry(meta.producer_app.clone())
        .or_default()
        .entry(ts)
        .or_insert_with(Vec::new)
        .push(seq);
    if let Some(value) = &meta.correlation_id {
        cp.by_correlation.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.component {
        cp.by_component.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.level {
        cp.by_level.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.operation {
        cp.by_operation.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.trace_id {
        cp.by_trace.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.span_id {
        cp.by_span.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.request_id {
        cp.by_request.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.caller {
        cp.by_caller.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    if let Some(value) = &meta.callee {
        cp.by_callee.entry(value.clone()).or_default().entry(ts).or_insert_with(Vec::new).push(seq);
    }
    cp.by_time_bucket
        .entry(time_bucket(ts))
        .or_default()
        .entry(ts)
        .or_insert_with(Vec::new)
        .push(seq);
}

pub(crate) fn extract_meta(ev: &CanonicalEvent) -> EventMeta {
    let record = serde_json::from_slice::<serde_json::Value>(&ev.payload_bytes).ok();
    let payload = record.as_ref();
    let event = payload.and_then(|value| value.get("event"));
    let extras = payload.and_then(|value| value.get("extras"));
    let source_ts = payload
        .and_then(|value| value.get("ts_ms"))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(ev.timestamp_utc_ms);
    let trace_id = json_str(payload.and_then(|value| value.get("trace_id")))
        .or_else(|| {
            json_str(event.and_then(|value| value.get("traceId").or_else(|| value.get("trace_id"))))
        })
        .or_else(|| non_empty_str(ev.correlation_id.as_deref()));
    let caller = json_str(payload.and_then(|value| value.get("caller")))
        .or_else(|| json_str(extras.and_then(|value| value.get("caller"))))
        .or_else(|| non_empty_str(Some(ev.producer_app.as_str())));
    let span_id = json_str(payload.and_then(|value| value.get("span_id")))
        .or_else(|| json_str(extras.and_then(|value| value.get("span_id"))))
        .or_else(|| {
            json_str(event.and_then(|value| value.get("spanId").or_else(|| value.get("span_id"))))
        });
    let operation = json_str(payload.and_then(|value| value.get("operation")))
        .or_else(|| json_str(extras.and_then(|value| value.get("operation"))))
        .or_else(|| {
            json_str(event.and_then(|value| {
                value
                    .get("operation")
                    .or_else(|| value.get("eventType"))
                    .or_else(|| value.get("event_type"))
            }))
        });
    EventMeta {
        seq: ev.runtime_sequence,
        event_id: Some(ev.event_id.to_string()),
        ts_ms: source_ts,
        ingest_ts_ms: ev.timestamp_utc_ms,
        namespace: ev.namespace.clone(),
        entity_id: ev.entity_id.clone().map(|g| g.to_string()),
        event_type: ev.event_type.clone(),
        producer_app: ev.producer_app.clone(),
        correlation_id: ev.correlation_id.clone(),
        component: json_str(payload.and_then(|value| value.get("component")))
            .or_else(|| json_str(payload.and_then(|value| value.get("source"))))
            .or_else(|| non_empty_str(Some(ev.producer_app.as_str()))),
        level: json_str(payload.and_then(|value| value.get("level"))),
        operation,
        trace_id,
        span_id,
        request_id: json_str(payload.and_then(|value| value.get("request_id")))
            .or_else(|| json_str(extras.and_then(|value| value.get("request_id")))),
        caller,
        callee: json_str(payload.and_then(|value| value.get("callee")))
            .or_else(|| json_str(extras.and_then(|value| value.get("callee")))),
        message: json_str(payload.and_then(|value| value.get("message"))),
        // MEMORY BOUND (P0): do NOT retain the decoded payload in every
        // EventMeta. At ~192k events the duplicate JSON copies alone reached
        // ~1.2 GB of process memory. The ledger is authoritative and the
        // read-side seq→offset reader can re-fetch one payload in O(1); the
        // projection keeps only indexed metadata. `EventMeta.record` remains
        // for backward-compatible journal decoding, but new metadata is compact.
        record: None,
    }
}

fn first_dimension(query: &EventQuery) -> Option<(Dimension, &str)> {
    let candidates: [(Dimension, Option<&str>); 12] = [
        (Dimension::Trace, query.trace_id.as_deref()),
        (Dimension::Span, query.span_id.as_deref()),
        (Dimension::Request, query.request_id.as_deref()),
        (Dimension::Operation, query.operation.as_deref()),
        (Dimension::Component, query.component.as_deref()),
        (Dimension::Caller, query.caller.as_deref()),
        (Dimension::Callee, query.callee.as_deref()),
        (Dimension::EventType, query.event_type.as_deref()),
        (Dimension::Namespace, query.namespace.as_deref()),
        (Dimension::Entity, query.entity_id.as_deref()),
        (Dimension::Producer, query.producer.as_deref()),
        (Dimension::Correlation, query.correlation_id.as_deref()),
    ];
    candidates.into_iter().find_map(|(dimension, value)| {
        value
            .filter(|value| !value.trim().is_empty())
            .map(|value| (dimension, value))
    })
}

fn dimension_row<'a>(cp: &'a Checkpoint, dimension: Dimension, value: &str) -> Option<&'a DimRow> {
    match dimension {
        Dimension::Namespace => cp.by_namespace.get(value),
        Dimension::Entity => cp.by_entity.get(value),
        Dimension::EventType => cp.by_event_type.get(value),
        Dimension::Producer => cp.by_producer.get(value),
        Dimension::Correlation => cp.by_correlation.get(value),
        Dimension::Component => cp.by_component.get(value),
        Dimension::Level => cp.by_level.get(value),
        Dimension::Operation => cp.by_operation.get(value),
        Dimension::Trace => cp.by_trace.get(value),
        Dimension::Span => cp.by_span.get(value),
        Dimension::Request => cp.by_request.get(value),
        Dimension::Caller => cp.by_caller.get(value),
        Dimension::Callee => cp.by_callee.get(value),
    }
}

fn dimension_value(meta: &EventMeta, dimension: Dimension) -> Option<&str> {
    match dimension {
        Dimension::Namespace => Some(meta.namespace.as_str()),
        Dimension::Entity => meta.entity_id.as_deref(),
        Dimension::EventType => Some(meta.event_type.as_str()),
        Dimension::Producer => Some(meta.producer_app.as_str()),
        Dimension::Correlation => meta.correlation_id.as_deref(),
        Dimension::Component => meta.component.as_deref(),
        Dimension::Level => meta.level.as_deref(),
        Dimension::Operation => meta.operation.as_deref(),
        Dimension::Trace => meta.trace_id.as_deref(),
        Dimension::Span => meta.span_id.as_deref(),
        Dimension::Request => meta.request_id.as_deref(),
        Dimension::Caller => meta.caller.as_deref(),
        Dimension::Callee => meta.callee.as_deref(),
    }
}

fn collect_row(row: &DimRow, from: i64, to: i64, out: &mut Vec<u64>) {
    for (ts, seqs) in row.range(from..=to) {
        let _ = ts;
        out.extend(seqs.iter().copied());
    }
}

fn exact(actual: Option<&str>, expected: Option<&str>) -> bool {
    match expected {
        None => true,
        Some(expected) => actual == Some(expected),
    }
}

fn meta_matches(meta: &EventMeta, query: &EventQuery) -> bool {
    if let Some(since) = query.since_ms {
        if meta.ts_ms < since {
            return false;
        }
    }
    if let Some(until) = query.until_ms {
        if meta.ts_ms > until {
            return false;
        }
    }
    if let Some(after) = query.after_seq {
        if meta.seq <= after {
            return false;
        }
    }
    if let Some(namespaces) = query.namespaces.as_ref() {
        if !namespaces.iter().any(|namespace| namespace == &meta.namespace) {
            return false;
        }
    }
    if !exact(Some(meta.namespace.as_str()), query.namespace.as_deref())
        || !exact(meta.entity_id.as_deref(), query.entity_id.as_deref())
        || !exact(Some(meta.producer_app.as_str()), query.producer.as_deref())
        || !exact(meta.correlation_id.as_deref(), query.correlation_id.as_deref())
        || !exact(meta.component.as_deref(), query.component.as_deref())
        || !exact(Some(meta.event_type.as_str()), query.event_type.as_deref())
        || !exact(meta.operation.as_deref(), query.operation.as_deref())
        || !exact(meta.trace_id.as_deref(), query.trace_id.as_deref())
        || !exact(meta.span_id.as_deref(), query.span_id.as_deref())
        || !exact(meta.request_id.as_deref(), query.request_id.as_deref())
        || !exact(meta.caller.as_deref(), query.caller.as_deref())
        || !exact(meta.callee.as_deref(), query.callee.as_deref())
    {
        return false;
    }
    if let Some(minimum) = query.level_min.as_deref() {
        let actual = meta.level.as_deref().unwrap_or("");
        if level_rank(actual) < level_rank(minimum) {
            return false;
        }
    }
    if let Some(needle) = query.q.as_deref() {
        let needle = needle.trim().to_ascii_lowercase();
        if !needle.is_empty() {
            let message = meta.message.as_deref().unwrap_or("").to_ascii_lowercase();
            if !message.contains(&needle) {
                return false;
            }
        }
    }
    true
}

/// Multi-dimensional index over the canonical ledger (CQRS read projection).
///
/// `open_with_checkpoint` restores the durable cursor + keys on start; callers
/// run a supervised `sync` (`after = applied_high_water`) to catch up. Queries
/// are pure read-side and never block the ledger append path.
pub struct MultiDimIndex {
    inner: RwLock<Checkpoint>,
    checkpoint_path: Option<PathBuf>,
    snapshot_every: u64,
    since_snapshot: AtomicU64,
    journal: Option<Arc<DurableTemporalJournal>>,
    recovery_report: Option<RecoveryReport>,
    /// Bound on the hot in-memory analytical window. The durable journal keeps
    /// full history; this cap only prevents the queryable RAM index from growing
    /// without limit on an always-on host. `usize::MAX` disables pruning (tests).
    max_events: usize,
    /// Approximate resident-byte budget for the hot window, enforced in addition
    /// to `max_events`. `usize::MAX` disables the byte-only trigger.
    max_bytes: usize,
}

/// Default hot-window bound for the in-memory multi-dimensional index. 4k
/// events is the measured point that keeps an always-on host inside its idle
/// memory/CPU budget while retaining a useful recent analytical window (~2-3h
/// at typical NAI OS log rates). Full history remains durable in the journal;
/// raise this with `NAI_LATTICE_MULTIDIM_MAX_EVENTS` on analytical workstations
/// that accept a larger RAM footprint.
pub const DEFAULT_MAX_INDEXED_EVENTS: usize = 4_096;

/// Default approximate resident-byte budget for the hot window. The event cap
/// is the primary bound; this catches unusually large messages/metadata before
/// they can inflate RSS.
pub const DEFAULT_MAX_INDEXED_BYTES: usize = 64 * 1024 * 1024;
const MIN_INDEXED_EVENTS: usize = 256;
const MAX_INDEXED_EVENTS: usize = 1_000_000;
const MIN_INDEXED_BYTES: usize = 1024 * 1024;
const MAX_INDEXED_BYTES: usize = 512 * 1024 * 1024;

fn parse_max_indexed_events(raw: Option<&str>) -> usize {
    raw.and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|value| (MIN_INDEXED_EVENTS..=MAX_INDEXED_EVENTS).contains(value))
        .unwrap_or(DEFAULT_MAX_INDEXED_EVENTS)
}

fn parse_max_indexed_bytes(raw: Option<&str>) -> usize {
    raw.and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|value| (MIN_INDEXED_BYTES..=MAX_INDEXED_BYTES).contains(value))
        .unwrap_or(DEFAULT_MAX_INDEXED_BYTES)
}

fn configured_max_indexed_events() -> usize {
    parse_max_indexed_events(std::env::var("NAI_LATTICE_MULTIDIM_MAX_EVENTS").ok().as_deref())
}

fn configured_max_indexed_bytes() -> usize {
    parse_max_indexed_bytes(std::env::var("NAI_LATTICE_MULTIDIM_MAX_BYTES").ok().as_deref())
}

fn prune_dimension(map: &mut BTreeMap<String, DimRow>, cutoff: u64) {
    map.retain(|_, row| {
        row.retain(|_, seqs| {
            seqs.retain(|seq| *seq >= cutoff);
            !seqs.is_empty()
        });
        !row.is_empty()
    });
}

fn prune_bucket_dimension(map: &mut BTreeMap<u64, DimRow>, cutoff: u64) {
    map.retain(|_, row| {
        row.retain(|_, seqs| {
            seqs.retain(|seq| *seq >= cutoff);
            !seqs.is_empty()
        });
        !row.is_empty()
    });
}

fn estimate_meta_bytes(meta: &EventMeta) -> u64 {
    let mut bytes = std::mem::size_of::<EventMeta>() as u64
        + meta.namespace.len() as u64
        + meta.event_type.len() as u64
        + meta.producer_app.len() as u64;
    for value in [
        &meta.event_id,
        &meta.entity_id,
        &meta.correlation_id,
        &meta.component,
        &meta.level,
        &meta.operation,
        &meta.trace_id,
        &meta.span_id,
        &meta.request_id,
        &meta.caller,
        &meta.callee,
        &meta.message,
    ] {
        if let Some(value) = value {
            bytes = bytes.saturating_add(value.len() as u64);
        }
    }
    if let Some(record) = &meta.record {
        bytes = bytes.saturating_add(record.to_string().len() as u64);
    }
    bytes
}

fn estimate_dimension_bytes(map: &BTreeMap<String, DimRow>) -> u64 {
    let mut bytes = 0u64;
    for (key, row) in map {
        bytes = bytes
            .saturating_add(key.len() as u64)
            .saturating_add(16);
        for seqs in row.values() {
            bytes = bytes
                .saturating_add(16) // ts key + B-tree entry
                .saturating_add(16) // Vec header
                .saturating_add((seqs.capacity() as u64).saturating_mul(8));
        }
    }
    bytes
}

fn estimate_checkpoint_bytes(cp: &Checkpoint) -> u64 {
    let mut bytes = cp
        .events
        .values()
        .map(estimate_meta_bytes)
        .fold(0u64, |acc, value| acc.saturating_add(value));
    for map in [
        &cp.by_namespace,
        &cp.by_entity,
        &cp.by_event_type,
        &cp.by_producer,
        &cp.by_correlation,
        &cp.by_component,
        &cp.by_level,
        &cp.by_operation,
        &cp.by_trace,
        &cp.by_span,
        &cp.by_request,
        &cp.by_caller,
        &cp.by_callee,
    ] {
        bytes = bytes.saturating_add(estimate_dimension_bytes(map));
    }
    for row in cp.by_time_bucket.values() {
        for seqs in row.values() {
            bytes = bytes
                .saturating_add(16)
                .saturating_add(16)
                .saturating_add((seqs.capacity() as u64).saturating_mul(8));
        }
    }
    bytes
}

fn refresh_approx_bytes(cp: &mut Checkpoint) {
    cp.approx_bytes = estimate_checkpoint_bytes(cp);
}

/// Trim the checkpoint to the newest `max_events` events and/or `max_bytes`
/// approximate resident bytes. Called in batches so its O(dimension entries)
/// walk is amortized, not per append.
fn prune_if_needed(cp: &mut Checkpoint, max_events: usize, max_bytes: usize) {
    refresh_approx_bytes(cp);
    if (max_events == usize::MAX && max_bytes == usize::MAX) || cp.events.is_empty() {
        return;
    }
    let mut effective_max = max_events;
    if max_bytes != usize::MAX {
        let average = (cp.approx_bytes / cp.events.len() as u64).max(1);
        let byte_max = (max_bytes as u64 / average).max(1) as usize;
        effective_max = effective_max.min(byte_max);
    }
    let batch = (effective_max / 4).max(64);
    let under_event_budget = cp.events.len() <= effective_max.saturating_add(batch);
    let under_byte_budget = max_bytes == usize::MAX || cp.approx_bytes <= max_bytes as u64;
    if under_event_budget && under_byte_budget {
        return;
    }
    let Some((cutoff, _)) = cp.events.iter().rev().nth(effective_max.saturating_sub(1)) else {
        return;
    };
    let cutoff = *cutoff;
    prune_to_seq_cutoff(cp, cutoff);
}

fn prune_to_seq_cutoff(cp: &mut Checkpoint, cutoff: u64) {
    cp.events = cp.events.split_off(&cutoff);
    prune_dimension(&mut cp.by_namespace, cutoff);
    prune_dimension(&mut cp.by_entity, cutoff);
    prune_dimension(&mut cp.by_event_type, cutoff);
    prune_dimension(&mut cp.by_producer, cutoff);
    prune_dimension(&mut cp.by_correlation, cutoff);
    prune_dimension(&mut cp.by_component, cutoff);
    prune_dimension(&mut cp.by_level, cutoff);
    prune_dimension(&mut cp.by_operation, cutoff);
    prune_dimension(&mut cp.by_trace, cutoff);
    prune_dimension(&mut cp.by_span, cutoff);
    prune_dimension(&mut cp.by_request, cutoff);
    prune_dimension(&mut cp.by_caller, cutoff);
    prune_dimension(&mut cp.by_callee, cutoff);
    prune_bucket_dimension(&mut cp.by_time_bucket, cutoff);
    refresh_approx_bytes(cp);
}

impl Default for MultiDimIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl MultiDimIndex {
    /// A fresh, in-memory index (used by tests and callers that forward to a
    /// checkpoint synchronously).
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(Checkpoint::default()),
            checkpoint_path: None,
            snapshot_every: 1024,
            since_snapshot: AtomicU64::new(0),
            journal: None,
            recovery_report: None,
            max_events: usize::MAX,
            max_bytes: usize::MAX,
        }
    }

    /// Set the hot-window bound explicitly (tests / acceptance measurements).
    pub fn with_max_events(mut self, max_events: usize) -> Self {
        self.max_events = max_events.max(1);
        self
    }

    /// Set the approximate resident-byte budget explicitly.
    pub fn with_max_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bytes = max_bytes.max(1);
        self
    }

    /// The configured hot-window bound (`usize::MAX` means unbounded).
    pub fn max_events(&self) -> usize {
        self.max_events
    }

    /// The configured approximate resident-byte budget.
    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    /// Approximate resident bytes of the retained hot window.
    pub fn approx_bytes(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .approx_bytes
    }

    /// Open a durable projection backed by a `HotStore`. Recovery streams the
    /// compact keyed journal page-by-page into the index; it never materializes
    /// the full 10M-event metadata vector and never sorts it. The journal
    /// checkpoint supplies the authoritative cursor after replay.
    pub fn open_durable(store: Arc<dyn HotStore>, prefix: impl Into<String>) -> Self {
        let journal = Arc::new(DurableTemporalJournal::new(store, prefix));
        let max_events = configured_max_indexed_events();
        let max_bytes = configured_max_indexed_bytes();
        let mut index = Self::new()
            .with_max_events(max_events)
            .with_max_bytes(max_bytes);
        let mut pending_report = None;
        {
            let mut cp = index.inner.write().unwrap_or_else(|e| e.into_inner());
            let mut recovered = false;
            // Preferred: load only the newest hot window. This avoids replaying
            // the entire durable journal into RAM on every restart.
            if max_events != usize::MAX && journal.latest_checkpoint().is_ok() {
                if let Ok((checkpoint, report)) = journal.recover_tail(max_events, |page| {
                    for meta in page {
                        apply_meta(&mut cp, meta);
                    }
                    prune_if_needed(&mut cp, max_events, max_bytes);
                    Ok(())
                }) {
                    if report.events > 0 || checkpoint.indexed_events == 0 {
                        cp.applied_high_water =
                            cp.applied_high_water.max(checkpoint.applied_sequence);
                        cp.schema_version = PROJECTION_SCHEMA_VERSION;
                        prune_if_needed(&mut cp, max_events, max_bytes);
                        pending_report = Some(report);
                        recovered = true;
                    }
                }
            }
            if !recovered {
                // A failed tail attempt may have applied a prefix before the
                // error; reset so the full replay cannot duplicate dimension
                // rows for the same sequence.
                *cp = Checkpoint::default();
                if let Ok((checkpoint, report)) = journal.recover_stream(|page| {
                    for meta in page {
                        apply_meta(&mut cp, meta);
                    }
                    // Bound memory DURING recovery, not after materializing the
                    // whole journal. The durable journal still holds full history.
                    prune_if_needed(&mut cp, max_events, max_bytes);
                    Ok(())
                }) {
                    cp.applied_high_water = cp.applied_high_water.max(checkpoint.applied_sequence);
                    cp.schema_version = PROJECTION_SCHEMA_VERSION;
                    prune_if_needed(&mut cp, max_events, max_bytes);
                    pending_report = Some(report);
                }
            }
        }
        index.recovery_report = pending_report;
        index.journal = Some(journal);
        index
    }

    /// Phase timings from the last durable recovery, if this index was opened
    /// with `open_durable`. Intended for acceptance diagnostics.
    pub fn recovery_report(&self) -> Option<&RecoveryReport> {
        self.recovery_report.as_ref()
    }

    /// Open an index with a DURABLE checkpoint: restore `applied_high_water` +
    /// key sets so a restart only replays the delta newer than the cursor.
    pub fn open_with_checkpoint(path: PathBuf) -> Self {
        let max_events = configured_max_indexed_events();
        let max_bytes = configured_max_indexed_bytes();
        let m = Self::new()
            .with_max_events(max_events)
            .with_max_bytes(max_bytes);
        // Only assign the durable path on SUCCESS — a fresh/empty index must not
        // be pointed at a checkpoint file until we first persist one, otherwise a
        // later crash could restore from a partial file over a live projection.
        let mut restored = false;
        if let Ok(bytes) = std::fs::read(&path) {
            if let Ok(cp) = serde_json::from_slice::<Checkpoint>(&bytes) {
                let mut inner = m.inner.write().unwrap_or_else(|e| e.into_inner());
                *inner = cp;
                prune_if_needed(&mut inner, max_events, max_bytes);
                drop(inner);
                restored = true;
            }
        }
        if !restored {
            // Persist a clean baseline immediately so the checkpoint file exists
            // even if the source was absent/corrupt (mirrors the read-model).
            let _ = Self::persist(&path, &Checkpoint::default());
        }
        let m = Self {
            inner: m.inner,
            checkpoint_path: Some(path),
            snapshot_every: 1024,
            since_snapshot: AtomicU64::new(0),
            journal: None,
            recovery_report: None,
            max_events,
            max_bytes,
        };
        m
    }

    fn persist(path: &PathBuf, cp: &Checkpoint) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let bytes = serde_json::to_vec(cp).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::Other, format!("index encode: {e}"))
        })?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, &bytes)?;
        // Atomic commit: tmp -> final. On the first write the final may already
        // exist (a prior checkpoint); rename over it fails on Windows with
        // PermissionDenied, so remove-and-rename is our idempotent overwrite.
        match std::fs::rename(&tmp, path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                let _ = std::fs::remove_file(path);
                std::fs::rename(&tmp, path)
            }
            Err(e) => Err(e),
        }
    }

    /// The durable cursor — the highest ledger sequence reflected in this index.
    pub fn applied_sequence(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .applied_high_water
    }

    /// Replay the ledger delta since the applied high-water into this index
    /// (O(delta)). Safe to call from a single supervised worker; takes ONLY this
    /// model's own lock, never the ledger append lock.
    ///
    /// `scan` is supplied by the runner and must behave like
    /// `ledger.scan_events(&EventScanFilter{ after: Some(last), .. })`.
    pub fn sync<F>(&self, scan: F) -> Result<(), LedgerError>
    where
        F: FnOnce(u64) -> Result<Vec<CanonicalEvent>, LedgerError>,
    {
        let start = self.applied_sequence();
        let events = scan(start)?;
        if events.is_empty() {
            return Ok(());
        }
        let mut cp = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut last_seq = start;
        let mut applied_count = 0u64;
        let mut metas: Vec<EventMeta> = Vec::with_capacity(events.len());
        for ev in events {
            if ev.runtime_sequence <= last_seq {
                // Idempotent guard: never re-ingest an already-applied seq.
                continue;
            }
            if ev.runtime_sequence > last_seq {
                last_seq = ev.runtime_sequence;
            }
            let meta = extract_meta(&ev);
            apply_meta(&mut cp, &meta);
            metas.push(meta);
            applied_count += 1;
        }
        cp.applied_high_water = last_seq;
        cp.schema_version = PROJECTION_SCHEMA_VERSION;
        // Keep the queryable RAM window bounded; the journal below retains the
        // authoritative compact history for recovery.
        prune_if_needed(&mut cp, self.max_events, self.max_bytes);
        let n = self.since_snapshot.fetch_add(applied_count, Ordering::Relaxed) + applied_count;
        let journal = self.journal.clone();
        if n >= self.snapshot_every {
            self.since_snapshot.store(0, Ordering::Relaxed);
            // Only clone when there is a file to persist. The durable-journal
            // path has no `checkpoint_path`, and cloning the whole in-memory
            // checkpoint every `snapshot_every` events is O(N) per clone:
            // at 1M events that is hundreds of MB copied per second and the
            // projection becomes superlinear (observed: 17s -> 620s per 100k).
            if let Some(path) = &self.checkpoint_path {
                let cp_snapshot = cp.clone();
                drop(cp);
                let _ = Self::persist(path, &cp_snapshot);
            } else {
                drop(cp);
            }
        } else {
            drop(cp);
        }
        if let Some(journal) = journal {
            // Durable keys are published in one batch; the journal checkpoint is
            // written only after that batch succeeds, so it can never claim
            // records that were not durably indexed.
            journal.append(&metas)?;
        }
        Ok(())
    }

    /// Persist a checkpoint now (background worker). Bounded I/O; safe to call
    /// periodically.
    pub fn checkpoint(&self) -> std::io::Result<()> {
        let Some(p) = &self.checkpoint_path else {
            return Ok(());
        };
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner()).clone();
        Self::persist(p, &cp)
    }

    /// Resolve ordered sequences for a dimension + optional time range.
    fn resolve(
        &self,
        col: fn(&Checkpoint) -> &BTreeMap<String, DimRow>,
        value: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<u64> {
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let Some(row) = col(&cp).get(value) else {
            return Vec::new();
        };
        // Axial on the B-tree ts key: newest-first without collecting every match.
        // Optionally constrain to a ts window (the query's time range).
        let from_ts = time_from_ms.unwrap_or(i64::MIN);
        let to_ts = time_to_ms.unwrap_or(i64::MAX);
        let mut out: Vec<u64> = Vec::with_capacity(limit.min(64));
        // Iterate ts rows newest -> oldest (skip those strictly older than from or
        // newer than to), stepping through seqs in reverse (newest append first).
        for (ts, seqs) in row.range(..=to_ts).rev() {
            if *ts < from_ts {
                break;
            }
            for seq in seqs.iter().rev() {
                out.push(*seq);
                if out.len() >= limit {
                    return out;
                }
            }
        }
        out
    }

    /// First-class query: events in a namespace (optionally bounded to a time
    /// range), newest-first. Returns metadata (no payload) — payload remains in
    /// the authoritative ledger.
    pub fn query_namespace(
        &self,
        namespace: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        Self::resolve(self, |c| &c.by_namespace, namespace, time_from_ms, time_to_ms, limit)
            .into_iter()
            .filter_map(|s| self.meta(s))
            .collect()
    }

    /// First-class query: events for one entity URI, newest-first.
    pub fn query_entity(
        &self,
        entity: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        Self::resolve(self, |c| &c.by_entity, entity, time_from_ms, time_to_ms, limit)
            .into_iter()
            .filter_map(|s| self.meta(s))
            .collect()
    }

    /// First-class query: events of a type, newest-first.
    pub fn query_event_type(
        &self,
        event_type: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        Self::resolve(self, |c| &c.by_event_type, event_type, time_from_ms, time_to_ms, limit)
            .into_iter()
            .filter_map(|s| self.meta(s))
            .collect()
    }

    /// First-class query: events from a producer app, newest-first.
    pub fn query_producer(
        &self,
        producer: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        Self::resolve(self, |c| &c.by_producer, producer, time_from_ms, time_to_ms, limit)
            .into_iter()
            .filter_map(|s| self.meta(s))
            .collect()
    }

    /// First-class query: events on a correlation id (trace chain), newest-first.
    pub fn query_correlation(
        &self,
        correlation_id: &str,
        time_from_ms: Option<i64>,
        time_to_ms: Option<i64>,
        limit: usize,
    ) -> Vec<EventMeta> {
        Self::resolve(self, |c| &c.by_correlation, correlation_id, time_from_ms, time_to_ms, limit)
            .into_iter()
            .filter_map(|s| self.meta(s))
            .collect()
    }

    /// First-class query: events in a 5-minute time range (any dimension),
    /// newest-first. This enables "show me the whole window" without knowing a
    /// specific key.
    pub fn query_time_range(
        &self,
        time_from_ms: i64,
        time_to_ms: i64,
        limit: usize,
    ) -> Vec<EventMeta> {
        let (fb, tb) = (time_bucket(time_from_ms), time_bucket(time_to_ms));
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        // Newest-first over the (bucket, ts) ranges. Each bucket is a DimRow
        // (ts -> seqs), itself ts-ordered, so we walk buckets newest -> oldest and
        // within each bucket rows newest -> oldest until the window/limit is met.
        let mut out: Vec<u64> = Vec::with_capacity(limit.min(64));
        for (_bucket, dim) in cp.by_time_bucket.range(fb..=tb).rev() {
            for (_ts, seqs) in dim.iter().rev() {
                for seq in seqs.iter().rev() {
                    out.push(*seq);
                    if out.len() >= limit {
                        drop(cp);
                        return out
                            .into_iter()
                            .filter_map(|s| self.meta(s))
                            .collect();
                    }
                }
            }
        }
        drop(cp);
        out.into_iter().filter_map(|s| self.meta(s)).collect()
    }

    /// Compound indexed query over the projection.
    ///
    /// Candidate selection is driven by the most specific dimension row and its
    /// source-time interval; the remaining predicates are evaluated against the
    /// indexed metadata. Results are ordered by runtime sequence (the stable
    /// append identity) and bounded by the frozen applied high-water, so a
    /// concurrent append can never duplicate or move a page.
    pub fn query(&self, query: &EventQuery) -> Vec<EventMeta> {
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let snapshot = cp.applied_high_water;
        let from = query.since_ms.unwrap_or(i64::MIN);
        let to = query.until_ms.unwrap_or(i64::MAX);
        let after = query.after_seq.unwrap_or(0);
        let limit = query.limit.clamp(1, 1000);
        let mut candidates: Vec<u64> = Vec::new();
        if let Some((dim, value)) = first_dimension(query) {
            if let Some(row) = dimension_row(&cp, dim, value) {
                collect_row(row, from, to, &mut candidates);
            }
        } else {
            let (first_bucket, last_bucket) = (time_bucket(from), time_bucket(to));
            for (_, row) in cp.by_time_bucket.range(first_bucket..=last_bucket) {
                collect_row(row, from, to, &mut candidates);
            }
        }
        candidates.sort_unstable();
        let mut out = Vec::with_capacity(limit.min(64));
        for seq in candidates {
            if seq <= after || seq > snapshot {
                continue;
            }
            let Some(meta) = cp.events.get(&seq) else {
                continue;
            };
            if meta_matches(meta, query) {
                out.push(meta.clone());
                if out.len() >= limit {
                    break;
                }
            }
        }
        out
    }

    /// Exact bucketed aggregation over the materialized index.
    ///
    /// A window is required: aggregation never guesses one. Every bucket in the
    /// requested range is returned, including explicit zero buckets, so a chart
    /// can distinguish "no data" from "not requested". Counts are exact; there
    /// is no sampling and no approximate statistic. Late events (ingested after
    /// their bucket closed) are counted in their source-time bucket and also
    /// surfaced as `late_count`, so the correction is visible.
    pub fn aggregate(&self, query: &AggregationQuery) -> AggregationResult {
        const AGGREGATION_SCHEMA: u32 = 1;
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let (Some(from), Some(to)) = (query.since_ms, query.until_ms) else {
            return AggregationResult {
                schema: AGGREGATION_SCHEMA,
                truncated: true,
                exact: true,
                applied_sequence: cp.applied_high_water,
                ..Default::default()
            };
        };
        let bucket_ms = query.bucket_ms.max(1);
        let max_buckets = query.max_buckets.clamp(1, 10_000);
        let max_groups = query.max_groups.clamp(1, 256);
        let mut result = AggregationResult {
            schema: AGGREGATION_SCHEMA,
            from_ms: from,
            until_ms: to,
            bucket_ms,
            applied_sequence: cp.applied_high_water,
            exact: true,
            ..Default::default()
        };
        if from > to {
            return result;
        }

        // Pick the narrowest available dimension row; the post-filter below
        // enforces every remaining predicate exactly.
        let mut candidates: Vec<u64> = Vec::new();
        if let Some(value) = query.component.as_deref().filter(|value| !value.is_empty()) {
            if let Some(row) = cp.by_component.get(value) {
                collect_row(row, from, to, &mut candidates);
            }
        } else if let Some(value) = query.namespace.as_deref().filter(|value| !value.is_empty()) {
            if let Some(row) = cp.by_namespace.get(value) {
                collect_row(row, from, to, &mut candidates);
            }
        } else if let Some(value) = query.event_type.as_deref().filter(|value| !value.is_empty()) {
            if let Some(row) = cp.by_event_type.get(value) {
                collect_row(row, from, to, &mut candidates);
            }
        } else if let Some(value) = query.operation.as_deref().filter(|value| !value.is_empty()) {
            if let Some(row) = cp.by_operation.get(value) {
                collect_row(row, from, to, &mut candidates);
            }
        } else {
            let (first_bucket, last_bucket) = (time_bucket(from), time_bucket(to));
            for (_, row) in cp.by_time_bucket.range(first_bucket..=last_bucket) {
                collect_row(row, from, to, &mut candidates);
            }
        }
        candidates.sort_unstable();

        let filter = EventQuery {
            since_ms: Some(from),
            until_ms: Some(to),
            namespace: query.namespace.clone(),
            component: query.component.clone(),
            event_type: query.event_type.clone(),
            operation: query.operation.clone(),
            level_min: query.level_min.clone(),
            ..Default::default()
        };

        let first_bucket_start = from.div_euclid(bucket_ms).saturating_mul(bucket_ms);
        let last_bucket_start = to.div_euclid(bucket_ms).saturating_mul(bucket_ms);
        let bucket_count = ((last_bucket_start - first_bucket_start) / bucket_ms)
            .saturating_add(1) as usize;
        let mut buckets: BTreeMap<i64, AggregationBucket> = BTreeMap::new();
        if bucket_count <= max_buckets {
            for index in 0..bucket_count {
                let start = first_bucket_start + index as i64 * bucket_ms;
                buckets.insert(
                    start,
                    AggregationBucket {
                        bucket_start_ms: start,
                        bucket_end_ms: start + bucket_ms,
                        ..Default::default()
                    },
                );
            }
        } else {
            result.truncated = true;
        }

        let mut groups: BTreeMap<String, AggregationGroup> = BTreeMap::new();
        for seq in candidates {
            let Some(meta) = cp.events.get(&seq) else {
                continue;
            };
            if !meta_matches(meta, &filter) {
                continue;
            }
            result.total += 1;
            let level = meta.level.as_deref().unwrap_or("");
            let is_error = level == "error";
            let is_warn = level == "warn" || level == "warning";
            if is_error {
                result.error_count += 1;
            }
            if is_warn {
                result.warn_count += 1;
            }
            let start = meta.ts_ms.div_euclid(bucket_ms).saturating_mul(bucket_ms);
            let late = meta.ingest_ts_ms > start + bucket_ms;
            if late {
                result.late_events += 1;
            }
            if let Some(bucket) = buckets.get_mut(&start) {
                bucket.count += 1;
                bucket.observed = true;
                if is_error {
                    bucket.error_count += 1;
                }
                if is_warn {
                    bucket.warn_count += 1;
                }
                if late {
                    bucket.late_count += 1;
                }
                bucket.first_ts_ms = Some(
                    bucket
                        .first_ts_ms
                        .map_or(meta.ts_ms, |value| value.min(meta.ts_ms)),
                );
                bucket.last_ts_ms = Some(
                    bucket
                        .last_ts_ms
                        .map_or(meta.ts_ms, |value| value.max(meta.ts_ms)),
                );
            }
            if let Some(dimension) = query.group_by {
                let key = dimension_value(meta, dimension)
                    .unwrap_or("(none)")
                    .to_string();
                if let Some(group) = groups.get_mut(&key) {
                    group.count += 1;
                    if is_error {
                        group.error_count += 1;
                    }
                } else if groups.len() < max_groups {
                    groups.insert(
                        key.clone(),
                        AggregationGroup {
                            key,
                            count: 1,
                            error_count: u64::from(is_error),
                        },
                    );
                } else {
                    result.truncated = true;
                }
            }
        }
        result.buckets = buckets.into_values().collect();
        result.groups = groups.into_values().collect();
        result
    }

    /// Coverage snapshot for a query result: the frozen high-water plus the
    /// oldest/newest indexed source timestamps.
    pub fn coverage(&self) -> (u64, Option<(i64, i64)>, usize) {
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let first = cp.events.values().map(|meta| meta.ts_ms).min();
        let last = cp.events.values().map(|meta| meta.ts_ms).max();
        (cp.applied_high_water, first.zip(last), cp.events.len())
    }

    fn meta(&self, seq: u64) -> Option<EventMeta> {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .events
            .get(&seq)
            .cloned()
    }

    /// Total indexed events (diagnostics).
    pub fn len(&self) -> usize {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .events
            .len()
    }

    /// Per-dimension key counts (diagnostics / observability).
    pub fn dim_sizes(&self) -> BTreeMap<&'static str, usize> {
        let cp = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let mut m = BTreeMap::new();
        m.insert("namespace", cp.by_namespace.len());
        m.insert("entity", cp.by_entity.len());
        m.insert("event_type", cp.by_event_type.len());
        m.insert("producer", cp.by_producer.len());
        m.insert("correlation", cp.by_correlation.len());
        m.insert("time_bucket", cp.by_time_bucket.len());
        m.insert("events", cp.events.len());
        m
    }

    /// Prune derived HotStore journal rows older than the newest
    /// `retain_events` sequences.
    pub fn prune_journal_tail(&self, retain_events: usize) -> Result<usize, LedgerError> {
        let Some(journal) = &self.journal else {
            return Ok(0);
        };
        journal.prune_keeping_tail(retain_events)
    }

    /// Prune derived HotStore journal rows older than `retain_events` or
    /// `before_ingest_ms` (prior-release historical rows).
    pub fn prune_journal_tail_or_before(
        &self,
        retain_events: usize,
        before_ingest_ms: Option<i64>,
    ) -> Result<usize, LedgerError> {
        let Some(journal) = &self.journal else {
            return Ok(0);
        };
        journal.prune_keeping_tail_or_before(retain_events, before_ingest_ms)
    }

    /// Evict in-memory indexed events whose ingestion timestamp is strictly
    /// older than `cutoff_ms` while preserving `applied_high_water` and
    /// keeping `coverage` accurate.
    pub fn prune_before_timestamp(&self, cutoff_ms: i64) -> usize {
        if cutoff_ms <= 0 {
            return 0;
        }
        let mut cp = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let before = cp.events.len();
        if before == 0 {
            return 0;
        }
        let keep_from = cp
            .events
            .iter()
            .find(|(_, meta)| meta.ingest_ts_ms >= cutoff_ms)
            .map(|(seq, _)| *seq);
        match keep_from {
            Some(cutoff) => {
                if cp.events.keys().next().copied() == Some(cutoff) {
                    return 0;
                }
                prune_to_seq_cutoff(&mut cp, cutoff);
            }
            None => {
                let cutoff = cp.applied_high_water.saturating_add(1);
                prune_to_seq_cutoff(&mut cp, cutoff);
            }
        }
        before.saturating_sub(cp.events.len())
    }
}

/// Helper used by tests / bench to build a canonical event with the fields the
/// index cares about.
#[cfg(test)]
fn meta_for(seq: u64, ts: i64, namespace: &str, ev_type: &str) -> EventMeta {
    EventMeta {
        seq,
        ts_ms: ts,
        namespace: namespace.to_string(),
        entity_id: None,
        event_type: ev_type.to_string(),
        producer_app: "test".to_string(),
        correlation_id: None,
        ..Default::default()
    }
}

#[cfg(test)]
fn sample_event(seq: u64, ts: i64, namespace: &str, ev_type: &str) -> CanonicalEvent {
    CanonicalEvent {
        event_id: nai_lattice_core::EventId::uuid_v7(),
        runtime_sequence: seq,
        timestamp_utc_ms: ts,
        device_id: uuid::Uuid::nil(),
        producer_app: "npilot-obs".to_string(),
        producer_version: "0".to_string(),
        namespace: namespace.to_string(),
        entity_id: None,
        event_type: ev_type.to_string(),
        schema_version: 1,
        correlation_id: None,
        causation_id: None,
        payload_type: "application/json".to_string(),
        payload_bytes: Vec::new(),
        artifact_refs: Vec::new(),
        previous_hash: None,
        frame_hash: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn ledgery(events: Vec<CanonicalEvent>) -> (MultiDimIndex, u64) {
        let idx = MultiDimIndex::new();
        let max = events.iter().map(|e| e.runtime_sequence).max().unwrap_or(0);
        idx.sync(|after| Ok(events.iter().filter(|e| e.runtime_sequence > after).cloned().collect()))
            .expect("sync");
        (idx, max)
    }

    #[test]
    fn indexes_and_queries_fresh() {
        let events = vec![
            sample_event(1, 1_700_000_000_000, "observability.log.v1", "log.record"),
            sample_event(2, 1_700_000_300_000, "observability.log.v1", "log.record"),
            sample_event(3, 1_700_000_600_000, "default", "health"),
        ];
        let (idx, max) = ledgery(events);
        assert_eq!(idx.applied_sequence(), max);
        assert_eq!(idx.len(), 3);

        let ns = idx.query_namespace("observability.log.v1", None, None, 10);
        assert_eq!(ns.len(), 2, "two records in canonical ns");
        assert_eq!(ns[0].seq, 2, "newest first");

        let all = idx.query_time_range(1_700_000_000_000, 1_700_001_000_000, 10);
        assert_eq!(all.len(), 3, "time range spans all three");
    }

    #[test]
    fn bounded_index_keeps_newest_window_and_prunes_dimensions() {
        let events: Vec<_> = (1..=1_000u64)
            .map(|seq| {
                sample_event(
                    seq,
                    1_700_000_000_000 + seq as i64,
                    "observability.log.v1",
                    "log.record",
                )
            })
            .collect();
        let idx = MultiDimIndex::new().with_max_events(100);
        idx.sync(|_| Ok(events)).expect("sync");
        assert_eq!(idx.applied_sequence(), 1_000, "cursor still advances");
        assert_eq!(idx.len(), 100, "hot window is bounded");
        let (applied, coverage, retained) = idx.coverage();
        assert_eq!(applied, 1_000);
        assert_eq!(retained, 100);
        let (first, last) = coverage.expect("retained coverage");
        assert!(first >= 1_700_000_000_901, "old timestamps pruned");
        assert_eq!(last, 1_700_000_001_000);
        let hits = idx.query_namespace("observability.log.v1", None, None, 1_000);
        assert_eq!(hits.len(), 100, "dimension rows pruned too");
        assert!(
            hits.iter().map(|meta| meta.seq).min().unwrap() >= 901,
            "no dangling old dimension seqs"
        );
    }

    #[test]
    fn byte_budget_prunes_below_event_cap() {
        let events: Vec<_> = (1..=500u64)
            .map(|seq| {
                sample_event(
                    seq,
                    1_700_000_000_000 + seq as i64,
                    "observability.log.v1",
                    "log.record",
                )
            })
            .collect();
        let idx = MultiDimIndex::new()
            .with_max_events(1_000)
            .with_max_bytes(16 * 1024);
        idx.sync(|_| Ok(events)).expect("sync");
        assert_eq!(idx.applied_sequence(), 500);
        assert!(idx.len() < 500, "byte budget must prune before the event cap");
        // The estimator may include one batch of slack; it must remain bounded
        // relative to the configured budget, not grow with the source stream.
        assert!(
            idx.approx_bytes() <= 32 * 1024,
            "approx bytes {} exceeded budget slack",
            idx.approx_bytes()
        );
    }

    #[test]
    fn config_overrides_reject_invalid_and_unreasonable_values() {
        assert_eq!(parse_max_indexed_events(Some("4096")), 4096);
        assert_eq!(parse_max_indexed_events(Some("255")), DEFAULT_MAX_INDEXED_EVENTS);
        assert_eq!(
            parse_max_indexed_events(Some("1000001")),
            DEFAULT_MAX_INDEXED_EVENTS
        );
        assert_eq!(
            parse_max_indexed_events(Some("not-a-number")),
            DEFAULT_MAX_INDEXED_EVENTS
        );
        assert_eq!(parse_max_indexed_bytes(Some("1048576")), 1_048_576);
        assert_eq!(parse_max_indexed_bytes(Some("0")), DEFAULT_MAX_INDEXED_BYTES);
        assert_eq!(
            parse_max_indexed_bytes(Some("999999999")),
            DEFAULT_MAX_INDEXED_BYTES
        );
    }

    #[test]
    fn idempotent_replay_no_duplicates() {
        let events = vec![sample_event(1, 1, "ns", "t1"), sample_event(2, 2, "ns", "t2")];
        let idx = MultiDimIndex::new();
        idx.sync(|after| Ok(events.clone())).expect("first sync");
        // Re-sync with the SAME events (as a retry would): must not duplicate.
        idx.sync(|after| Ok(events.clone())).expect("re-sync");
        assert_eq!(idx.len(), 2, "no duplicate ingest on idempotent replay");
        assert_eq!(idx.query_namespace("ns", None, None, 10).len(), 2);
    }

    #[test]
    fn checkpoint_roundtrip_restores_cursor() {
        let dir = std::env::temp_dir().join(format!("multi_dim_test_{}", std::process::id()));
        let path = dir.join("index.json");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let events = vec![sample_event(1, 1, "ns", "t1"), sample_event(2, 2, "ns", "t2")];
        // Open WITH the durable checkpoint path (as the real worker does), then
        // catch up and force a persist. This exercises the exact runtime lifecycle.
        let idx = MultiDimIndex::open_with_checkpoint(path.clone());
        idx.sync(|after| Ok(events.clone())).expect("sync");
        idx.checkpoint().expect("checkpoint");

        let reopened = MultiDimIndex::open_with_checkpoint(path.clone());
        assert_eq!(reopened.applied_sequence(), 2, "durable cursor restored");
        assert_eq!(reopened.len(), 2, "index restored");
        assert_eq!(reopened.query_namespace("ns", None, None, 10).len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Benchmark (lightweight): materialized multi-dim query vs a full linear scan,
/// on the query the projection actually exists to serve: "all events from one
/// producer/trace over a busy multi-million-event ledger". These are precisely
/// the lookups a flat scan has to walk the ENTIRE source for, while the
/// projection answers them by a single B-tree key descent.
///
/// Honest framing: for the trivially cheap "newest-100 of one namespace" over an
/// in-memory Vec a scan can be comparable — but the datalake read path is never
/// that; consumers ask "what did trace X / producer Y / entity Z emit", which is
/// the O(1)-ish projection hit measured here.
#[test]
fn index_beats_linear_scan() {
    const N: u64 = 1_000_000; // a realistically busy observability ledger
    const WANT: usize = 500; // a whole trace/component page
    let ts = 1_700_000_000_000i64;
    // Build 1M events; 1 in 10k belongs to the producer we query (100 hits).
    let target_producer = "npilot-agent-trace";
    let events: Vec<CanonicalEvent> = (1..=N)
        .map(|i| {
            let ns = if i % 10_000 == 0 {
                target_producer.to_string()
            } else {
                "other-producer".to_string()
            };
            let mut ev = sample_event(i, ts + (i as i64), "observability.log.v1", "log.record");
            ev.producer_app = ns;
            ev
        })
        .collect();
    let idx = MultiDimIndex::new();
    idx.sync(|after| Ok(events.clone())).expect("sync");

    // Index: "all from this one producer" via the projection.
    let t1 = std::time::Instant::now();
    let idx_hits = idx.query_producer(target_producer, None, None, WANT);
    let idx_dt = t1.elapsed();

    // Scan: the only way to answer the same question without a projection.
    let t0 = std::time::Instant::now();
    let scan_hits: Vec<&CanonicalEvent> = events
        .iter()
        .filter(|e| e.producer_app == target_producer)
        .rev()
        .take(WANT)
        .collect();
    let scan_dt = t0.elapsed();

    assert_eq!(
        idx_hits.len(),
        scan_hits.len(),
        "index must agree with the scan: index={} scan={} (total indexed {})",
        idx_hits.len(),
        scan_hits.len(),
        idx.len()
    );
    eprintln!(
        "BENCH N={N} producer_hits=~{} want={WANT}: scan={}ns idx={}ns (scan/idx={:.1}x faster scan, idx/scan={:.2}x)",
        scan_hits.len(),
        scan_dt.as_nanos(),
        idx_dt.as_nanos(),
        scan_dt.as_nanos() as f64 / idx_dt.as_nanos().max(1) as f64,
        idx_dt.as_nanos() as f64 / scan_dt.as_nanos().max(1) as f64,
    );
    // Over a full-source scan, the projection must win — this is the whole point
    // of materializing a per-dimension key. A tolerant margin avoids flaky CI.
    assert!(
        idx_dt * 2 < scan_dt,
        "index {}ns should beat full scan {}ns by >2x",
        idx_dt.as_nanos(),
        scan_dt.as_nanos()
    );
}

    fn log_event(seq: u64, append_ts: i64, payload: serde_json::Value) -> CanonicalEvent {
        let mut event = sample_event(seq, append_ts, "observability.log.v1", "log.record");
        event.payload_bytes = serde_json::to_vec(&payload).expect("payload");
        event
    }

    #[test]
    fn compound_interval_query_and_late_arrival() {
        let index = MultiDimIndex::new();
        index
            .sync(|_| {
                Ok(vec![
                    log_event(
                        1,
                        10_000,
                        serde_json::json!({"ts_ms": 9_000, "component": "A", "level": "info", "message": "old"}),
                    ),
                    log_event(
                        2,
                        11_000,
                        serde_json::json!({"ts_ms": 10_500, "component": "A", "level": "warn", "message": "target"}),
                    ),
                    log_event(
                        3,
                        12_000,
                        serde_json::json!({"ts_ms": 10_700, "component": "B", "level": "error", "message": "target"}),
                    ),
                ])
            })
            .expect("sync");

        let query = EventQuery {
            since_ms: Some(10_400),
            until_ms: Some(10_600),
            component: Some("A".to_string()),
            limit: 20,
            ..Default::default()
        };
        let hits = index.query(&query);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].seq, 2);
        assert_eq!(hits[0].component.as_deref(), Some("A"));
        assert_eq!(hits[0].ingest_ts_ms, 11_000, "ingestion time preserved separately");

        // Late-arriving evidence: appended later but its source timestamp belongs
        // to the earlier interval. It must appear in that historical interval.
        index
            .sync(|_| {
                Ok(vec![log_event(
                    4,
                    12_500,
                    serde_json::json!({"ts_ms": 10_450, "component": "A", "level": "warn", "message": "late"}),
                )])
            })
            .expect("late sync");
        let hits = index.query(&query);
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().any(|hit| hit.seq == 4));

        // Cursor pagination is stable on runtime sequence and excludes the late
        // record already delivered in a prior page.
        let page = EventQuery {
            after_seq: Some(2),
            ..query.clone()
        };
        let hits = index.query(&page);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].seq, 4);

        let level = EventQuery {
            level_min: Some("error".to_string()),
            component: Some("A".to_string()),
            limit: 20,
            ..Default::default()
        };
        assert!(index.query(&level).is_empty(), "late warn is below error");
    }

    #[test]
    #[ignore = "X04 P0.1 benchmark: run explicitly with --ignored --nocapture"]
    fn x04_temporal_benchmark() {
        use std::time::Instant;
        for n in [10_000usize, 100_000usize] {
            let base = 1_764_000_000_000i64;
            let step = 10i64;
            let events: Vec<_> = (0..n)
                .map(|i| {
                    let ts = base + i as i64 * step;
                    let level = if i % 3 == 0 {
                        "warn"
                    } else if i % 11 == 0 {
                        "error"
                    } else {
                        "info"
                    };
                    let component = if i % 7 == 0 { "comp-hot" } else { "comp-cold" };
                    log_event(
                        i as u64 + 1,
                        ts,
                        serde_json::json!({
                            "ts_ms": ts,
                            "component": component,
                            "level": level,
                            "message": format!("event {i}"),
                        }),
                    )
                })
                .collect();
            let dir = std::env::temp_dir().join(format!("x04-bench-{n}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let checkpoint_path = dir.join("multi-dim.json");
            let index = MultiDimIndex::open_with_checkpoint(checkpoint_path.clone());
            let t = Instant::now();
            index.sync(|_| Ok(events)).expect("index sync");
            let index_ms = t.elapsed().as_secs_f64() * 1000.0;
            let until = base + (n as i64 - 1) * step;
            let since = until - 900_000;
            let query = EventQuery {
                since_ms: Some(since),
                until_ms: Some(until),
                component: Some("comp-hot".to_string()),
                level_min: Some("warn".to_string()),
                limit: 20,
                ..Default::default()
            };
            let _ = index.query(&query); // warm
            let mut samples = Vec::with_capacity(200);
            for _ in 0..200 {
                let t = Instant::now();
                let _ = index.query(&query);
                samples.push(t.elapsed().as_secs_f64() * 1000.0);
            }
            samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let p50 = samples[samples.len() / 2];
            let p95 = samples[samples.len() * 95 / 100];
            let p99 = samples[samples.len() * 99 / 100];
            let page = index.query(&query);
            let t = Instant::now();
            index.checkpoint().expect("checkpoint");
            let checkpoint_ms = t.elapsed().as_secs_f64() * 1000.0;
            let checkpoint_bytes = std::fs::metadata(&checkpoint_path).map(|m| m.len()).unwrap_or(0);
            let t = Instant::now();
            let reopened = MultiDimIndex::open_with_checkpoint(checkpoint_path.clone());
            let recovery_ms = t.elapsed().as_secs_f64() * 1000.0;
            println!(
                "X04_BENCH {}",
                serde_json::json!({
                    "events": n,
                    "index_ms": index_ms,
                    "p50_ms": p50,
                    "p95_ms": p95,
                    "p99_ms": p99,
                    "warm_queries": samples.len(),
                    "returned": page.len(),
                    "indexed_bytes_checkpoint": checkpoint_bytes,
                    "checkpoint_ms": checkpoint_ms,
                    "recovery_ms": recovery_ms,
                    "reopened_len": reopened.len(),
                    "candidate_scan_note": "query returns a bounded page; candidate count is diagnostics in the durable design",
                })
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn aggregation_is_exact_bucketed_and_marks_missing_and_late() {
        let mut events = vec![
            sample_event(1, 1_000, "ns", "log.record"),
            sample_event(2, 2_000, "ns", "log.record"),
            sample_event(3, 3_000, "ns", "log.record"),
            sample_event(4, 61_000, "ns", "log.record"),
        ];
        events[0].payload_bytes =
            serde_json::to_vec(&serde_json::json!({"ts_ms": 1_000, "level": "info"})).unwrap();
        events[1].payload_bytes =
            serde_json::to_vec(&serde_json::json!({"ts_ms": 2_000, "level": "error"})).unwrap();
        events[2].payload_bytes =
            serde_json::to_vec(&serde_json::json!({"ts_ms": 3_000, "level": "warn"})).unwrap();
        events[3].payload_bytes =
            serde_json::to_vec(&serde_json::json!({"ts_ms": 61_000, "level": "info"})).unwrap();
        // Event 2 was ingested after its bucket closed: source time still
        // decides the bucket, and the correction is surfaced explicitly.
        events[1].timestamp_utc_ms = 90_000;
        let (index, _) = ledgery(events);

        let result = index.aggregate(&AggregationQuery {
            since_ms: Some(0),
            until_ms: Some(119_999),
            bucket_ms: 60_000,
            max_buckets: 10,
            ..Default::default()
        });
        assert_eq!(result.buckets.len(), 2);
        assert_eq!(result.total, 4);
        assert_eq!(result.error_count, 1);
        assert_eq!(result.warn_count, 1);
        assert_eq!(result.late_events, 1);
        assert_eq!(result.buckets[0].count, 3);
        assert_eq!(result.buckets[0].error_count, 1);
        assert_eq!(result.buckets[0].warn_count, 1);
        assert_eq!(result.buckets[0].late_count, 1);
        assert!(result.buckets[0].observed);
        assert_eq!(result.buckets[1].count, 1);
        assert!(result.exact);
        assert!(result.latency.is_none());

        let sparse = index.aggregate(&AggregationQuery {
            since_ms: Some(0),
            until_ms: Some(179_999),
            bucket_ms: 60_000,
            max_buckets: 10,
            ..Default::default()
        });
        assert_eq!(sparse.buckets.len(), 3);
        assert_eq!(sparse.buckets[2].count, 0);
        assert!(!sparse.buckets[2].observed);

        let grouped = index.aggregate(&AggregationQuery {
            since_ms: Some(0),
            until_ms: Some(119_999),
            bucket_ms: 60_000,
            group_by: Some(Dimension::Level),
            max_buckets: 10,
            max_groups: 10,
            ..Default::default()
        });
        assert_eq!(
            grouped.groups.iter().find(|group| group.key == "info").unwrap().count,
            2
        );
        assert_eq!(
            grouped.groups.iter().find(|group| group.key == "error").unwrap().error_count,
            1
        );

        let truncated = index.aggregate(&AggregationQuery {
            since_ms: Some(0),
            until_ms: Some(600_000),
            bucket_ms: 1_000,
            max_buckets: 10,
            ..Default::default()
        });
        assert!(truncated.truncated);
        assert!(truncated.buckets.is_empty());
        assert_eq!(truncated.total, 4, "totals stay exact when buckets truncate");
    }

    #[test]
    fn prune_before_timestamp_evicts_old_release_events_and_updates_coverage() {
        let events = vec![
            sample_event(1, 1_000, "ns", "log.record"),
            sample_event(2, 2_000, "ns", "log.record"),
            sample_event(3, 5_000, "ns", "log.record"),
            sample_event(4, 6_000, "ns", "log.record"),
        ];
        let (index, _) = ledgery(events);
        assert_eq!(index.len(), 4);
        let pruned = index.prune_before_timestamp(3_000);
        assert_eq!(pruned, 2);
        assert_eq!(index.len(), 2);
        let (hwm, span, count) = index.coverage();
        assert_eq!(hwm, 4);
        assert_eq!(count, 2);
        assert_eq!(span, Some((5_000, 6_000)));
    }
}




