//! Durable causal relationship projection.
//!
//! The canonical ledger remains the evidence authority. This module persists a
//! *derived* graph so relationships survive a process restart without rescanning
//! the ledger:
//!
//! - `node/<id>` and `edge/<id>` hold the merged entity state;
//! - `out/<source>/<edge>` and `in/<target>/<edge>` are the adjacency indexes
//!   used by traversal, so a query never scans the whole graph or the ledger;
//! - `checkpoint` holds the durable projection cursor and lifecycle state.
//!
//! Publication order is deliberate: derived state is written first, the
//! checkpoint second and only then is the store flushed. A crash in between
//! replays from the previous cursor; replay is idempotent because edge counts
//! advance only when the canonical evidence reference is new.
//!
//! Namespace/segment ids are percent-encoded inside keys so an id containing
//! `/` (for example an `artifact://…` URI) cannot change the key shape.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, RwLock};

use nai_lattice_core::CanonicalEvent;
use nai_lattice_hotstore::{HotKey, HotStore, HotValue};
use serde::{Deserialize, Serialize};

use crate::{
    Direction, Edge, Graph, GraphError, GraphView, IngestOutcome, Node, Observation, Traversal,
};

/// Schema of the durable graph projection. Bump only for an incompatible key
/// or checkpoint change; additive edge attributes remain compatible.
pub const GRAPH_PROJECTION_SCHEMA: u32 = 1;

/// Records between automatic checkpoints when driven by `sync_events`.
pub const CHECKPOINT_EVERY: u64 = 4_096;

/// Projection lifecycle. Matches the journal vocabulary where it exists
/// (`BUILDING`, `READY`) and adds the states a projection needs to report
/// honestly (`CATCHING_UP`, `DEGRADED`, `FAILED`).
pub const STATE_BUILDING: &str = "BUILDING";
pub const STATE_CATCHING_UP: &str = "CATCHING_UP";
pub const STATE_READY: &str = "READY";
pub const STATE_DEGRADED: &str = "DEGRADED";
pub const STATE_FAILED: &str = "FAILED";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphProjectionCheckpoint {
    pub schema: u32,
    pub applied_sequence: u64,
    pub indexed_events: u64,
    pub node_count: u64,
    pub edge_count: u64,
    pub state: String,
    pub last_error: Option<String>,
    pub updated_at_ms: i64,
}

impl Default for GraphProjectionCheckpoint {
    fn default() -> Self {
        Self {
            schema: GRAPH_PROJECTION_SCHEMA,
            applied_sequence: 0,
            indexed_events: 0,
            node_count: 0,
            edge_count: 0,
            state: STATE_BUILDING.to_string(),
            last_error: None,
            updated_at_ms: 0,
        }
    }
}

struct Inner {
    graph: Graph,
    applied_sequence: u64,
    indexed_events: u64,
    dirty_nodes: BTreeSet<String>,
    dirty_edges: BTreeSet<String>,
    removed_nodes: BTreeMap<String, Node>,
    removed_edges: BTreeMap<String, Edge>,
    state: String,
    last_error: Option<String>,
    since_checkpoint: u64,
}

/// Durable, restart-surviving graph projection over a `HotStore`.
pub struct DurableGraphProjection {
    store: Arc<dyn HotStore>,
    prefix: String,
    inner: RwLock<Inner>,
}

impl std::fmt::Debug for DurableGraphProjection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        f.debug_struct("DurableGraphProjection")
            .field("prefix", &self.prefix)
            .field("state", &inner.state)
            .field("applied_sequence", &inner.applied_sequence)
            .field("nodes", &inner.graph.nodes.len())
            .field("edges", &inner.graph.edges.len())
            .finish()
    }
}

