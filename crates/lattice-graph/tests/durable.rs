//! P0.3 — durable causal relationship projection over the real SurrealKV store.
//!
//! Every restart test drops both the projection and the store, then reopens the
//! same directory. That is the property the product needs: relationships must
//! survive process restart without rescanning the ledger.

use std::sync::Arc;

use nai_lattice_graph::durable::{DurableGraphProjection, STATE_READY};
use nai_lattice_graph::{
    Direction, EvidenceRef, NodeKind, Observation, RelationKind, GRAPH_PROJECTION_SCHEMA,
};
use nai_lattice_hotstore::HotStore;
use nai_lattice_hotstore_surrealkv::{SurrealKvHotStore, SurrealKvOptions};

const PREFIX: &str = "projection/graph/v1";

fn open_store(path: &std::path::Path) -> Arc<dyn HotStore> {
    Arc::new(
        SurrealKvHotStore::open(SurrealKvOptions::new(path.to_path_buf()))
            .expect("open surrealkv store"),
    )
}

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
    trace: &str,
    span_id: &str,
    parent: Option<&str>,
) -> Observation {
    Observation {
        evidence: evidence(seq, ts),
        component: Some("comp-a".to_string()),
        operation: Some("op-a".to_string()),
        trace_id: Some(trace.to_string()),
        span_id: Some(span_id.to_string()),
        parent_span_id: parent.map(str::to_string),
        ..Default::default()
    }
}

fn edge_between<'a>(
    view: &'a nai_lattice_graph::GraphView,
    source: &str,
    target: &str,
    relation: RelationKind,
) -> Option<&'a nai_lattice_graph::Edge> {
    view.edges
        .iter()
        .find(|edge| edge.source == source && edge.target == target && edge.relation == relation)
}

#[test]
fn restart_preserves_relationships_and_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");

    {
        let store = open_store(&db);
        let projection = DurableGraphProjection::open(store.clone(), PREFIX);
        projection.apply(&span(1, 1_000, "T1", "root", None)).unwrap();
        projection
            .apply(&span(2, 1_001, "T1", "child", Some("root")))
            .unwrap();
        projection.checkpoint().unwrap();
        assert_eq!(projection.applied_sequence(), 2);
        assert_eq!(projection.state(), STATE_READY);
        projection
            .set_state("READY", None);
        drop(projection);
        drop(store);
    }

    {
        let store = open_store(&db);
        let projection = DurableGraphProjection::open(store.clone(), PREFIX);
        assert_eq!(projection.applied_sequence(), 2, "cursor did not survive restart");
        assert_eq!(projection.state(), STATE_READY);
        assert!(projection.node("span:root").is_some());
        assert!(projection.node("span:child").is_some());

        let view = projection.trace_view("T1");
        let edge = edge_between(&view, "span:root", "span:child", RelationKind::ParentOf)
            .expect("parent edge survived restart");
        assert_eq!(edge.count, 1);

        // Replaying the same canonical evidence must not inflate the edge.
        projection
            .apply(&span(2, 1_001, "T1", "child", Some("root")))
            .unwrap();
        projection.checkpoint().unwrap();
        let view = projection.trace_view("T1");
        let edge = edge_between(&view, "span:root", "span:child", RelationKind::ParentOf)
            .expect("parent edge");
        assert_eq!(edge.count, 1, "duplicate ingestion changed the edge count");
    }
}

