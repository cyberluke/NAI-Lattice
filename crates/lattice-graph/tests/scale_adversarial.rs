//! P0.6 — adversarial scale: 100 000 unrelated emitter-health records around a
//! small A -> B -> C execution graph.
//!
//! The gate is not "the graph can hold 100k nodes". It is the opposite: the
//! unrelated telemetry must advance the durable cursor without creating graph
//! nodes or edges, and the targeted view/traversal must stay index-driven.
//!
//! Run with `cargo test -p nai-lattice-graph --test scale_adversarial -- --nocapture`.

use std::sync::Arc;
use std::time::Instant;

use nai_lattice_core::{CanonicalEvent, EventId};
use nai_lattice_graph::durable::{DurableGraphProjection, STATE_READY};
use nai_lattice_graph::{Direction, RelationKind, GRAPH_PROJECTION_SCHEMA};
use nai_lattice_hotstore::HotStore;
use nai_lattice_hotstore_surrealkv::{SurrealKvHotStore, SurrealKvOptions};

const PREFIX: &str = "projection/graph/v1";
const UNRELATED: u64 = 100_000;
const PAGE: u64 = 10_000;
const TRACE: &str = "adversarial-A-B-C";

fn open_store(path: &std::path::Path) -> Arc<dyn HotStore> {
    Arc::new(
        SurrealKvHotStore::open(SurrealKvOptions::new(path.to_path_buf()))
            .expect("open surrealkv store"),
    )
}