impl DurableGraphProjection {
    /// Open the projection at `prefix`, restoring keyed nodes/edges and the
    /// durable cursor. A recovery failure leaves the projection `FAILED` with
    /// an empty graph; the caller can rebuild it from the ledger.
    pub fn open(store: Arc<dyn HotStore>, prefix: impl Into<String>) -> Self {
        let prefix = prefix.into().trim_end_matches('/').to_string();
        let mut inner = Inner {
            graph: Graph::new(),
            applied_sequence: 0,
            indexed_events: 0,
            dirty_nodes: BTreeSet::new(),
            dirty_edges: BTreeSet::new(),
            removed_nodes: BTreeMap::new(),
            removed_edges: BTreeMap::new(),
            state: STATE_BUILDING.to_string(),
            last_error: None,
            since_checkpoint: 0,
        };
        match Self::recover(&store, &prefix) {
            Ok((graph, checkpoint)) => {
                let empty = checkpoint.applied_sequence == 0
                    && graph.nodes.is_empty()
                    && graph.edges.is_empty();
                inner.graph = graph;
                inner.applied_sequence = checkpoint.applied_sequence;
                inner.indexed_events = checkpoint.indexed_events;
                inner.state = if empty {
                    STATE_BUILDING.to_string()
                } else {
                    STATE_READY.to_string()
                };
                inner.last_error = checkpoint.last_error;
            }
            Err(error) => {
                inner.state = STATE_FAILED.to_string();
                inner.last_error = Some(error);
            }
        }
        Self {
            store,
            prefix,
            inner: RwLock::new(inner),
        }
    }

    fn recover(
        store: &Arc<dyn HotStore>,
        prefix: &str,
    ) -> Result<(Graph, GraphProjectionCheckpoint), String> {
        let mut checkpoint = GraphProjectionCheckpoint::default();
        if let Some(value) = store
            .get(&HotKey(format!("{prefix}/checkpoint").into_bytes()))
            .map_err(|error| format!("graph checkpoint: {error}"))?
        {
            checkpoint = serde_json::from_slice(&value.0)
                .map_err(|error| format!("graph checkpoint decode: {error}"))?;
            if checkpoint.schema != GRAPH_PROJECTION_SCHEMA {
                return Err(format!(
                    "graph checkpoint schema {} is not {}",
                    checkpoint.schema, GRAPH_PROJECTION_SCHEMA
                ));
            }
        }
        let mut graph = Graph::new();
        for (_, value) in scan_prefix_values(store, &format!("{prefix}/node/"))? {
            let node: Node = serde_json::from_slice(&value.0)
                .map_err(|error| format!("graph node decode: {error}"))?;
            graph.nodes.insert(node.id.clone(), node);
        }
        for (_, value) in scan_prefix_values(store, &format!("{prefix}/edge/"))? {
            let edge: Edge = serde_json::from_slice(&value.0)
                .map_err(|error| format!("graph edge decode: {error}"))?;
            graph.edges.insert(edge.id.clone(), edge);
        }
        graph.rebuild_adjacency();
        Ok((graph, checkpoint))
    }

    fn key(&self, suffix: &str) -> HotKey {
        HotKey(format!("{}/{suffix}", self.prefix).into_bytes())
    }

    fn node_key(&self, id: &str) -> HotKey {
        self.key(&format!("node/{}", encode_segment(id)))
    }

    fn edge_key(&self, id: &str) -> HotKey {
        self.key(&format!("edge/{}", encode_segment(id)))
    }

    fn out_key(&self, source: &str, edge_id: &str) -> HotKey {
        self.key(&format!(
            "out/{}/{}",
            encode_segment(source),
            encode_segment(edge_id)
        ))
    }

    fn in_key(&self, target: &str, edge_id: &str) -> HotKey {
        self.key(&format!(
            "in/{}/{}",
            encode_segment(target),
            encode_segment(edge_id)
        ))
    }

    pub fn applied_sequence(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .applied_sequence
    }

    pub fn state(&self) -> String {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .state
            .clone()
    }

    pub fn node_count(&self) -> usize {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .graph
            .nodes
            .len()
    }

    pub fn edge_count(&self) -> usize {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .graph
            .edges
            .len()
    }

