use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;

pub const MEMORY_NAMESPACE: &str = "nai.lattice.memory";
pub const EVENT_MEMORY_RECORD: &str = "memory.record";
pub const EVENT_MEMORY_DELETE: &str = "memory.delete";
pub const EVENT_MEMORY_EXPORT: &str = "memory.export";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryEdge {
    pub relation: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub id: String,
    pub kind: String,
    pub text: String,
    #[serde(rename = "createdAtMs", alias = "created_at_ms", default)]
    pub created_at_ms: i64,
    #[serde(default)]
    pub edges: Vec<MemoryEdge>,
    #[serde(default)]
    pub metadata: Value,
    #[serde(rename = "userId", alias = "user_id", default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub runtime_sequence: u64,
    #[serde(default)]
    pub tombstoned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryGraphNode {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(rename = "userId", alias = "user_id", skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(rename = "createdAtMs", alias = "created_at_ms", skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryGraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub relation: String,
    #[serde(rename = "userId", alias = "user_id", skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(rename = "runtimeSequence", alias = "runtime_sequence")]
    pub runtime_sequence: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct MemoryGraphState {
    records: BTreeMap<String, MemoryRecord>,
    nodes: BTreeMap<String, MemoryGraphNode>,
    edges: Vec<MemoryGraphEdge>,
    applied_sequence: u64,
}

pub struct MemoryGraphProjection {
    inner: RwLock<MemoryGraphState>,
    snapshot_path: Option<std::path::PathBuf>,
    last_persisted_seq: std::sync::atomic::AtomicU64,
}

impl Default for MemoryGraphProjection {
    fn default() -> Self {
        Self::new()
    }
}

impl MemoryGraphProjection {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(MemoryGraphState::default()),
            snapshot_path: None,
            last_persisted_seq: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// Open a durable memory-graph projection with a persisted snapshot cursor
    /// (`memory-graph.json`). On restart, the cursor is restored in O(1) so the
    /// background projection worker does not re-scan the whole ledger from seq 0.
    pub fn open_with_snapshot(path: std::path::PathBuf) -> Self {
        let mut restored = MemoryGraphState::default();
        if let Ok(bytes) = std::fs::read(&path) {
            if let Ok(state) = serde_json::from_slice::<MemoryGraphState>(&bytes) {
                restored = state;
            }
        }
        let seq = restored.applied_sequence;
        Self {
            inner: RwLock::new(restored),
            snapshot_path: Some(path),
            last_persisted_seq: std::sync::atomic::AtomicU64::new(seq),
        }
    }

    fn maybe_persist_snapshot(&self, force: bool) {
        let Some(path) = &self.snapshot_path else {
            return;
        };
        let state = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let cur = state.applied_sequence;
        let prev = self
            .last_persisted_seq
            .load(std::sync::atomic::Ordering::Relaxed);
        if !force && cur.saturating_sub(prev) < 512 {
            return;
        }
        if cur == prev {
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(&*state) {
            drop(state);
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, &bytes).is_ok() {
                if std::fs::rename(&tmp, path).is_ok() {
                    self.last_persisted_seq
                        .store(cur, std::sync::atomic::Ordering::Relaxed);
                } else {
                    let _ = std::fs::remove_file(&tmp);
                }
            }
        }
    }

    pub fn applied_sequence(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .applied_sequence
    }

    /// Move the cursor past non-memory ledger traffic once the namespace has
    /// been proven exhausted, so the projection worker does not rescan the
    /// ledger on every tick when no memory events remain.
    pub fn advance(&self, runtime_sequence: u64) {
        {
            let mut state = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if runtime_sequence <= state.applied_sequence {
                return;
            }
            state.applied_sequence = state.applied_sequence.max(runtime_sequence);
        }
        self.maybe_persist_snapshot(false);
    }

    pub fn apply_event(&self, seq: u64, event_type: &str, payload: &Value) {
        let mut mutated = false;
        {
            let mut state = self.inner.write().unwrap_or_else(|e| e.into_inner());
            if seq <= state.applied_sequence && state.applied_sequence > 0 {
                return;
            }
            state.applied_sequence = state.applied_sequence.max(seq);

            match event_type {
                EVENT_MEMORY_RECORD => {
                    let record_val = payload.get("record").unwrap_or(payload);
                    let id = record_val
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from);
                if let Some(id) = id {
                    mutated = true;

                let kind = record_val
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("record")
                    .to_string();
                let text = record_val
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let created_at_ms = record_val
                    .get("createdAtMs")
                    .or_else(|| record_val.get("created_at_ms"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let user_id = payload
                    .get("userId")
                    .or_else(|| payload.get("user_id"))
                    .or_else(|| record_val.get("userId"))
                    .or_else(|| record_val.get("user_id"))
                    .and_then(Value::as_str)
                    .map(String::from);
                let scope = payload
                    .get("scope")
                    .or_else(|| record_val.get("scope"))
                    .and_then(Value::as_str)
                    .map(String::from);
                let metadata = record_val
                    .get("metadata")
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                let mut edges = Vec::new();
                if let Some(arr) = record_val.get("edges").and_then(Value::as_array) {
                    for edge_val in arr {
                        if let (Some(rel), Some(tgt)) = (
                            edge_val.get("relation").and_then(Value::as_str),
                            edge_val.get("target").and_then(Value::as_str),
                        ) {
                            edges.push(MemoryEdge {
                                relation: rel.to_string(),
                                target: tgt.to_string(),
                            });
                        }
                    }
                }

                let record = MemoryRecord {
                    id: id.clone(),
                    kind: kind.clone(),
                    text: text.clone(),
                    created_at_ms,
                    edges: edges.clone(),
                    metadata: metadata.clone(),
                    user_id: user_id.clone(),
                    scope: scope.clone(),
                    runtime_sequence: seq,
                    tombstoned: false,
                };
                state.records.insert(id.clone(), record);

                // Add or update semantic node for this record
                let record_node_id = format!("record:{}", id);
                state.nodes.insert(
                    record_node_id.clone(),
                    MemoryGraphNode {
                        id: record_node_id.clone(),
                        kind: kind.clone(),
                        label: if !text.is_empty() {
                            text.clone()
                        } else {
                            id.clone()
                        },
                        text: Some(text),
                        user_id: user_id.clone(),
                        scope: scope.clone(),
                        created_at_ms: Some(created_at_ms),
                        metadata: Some(metadata),
                    },
                );

                // Remove prior outgoing edges for this record before adding fresh ones
                state.edges.retain(|e| e.source != record_node_id);

                // Add target concept/entity nodes and edges
                for edge in edges {
                    let target_id = if state.records.contains_key(&edge.target) {
                        format!("record:{}", edge.target)
                    } else {
                        format!("concept:{}", edge.target)
                    };

                    if !state.nodes.contains_key(&target_id) {
                        state.nodes.insert(
                            target_id.clone(),
                            MemoryGraphNode {
                                id: target_id.clone(),
                                kind: "concept".to_string(),
                                label: edge.target.clone(),
                                text: None,
                                user_id: user_id.clone(),
                                scope: scope.clone(),
                                created_at_ms: Some(created_at_ms),
                                metadata: None,
                            },
                        );
                    }

                    let edge_id = format!(
                        "edge:{}->{}:{}",
                        record_node_id, target_id, edge.relation
                    );
                    state.edges.push(MemoryGraphEdge {
                        id: edge_id,
                        source: record_node_id.clone(),
                        target: target_id,
                        relation: edge.relation,
                        user_id: user_id.clone(),
                        scope: scope.clone(),
                        runtime_sequence: seq,
                    });
                }
                }
            }
            EVENT_MEMORY_DELETE => {
                mutated = true;
                let id = payload
                    .get("id")
                    .or_else(|| payload.get("recordId"))
                    .or_else(|| payload.get("record_id"))
                    .and_then(Value::as_str);

                if let Some(record_id) = id {
                    if let Some(record) = state.records.get_mut(record_id) {
                        record.tombstoned = true;
                    }
                    let record_node_id = format!("record:{}", record_id);
                    state.nodes.remove(&record_node_id);
                    state
                        .edges
                        .retain(|e| e.source != record_node_id && e.target != record_node_id);
                    prune_orphan_concepts(&mut state);
                }
            }
            _ => {}
        }
        }
        self.maybe_persist_snapshot(mutated);
    }

    pub fn get_record(&self, id: &str) -> Option<MemoryRecord> {
        let state = self.inner.read().unwrap_or_else(|e| e.into_inner());
        state
            .records
            .get(id)
            .filter(|r| !r.tombstoned)
            .cloned()
    }

    pub fn list_records(
        &self,
        user_id: Option<&str>,
        scope: Option<&str>,
        kind: Option<&str>,
        limit: usize,
    ) -> Vec<MemoryRecord> {
        let state = self.inner.read().unwrap_or_else(|e| e.into_inner());
        state
            .records
            .values()
            .filter(|r| !r.tombstoned)
            .filter(|r| user_id.is_none() || r.user_id.as_deref() == user_id)
            .filter(|r| scope.is_none() || r.scope.as_deref() == scope)
            .filter(|r| kind.is_none() || r.kind == kind.unwrap())
            .take(limit.max(1).min(1000))
            .cloned()
            .collect()
    }

    pub fn graph_view(&self, user_id: Option<&str>, scope: Option<&str>) -> Value {
        let state = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let matching_edges: Vec<&MemoryGraphEdge> = state
            .edges
            .iter()
            .filter(|e| user_id.is_none() || e.user_id.as_deref() == user_id)
            .filter(|e| scope.is_none() || e.scope.as_deref() == scope)
            .collect();

        let mut referenced_nodes = BTreeSet::new();
        for e in &matching_edges {
            referenced_nodes.insert(e.source.as_str());
            referenced_nodes.insert(e.target.as_str());
        }

        let nodes: Vec<&MemoryGraphNode> = state
            .nodes
            .values()
            .filter(|n| {
                if referenced_nodes.contains(n.id.as_str()) {
                    return true;
                }
                let user_ok = user_id.is_none() || n.user_id.as_deref() == user_id;
                let scope_ok = scope.is_none() || n.scope.as_deref() == scope;
                user_ok && scope_ok
            })
            .collect();

        let active_records = state
            .records
            .values()
            .filter(|r| !r.tombstoned)
            .filter(|r| user_id.is_none() || r.user_id.as_deref() == user_id)
            .filter(|r| scope.is_none() || r.scope.as_deref() == scope)
            .count();

        json!({
            "schema": "lattice.memory-graph/v1",
            "nodes": nodes,
            "edges": matching_edges,
            "stats": {
                "record_count": active_records,
                "node_count": nodes.len(),
                "edge_count": matching_edges.len(),
            }
        })
    }

    pub fn export(&self, user_id: Option<&str>, scope: Option<&str>) -> Value {
        let records = self.list_records(user_id, scope, None, 10000);
        json!({
            "schema": "lattice.memory-export/v1",
            "user_id": user_id,
            "scope": scope,
            "count": records.len(),
            "records": records,
        })
    }

    pub fn purge_retention(&self, before_ms: i64) -> usize {
        let mut state = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut purged_ids = Vec::new();
        for (id, r) in state.records.iter_mut() {
            if r.created_at_ms < before_ms && !r.tombstoned {
                r.tombstoned = true;
                purged_ids.push(id.clone());
            }
        }
        for id in &purged_ids {
            let node_id = format!("record:{}", id);
            state.nodes.remove(&node_id);
            state
                .edges
                .retain(|e| e.source != node_id && e.target != node_id);
        }
        prune_orphan_concepts(&mut state);
        purged_ids.len()
    }
}

/// Remove concept nodes that no longer have any incident semantic edge. A
/// concept is shared, so it is kept while any record still references it.
fn prune_orphan_concepts(state: &mut MemoryGraphState) {
    let mut referenced: BTreeSet<String> = BTreeSet::new();
    for edge in &state.edges {
        referenced.insert(edge.source.clone());
        referenced.insert(edge.target.clone());
    }
    state
        .nodes
        .retain(|id, _| !id.starts_with("concept:") || referenced.contains(id));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_memory_graph_lifecycle() {
        let proj = MemoryGraphProjection::new();
        assert_eq!(proj.applied_sequence(), 0);

        // Append a memory record with edges
        let payload = json!({
            "source": "lusi.memory",
            "userId": "user-42",
            "scope": "work",
            "record": {
                "id": "mem-1",
                "kind": "preference",
                "text": "User prefers concise answers",
                "createdAtMs": 1700000000000i64,
                "edges": [
                    { "relation": "about", "target": "response_style" },
                    { "relation": "applies_to", "target": "chat" }
                ],
                "metadata": { "confidence": 0.95 }
            }
        });
        proj.apply_event(1, EVENT_MEMORY_RECORD, &payload);
        assert_eq!(proj.applied_sequence(), 1);

        let rec = proj.get_record("mem-1").expect("mem-1 found");
        assert_eq!(rec.id, "mem-1");
        assert_eq!(rec.kind, "preference");
        assert_eq!(rec.user_id.as_deref(), Some("user-42"));
        assert_eq!(rec.scope.as_deref(), Some("work"));

        // Check semantic graph
        let graph = proj.graph_view(Some("user-42"), Some("work"));
        assert_eq!(graph["schema"], "lattice.memory-graph/v1");
        assert_eq!(graph["stats"]["record_count"], 1);
        let nodes = graph["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 3); // 1 record + 2 concepts
        let edges = graph["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 2);

        // Delete memory record
        proj.apply_event(2, EVENT_MEMORY_DELETE, &json!({ "id": "mem-1" }));
        assert_eq!(proj.applied_sequence(), 2);
        assert!(proj.get_record("mem-1").is_none());

        let graph_after = proj.graph_view(Some("user-42"), Some("work"));
        assert_eq!(graph_after["stats"]["record_count"], 0);
        assert_eq!(graph_after["stats"]["edge_count"], 0);
        assert_eq!(graph_after["stats"]["node_count"], 0);
        assert!(graph_after["nodes"].as_array().unwrap().is_empty());

        // Snake_case scope at the record level is accepted too, so a client
        // can scope records before live user data is written.
        proj.apply_event(
            3,
            EVENT_MEMORY_RECORD,
            &json!({
                "source": "lusi.memory",
                "record": {
                    "id": "mem-2",
                    "kind": "fact",
                    "text": "Scoped fact",
                    "createdAtMs": 1700000001000i64,
                    "user_id": "user-77",
                    "scope": "personal"
                }
            }),
        );
        let scoped = proj.list_records(Some("user-77"), Some("personal"), Some("fact"), 10);
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "mem-2");
        assert!(proj
            .list_records(Some("user-42"), Some("work"), None, 10)
            .is_empty());
    }
}