#[test]
fn late_span_promotes_unresolved_reference_and_persists() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    {
        let store = open_store(&db);
        let projection = DurableGraphProjection::open(store.clone(), PREFIX);
        // The child arrives before its parent.
        projection
            .apply(&span(1, 1_000, "T1", "child", Some("root")))
            .unwrap();
        assert!(
            projection.node("unresolved:root").is_some(),
            "missing parent must be an explicit unresolved node"
        );
        projection.checkpoint().unwrap();

        // The late parent arrives and promotes the unresolved reference.
        projection.apply(&span(2, 1_001, "T1", "root", None)).unwrap();
        assert!(projection.node("unresolved:root").is_none());
        assert!(projection.node("span:root").is_some());
        let view = projection.trace_view("T1");
        assert!(
            edge_between(&view, "span:root", "span:child", RelationKind::ParentOf).is_some(),
            "promotion did not re-point the existing evidence"
        );
        projection.checkpoint().unwrap();
        drop(projection);
        drop(store);
    }

    {
        let store = open_store(&db);
        let projection = DurableGraphProjection::open(store.clone(), PREFIX);
        assert!(
            projection.node("unresolved:root").is_none(),
            "stale unresolved node reappeared after restart"
        );
        assert!(projection.node("span:root").is_some());
        let view = projection.trace_view("T1");
        assert!(
            edge_between(&view, "span:root", "span:child", RelationKind::ParentOf).is_some(),
            "promoted edge did not survive restart"
        );
    }
}

#[test]
fn out_of_order_and_duplicate_ingestion_converge() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);

    // Higher sequence first, lower sequence afterwards: source time and ingest
    // order do not decide causality, and the cursor must stay monotonic.
    projection
        .apply(&span(3, 1_002, "T1", "c", Some("b")))
        .unwrap();
    projection.apply(&span(1, 1_000, "T1", "a", None)).unwrap();
    projection
        .apply(&span(3, 1_002, "T1", "c", Some("b")))
        .unwrap();
    projection.checkpoint().unwrap();

    assert_eq!(projection.applied_sequence(), 3);
    let view = projection.trace_view("T1");
    let edge = edge_between(&view, "unresolved:b", "span:c", RelationKind::ParentOf)
        .expect("explicit unresolved parent edge");
    assert_eq!(edge.count, 1);
    assert_eq!(edge.evidence.len(), 1);

    // An unrelated session must not appear in this trace's view.
    projection
        .apply(&span(4, 1_003, "T2", "x", None))
        .unwrap();
    let view = projection.trace_view("T1");
    assert!(!view.nodes.iter().any(|node| node.id == "span:x"));
}

#[test]
fn artifact_tool_scope_and_causation_relationships_persist() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let observation = Observation {
        evidence: evidence(1, 1_000),
        component: Some("comp-a".to_string()),
        operation: Some("op-a".to_string()),
        trace_id: Some("T1".to_string()),
        span_id: Some("s1".to_string()),
        artifact_id: Some("artifact://blake3/out".to_string()),
        artifact_source_id: Some("artifact://blake3/in".to_string()),
        artifact_refs: vec!["artifact://blake3/ref".to_string()],
        tool_name: Some("lattice.query".to_string()),
        tool_invocation_id: Some("inv-1".to_string()),
        session_id: Some("sess-1".to_string()),
        agent_id: Some("agent-1".to_string()),
        causation_id: Some("cause-1".to_string()),
        ..Default::default()
    };

    {
        let store = open_store(&db);
        let projection = DurableGraphProjection::open(store.clone(), PREFIX);
        projection.apply(&observation).unwrap();
        projection.checkpoint().unwrap();

        assert_eq!(
            projection
                .node("artifact:artifact://blake3/out")
                .expect("output artifact")
                .kind,
            NodeKind::Artifact
        );
        assert_eq!(
            projection.node("tool:lattice.query").expect("tool node").kind,
            NodeKind::Tool
        );
        assert_eq!(
            projection.node("session:sess-1").expect("session node").kind,
            NodeKind::Session
        );
        assert_eq!(
            projection.node("agent:agent-1").expect("agent node").kind,
            NodeKind::Agent
        );
        let view = projection.trace_view("T1");
        assert!(
            edge_between(
                &view,
                "artifact:artifact://blake3/out",
                "artifact:artifact://blake3/in",
                RelationKind::DerivedFrom
            )
            .is_some(),
            "artifact derivation edge missing"
        );
        let invoked = edge_between(&view, "span:s1", "tool:lattice.query", RelationKind::Invoked)
            .expect("tool invocation edge");
        assert_eq!(invoked.attributes.get("invocation").map(String::as_str), Some("inv-1"));
        assert!(edge_between(&view, "span:s1", "session:sess-1", RelationKind::Within).is_some());
        assert!(edge_between(&view, "session:sess-1", "agent:agent-1", RelationKind::Within).is_some());
        assert!(
            edge_between(&view, "unresolved:cause-1", "span:s1", RelationKind::Caused).is_some(),
            "causation edge missing"
        );
        drop(projection);
        drop(store);
    }

    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);
    let view = projection.trace_view("T1");
    assert!(edge_between(
        &view,
        "artifact:artifact://blake3/out",
        "artifact:artifact://blake3/in",
        RelationKind::DerivedFrom
    )
    .is_some());
    assert!(edge_between(&view, "span:s1", "tool:lattice.query", RelationKind::Invoked).is_some());
}