    pub fn set_state(&self, state: &str, error: Option<String>) {
        let mut inner = self
            .inner
            .write()
            .unwrap_or_else(|error| error.into_inner());
        inner.state = state.to_string();
        // A healthy transition without an error must clear the previous one.
        // Keeping it sticky made a recovered disk-full incident look live
        // forever in `checkpoint_json`, long after SurrealKV reported recovery.
        inner.last_error = error;
    }

    pub fn checkpoint_json(&self) -> serde_json::Value {
        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        serde_json::json!({
            "schema": GRAPH_PROJECTION_SCHEMA,
            "applied_sequence": inner.applied_sequence,
            "indexed_events": inner.indexed_events,
            "node_count": inner.graph.nodes.len(),
            "edge_count": inner.graph.edges.len(),
            "state": inner.state,
            "last_error": inner.last_error,
            "dirty_nodes": inner.dirty_nodes.len(),
            "dirty_edges": inner.dirty_edges.len(),
        })
    }

    /// Advance the durable cursor over a record that produced no graph
    /// mutation, so non-execution telemetry cannot pin the cursor.
    pub fn advance(&self, runtime_sequence: u64) {
        if runtime_sequence == 0 {
            return;
        }
        let mut inner = self
            .inner
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if runtime_sequence > inner.applied_sequence {
            inner.applied_sequence = runtime_sequence;
            inner.since_checkpoint += 1;
        }
    }

    /// Apply one observation. Returns the ingest outcome; the durable state is
    /// published by `checkpoint` (automatically every `CHECKPOINT_EVERY`).
    pub fn apply(&self, observation: &Observation) -> Result<IngestOutcome, GraphError> {
        if !observation.has_relationship_evidence() {
            self.advance(observation.evidence.runtime_sequence);
            return Ok(IngestOutcome::Duplicate);
        }
        let (outcome, due) = {
            let mut inner = self
                .inner
                .write()
                .unwrap_or_else(|error| error.into_inner());
            let delta = inner.graph.ingest_tracked(observation);
            inner.applied_sequence = inner
                .applied_sequence
                .max(observation.evidence.runtime_sequence);
            inner.dirty_nodes.extend(delta.nodes);
            inner.dirty_edges.extend(delta.edges);
            for (id, node) in delta.removed_nodes {
                inner.removed_nodes.insert(id, node);
            }
            for (id, edge) in delta.removed_edges {
                inner.removed_edges.insert(id, edge);
            }
            let outcome = delta.outcome.unwrap_or(IngestOutcome::Duplicate);
            if outcome == IngestOutcome::Added {
                inner.indexed_events = inner.indexed_events.saturating_add(1);
            }
            inner.since_checkpoint = inner.since_checkpoint.saturating_add(1);
            (outcome, inner.since_checkpoint >= CHECKPOINT_EVERY)
        };
        if due {
            self.checkpoint()?;
        }
        Ok(outcome)
    }

    /// Drive the projection from a bounded page of canonical events.
    /// Returns the number of events applied to the graph.
    pub fn sync_events(&self, events: &[CanonicalEvent]) -> Result<usize, GraphError> {
        let mut applied = 0usize;
        let cursor = self.applied_sequence();
        for event in events {
            if event.runtime_sequence <= cursor {
                continue;
            }
            match Observation::from_event(event) {
                Some(observation) if observation.has_relationship_evidence() => {
                    self.apply(&observation)?;
                    applied += 1;
                }
                _ => self.advance(event.runtime_sequence),
            }
        }
        Ok(applied)
    }

