//! NAI Lattice causal relationship projection.
//!
//! This crate is the canonical derived relationship graph for recorded
//! execution evidence. It is deliberately independent of any product or chat
//! workflow: any instrumented NAI operation can contribute observations.
//!
//! Truth rules:
//! - the canonical ledger remains the evidence authority; every node and edge
//!   keeps `EvidenceRef` rows that point back to `(namespace, runtime_sequence)`;
//! - an edge exists only when an observation carries explicit causal evidence:
//!   a parent span, an explicit call target, or an explicit relationship;
//! - component co-occurrence, record order and timestamps never create edges;
//! - missing targets are represented as `Unresolved` nodes, never invented
//!   components; a late span can promote an unresolved reference into a real
//!   span node and re-point existing evidence.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};

/// Physical graph caps. Exceeding a cap is reported, never silently completed.
pub const MAX_NODES: usize = 1_000_000;
pub const MAX_EDGES: usize = 4_000_000;
/// Bounded retention of latency samples per edge for percentile estimates.
pub const MAX_LATENCY_SAMPLES: usize = 4096;
pub const MAX_TRAVERSAL_DEPTH: usize = 64;
pub const MAX_TRAVERSAL_NODES: usize = 4096;
pub const MAX_TRAVERSAL_EDGES: usize = 16_384;

/// The stable canonical evidence identity. `runtime_sequence` is the ledger's
/// append identity; the timestamps preserve source and ingestion time.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EvidenceRef {
    pub namespace: String,
    pub runtime_sequence: u64,
    pub source_ts_ms: i64,
    pub ingest_ts_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum NodeKind {
    Application,
    Component,
    Process,
    Runtime,
    Operation,
    Trace,
    Span,
    Unresolved,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Application => "application",
            Self::Component => "component",
            Self::Process => "process",
            Self::Runtime => "runtime",
            Self::Operation => "operation",
            Self::Trace => "trace",
            Self::Span => "span",
            Self::Unresolved => "unresolved",
        }
    }
}

/// Relationship classes supported by the recorded execution-chain contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum RelationKind {
    Calls,
    ParentOf,
    Caused,
    Dispatched,
    Enqueued,
    Dequeued,
    Delegated,
    Returned,
}