#[test]
fn sync_advances_over_non_graph_telemetry() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);

    let plain = event(1, serde_json::json!({"component": "comp-a", "level": "info"}));
    let applied = projection.sync_events(&[plain]).unwrap();
    assert_eq!(applied, 0);
    assert_eq!(projection.applied_sequence(), 1);
    assert_eq!(projection.node_count(), 0, "health telemetry polluted the graph");

    let traced = event(
        2,
        serde_json::json!({"component": "comp-a", "trace_id": "T1", "span_id": "s1"}),
    );
    let applied = projection.sync_events(&[traced]).unwrap();
    assert_eq!(applied, 1);
    assert_eq!(projection.applied_sequence(), 2);
    assert!(projection.node("span:s1").is_some());
    projection.checkpoint().unwrap();
    assert_eq!(projection.state(), STATE_READY);
}

#[test]
fn memory_records_never_enter_the_execution_graph() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);

    let mut memory = event(
        1,
        serde_json::json!({
            "source": "lusi.memory",
            "record": {
                "id": "mem-1",
                "kind": "preference",
                "text": "User prefers concise answers",
                "createdAtMs": 1_764_700_000_000i64,
                "edges": [{"relation": "about", "target": "response_style"}]
            }
        }),
    );
    memory.namespace = "nai.lattice.memory".to_string();
    memory.event_type = "memory.record".to_string();
    // LUSI stores the record id as the correlation id. That must not be
    // mistaken for an execution trace and must not create a trace node.
    memory.correlation_id = Some("mem-1".to_string());

    let applied = projection.sync_events(&[memory]).unwrap();
    assert_eq!(applied, 0, "memory.record is not execution relationship evidence");
    assert_eq!(projection.applied_sequence(), 1, "the cursor must still advance");
    assert_eq!(projection.node_count(), 0, "memory record created an execution node");
    assert_eq!(projection.edge_count(), 0, "memory record created an execution edge");
    assert!(projection.trace_view("mem-1").nodes.is_empty());
}

#[test]
fn checkpoint_schema_is_stable() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);
    projection.apply(&span(1, 1_000, "T1", "a", None)).unwrap();
    projection
        .apply(&span(2, 1_001, "T1", "b", Some("a")))
        .unwrap();
    projection.checkpoint().unwrap();
    let json = projection.checkpoint_json();
    assert_eq!(json["schema"], GRAPH_PROJECTION_SCHEMA);
    assert_eq!(json["applied_sequence"], 2);
    assert_eq!(json["state"], STATE_READY);
    let traversal = projection.traverse("span:a", Direction::Forward, 8);
    assert!(traversal.nodes.iter().any(|node| node.id == "span:b"));
    assert!(traversal
        .edges
        .iter()
        .any(|edge| edge.relation == RelationKind::ParentOf));
}