    /// Publish derived state, then the cursor, then flush. See the module
    /// contract for why this order is load-bearing.
    pub fn checkpoint(&self) -> Result<(), GraphError> {
        let mut inner = self
            .inner
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if inner.dirty_nodes.is_empty()
            && inner.dirty_edges.is_empty()
            && inner.removed_nodes.is_empty()
            && inner.removed_edges.is_empty()
            && inner.since_checkpoint == 0
        {
            inner.state = STATE_READY.to_string();
            return Ok(());
        }

        let mut ops: Vec<(HotKey, Option<HotValue>)> =
            Vec::with_capacity(inner.dirty_nodes.len() + inner.dirty_edges.len() * 3);
        for id in &inner.dirty_nodes {
            let Some(node) = inner.graph.nodes.get(id) else {
                continue;
            };
            let bytes = serde_json::to_vec(node)
                .map_err(|error| GraphError::Snapshot(format!("graph node encode: {error}")))?;
            ops.push((self.node_key(id), Some(HotValue(bytes))));
        }
        for (id, _) in &inner.removed_nodes {
            ops.push((self.node_key(id), None));
        }
        for id in &inner.dirty_edges {
            let Some(edge) = inner.graph.edges.get(id) else {
                continue;
            };
            let bytes = serde_json::to_vec(edge)
                .map_err(|error| GraphError::Snapshot(format!("graph edge encode: {error}")))?;
            let id_bytes = id.as_bytes().to_vec();
            ops.push((self.edge_key(id), Some(HotValue(bytes))));
            ops.push((
                self.out_key(&edge.source, id),
                Some(HotValue(id_bytes.clone())),
            ));
            ops.push((self.in_key(&edge.target, id), Some(HotValue(id_bytes))));
        }
        for (id, edge) in &inner.removed_edges {
            ops.push((self.edge_key(id), None));
            ops.push((self.out_key(&edge.source, id), None));
            ops.push((self.in_key(&edge.target, id), None));
        }

        let checkpoint = GraphProjectionCheckpoint {
            schema: GRAPH_PROJECTION_SCHEMA,
            applied_sequence: inner.applied_sequence,
            indexed_events: inner.indexed_events,
            node_count: inner.graph.nodes.len() as u64,
            edge_count: inner.graph.edges.len() as u64,
            state: inner.state.clone(),
            last_error: inner.last_error.clone(),
            updated_at_ms: now_ms(),
        };
        let encoded = serde_json::to_vec(&checkpoint)
            .map_err(|error| GraphError::Snapshot(format!("graph checkpoint encode: {error}")))?;

        self.store
            .write_batch(&ops)
            .map_err(|error| GraphError::Backend(format!("graph batch: {error}")))?;
        self.store
            .put(&self.key("checkpoint"), &HotValue(encoded))
            .map_err(|error| GraphError::Backend(format!("graph checkpoint: {error}")))?;
        self.store
            .flush()
            .map_err(|error| GraphError::Backend(format!("graph flush: {error}")))?;

        inner.dirty_nodes.clear();
        inner.dirty_edges.clear();
        inner.removed_nodes.clear();
        inner.removed_edges.clear();
        inner.since_checkpoint = 0;
        inner.state = if inner.last_error.is_some() {
            STATE_DEGRADED.to_string()
        } else {
            STATE_READY.to_string()
        };
        Ok(())
    }

    pub fn node(&self, id: &str) -> Option<Node> {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .graph
            .nodes
            .get(id)
            .cloned()
    }

    pub fn edge(&self, id: &str) -> Option<Edge> {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .graph
            .edges
            .get(id)
            .cloned()
    }