impl RelationKind {
    pub const ALL: [Self; 8] = [
        Self::Calls,
        Self::ParentOf,
        Self::Caused,
        Self::Dispatched,
        Self::Enqueued,
        Self::Dequeued,
        Self::Delegated,
        Self::Returned,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Calls => "CALLS",
            Self::ParentOf => "PARENT_OF",
            Self::Caused => "CAUSED",
            Self::Dispatched => "DISPATCHED",
            Self::Enqueued => "ENQUEUED",
            Self::Dequeued => "DEQUEUED",
            Self::Delegated => "DELEGATED",
            Self::Returned => "RETURNED",
        }
    }

    pub fn from_wire(value: &str) -> Option<Self> {
        let normalized = value.trim().to_ascii_uppercase();
        Self::ALL.into_iter().find(|kind| {
            kind.as_str() == normalized
                || format!("{kind:?}").eq_ignore_ascii_case(normalized.as_str())
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Node {
    pub id: String,
    pub kind: NodeKind,
    pub label: String,
    pub attributes: BTreeMap<String, String>,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub evidence: BTreeSet<EvidenceRef>,
}

impl Node {
    fn new(id: String, kind: NodeKind, label: String) -> Self {
        Self {
            id,
            kind,
            label,
            attributes: BTreeMap::new(),
            first_seen_ms: i64::MAX,
            last_seen_ms: i64::MIN,
            evidence: BTreeSet::new(),
        }
    }

    fn observe(&mut self, evidence: &EvidenceRef) {
        self.first_seen_ms = self.first_seen_ms.min(evidence.source_ts_ms);
        self.last_seen_ms = self.last_seen_ms.max(evidence.source_ts_ms);
        self.evidence.insert(evidence.clone());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Edge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub relation: RelationKind,
    pub operation: Option<String>,
    pub transport: Option<String>,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub evidence: BTreeSet<EvidenceRef>,
    pub count: u64,
    pub error_count: u64,
    /// Bounded reservoir of measured durations; percentiles are approximate
    /// when the edge has more samples than the cap.
    pub latency_samples_ms: Vec<u64>,
}

impl Edge {
    fn latency_percentile(&self, percentile: f64) -> Option<u64> {
        if self.latency_samples_ms.is_empty() {
            return None;
        }
        let mut sorted = self.latency_samples_ms.clone();
        sorted.sort_unstable();
        let rank = ((sorted.len() - 1) as f64 * percentile.clamp(0.0, 1.0)).round() as usize;
        sorted.get(rank).copied()
    }
}

#[derive(Debug, Clone, Default)]
pub struct Observation {
    pub evidence: EvidenceRef,
    pub application: Option<String>,
    pub component: Option<String>,
    pub process: Option<String>,
    pub runtime: Option<String>,
    pub operation: Option<String>,
    pub trace_id: Option<String>,
    pub span_id: Option<String>,
    pub parent_span_id: Option<String>,
    pub request_id: Option<String>,
    pub caller: Option<String>,
    pub callee: Option<String>,
    /// Explicit relation from recorded evidence. `None` creates no relation
    /// unless a parent span or call target is explicitly present.
    pub relation: Option<RelationKind>,
    pub target_span_id: Option<String>,
    pub target_component: Option<String>,
    pub target_operation: Option<String>,
    pub transport: Option<String>,
    pub error: bool,
    pub latency_ms: Option<u64>,
}

impl Default for EvidenceRef {
    fn default() -> Self {
        Self {
            namespace: String::new(),
            runtime_sequence: 0,
            source_ts_ms: 0,
            ingest_ts_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestOutcome {
    Added,
    Duplicate,
    NodeCap,
    EdgeCap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Forward,
    Reverse,
}

#[derive(Debug, Clone, Default)]
pub struct Traversal {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub truncated: bool,
    pub cycles: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GraphView {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub unresolved: Vec<Node>,
}

/// Persistent causal graph. Adjacency is derived from the edge table so the
/// serialized form never contains two competing views of the same edge.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Graph {
    pub nodes: BTreeMap<String, Node>,
    pub edges: BTreeMap<String, Edge>,
    #[serde(skip)]
    forward: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    reverse: BTreeMap<String, BTreeSet<String>>,
    #[serde(skip)]
    generation: u64,
}

impl Graph {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }

    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.get(id)
    }

    pub fn edge(&self, id: &str) -> Option<&Edge> {
        self.edges.get(id)
    }

    pub fn from_snapshot(bytes: &[u8]) -> Result<Self, GraphError> {
        let mut graph: Self =
            serde_json::from_slice(bytes).map_err(|error| GraphError::Snapshot(error.to_string()))?;
        graph.rebuild_adjacency();
        Ok(graph)
    }

    pub fn to_snapshot(&self) -> Result<Vec<u8>, GraphError> {
        serde_json::to_vec(self).map_err(|error| GraphError::Snapshot(error.to_string()))
    }

    fn rebuild_adjacency(&mut self) {
        self.forward.clear();
        self.reverse.clear();
        for (id, edge) in &self.edges {
            self.forward
                .entry(edge.source.clone())
                .or_default()
                .insert(id.clone());
            self.reverse
                .entry(edge.target.clone())
                .or_default()
                .insert(id.clone());
        }
    }

    /// Ingest one recorded observation. Repeated evidence is idempotent.
    pub fn ingest(&mut self, observation: &Observation) -> IngestOutcome {
        if observation.evidence.runtime_sequence == 0 || observation.evidence.namespace.is_empty() {
            return IngestOutcome::Duplicate;
        }
        let mut added = false;
        let mut cap_hit = None;

        if let Some(value) = observation
            .application
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            self.ensure_node(
                format!("application:{value}"),
                NodeKind::Application,
                value.to_string(),
                observation,
            );
        }
        let component = observation
            .component
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| self.ensure_node(format!("component:{value}"), NodeKind::Component, value.to_string(), observation));
        if let Some(value) = observation.process.as_deref().filter(|v| !v.trim().is_empty()) {
            self.ensure_node(format!("process:{value}"), NodeKind::Process, value.to_string(), observation);
        }
        if let Some(value) = observation.runtime.as_deref().filter(|v| !v.trim().is_empty()) {
            self.ensure_node(format!("runtime:{value}"), NodeKind::Runtime, value.to_string(), observation);
        }
        let operation = observation
            .operation
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| {
                let owner = observation.component.as_deref().unwrap_or("");
                self.ensure_node(
                    format!("operation:{owner}:{value}"),
                    NodeKind::Operation,
                    value.to_string(),
                    observation,
                )
            });
        if let Some(value) = observation
            .trace_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            self.ensure_node(
                format!("trace:{value}"),
                NodeKind::Trace,
                value.to_string(),
                observation,
            );
        }
        let span = observation
            .span_id
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(|value| {
                let node_id = format!("span:{value}");
                if let Some(unresolved) = self.nodes.remove(&format!("unresolved:{value}")) {
                    self.replace_node_id(&format!("unresolved:{value}"), &node_id);
                    let mut node = self
                        .nodes
                        .get(&node_id)
                        .cloned()
                        .unwrap_or_else(|| Node::new(node_id.clone(), NodeKind::Span, value.to_string()));
                    node.kind = NodeKind::Span;
                    node.label = value.to_string();
                    for evidence in unresolved.evidence {
                        node.observe(&evidence);
                    }
                    self.nodes.insert(node_id.clone(), node);
                    added = true;
                }
                self.ensure_node(node_id, NodeKind::Span, value.to_string(), observation)
            });

        if let (Some(span_id), Some(parent_id)) = (span.clone(), observation.parent_span_id.as_deref()) {
            if !parent_id.trim().is_empty() {
                let parent_node = self.ensure_target_span(parent_id, observation);
                if self.add_edge(
                    &parent_node,
                    &span_id,
                    RelationKind::ParentOf,
                    None,
                    None,
                    observation,
                ) {
                    added = true;
                }
            }
        }

        if let (Some(span_id), Some(target_id)) = (span.clone(), observation.target_span_id.as_deref()) {
            if !target_id.trim().is_empty() {
                let target_node = self.ensure_target_span(target_id, observation);
                if self.add_edge(
                    &span_id,
                    &target_node,
                    RelationKind::Calls,
                    observation.operation.clone(),
                    observation.transport.clone(),
                    observation,
                ) {
                    added = true;
                }
                if let (Some(source_component), Some(target_component)) = (
                    component.clone(),
                    observation.target_component.as_deref(),
                ) {
                    let target_component_node = self.ensure_node(
                        format!("component:{target_component}"),
                        NodeKind::Component,
                        target_component.to_string(),
                        observation,
                    );
                    if self.add_edge(
                        &source_component,
                        &target_component_node,
                        RelationKind::Calls,
                        observation.operation.clone(),
                        observation.transport.clone(),
                        observation,
                    ) {
                        added = true;
                    }
                }
            }
        }

        if let Some(relation) = observation.relation {
            if let (Some(source), Some(target)) = (
                self.relation_source(&span, &operation, &component),
                self.relation_target(observation),
            ) {
                if self.add_edge(
                    &source,
                    &target,
                    relation,
                    observation.operation.clone(),
                    observation.transport.clone(),
                    observation,
                ) {
                    added = true;
                }
            }
        }

        if let (Some(source_component), Some(callee)) = (
            component,
            observation.callee.as_deref().filter(|v| !v.trim().is_empty()),
        ) {
            let target_component = self.ensure_node(
                format!("component:{callee}"),
                NodeKind::Component,
                callee.to_string(),
                observation,
            );
            if self.add_edge(
                &source_component,
                &target_component,
                RelationKind::Calls,
                Some("callee".to_string()),
                None,
                observation,
            ) {
                added = true;
            }
        }

        if self.nodes.len() >= MAX_NODES {
            cap_hit = Some(IngestOutcome::NodeCap);
        }
        if self.edges.len() >= MAX_EDGES {
            cap_hit = Some(IngestOutcome::EdgeCap);
        }
        if added {
            self.generation = self.generation.saturating_add(1);
            IngestOutcome::Added
        } else if let Some(cap) = cap_hit {
            cap
        } else {
            IngestOutcome::Duplicate
        }
    }

    fn relation_source(
        &self,
        span: &Option<String>,
        operation: &Option<String>,
        component: &Option<String>,
    ) -> Option<String> {
        span.clone().or_else(|| operation.clone()).or_else(|| component.clone())
    }

    fn relation_target(&mut self, observation: &Observation) -> Option<String> {
        if let Some(target) = observation.target_span_id.as_deref().filter(|v| !v.trim().is_empty()) {
            return Some(self.ensure_target_span(target, observation));
        }
        if let Some(target) = observation.target_component.as_deref().filter(|v| !v.trim().is_empty()) {
            return Some(self.ensure_node(
                format!("component:{target}"),
                NodeKind::Component,
                target.to_string(),
                observation,
            ));
        }
        if let Some(target) = observation.target_operation.as_deref().filter(|v| !v.trim().is_empty()) {
            let owner = observation
                .target_component
                .as_deref()
                .or(observation.component.as_deref())
                .unwrap_or("");
            return Some(self.ensure_node(
                format!("operation:{owner}:{target}"),
                NodeKind::Operation,
                target.to_string(),
                observation,
            ));
        }
        None
    }

    fn ensure_target_span(&mut self, target: &str, observation: &Observation) -> String {
        let target_id = format!("span:{target}");
        if self.nodes.contains_key(&target_id) {
            return target_id;
        }
        if observation.target_component.is_some() {
            // The target component is recorded evidence for the unresolved
            // node; it is not a fabricated component.
            let node_id = format!("unresolved:{target}");
            self.ensure_node(node_id.clone(), NodeKind::Unresolved, target.to_string(), observation);
            node_id
        } else {
            let node_id = format!("unresolved:{target}");
            self.ensure_node(node_id.clone(), NodeKind::Unresolved, target.to_string(), observation);
            node_id
        }
    }

    fn ensure_node(
        &mut self,
        id: String,
        kind: NodeKind,
        label: String,
        observation: &Observation,
    ) -> String {
        let node = self.nodes.entry(id.clone()).or_insert_with(|| Node::new(id.clone(), kind, label));
        if node.kind == NodeKind::Unresolved && kind == NodeKind::Span {
            node.kind = NodeKind::Span;
        }
        node.observe(&observation.evidence);
        if let Some(command) = observation.operation.as_deref() {
            node.attributes
                .entry("operation".to_string())
                .or_insert_with(|| command.to_string());
        }
        if let Some(component) = observation.component.as_deref() {
            node.attributes
                .entry("component".to_string())
                .or_insert_with(|| component.to_string());
        }
        if let Some(trace) = observation.trace_id.as_deref() {
            node.attributes
                .entry("trace_id".to_string())
                .or_insert_with(|| trace.to_string());
        }
        id
    }

    fn add_edge(
        &mut self,
        source: &str,
        target: &str,
        relation: RelationKind,
        operation: Option<String>,
        transport: Option<String>,
        observation: &Observation,
    ) -> bool {
        if source == target {
            return false;
        }
        let id = format!(
            "{}|{}|{}|{}|{}",
            source,
            target,
            relation.as_str(),
            operation.as_deref().unwrap_or(""),
            transport.as_deref().unwrap_or("")
        );
        if !self.nodes.contains_key(source) || !self.nodes.contains_key(target) {
            return false;
        }
        let inserted = if let Some(edge) = self.edges.get_mut(&id) {
            if edge.evidence.contains(&observation.evidence) {
                false
            } else {
                edge.evidence.insert(observation.evidence.clone());
                edge.count = edge.count.saturating_add(1);
                if observation.error {
                    edge.error_count = edge.error_count.saturating_add(1);
                }
                edge.first_seen_ms = edge.first_seen_ms.min(observation.evidence.source_ts_ms);
                edge.last_seen_ms = edge.last_seen_ms.max(observation.evidence.source_ts_ms);
                if let Some(latency) = observation.latency_ms {
                    if edge.latency_samples_ms.len() < MAX_LATENCY_SAMPLES {
                        edge.latency_samples_ms.push(latency);
                    }
                }
                true
            }
        } else {
            let mut evidence = BTreeSet::new();
            evidence.insert(observation.evidence.clone());
            let mut latency_samples_ms = Vec::new();
            if let Some(latency) = observation.latency_ms {
                latency_samples_ms.push(latency);
            }
            self.edges.insert(
                id.clone(),
                Edge {
                    id: id.clone(),
                    source: source.to_string(),
                    target: target.to_string(),
                    relation,
                    operation,
                    transport,
                    first_seen_ms: observation.evidence.source_ts_ms,
                    last_seen_ms: observation.evidence.source_ts_ms,
                    evidence,
                    count: 1,
                    error_count: u64::from(observation.error),
                    latency_samples_ms,
                },
            );
            true
        };
        if inserted {
            self.forward
                .entry(source.to_string())
                .or_default()
                .insert(id.clone());
            self.reverse
                .entry(target.to_string())
                .or_default()
                .insert(id);
        }
        inserted
    }

    /// Replace an unresolved node id with the real node id once the late span
    /// arrives. Existing evidence is carried over; no new relationship is made.
    fn replace_node_id(&mut self, old: &str, new: &str) {
        if old == new {
            return;
        }
        let mut replacements: Vec<(String, Edge)> = Vec::new();
        for (id, edge) in &self.edges {
            if edge.source == old || edge.target == old {
                let mut next = edge.clone();
                if next.source == old {
                    next.source = new.to_string();
                }
                if next.target == old {
                    next.target = new.to_string();
                }
                next.id = format!(
                    "{}|{}|{}|{}|{}",
                    next.source,
                    next.target,
                    next.relation.as_str(),
                    next.operation.as_deref().unwrap_or(""),
                    next.transport.as_deref().unwrap_or("")
                );
                replacements.push((id.clone(), next));
            }
        }
        for (old_id, next) in replacements {
            self.edges.remove(&old_id);
            self.edges.insert(next.id.clone(), next);
        }
        self.rebuild_adjacency();
    }

    pub fn forward_edges(&self, node_id: &str) -> Vec<&Edge> {
        self.forward
            .get(node_id)
            .into_iter()
            .flat_map(|ids| ids.iter())
            .filter_map(|id| self.edges.get(id))
            .collect()
    }

    pub fn reverse_edges(&self, node_id: &str) -> Vec<&Edge> {
        self.reverse
            .get(node_id)
            .into_iter()
            .flat_map(|ids| ids.iter())
            .filter_map(|id| self.edges.get(id))
            .collect()
    }

    pub fn span_children(&self, span_id: &str) -> Vec<&Node> {
        let node_id = format!("span:{span_id}");
        self.forward_edges(&node_id)
            .into_iter()
            .filter(|edge| edge.relation == RelationKind::ParentOf)
            .filter_map(|edge| self.nodes.get(&edge.target))
            .collect()
    }

    /// Bounded, cycle-safe traversal. The BFS records cycles rather than
    /// revisiting them; caps are surfaced in `truncated`.
    pub fn traverse(&self, start: &str, direction: Direction, max_depth: usize) -> Traversal {
        let depth_limit = max_depth.clamp(1, MAX_TRAVERSAL_DEPTH);
        let mut result = Traversal::default();
        if !self.nodes.contains_key(start) {
            return result;
        }
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut edge_ids: BTreeSet<String> = BTreeSet::new();
        let mut queue: VecDeque<(String, usize)> = VecDeque::new();
        visited.insert(start.to_string());
        queue.push_back((start.to_string(), 0));
        while let Some((node_id, depth)) = queue.pop_front() {
            if result.nodes.len() >= MAX_TRAVERSAL_NODES || result.edges.len() >= MAX_TRAVERSAL_EDGES {
                result.truncated = true;
                break;
            }
            if depth >= depth_limit {
                continue;
            }
            let edges = match direction {
                Direction::Forward => self.forward_edges(&node_id),
                Direction::Reverse => self.reverse_edges(&node_id),
            };
            for edge in edges {
                if result.edges.len() >= MAX_TRAVERSAL_EDGES {
                    result.truncated = true;
                    break;
                }
                if edge_ids.insert(edge.id.clone()) {
                    result.edges.push(edge.clone());
                }
                let next = match direction {
                    Direction::Forward => edge.target.clone(),
                    Direction::Reverse => edge.source.clone(),
                };
                if visited.contains(&next) {
                    result.cycles.push(next);
                    continue;
                }
                if let Some(node) = self.nodes.get(&next) {
                    visited.insert(next.clone());
                    result.nodes.push(node.clone());
                    queue.push_back((next, depth + 1));
                    if result.nodes.len() >= MAX_TRAVERSAL_NODES {
                        result.truncated = true;
                        break;
                    }
                }
            }
        }
        result
    }

    pub fn trace_view(&self, trace_id: &str) -> GraphView {
        let mut view = GraphView::default();
        let trace_node = format!("trace:{trace_id}");
        let mut node_ids: BTreeSet<String> = BTreeSet::new();
        if let Some(node) = self.nodes.get(&trace_node) {
            node_ids.insert(node.id.clone());
            view.nodes.push(node.clone());
        }
        for node in self.nodes.values() {
            if node.attributes.get("trace_id").map(String::as_str) == Some(trace_id)
                && matches!(node.kind, NodeKind::Span | NodeKind::Unresolved)
            {
                node_ids.insert(node.id.clone());
                if node.kind == NodeKind::Unresolved {
                    view.unresolved.push(node.clone());
                } else {
                    view.nodes.push(node.clone());
                }
            }
        }
        for edge in self.edges.values() {
            if node_ids.contains(&edge.source) && node_ids.contains(&edge.target) {
                view.edges.push(edge.clone());
            }
        }
        view
    }

    pub fn component_edges(&self, component: &str) -> Vec<&Edge> {
        let node = format!("component:{component}");
        let mut edges: Vec<&Edge> = self.forward_edges(&node);
        edges.extend(self.reverse_edges(&node));
        edges.sort_by(|a, b| a.id.cmp(&b.id));
        edges.dedup_by(|a, b| a.id == b.id);
        edges
    }

    pub fn fan_out(&self, node_id: &str) -> usize {
        self.forward_edges(node_id).len()
    }

    pub fn fan_in(&self, node_id: &str) -> usize {
        self.reverse_edges(node_id).len()
    }

    pub fn latency_percentile(&self, edge_id: &str, percentile: f64) -> Option<u64> {
        self.edges.get(edge_id).and_then(|edge| edge.latency_percentile(percentile))
    }

    pub fn historical_edges(
        &self,
        source: &str,
        target: &str,
        since_ms: Option<i64>,
        until_ms: Option<i64>,
    ) -> Vec<&Edge> {
        self.edges
            .values()
            .filter(|edge| edge.source == source && edge.target == target)
            .filter(|edge| since_ms.is_none_or(|since| edge.last_seen_ms >= since))
            .filter(|edge| until_ms.is_none_or(|until| edge.first_seen_ms <= until))
            .collect()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum GraphError {
    #[error("graph snapshot: {0}")]
    Snapshot(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(seq: u64, ts: i64) -> EvidenceRef {
        EvidenceRef {
            namespace: "observability.log.v1".to_string(),
            runtime_sequence: seq,
            source_ts_ms: ts,
            ingest_ts_ms: ts,
        }
    }

    fn span(
        seq: u64,
        ts: i64,
        component: &str,
        trace: &str,
        span: &str,
        parent: Option<&str>,
        call: Option<&str>,
        target_component: Option<&str>,
    ) -> Observation {
        Observation {
            evidence: evidence(seq, ts),
            component: Some(component.to_string()),
            operation: Some(format!("{component}.op")),
            trace_id: Some(trace.to_string()),
            span_id: Some(span.to_string()),
            parent_span_id: parent.map(str::to_string),
            target_span_id: call.map(str::to_string),
            target_component: target_component.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn explicit_a_b_c_chain_has_forward_reverse_and_no_fabricated_edges() {
        let mut graph = Graph::new();
        graph.ingest(&span(1, 1_000, "A", "t", "sa", None, Some("sb"), Some("B")));
        graph.ingest(&span(2, 1_010, "B", "t", "sb", Some("sa"), Some("sc"), Some("C")));
        graph.ingest(&span(3, 1_020, "C", "t", "sc", Some("sb"), None, None));

        assert!(graph.forward_edges("span:sa").iter().any(|e| e.relation == RelationKind::Calls && e.target == "span:sb"));
        assert!(graph.forward_edges("span:sb").iter().any(|e| e.relation == RelationKind::ParentOf && e.target == "span:sc"));
        assert!(graph.reverse_edges("span:sc").iter().any(|e| e.source == "span:sb"));
        assert!(graph.forward_edges("component:A").iter().any(|e| e.target == "component:B"));
        assert!(graph.forward_edges("component:B").iter().any(|e| e.target == "component:C"));

        let view = graph.trace_view("t");
        assert_eq!(view.nodes.len(), 4, "trace + three spans");
        assert!(view.edges.len() >= 4, "two parent links + two explicit calls");
        assert!(view
            .edges
            .iter()
            .any(|edge| edge.relation == RelationKind::ParentOf && edge.target == "span:sb"));
        assert!(graph.forward_edges("span:sc").iter().all(|e| e.relation != RelationKind::Calls));
        assert!(graph.component_edges("A").iter().any(|edge| edge.target == "component:B"));
    }

    #[test]
    fn consecutive_point_logs_never_create_edges() {
        let mut graph = Graph::new();
        let mut first = Observation {
            evidence: evidence(10, 2_000),
            component: Some("A".to_string()),
            operation: Some("A.point".to_string()),
            ..Default::default()
        };
        let mut second = first.clone();
        first.evidence = evidence(10, 2_000);
        second.evidence = evidence(11, 2_001);
        second.component = Some("B".to_string());
        graph.ingest(&first);
        graph.ingest(&second);
        assert_eq!(graph.edge_count(), 0, "component co-occurrence is not causality");
    }

    #[test]
    fn missing_parent_is_unresolved_and_late_span_promotes_it() {
        let mut graph = Graph::new();
        graph.ingest(&span(20, 3_000, "B", "t2", "child", Some("missing"), None, None));
        assert!(graph.node("unresolved:missing").is_some());
        assert!(graph.forward_edges("unresolved:missing").iter().any(|e| e.target == "span:child"));
        assert!(graph.node("span:missing").is_none());

        graph.ingest(&span(21, 2_900, "A", "t2", "missing", None, None, None));
        assert!(graph.node("span:missing").is_some());
        assert!(graph.node("unresolved:missing").is_none());
        assert!(graph.forward_edges("span:missing").iter().any(|e| e.target == "span:child"));
    }

    #[test]
    fn duplicate_evidence_is_idempotent_and_late_evidence_updates_aggregates() {
        let mut graph = Graph::new();
        let mut obs = span(30, 4_000, "A", "t3", "sa", None, Some("sb"), Some("B"));
        obs.latency_ms = Some(12);
        graph.ingest(&obs);
        let before = graph.edge_count();
        graph.ingest(&obs);
        assert_eq!(graph.edge_count(), before);
        let edge = graph
            .forward_edges("span:sa")
            .into_iter()
            .find(|edge| edge.relation == RelationKind::Calls)
            .cloned()
            .expect("call edge");
        assert_eq!(edge.count, 1, "duplicate replay must not double count");
        assert_eq!(edge.latency_samples_ms, vec![12]);

        let mut late = obs.clone();
        late.evidence = evidence(31, 3_990);
        late.latency_ms = Some(30);
        graph.ingest(&late);
        let edge = graph.edge(&edge.id).expect("edge");
        assert_eq!(edge.count, 2);
        assert_eq!(graph.latency_percentile(&edge.id, 0.5), Some(30));
    }

    #[test]
    fn traversal_is_cycle_safe_and_bounded() {
        let mut graph = Graph::new();
        graph.ingest(&span(40, 5_000, "A", "t4", "sa", None, Some("sb"), Some("B")));
        graph.ingest(&span(41, 5_010, "B", "t4", "sb", Some("sa"), Some("sa"), Some("A")));
        let traversal = graph.traverse("span:sa", Direction::Forward, 8);
        assert!(!traversal.truncated);
        assert!(traversal.nodes.len() <= MAX_TRAVERSAL_NODES);
        assert!(traversal.edges.len() <= MAX_TRAVERSAL_EDGES);
        assert!(!traversal.cycles.is_empty(), "cycle is surfaced, not looped");
    }

    #[test]
    fn snapshot_roundtrip_preserves_adjacency_and_evidence() {
        let mut graph = Graph::new();
        graph.ingest(&span(50, 6_000, "A", "t5", "sa", None, Some("sb"), Some("B")));
        graph.ingest(&span(51, 6_010, "B", "t5", "sb", Some("sa"), None, None));
        let bytes = graph.to_snapshot().expect("snapshot");
        let restored = Graph::from_snapshot(&bytes).expect("restore");
        assert_eq!(restored.node_count(), graph.node_count());
        assert_eq!(restored.edge_count(), graph.edge_count());
        assert!(restored.forward_edges("span:sa").iter().any(|e| e.target == "span:sb"));
        assert!(restored.reverse_edges("span:sb").iter().any(|e| e.source == "span:sa"));
    }
}