fn event(seq: u64, payload: serde_json::Value) -> CanonicalEvent {
    CanonicalEvent {
        event_id: EventId {
            raw: format!("evt-{seq:016}"),
        },
        runtime_sequence: seq,
        timestamp_utc_ms: 1_700_000_000_000 + seq as i64,
        device_id: Default::default(),
        producer_app: "adversarial-producer".to_string(),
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

fn health(seq: u64) -> CanonicalEvent {
    event(
        seq,
        serde_json::json!({
            "ts_ms": 1_700_000_000_000i64 + seq as i64,
            "component": format!("emitter-{}", seq % 16),
            "level": "info",
            "message": "emitter health",
        }),
    )
}

fn target_events() -> Vec<CanonicalEvent> {
    vec![
        event(
            50_001,
            serde_json::json!({
                "ts_ms": 1_700_000_050_001i64,
                "component": "comp-a",
                "operation": "op-a",
                "trace_id": TRACE,
                "span_id": "A",
                "call": { "target_span_id": "B", "transport": "naf" },
            }),
        ),
        event(
            50_002,
            serde_json::json!({
                "ts_ms": 1_700_000_050_002i64,
                "component": "comp-a",
                "operation": "op-a",
                "trace_id": TRACE,
                "span_id": "B",
                "parent_span_id": "A",
                "call": { "target_span_id": "C", "transport": "naf" },
            }),
        ),
        event(
            50_003,
            serde_json::json!({
                "ts_ms": 1_700_000_050_003i64,
                "component": "comp-a",
                "operation": "op-a",
                "trace_id": TRACE,
                "span_id": "C",
                "parent_span_id": "B",
            }),
        ),
    ]
}

fn percentile(samples: &mut [u128], percentile: f64) -> u128 {
    samples.sort_unstable();
    if samples.is_empty() {
        return 0;
    }
    let rank = ((samples.len() - 1) as f64 * percentile.clamp(0.0, 1.0)).round() as usize;
    samples[rank]
}

#[test]
fn one_hundred_thousand_unrelated_events_do_not_touch_the_target_graph() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store.clone(), PREFIX);

    // 1) 50k unrelated records before the target graph.
    let ingest_started = Instant::now();
    for start in (1..=50_000u64).step_by(PAGE as usize) {
        let page: Vec<CanonicalEvent> = (start..start + PAGE).map(health).collect();
        projection.sync_events(&page).unwrap();
    }
    let targets = target_events();
    let target_applied = projection.sync_events(&targets).unwrap();
    assert_eq!(target_applied, 3, "the target graph was not projected");
    // 2) 50k unrelated records after it.
    for start in (50_004..=UNRELATED + 3).step_by(PAGE as usize) {
        let page: Vec<CanonicalEvent> = (start..start + PAGE).map(health).collect();
        projection.sync_events(&page).unwrap();
    }
    projection.checkpoint().unwrap();
    let ingest_elapsed = ingest_started.elapsed();

    assert_eq!(projection.applied_sequence(), UNRELATED + 3);
    assert_eq!(projection.state(), STATE_READY);
    assert_eq!(
        projection.node_count(),
        7,
        "unrelated emitter telemetry inflated the graph: {} nodes",
        projection.node_count()
    );
    assert_eq!(projection.edge_count(), 4, "edge count drifted");

    // 3) Targeted view + traversal latency (index-driven, no ledger access).
    let mut view_samples = Vec::with_capacity(1_000);
    let mut forward_samples = Vec::with_capacity(1_000);
    let mut reverse_samples = Vec::with_capacity(1_000);
    let mut last_view = None;
    for _ in 0..1_000 {
        let started = Instant::now();
        let view = projection.trace_view(TRACE);
        view_samples.push(started.elapsed().as_nanos());
        last_view = Some(view);

        let started = Instant::now();
        let forward = projection.incident_edges("span:B", Direction::Forward, 64);
        forward_samples.push(started.elapsed().as_nanos());
        assert_eq!(forward.len(), 2, "B must have exactly two outgoing edges");

        let started = Instant::now();
        let reverse = projection.incident_edges("span:B", Direction::Reverse, 64);
        reverse_samples.push(started.elapsed().as_nanos());
        assert_eq!(reverse.len(), 2, "B must have exactly two incoming edges");
    }
    let view = last_view.expect("view");

    assert_eq!(view.nodes.len(), 4, "trace nodes: trace + A + B + C");
    assert_eq!(view.edges.len(), 4, "two PARENT_OF and two CALLS edges");
    assert!(view
        .edges
        .iter()
        .any(|edge| edge.source == "span:A"
            && edge.target == "span:B"
            && edge.relation == RelationKind::Calls));
    assert!(view
        .edges
        .iter()
        .any(|edge| edge.source == "span:B"
            && edge.target == "span:C"
            && edge.relation == RelationKind::ParentOf));
    assert!(
        !view.nodes.iter().any(|node| node.id.contains("emitter-")),
        "unrelated emitter components leaked into the trace view"
    );

    let view_p50 = percentile(&mut view_samples, 0.50);
    let view_p99 = percentile(&mut view_samples, 0.99);
    let forward_p99 = percentile(&mut forward_samples, 0.99);
    let reverse_p99 = percentile(&mut reverse_samples, 0.99);

    // 4) Restart: the graph must come back without rescanning the 100k records.
    projection.checkpoint().unwrap();
    drop(projection);
    drop(store);

    let recover_started = Instant::now();
    let store = open_store(&db);
    let projection = DurableGraphProjection::open(store.clone(), PREFIX);
    let recover_elapsed = recover_started.elapsed();

    assert_eq!(projection.applied_sequence(), UNRELATED + 3);
    assert_eq!(projection.node_count(), 7);
    assert_eq!(projection.edge_count(), 4);
    let recovered = projection.trace_view(TRACE);
    assert_eq!(recovered.edges.len(), 4);
    assert!(projection.node("span:A").is_some());

    let checkpoint = projection.checkpoint_json();
    assert_eq!(checkpoint["schema"], GRAPH_PROJECTION_SCHEMA);

    // Report the measured gate, not an extrapolation.
    println!(
        "{}",
        serde_json::json!({
            "gate": "P0.6-adversarial-100k",
            "unrelated_events": UNRELATED,
            "target_events": 3,
            "ingest_ms": ingest_elapsed.as_millis(),
            "graph_nodes": projection.node_count(),
            "graph_edges": projection.edge_count(),
            "trace_view_p50_us": view_p50 as f64 / 1_000.0,
            "trace_view_p99_us": view_p99 as f64 / 1_000.0,
            "adjacency_forward_p99_us": forward_p99 as f64 / 1_000.0,
            "adjacency_reverse_p99_us": reverse_p99 as f64 / 1_000.0,
            "reopen_ms": recover_elapsed.as_millis(),
            "state": projection.state(),
        })
    );
}