fn event(seq: u64, payload: serde_json::Value) -> nai_lattice_core::CanonicalEvent {
    nai_lattice_core::CanonicalEvent {
        event_id: nai_lattice_core::EventId {
            raw: format!("event-{seq}"),
        },
        runtime_sequence: seq,
        timestamp_utc_ms: 1_700_000_000_000 + seq as i64,
        device_id: Default::default(),
        producer_app: "test-producer".to_string(),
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





// ---------------------------------------------------------------------------
// P0.5 — forced-termination matrix
// ---------------------------------------------------------------------------

fn chain(seq: u64) -> Observation {
    let parent = (seq > 1).then(|| format!("s{}", seq - 1));
    span(
        seq,
        1_000 + seq as i64,
        "crash-trace",
        &format!("s{seq}"),
        parent.as_deref(),
    )
}

fn run_crash_child(db: &std::path::Path, mode: &str) {
    let exe = std::env::current_exe().expect("current test binary");
    let status = std::process::Command::new(exe)
        .args(["--exact", "graph_crash_child", "--ignored", "--test-threads=1"])
        .env("NAI_GRAPH_CRASH_DIR", db)
        .env("NAI_GRAPH_CRASH_MODE", mode)
        .status()
        .expect("spawn crash child");
    assert!(!status.success(), "the crash child exited cleanly");
}

#[test]
#[ignore = "child process for the forced-termination matrix"]
fn graph_crash_child() {
    let Ok(dir) = std::env::var("NAI_GRAPH_CRASH_DIR") else {
        return;
    };
    let mode = std::env::var("NAI_GRAPH_CRASH_MODE").unwrap_or_default();
    let store = open_store(std::path::Path::new(&dir));
    let projection = DurableGraphProjection::open(store, PREFIX);
    for seq in 1..=10u64 {
        projection.apply(&chain(seq)).unwrap();
    }
    if mode == "after_checkpoint" {
        projection.checkpoint().unwrap();
        for seq in 11..=20u64 {
            projection.apply(&chain(seq)).unwrap();
        }
    }
    // Abrupt death: no Drop, no final checkpoint, no closer thread.
    std::process::abort();
}

#[test]
#[ignore = "forced-termination matrix (spawns crashing children)"]
fn crash_before_checkpoint_loses_nothing_and_replays_idempotently() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    run_crash_child(&db, "before_checkpoint");

    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);
    assert_eq!(projection.applied_sequence(), 0);
    assert_eq!(projection.edge_count(), 0);

    for seq in 1..=10u64 {
        projection.apply(&chain(seq)).unwrap();
    }
    projection.checkpoint().unwrap();
    assert_eq!(projection.edge_count(), 9);
    // Replay after the checkpoint must converge, not inflate.
    for seq in 1..=10u64 {
        projection.apply(&chain(seq)).unwrap();
    }
    projection.checkpoint().unwrap();
    assert_eq!(projection.edge_count(), 9);
    assert_eq!(projection.trace_view("crash-trace").edges.len(), 9);
}

#[test]
#[ignore = "forced-termination matrix (spawns crashing children)"]
fn crash_after_checkpoint_restores_published_state_and_converges() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    run_crash_child(&db, "after_checkpoint");

    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store, PREFIX);
    // The checkpointed prefix survived; the uncheckpointed suffix did not.
    assert_eq!(projection.applied_sequence(), 10);
    assert_eq!(projection.edge_count(), 9);

    for seq in 11..=20u64 {
        projection.apply(&chain(seq)).unwrap();
    }
    projection.checkpoint().unwrap();
    assert_eq!(projection.applied_sequence(), 20);
    assert_eq!(projection.edge_count(), 19);
    for seq in 11..=20u64 {
        projection.apply(&chain(seq)).unwrap();
    }
    projection.checkpoint().unwrap();
    assert_eq!(projection.edge_count(), 19);
    assert_eq!(projection.trace_view("crash-trace").edges.len(), 19);
}


#[test]
fn ready_transition_clears_the_previous_error() {
    let dir = tempfile::tempdir().unwrap();
    let store = open_store(&dir.path().join("db"));
    let projection = DurableGraphProjection::open(store, PREFIX);

    projection.set_state("DEGRADED", Some("disk full".to_string()));
    assert_eq!(projection.checkpoint_json()["last_error"], "disk full");

    projection.set_state(STATE_READY, None);
    assert_eq!(projection.state(), STATE_READY);
    assert!(
        projection.checkpoint_json()["last_error"].is_null(),
        "a healthy transition must not keep reporting a recovered incident"
    );
}