    /// Trace-scoped view. The base trace view selects span/unresolved nodes by
    /// their recorded trace attribute; the expansion then adds only domain
    /// nodes (artifact, tool, agent, session, component, operation) reachable
    /// through an explicit edge of this trace. Unrelated sessions cannot leak
    /// edges into each other's graph.
    pub fn trace_view(&self, trace_id: &str) -> GraphView {
        const MAX_EXPANDED_NODES: usize = 2_000;
        const MAX_VIEW_EDGES: usize = 5_000;

        let inner = self.inner.read().unwrap_or_else(|error| error.into_inner());
        let base = inner.graph.trace_view(trace_id);
        let mut nodes = base.nodes;
        let unresolved = base.unresolved;
        let mut visible: BTreeSet<String> = nodes
            .iter()
            .chain(unresolved.iter())
            .map(|node| node.id.clone())
            .collect();

        let mut changed = true;
        while changed && visible.len() < MAX_EXPANDED_NODES {
            changed = false;
            for edge in inner.graph.edges.values() {
                let source_in = visible.contains(&edge.source);
                let target_in = visible.contains(&edge.target);
                if source_in == target_in {
                    continue;
                }
                let other = if source_in { &edge.target } else { &edge.source };
                let Some(node) = inner.graph.nodes.get(other) else {
                    continue;
                };
                if matches!(
                    node.kind,
                    crate::NodeKind::Artifact
                        | crate::NodeKind::Tool
                        | crate::NodeKind::Agent
                        | crate::NodeKind::Session
                        | crate::NodeKind::Component
                        | crate::NodeKind::Operation
                ) {
                    visible.insert(other.clone());
                    nodes.push(node.clone());
                    changed = true;
                }
                if visible.len() >= MAX_EXPANDED_NODES {
                    break;
                }
            }
        }

        let mut edges: Vec<Edge> = inner
            .graph
            .edges
            .values()
            .filter(|edge| visible.contains(&edge.source) && visible.contains(&edge.target))
            .take(MAX_VIEW_EDGES)
            .cloned()
            .collect();
        edges.sort_by(|left, right| left.id.cmp(&right.id));
        edges.dedup_by(|left, right| left.id == right.id);
        GraphView {
            nodes,
            edges,
            unresolved,
        }
    }

    pub fn traverse(&self, start: &str, direction: Direction, max_depth: usize) -> Traversal {
        self.inner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .graph
            .traverse(start, direction, max_depth)
    }

    /// Adjacency-index lookup. Reads only the `out/`/`in/` indexes, never the
    /// ledger or the full edge table.
    pub fn incident_edges(&self, node_id: &str, direction: Direction, limit: usize) -> Vec<String> {
        let prefix = match direction {
            Direction::Forward => format!("{}/out/{}/", self.prefix, encode_segment(node_id)),
            Direction::Reverse => format!("{}/in/{}/", self.prefix, encode_segment(node_id)),
        };
        match self.store.scan_prefix(prefix.as_bytes()) {
            Ok(keys) => keys
                .into_iter()
                .take(limit.max(1))
                .filter_map(|key| decode_segment(last_segment(&key.0, prefix.len())))
                .collect(),
            Err(_) => Vec::new(),
        }
    }
}

/// Paged `scan_range` over one key prefix. One iterator/paging path instead of
/// a `get` per key, which keeps recovery bounded at scale.
fn scan_prefix_values(
    store: &Arc<dyn HotStore>,
    prefix: &str,
) -> Result<Vec<(HotKey, HotValue)>, String> {
    const PAGE: usize = 10_000;
    let start = prefix.as_bytes().to_vec();
    let end = prefix_end(&start);
    let mut cursor = start;
    let mut out = Vec::new();
    loop {
        let page = store
            .scan_range(
                &HotKey(cursor.clone()),
                Some(&HotKey(end.clone())),
                PAGE,
            )
            .map_err(|error| format!("graph range: {error}"))?;
        if page.is_empty() {
            break;
        }
        let Some(last) = page.last().map(|(key, _)| key.0.clone()) else {
            break;
        };
        out.extend(page);
        if last <= cursor {
            break;
        }
        cursor = last;
        cursor.push(0);
        if cursor >= end {
            break;
        }
    }
    Ok(out)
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
        .unwrap_or_default()
        .as_millis() as i64
}

/// Percent-encode `/` and `%` so an id can be one key segment without changing
/// the key shape. Everything else (including `:` and `|`) stays readable.
fn encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '%' => out.push_str("%25"),
            '/' => out.push_str("%2F"),
            other => out.push(other),
        }
    }
    out
}

fn decode_segment(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn last_segment(key: &[u8], prefix_len: usize) -> &str {
    std::str::from_utf8(&key[prefix_len.min(key.len())..]).unwrap_or("")
}


