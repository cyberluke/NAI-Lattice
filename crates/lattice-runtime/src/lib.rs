//! NAI Lattice runtime (Lattice spec §6, §7, §8).
//!
//! Wires the core subsystems — canonical ledger, hot store, CAS, AAF resolver
//! — into a single object the host process (and CLI) can drive, and implements
//! the NAF/1 minimum-capability dispatch used by both the named-pipe host and
//! the in-process/test path.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use nai_lattice_aaf::AafResolver;
use nai_lattice_cas::object::ObjectStore;
use nai_lattice_core::{CanonicalEvent, Durability, EventId, GlobalId};
use nai_lattice_hotstore::{HotKey, HotValue, HotStore};
use nai_lattice_ledger::{EventScanFilter, Ledger};
use nai_lattice_storage::{
    apply_prune_items, safe_prune_plan, storage_status_with_cas_bytes, Paths as StoragePaths,
    PruneItem, StorageConfig,
};
use tracing::info;
use tracing::warn;

pub mod collection;
pub mod lifecycle;
pub mod memory;

use collection::CollectionStore;
use lifecycle::{
    AcquireOutcome, LifecycleController, LockInspection, MaintenanceLock, ReleaseOutcome,
    StateTransition,
};
// Ergonomic crate-root path for hosts: `nai_lattice_runtime::RuntimeState`.
pub use lifecycle::RuntimeState;
pub use memory::MemoryGraphProjection;

/// Number of recent ledger events the CQRS read model retains for tail/cursor
/// reads. Matches the SSE/dashboard live-window so the hot queue covers it.
pub const READ_MODEL_TAIL_CAPACITY: usize = 2048;

/// Canonical events read per projection catch-up page. Bounds memory during a
/// large graph replay without changing correctness (the cursor is durable).
const GRAPH_PAGE_LIMIT: usize = 10_000;

/// The NAF/1 capability names this runtime ACTUALLY serves (kept in lockstep
/// with the `match` in `dispatch_async`). Truthful advertisement: clients must
/// only be told about methods that exist, so capability negotiation and §19
/// snapshots reflect reality rather than a spec floor.
const RUNTIME_SERVED_CAPABILITIES: &[&str] = &[
    "runtime.health",
    "runtime.describe",
    // Runtime lifecycle surface (NAIOS-002). `runtime.health`/`describe` also
    // carry the lifecycle fields; these methods own the cross-process lease.
    "runtime.maintenance.status",
    "runtime.maintenance.acquire",
    "runtime.maintenance.release",
    "runtime.maintenance.extend",
    // Shared storage lifecycle policy (NAIOS-006/009/010/011). Read-only status
    // plus a safe prune whose default is a dry run.
    "runtime.storage.status",
    "runtime.maintenance.prune_safe",
    "capabilities.list",
    "event.append",
    "event.append_batch",
    "event.read_range",
    // Observability log ledger: namespaced as `observability.log.v1`. The runtime
    // serves it via event.append/append_batch (write) + event.read_range (read,
    // used by the /lattice dashboard SSE + API). An NAI OS observer that requests
    // `observability.log.v1` as a HANDshake capability was rejected with a 400
    // ("capability not offered") until this canonical ledger name was actually
    // offered here — so telemetry never reached the fabric. Advertising it keeps
    // the negotiation honest (the ledger genuinely exists).
    "observability.log.v1",
    "artifact.put",
    "artifact.open",
    "artifact.open_range",
    "artifact.verify",
    "artifact.delete",
    "entity.get",
    // Ordered transactional LSM hotstore (`hot.v1` backed by `FjallTxStore`).
    "hot.v1",
    "hot.get",
    "hot.get_many",
    "hot.scan_prefix",
    "hot.scan_range",
    "hot.write_batch",
    "hot.delete_prefix",
    "hot.compact",
    // Multi-dimensional datalake index (materialized CQRS projection): first-class
    // queries by namespace/entity/type/producer/correlation/time-range. Read-side
    // only; the authoritative payload stays in the ledger (fetch via read_range).
    "index.query",
    // Collection projection + transaction + lease surfaces (Lattice
    // `collection.v1`/`transaction.v1`/`lease.v1`) power Mastra canonical
    // persistence (`LatticeMastraStore`) instead of LibSQL.
    "collection.schema.ensure",
    "collection.find_one",
    "collection.find_many",
    "collection.count",
    "collection.insert",
    "collection.upsert",
    "collection.update_many",
    "collection.delete_many",
    "collection.update_atomic",
    "transaction.begin",
    "transaction.commit",
    "transaction.rollback",
    "lease.claim",
    "lease.renew",
    "lease.release",
    "query.vector",
    "semantic.index",
    "semantic.index_batch",
    "semantic.delete",
    "query.search",
    "query.federated",
];

/// Features this crate itself implements and advertises in
/// `runtime.describe.features`. Host-owned feature names are merged in via
/// [`LatticeRuntime::register_host_features`]. Only implemented capabilities
/// belong here: no `compression`, no `activation` (NAIOS-001 is not implemented).
pub const RUNTIME_OWNED_FEATURES: &[&str] = &[
    "lifecycle_api",
    "maintenance_api",
    "storage_api",
    "hot_v1",
];

/// Lease owner recorded by a host-owned maintenance window. `prune_safe`
/// refuses only a live lease owned by someone else; the host never takes over
/// another actor's lease.
const HOST_LEASE_OWNER: &str = "nai-fabric-host";

/// Runtime configuration.
#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    /// Per-user data root (default `%LOCALAPPDATA%\NAI\Lattice\v1`).
    pub root: PathBuf,
    /// Ledger target segment size.
    pub ledger_segment_bytes: u64,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        // Optional env override lets an isolated accept/acceptance singleton run
        // against a disposable root instead of the live per-user fabric root.
        if let Some(root) = std::env::var_os("NAI_LATTICE_ROOT") {
            return Self { root: PathBuf::from(root), ledger_segment_bytes: 128 * 1024 * 1024 };
        }
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            root: local.join("NAI").join("Lattice").join("v1"),
            ledger_segment_bytes: 128 * 1024 * 1024,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("ledger: {0}")]
    Ledger(#[from] nai_lattice_ledger::LedgerError),
    #[error("cas: {0}")]
    Cas(#[from] nai_lattice_cas::CasError),
    #[error("hotstore: {0}")]
    HotStore(#[from] nai_lattice_hotstore::HotStoreError),
    #[error("aaf: {0}")]
    Aaf(#[from] nai_lattice_aaf::AafError),
    #[error("method not found: {0}")]
    MethodNotFound(String),
    #[error("bad args for {method}: {detail}")]
    BadArgs { method: String, detail: String },
    #[error("durability downgrade for {0:?}")]
    DurabilityUnavailable(Durability),
    #[error("backend: {0}")]
    Backend(String),
    #[error("vector store: {0}")]
    Vector(#[from] nai_lattice_vector::VectorError),
    #[error("search index: {0}")]
    Search(#[from] nai_lattice_search::SearchError),
    #[error("lifecycle: {0}")]
    Lifecycle(#[from] crate::lifecycle::LockError),
}

impl From<String> for RuntimeError {
    fn from(e: String) -> Self {
        RuntimeError::Backend(e)
    }
}

/// The assembled Lattice runtime.
pub struct LatticeRuntime {
    pub config: RuntimeConfig,
    pub ledger: Arc<Ledger>,
    pub cas: Arc<ObjectStore>,
    pub hot: Arc<dyn HotStore>,
    pub fjall: Arc<nai_lattice_hotstore_fjall::FjallTxStore>,
    pub aaf: Arc<AafResolver>,
    pub instance_id: String,
    /// Semantic HNSW vector store (Qdrant-equivalent recall).
    pub vector_store: nai_lattice_vector::SemanticStore,
    /// Fuzzy full-text index.
    pub search_index: nai_lattice_search::DocumentIndex,
    /// Collection projection store (Mastra canonical persistence surface),
    /// guarded by a single lock for serialized single-writer semantics.
    pub collections: tokio::sync::Mutex<CollectionStore>,
    /// CQRS read model (hot-queue projection of the ledger). Dashboard/SSE/API
    /// tail + cursor reads come from here — a fast, bounded, independently-locked
    /// view — never by scanning the full ledger on each request (bulkhead). Kept
    /// fresh by a background worker, not on the read hot path. `Arc` so the
    /// worker task and the read path share one instance without cloning.
    pub read_model: std::sync::Arc<nai_lattice_ledger::read_model::LedgerReadModel>,
    /// Observable counters proving the CQRS split on the live read path.
    pub read_model_hits: AtomicU64,
    pub ledger_scan_reads: AtomicU64,
    /// Multi-dimensional datalake index (materialized CQRS projection) — first-class
    /// queries by namespace/entity/type/producer/correlation/time-range without
    /// scanning the whole ledger. Read-side only, own lock (bulkhead), kept fresh
    /// by the same background projection worker as `read_model`.
    pub multi_dim_index: std::sync::Arc<nai_lattice_ledger::multi_dim::MultiDimIndex>,
    /// Durable causal relationship projection. Derived from explicit evidence
    /// only; keyed nodes/edges plus a durable cursor survive restart without a
    /// ledger rescan.
    pub graph_projection: std::sync::Arc<nai_lattice_graph::DurableGraphProjection>,
    /// Semantic user memory graph projection (isolated from execution traces).
    pub memory_graph: std::sync::Arc<crate::memory::MemoryGraphProjection>,
    /// Lifecycle state / detail / last error (NAIOS-002). Cloning the accessor
    /// is cheap; all mutation is thread-safe and never blocks on I/O.
    lifecycle: LifecycleController,
    /// Cross-process maintenance lease at `<root>/maintenance.lock.json`.
    maintenance: MaintenanceLock,
    /// Monotonic process start used for `runtime.health.uptime_ms`.
    opened_at: std::time::Instant,
    /// Dashboard bundle version reported by `runtime.describe`. Set once by the
    /// host at startup; remains null for runtimes that do not embed a dashboard.
    dashboard_version: OnceLock<String>,
    /// Host-owned feature names merged into `runtime.describe.features`. Sorted
    /// on read so discovery output is deterministic.
    host_features: Mutex<BTreeSet<String>>,
    /// Event-driven wake for the background projection worker so idle runtimes
    /// sleep without spinning 4x/sec while new appends project immediately.
    append_notify: std::sync::Arc<tokio::sync::Notify>,
    /// Internal async executor owned by the runtime. Async work runs on this
    /// runtime from a dedicated thread so callers never see a runtime conflict.
    /// Short-TTL cache for `runtime.storage.status` so rapid dashboard/widget
    /// polls share one sub-millisecond snapshot and never stampede disk stats.
    storage_status_cache: Mutex<Option<(std::time::Instant, serde_json::Value)>>,
    rt: tokio::runtime::Runtime,
}

impl LatticeRuntime {
    /// Open the full stack (ledger + hotstore + CAS + AAF) at `config`.
    pub fn open(config: RuntimeConfig) -> Result<Self, RuntimeError> {
        // Owned clone of the data root so `config` can be moved into `Self`
        // while path derivation (`local.join(...)`) keeps a valid owned PathBuf
        // (avoids the E0505 borrow-vs-move conflict on `config.root`).
        let local = config.root.to_path_buf();

        // Canonical ledger (opened with crash recovery + projection catch-up).
        let ledger_cfg = nai_lattice_ledger::LedgerConfig {
            root: local.clone(),
            target_segment_bytes: config.ledger_segment_bytes,
            batched_latency_ms: 25,
        };
        let ledger = Arc::new(Ledger::open(ledger_cfg)?);
        // BatchedDurable frames are flushed through the ledger's OWN persistent
        // writer via `Ledger::flush_batched` — one authoritative write path
        // (LEDGER-002/003). No external flush hook is installed.

        // Content-addressed object store. Kick off the one-time background
        // footprint seed so subsequent `runtime.storage.status` polls resolve
        // `<root>/cas` in O(1) via live atomic delta tracking.
        let cas = Arc::new(ObjectStore::new(local.join("cas"))?);
        cas.start_disk_bytes_warmup();

        // SurrealKV hot store (production adapter).
        let sk_opts = nai_lattice_hotstore_surrealkv::SurrealKvOptions::new(local.join("hot"));
        let hot: Arc<dyn HotStore> =
            Arc::new(nai_lattice_hotstore_surrealkv::SurrealKvHotStore::open(sk_opts)?);

        // Fjall ordered transactional LSM hotstore (`hot.v1`).
        let fjall_opts = nai_lattice_hotstore_fjall::FjallTxOptions::new(local.join("fjall"))
            .with_cache_size_bytes(64 * 1024 * 1024)
            .with_worker_threads(2);
        let fjall = Arc::new(nai_lattice_hotstore_fjall::FjallTxStore::open(fjall_opts)?);

        // AAF resolver over the owned CAS.
        let aaf = Arc::new(AafResolver::new(cas.clone()));

        // Semantic HNSW vector store (Qdrant-equivalent recall).
        let vector_store = nai_lattice_vector::SemanticStore::open(
            &local.join("vector"),
            "semantic",
            1024, // Qwen3-Embedding default dim; callers upsert at runtime.
        )?;

        // Fuzzy full-text index (Tantivy).
        let search_index = nai_lattice_search::DocumentIndex::open(&local.join("search"))?;

        let instance_id = format!("nai-lattice-{}", uuid::Uuid::now_v7().simple());

        // Lifecycle + maintenance lease live beside the ledger in the same root.
        let lifecycle = LifecycleController::new();
        let maintenance = MaintenanceLock::new(&local);
        let opened_at = std::time::Instant::now();

        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .map_err(|e| RuntimeError::Backend(format!("rt: {e}")))?;

        // A pre-fix ledger can leave one oversized active segment because
        // rotation had no production caller. Seal it once at startup so both
        // recovery and read-side work stay within the configured bound. This is
        // a normal footer+rename rotation, not a destructive repair.
        match rt.block_on(ledger.rotate_if_needed()) {
            Ok(true) => info!("sealed an oversized active ledger segment at startup"),
            Ok(false) => {}
            Err(error) => warn!(%error, "ledger rotation check failed during startup"),
        }

        info!(instance = %instance_id, "Lattice runtime opened");
        let this = Self {
            config,
            ledger,
            cas,
            hot: hot.clone(),
            fjall,
            aaf,
            instance_id,
            vector_store,
            search_index,
            collections: tokio::sync::Mutex::new(CollectionStore::new()),
            read_model: std::sync::Arc::new(nai_lattice_ledger::read_model::LedgerReadModel::open_with_snapshot(
                local.join("read-model.json"),
                crate::READ_MODEL_TAIL_CAPACITY,
            )),
            read_model_hits: AtomicU64::new(0),
            ledger_scan_reads: AtomicU64::new(0),
            multi_dim_index: std::sync::Arc::new(
                nai_lattice_ledger::multi_dim::MultiDimIndex::open_durable(
                    hot.clone(),
                    "projection/observability/v1",
                ),
            ),
            graph_projection: std::sync::Arc::new(
                nai_lattice_graph::DurableGraphProjection::open(
                    hot.clone(),
                    "projection/graph/v1",
                ),
            ),
            memory_graph: std::sync::Arc::new(crate::memory::MemoryGraphProjection::open_with_snapshot(
                local.join("memory-graph.json"),
            )),
            lifecycle,
            maintenance,
            opened_at,
            dashboard_version: OnceLock::new(),
            host_features: Mutex::new(BTreeSet::new()),
            append_notify: std::sync::Arc::new(tokio::sync::Notify::new()),
            storage_status_cache: Mutex::new(None),
            rt,
        };
        this.start_projection_worker();
        // Initialization is complete: the runtime can serve NAF. The host may
        // override this to draining/maintenance/degraded as it progresses.
        this.set_lifecycle_state(RuntimeState::Healthy, None);
        Ok(this)
    }

    /// Spawn the background projection worker: it periodically reconciles the
    /// CQRS read model with the ledger high-water mark by replaying ONLY the
    /// delta (O(delta)), under its own lock — the read side never blocks the
    /// ledger append mutex and slow dashboard/SSE consumers never degrade
    /// writes (bulkhead). Runs on this runtime's dedicated executor.
    fn start_projection_worker(&self) {
        tracing::info!("CQRS-READMODEL-PRESENT applied={} cap={}", self.read_model.applied_sequence(), crate::READ_MODEL_TAIL_CAPACITY);
        let ledger = self.ledger.clone();
        let read_model = self.read_model.clone();
        let multi_dim_index = self.multi_dim_index.clone();
        let graph_projection = self.graph_projection.clone();
        let memory_graph = self.memory_graph.clone();
        let append_notify = self.append_notify.clone();
        self.rt.spawn(async move {
            loop {
                let hwm = ledger.last_sequence().await;
                {
                    let mut synced_any = false;
                    if read_model.applied_sequence() < hwm {
                        let scan = |after: u64| {
                            ledger.scan_events(&nai_lattice_ledger::EventScanFilter::exclusive_after(after))
                        };
                        match read_model.sync(scan) {
                            Ok(()) => {
                                synced_any = true;
                                // After a sync, if we are STILL far behind the ledger high
                                // water, surface it (one warn per detected stall) instead of
                                // silently re-stalling every tick — the dashboard tail then
                                // keeps showing stale data and we'd be blind to why.
                                let applied = read_model.applied_sequence();
                                if applied + 1024 < hwm {
                                    warn!(
                                        "lattice read-model stall: applied={applied} ledger_hwm={hwm} (delta {})",
                                        hwm.saturating_sub(applied)
                                    );
                                }
                            }
                            Err(e) => {
                                warn!("lattice read-model sync failed: {e}");
                            }
                        }
                    }
                    // Keep the multi-dim datalake index current on the same tick. Its
                    // sync is idempotent (drops seqs <= its own high-water) and runs
                    // under its OWN lock, so it never contends with the ledger append
                    // path and never re-ingests an applied event.
                    if multi_dim_index.applied_sequence() < hwm {
                        let scan = |after: u64| {
                            ledger.scan_events(&nai_lattice_ledger::EventScanFilter::exclusive_after(after))
                        };
                        match multi_dim_index.sync(scan) {
                            Ok(()) => synced_any = true,
                            Err(e) => warn!("lattice multi-dim index sync failed: {e}"),
                        }
                    }
                    // Durable causal graph: catch up in bounded pages, then
                    // publish the cursor. Non-execution telemetry advances the
                    // cursor without creating graph nodes.
                    if graph_projection.applied_sequence() < hwm {
                        graph_projection.set_state(
                            nai_lattice_graph::durable::STATE_CATCHING_UP,
                            None,
                        );
                        let mut after = graph_projection.applied_sequence();
                        loop {
                            let batch = match ledger.scan_events(
                                &nai_lattice_ledger::EventScanFilter {
                                    after: Some(after),
                                    limit: Some(GRAPH_PAGE_LIMIT as u64),
                                    ..Default::default()
                                },
                            ) {
                                Ok(batch) => batch,
                                Err(error) => {
                                    warn!("lattice graph projection scan failed: {error}");
                                    graph_projection.set_state(
                                        nai_lattice_graph::durable::STATE_DEGRADED,
                                        Some(error.to_string()),
                                    );
                                    break;
                                }
                            };
                            if batch.is_empty() {
                                break;
                            }
                            let last = batch
                                .iter()
                                .map(|event| event.runtime_sequence)
                                .max()
                                .unwrap_or(after);
                            match graph_projection.sync_events(&batch) {
                                Ok(applied) => {
                                    if applied > 0 {
                                        synced_any = true;
                                    }
                                }
                                Err(error) => {
                                    warn!("lattice graph projection failed: {error}");
                                    graph_projection.set_state(
                                        nai_lattice_graph::durable::STATE_DEGRADED,
                                        Some(error.to_string()),
                                    );
                                    break;
                                }
                            }
                            if last <= after || batch.len() < GRAPH_PAGE_LIMIT {
                                break;
                            }
                            after = last;
                        }
                        if graph_projection.applied_sequence() >= hwm {
                            match graph_projection.checkpoint() {
                                Ok(()) => graph_projection.set_state(
                                    nai_lattice_graph::durable::STATE_READY,
                                    None,
                                ),
                                Err(error) => {
                                    warn!("lattice graph checkpoint failed: {error}");
                                    graph_projection.set_state(
                                        nai_lattice_graph::durable::STATE_DEGRADED,
                                        Some(error.to_string()),
                                    );
                                }
                            }
                        }
                    }
                    if memory_graph.applied_sequence() < hwm {
                        let mut after = memory_graph.applied_sequence();
                        loop {
                            let batch = match ledger.scan_events(
                                &nai_lattice_ledger::EventScanFilter {
                                    after: Some(after),
                                    limit: Some(1000),
                                    namespace: Some(crate::memory::MEMORY_NAMESPACE.to_string()),
                                    ..Default::default()
                                },
                            ) {
                                Ok(batch) => batch,
                                Err(e) => {
                                    warn!("lattice memory sync scan failed: {e}");
                                    break;
                                }
                            };
                            if batch.is_empty() {
                                // The memory namespace is exhausted at this
                                // ledger high-water mark; advance past unrelated
                                // traffic so the next tick does not rescan.
                                memory_graph.advance(hwm);
                                break;
                            }
                            for ev in &batch {
                                if let Ok(payload) =
                                    serde_json::from_slice::<serde_json::Value>(&ev.payload_bytes)
                                {
                                    memory_graph.apply_event(
                                        ev.runtime_sequence,
                                        &ev.event_type,
                                        &payload,
                                    );
                                }
                                after = ev.runtime_sequence;
                            }
                            if batch.len() < 1000 {
                                memory_graph.advance(hwm);
                                break;
                            }
                        }
                    }
                    if synced_any {
                        // Durable cursor + index checkpoint kept warm under the event
                        // cadence; the read model already persists on its own schedule.
                        let _ = multi_dim_index.checkpoint();
                    }
                }
                let latest_hwm = ledger.last_sequence().await;
                let caught_up = read_model.applied_sequence() >= latest_hwm
                    && multi_dim_index.applied_sequence() >= latest_hwm
                    && graph_projection.applied_sequence() >= latest_hwm
                    && memory_graph.applied_sequence() >= latest_hwm;
                let idle_sleep = if caught_up {
                    std::time::Duration::from_secs(5)
                } else {
                    std::time::Duration::from_millis(250)
                };
                tokio::select! {
                    _ = append_notify.notified() => {}
                    _ = tokio::time::sleep(idle_sleep) => {}
                }
            }
        });
    }

    /// Run an async body on the runtime's own executor from a dedicated thread,
    /// so a caller that is itself inside a Tokio runtime never conflicts.
    #[inline]
    fn on_rt<F, Fut, T>(&self, f: F) -> T
    where
        F: FnOnce() -> Fut + Send,
        Fut: std::future::Future<Output = T>,
        T: Send,
    {
        match tokio::runtime::Handle::try_current() {
            // Not inside a caller runtime: block directly on ours.
            Err(_) => self.rt.block_on(f()),
            // Inside a caller runtime: run on a dedicated thread with our runtime.
            Ok(_) => {
                let rt = self.rt.handle().clone();
                std::thread::scope(|s| {
                    s.spawn(move || rt.block_on(f())).join().expect("rt thread")
                })
            }
        }
    }

    /// Health snapshot (spec §8 `runtime.health`). Synchronous.
    /// Read-path split counters: in-memory CQRS hits vs authoritative ledger
    /// scans. Production diagnostics and regression evidence (a live tail must
    /// stay on `read_model_hits` in steady state).
    pub fn read_path_stats(&self) -> serde_json::Value {
        serde_json::json!({
            "readModelHits": self.read_model_hits.load(Ordering::Relaxed),
            "ledgerScanReads": self.ledger_scan_reads.load(Ordering::Relaxed),
            "readModelApplied": self.read_model.applied_sequence(),
            "readModelCapacity": self.read_model.capacity(),
        })
    }

    pub fn health(&self) -> serde_json::Value {
        self.on_rt(|| async { self.health_async().await })
    }

    /// Run a full-range HotStore compaction + tombstone reclamation.
    pub fn compact_hotstore(&self) -> Result<(), RuntimeError> {
        self.hot.compact_all().map_err(RuntimeError::HotStore)
    }

    /// Prune derived `DurableTemporalJournal` rows older than the newest
    /// `retain_events` sequences (preserving checkpoints and canonical ledger).
    pub fn prune_temporal_journal(&self, retain_events: usize) -> Result<usize, RuntimeError> {
        self.multi_dim_index
            .prune_journal_tail(retain_events)
            .map_err(RuntimeError::Ledger)
    }

    /// Prune prior-release / expired historical entries from the derived
    /// operational stores (`read_model`, `multi_dim_index`, and `v1/hot`
    /// `DurableTemporalJournal`) without mutating canonical `v1/ledger`.
    pub fn prune_historical_before(
        &self,
        cutoff_ms: i64,
        retain_events: usize,
    ) -> Result<(usize, usize, usize), RuntimeError> {
        let rm_pruned = self.read_model.prune_before_timestamp(cutoff_ms);
        let idx_pruned = self.multi_dim_index.prune_before_timestamp(cutoff_ms);
        let journal_pruned = self
            .multi_dim_index
            .prune_journal_tail_or_before(retain_events, Some(cutoff_ms))
            .map_err(RuntimeError::Ledger)?;
        Ok((rm_pruned, idx_pruned, journal_pruned))
    }

    /// The controller this runtime drives. Prefer
    /// [`Self::set_lifecycle_state`] / [`Self::lifecycle_json`] so transitions
    /// also append `runtime.state` audit records.
    pub fn lifecycle(&self) -> &LifecycleController {
        &self.lifecycle
    }

    /// The cross-process maintenance lease for this runtime root.
    pub fn maintenance(&self) -> &MaintenanceLock {
        &self.maintenance
    }

    /// Cheap, thread-safe lifecycle transition (safe from a shutdown path).
    ///
    /// The controller is updated synchronously; the `runtime.state` ledger
    /// record is appended best-effort on the runtime's own executor. An append
    /// failure is recorded as `last_error` and never fails the transition.
    pub fn set_lifecycle_state(&self, state: RuntimeState, detail: Option<String>) {
        self.set_lifecycle_state_with_eta(state, detail, None);
    }

    /// [`Self::set_lifecycle_state`] with an optional caller-supplied ETA for
    /// bounded transitions (draining). Unknown ETAs stay unknown; this crate
    /// never invents one.
    pub fn set_lifecycle_state_with_eta(
        &self,
        state: RuntimeState,
        detail: Option<String>,
        eta_ms: Option<u64>,
    ) {
        if let Some(transition) = self.lifecycle.set_state_with_eta(state, detail, eta_ms) {
            self.spawn_state_event(transition);
        }
    }

    /// Snapshot for the host's `/lattice/api/summary` health block. Cheap: one
    /// controller read plus one small lock-file inspection, no ledger scan.
    pub fn lifecycle_json(&self) -> serde_json::Value {
        let status = self.effective_status();
        serde_json::json!({
            "state": status.state.as_str(),
            "detail": status.detail,
            "last_error": status.last_error,
            "since_unix_ms": status.since_unix_ms,
            "age_ms": status.age_ms,
            "uptime_ms": status.uptime_ms,
            "maintenance_lock": status.maintenance_lock,
        })
    }

    /// Dashboard bundle version reported by `runtime.describe`. The host calls
    /// [`Self::set_dashboard_version`] once at startup; unset stays null.
    pub fn dashboard_version(&self) -> Option<&str> {
        self.dashboard_version.get().map(String::as_str)
    }

    /// Set the dashboard bundle version once. A later, different value is
    /// ignored (and logged) so provenance cannot silently drift mid-run.
    pub fn set_dashboard_version(&self, version: &str) {
        let version = version.trim();
        if version.is_empty() {
            warn!("set_dashboard_version ignored an empty version");
            return;
        }
        if self.dashboard_version.set(version.to_string()).is_err() {
            let current = self.dashboard_version.get().map(String::as_str).unwrap_or("");
            if current != version {
                warn!(
                    current,
                    proposed = version,
                    "dashboard version already set; keeping the first value"
                );
            }
        }
    }

    /// Register host-owned feature names (for example `shutdown_if_idle`),
    /// merged with [`RUNTIME_OWNED_FEATURES`] into sorted discovery output.
    /// Duplicates and blank names are ignored.
    pub fn register_host_features(&self, features: &[&str]) {
        let mut known = self
            .host_features
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for feature in features {
            let feature = feature.trim();
            if feature.is_empty() {
                continue;
            }
            if known.insert(feature.to_string()) {
                info!(feature, "host-owned runtime feature registered");
            }
        }
    }

    /// Sorted union of runtime-owned and host-registered feature names.
    pub fn features(&self) -> Vec<String> {
        let mut features: BTreeSet<String> = RUNTIME_OWNED_FEATURES
            .iter()
            .map(|feature| (*feature).to_string())
            .collect();
        let host = self
            .host_features
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        features.extend(host.iter().cloned());
        features.into_iter().collect()
    }

    async fn health_async(&self) -> serde_json::Value {
        let status = self.effective_status();
        let last = self.ledger.last_sequence().await;
        serde_json::json!({
            "state": status.state.as_str(),
            "detail": status.detail,
            "last_error": status.last_error,
            "since_unix_ms": status.since_unix_ms,
            "uptime_ms": status.uptime_ms,
            "maintenance_lock": status.maintenance_lock,
            "runtime_instance_id": self.instance_id,
            "ledger_high_water_mark": last,
            "provider_health": self.aaf.provider_health(),
            "hot_store": "surreal",
        })
    }

    /// Effective lifecycle view: `degraded` wins over everything; a live (or
    /// unreadable, conservatively potentially live) maintenance lock forces
    /// `maintenance` over every other controller state.
    fn effective_status(&self) -> EffectiveStatus {
        let snapshot = self.lifecycle.snapshot();
        let inspection = self.maintenance.inspect();
        let mut state = snapshot.state;
        let mut detail = snapshot.detail;
        let mut since_unix_ms = snapshot.since_unix_ms;
        let mut age_ms = snapshot.age_ms;

        if state != RuntimeState::Degraded
            && (inspection.is_live() || inspection.is_unreadable())
        {
            state = RuntimeState::Maintenance;
            if snapshot.state != RuntimeState::Maintenance {
                match &inspection {
                    LockInspection::Live(record) => {
                        detail = Some(format!(
                            "maintenance lock held by {} ({})",
                            record.owner, record.reason
                        ));
                        since_unix_ms = record.acquired_at_unix_ms;
                        age_ms = (now_ms() - record.acquired_at_unix_ms).max(0) as u64;
                    }
                    LockInspection::Unreadable {
                        error,
                        modified_at_unix_ms,
                    } => {
                        detail = Some(format!("maintenance lock unreadable: {error}"));
                        if let Some(modified) = modified_at_unix_ms {
                            since_unix_ms = *modified;
                            age_ms = (now_ms() - *modified).max(0) as u64;
                        }
                    }
                    LockInspection::Absent | LockInspection::Expired(_) => {}
                }
            }
        }

        EffectiveStatus {
            state,
            detail,
            last_error: snapshot.last_error,
            since_unix_ms,
            age_ms,
            uptime_ms: self.opened_at.elapsed().as_millis() as u64,
            maintenance_lock: inspection.health_lock_json(),
        }
    }

    fn spawn_state_event(&self, transition: StateTransition) {
        let ledger = self.ledger.clone();
        let lifecycle = self.lifecycle.clone();
        let payload = lifecycle_event_payload(
            transition.from,
            transition.to,
            transition.detail.as_deref(),
            transition.eta_ms,
        );
        self.rt.spawn(async move {
            if let Err(error) = append_runtime_state_event(ledger.as_ref(), &payload).await {
                warn!(%error, "runtime.state lifecycle event append failed");
                lifecycle.record_error(&format!("runtime.state event append failed: {error}"));
            }
        });
    }

    /// Awaitable variant used by dispatch paths, where ordering matters (the
    /// lock mutation is already durable on disk when the event lands).
    async fn append_state_event(
        &self,
        from: RuntimeState,
        to: RuntimeState,
        detail: Option<String>,
        eta_ms: Option<u64>,
    ) {
        let payload = lifecycle_event_payload(from, to, detail.as_deref(), eta_ms);
        if let Err(error) = append_runtime_state_event(self.ledger.as_ref(), &payload).await {
            warn!(%error, "runtime.state lifecycle event append failed");
            self.lifecycle
                .record_error(&format!("runtime.state event append failed: {error}"));
        }
    }

    /// The NAF/1 capabilities this runtime actually serves via `dispatch_async`.
    /// This is TRUTHFUL capability advertisement (§19): a capability is only
    /// listed here once a `dispatch_async` arm implements it. The protocol's
    /// `MINIMUM_CAPABILITIES` is a spec floor, NOT a claim of implementation —
    /// advertising a method we do not serve would let Mastra/other clients
    /// negotiate a phantom surface. Keep these two lists in lockstep with the
    /// `match` in `dispatch_async`.
    pub fn capabilities(&self) -> Vec<&'static str> {
        RUNTIME_SERVED_CAPABILITIES.to_vec()
    }

    /// Flush any pending group-committed (batched) ledger frames to the
    /// durability boundary. Safe to call from any thread.
    pub fn flush_hotstore(&self) {
        // Flush pending BatchedDurable ledger frames through the ledger's own
        // persistent writer (one authoritative write path) via the runtime's
        // internal executor. Failures are logged: a caller on a shutdown path
        // must not believe the durability boundary was reached silently.
        if let Err(error) = self.rt.block_on(self.ledger.flush_batched()) {
            warn!(%error, "ledger flush_batched failed during hot-store flush");
        }
        if let Err(error) = self.hot.flush() {
            warn!(%error, "hot-store flush failed");
        }
    }

    /// Dispatch one NAF method synchronously. Runs the async body on this
    /// runtime's own executor from a safe thread context.
    pub fn dispatch(
        &self,
        method: &str,
        args_json: &[u8],
        producer: &str,
        idempotency_key: Option<&str>,
    ) -> Result<Vec<u8>, RuntimeError> {
        let method = method.to_string();
        let args_json = args_json.to_vec();
        let producer = producer.to_string();
        let idempotency_key = idempotency_key.map(str::to_string);
        self.on_rt(move || async move {
            self.dispatch_async(&method, &args_json, &producer, idempotency_key.as_deref())
                .await
        })
    }

    /// Async dispatch body.
    async fn dispatch_async(
        &self,
        method: &str,
        args_json: &[u8],
        producer: &str,
        idempotency_key: Option<&str>,
    ) -> Result<Vec<u8>, RuntimeError> {
        let args: serde_json::Value = serde_json::from_slice(args_json)
            .map_err(|e| RuntimeError::BadArgs {
                method: method.to_string(),
                detail: e.to_string(),
            })?;
        match method {
            "runtime.health" => Ok(serde_json::to_vec(&self.health_async().await).unwrap()),
            "runtime.describe" => {
                let features = self.features();
                Ok(serde_json::to_vec(&serde_json::json!({
                    "name": "NAI Ambient Fabric",
                    "naf_version": 1,
                    "storage_schema_version": 1,
                    "runtime_instance_id": self.instance_id,
                    "root": self.config.root.display().to_string(),
                    // Provenance (NAIOS-014): runtime artefact version, embedded
                    // dashboard identity, and the NAF protocol range this build
                    // actually speaks. `dashboard_version` is null when unset.
                    "host_version": env!("CARGO_PKG_VERSION"),
                    "dashboard_version": self.dashboard_version(),
                    "protocol_min": 1,
                    "protocol_max": 1,
                    // Feature discovery (NAIOS-004): runtime-owned + host-registered,
                    // sorted. Advertises only implemented capabilities.
                    "features": features,
                }))
                .unwrap())
            }
            // Runtime lifecycle lease (NAIOS-002). Refusals are HTTP-success JSON
            // `{ok:false, reason, holder}`, never a protocol error.
            "runtime.maintenance.status" => self.on_maintenance_status(),
            "runtime.maintenance.acquire" => self.on_maintenance_acquire(&args).await,
            "runtime.maintenance.release" => self.on_maintenance_release(&args).await,
            "runtime.maintenance.extend" => self.on_maintenance_extend(&args).await,
            // Shared storage lifecycle (crates/lattice-storage): status is the
            // frozen dashboard §1 payload; prune_safe is opt-in and dry by
            // default.
            "runtime.storage.status" => self.on_storage_status(),
            "runtime.maintenance.prune_safe" => self.on_prune_safe(&args),
            "capabilities.list" => Ok(serde_json::to_vec(
                &self.capabilities().iter().map(|s| *s).collect::<Vec<_>>(),
            )
            .unwrap()),
            "event.append" => self.on_event_append(&args, producer, idempotency_key).await,
            // Read back the canonical ledger. The capability contract advertises
            // `event.read_range` (MINIMUM_CAPABILITIES) but the committed runtime
            // lacked it — this closes that gap (AAF: the read delta that was
            // already declared). `event.scan` is an alias for a full-list scan.
            "event.read_range" | "event.range" => self.on_event_range(&args).await,
            // `event.append_batch` — deterministic per-item appends under the
            // same capability. Each item may carry its own idempotency key so
            // replay never duplicates an individual event (NAF-009).
            "event.append_batch" => self.on_event_append_batch(&args, producer, idempotency_key).await,
            "artifact.put" => self.on_artifact_put(&args).await,
            "artifact.open" => self.on_artifact_open(&args).await,
            "artifact.open_range" => self.on_artifact_open_range(&args).await,
            "artifact.verify" => self.on_artifact_verify(&args).await,
            "artifact.delete" => self.on_artifact_delete(&args).await,
            "entity.get" => self.on_entity_get(&args).await,
            // Ordered transactional LSM hotstore (`hot.v1` backed by `FjallTxStore`).
            "hot.get" => self.on_hot_get(&args),
            "hot.get_many" => self.on_hot_get_many(&args),
            "hot.scan_prefix" => self.on_hot_scan_prefix(&args),
            "hot.scan_range" => self.on_hot_scan_range(&args),
            "hot.write_batch" => self.on_hot_write_batch(&args),
            "hot.delete_prefix" => self.on_hot_delete_prefix(&args),
            "hot.compact" => self.on_hot_compact(),
            // Multi-dim datalake index queries (CQRS materialized projection).
            "index.query" => Self::on_index_query(&self.multi_dim_index, &args),
            "query.vector" => Self::on_query_vector(&self.vector_store, &args),
            "semantic.index" => Self::on_semantic_index(&self.vector_store, &self.search_index, &args),
            "semantic.index_batch" => Self::on_semantic_index_batch(&self.vector_store, &self.search_index, &args),
            "semantic.delete" => Self::on_semantic_delete(&self.vector_store, &self.search_index, &args),
            "query.search" => Self::on_query_search(&self.search_index, &args),
            "query.federated" => Self::on_query_federated(&self.search_index, &self.vector_store, &args),
            // Collection projection surface (`collection.v1`), powering Mastra
            // canonical persistence. These are transactional + single-writer.
            "collection.schema.ensure" => self.on_collection_schema_ensure(&args).await,
            "collection.find_one" => self.on_collection_find_one(&args).await,
            "collection.find_many" => self.on_collection_find_many(&args).await,
            "collection.count" => self.on_collection_count(&args).await,
            "collection.insert" => self.on_collection_upsert(&args, false).await,
            "collection.upsert" => self.on_collection_upsert(&args, true).await,
            "collection.update_many" => self.on_collection_update_many(&args).await,
            "collection.delete_many" => self.on_collection_delete_many(&args).await,
            "collection.update_atomic" => self.on_collection_update_atomic(&args).await,
            // Transaction sessions (`transaction.v1`).
            "transaction.begin" => Ok(serde_json::to_vec(&self.on_tx_begin().await).unwrap()),
            "transaction.rollback" => self.on_tx_rollback(&args).await,
            "transaction.commit" => self.on_tx_commit(&args).await,
            // Workflow run ownership / fencing (`lease.v1`).
            "lease.claim" => self.on_lease_claim(&args).await,
            "lease.renew" => self.on_lease_renew(&args).await,
            "lease.release" => self.on_lease_release(&args).await,
            other => Err(RuntimeError::MethodNotFound(other.to_string())),
        }
    }

    /// `query.vector { vector: [f32], limit }` — HNSW kNN cosine search.
    fn on_query_vector(store: &nai_lattice_vector::SemanticStore, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let vector = args
            .get("vector")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.iter().map(|x| x.as_f64()).collect::<Option<Vec<_>>>())
            .map(|v| v.into_iter().map(|x| x as f32).collect::<Vec<f32>>())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "query.vector".into(),
                detail: "missing vector".into(),
            })?;
        let limit = args.get("limit").and_then(|l| l.as_u64()).unwrap_or(10) as usize;
        let hits = store.search(&vector, limit)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "hits": hits })).unwrap())
    }

    /// `semantic.index { id, vector, title?, body? }` — upsert a vector (and
    /// optionally index its text) for launcher/files semantic + fuzzy recall.
    fn on_semantic_index(
        store: &nai_lattice_vector::SemanticStore,
        search: &nai_lattice_search::DocumentIndex,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        let id = Self::apply_semantic_index(store, search, args)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "id": id, "indexed": true })).unwrap())
    }

    /// Upserts one semantic point (vector + optional text); shared by single/batch.
    fn apply_semantic_index(
        store: &nai_lattice_vector::SemanticStore,
        search: &nai_lattice_search::DocumentIndex,
        args: &serde_json::Value,
    ) -> Result<String, RuntimeError> {
        let id = args
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "semantic.index".into(),
                detail: "missing id".into(),
            })?
            .to_string();
        if let Some(vector) = args.get("vector").and_then(|v| v.as_array()) {
            let v: Vec<f32> = vector
                .iter()
                .map(|x| x.as_f64().unwrap_or(0.0) as f32)
                .collect();
            store.upsert(&id, &v)?;
        }
        if let Some(title) = args.get("title").and_then(|v| v.as_str()) {
            let body = args.get("body").and_then(|v| v.as_str()).unwrap_or("");
            let namespace = args.get("namespace").and_then(|v| v.as_str()).unwrap_or("default");
            search.put(&id, title, body, namespace)?;
        }
        Ok(id)
    }

    /// `semantic.index_batch { items: [{ id, vector, title?, body?, namespace? }] }`
    fn on_semantic_index_batch(
        store: &nai_lattice_vector::SemanticStore,
        search: &nai_lattice_search::DocumentIndex,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        let items = args
            .get("items")
            .and_then(|v| v.as_array())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "semantic.index_batch".into(),
                detail: "missing items".into(),
            })?;

        let mut indexed = 0usize;
        let mut text_docs: Vec<(String, String, String, String)> = Vec::with_capacity(items.len());
        for item in items {
            let id = item
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| RuntimeError::BadArgs {
                    method: "semantic.index_batch".into(),
                    detail: "missing id".into(),
                })?
                .to_string();
            if let Some(vector) = item.get("vector").and_then(|v| v.as_array()) {
                let v: Vec<f32> = vector
                    .iter()
                    .map(|x| x.as_f64().unwrap_or(0.0) as f32)
                    .collect();
                store.upsert(&id, &v)?;
            }
            if let Some(title) = item.get("title").and_then(|v| v.as_str()) {
                let body = item.get("body").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let namespace = item
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string();
                text_docs.push((id, title.to_string(), body, namespace));
            }
            indexed += 1;
        }
        if !text_docs.is_empty() {
            let refs: Vec<(&str, &str, &str, &str)> = text_docs
                .iter()
                .map(|(id, title, body, ns)| (id.as_str(), title.as_str(), body.as_str(), ns.as_str()))
                .collect();
            search.put_batch(&refs)?;
        }
        Ok(serde_json::to_vec(&serde_json::json!({ "indexed": indexed })).unwrap())
    }

    /// `semantic.delete { id } | { ids: [...] }` — removes vectors and text docs.
    fn on_semantic_delete(
        store: &nai_lattice_vector::SemanticStore,
        search: &nai_lattice_search::DocumentIndex,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        let ids: Vec<String> = if let Some(array) = args.get("ids").and_then(|v| v.as_array()) {
            array
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        } else if let Some(id) = args.get("id").and_then(|v| v.as_str()) {
            vec![id.to_string()]
        } else {
            return Err(RuntimeError::BadArgs {
                method: "semantic.delete".into(),
                detail: "missing id or ids".into(),
            });
        };

        let mut removed = 0usize;
        for id in &ids {
            if store.remove(id)? {
                removed += 1;
            }
        }
        let _ = search.delete_batch(&ids);
        Ok(serde_json::to_vec(
            &serde_json::json!({ "removed": removed, "requested": ids.len() }),
        )
        .unwrap())
    }

    /// `query.search { query, limit, fuzzy? }` — fuzzy full-text search.
    fn on_query_search(index: &nai_lattice_search::DocumentIndex, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let query = args
            .get("query")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "query.search".into(),
                detail: "missing query".into(),
            })?;
        let limit = args.get("limit").and_then(|l| l.as_u64()).unwrap_or(10) as usize;
        let fuzzy = args.get("fuzzy").and_then(|f| f.as_bool()).unwrap_or(false);
        let hits = if fuzzy {
            index.search_fuzzy(query, limit)?
        } else {
            index.search(query, limit)?
        };
        Ok(serde_json::to_vec(&serde_json::json!({ "hits": hits })).unwrap())
    }

    /// `query.federated { query, limit, vector? }` — fuses fuzzy text hits and
    /// optional semantic vector hits into one ranked list (AAF federation of
    /// the LUSI-leveraged recall planes).
    fn on_query_federated(
        search: &nai_lattice_search::DocumentIndex,
        vector: &nai_lattice_vector::SemanticStore,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        let query = args
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let limit = args.get("limit").and_then(|l| l.as_u64()).unwrap_or(10) as usize;
        let mut fused: Vec<serde_json::Value> = Vec::new();
        if !query.is_empty() {
            for h in search.search(query, limit)? {
                fused.push(serde_json::json!({
                    "id": h.id, "score": h.score, "kind": "text", "snippet": h.snippet,
                }));
            }
            for h in search.search_fuzzy(query, limit)? {
                if !fused.iter().any(|x| x["id"] == h.id) {
                    fused.push(serde_json::json!({
                        "id": h.id, "score": h.score, "kind": "fuzzy", "snippet": h.snippet,
                    }));
                }
            }
        }
        if let Some(vec) = args.get("vector").and_then(|v| v.as_array()) {
            let v: Vec<f32> = vec.iter().map(|x| x.as_f64().unwrap_or(0.0) as f32).collect();
            if !v.is_empty() {
                for h in vector.search(&v, limit)? {
                    if !fused.iter().any(|x| x["id"] == h.id) {
                        fused.push(serde_json::json!({
                            "id": h.id, "score": h.score, "kind": "vector",
                        }));
                    }
                }
            }
        }
        fused.sort_by(|a, b| b["score"].as_f64().unwrap_or(0.0).total_cmp(&a["score"].as_f64().unwrap_or(0.0)));
        fused.truncate(limit);
        Ok(serde_json::to_vec(&serde_json::json!({ "fused": fused })).unwrap())
    }

    async fn on_event_append(
        &self,
        args: &serde_json::Value,
        producer: &str,
        idem: Option<&str>,
    ) -> Result<Vec<u8>, RuntimeError> {
        let event = build_event_from_json(args, producer)?;
        // ProjectionOnly default unless the caller opts into Durable.
        let durability = match args.get("durability").and_then(|d| d.as_str()) {
            Some("durable") => Durability::Durable,
            Some("batched") => Durability::BatchedDurable,
            _ => Durability::ProjectionOnly,
        };
        if let Some(key) = idem {
            let idem_key = HotKey(format!("idempotency/{producer}/{key}").into_bytes());
            if self.hot.exists(&idem_key)? {
                // Retry with the same idempotency key returns the prior event id.
                let prior = self.hot.get(&idem_key)?.map(|v| String::from_utf8_lossy(&v.0).to_string());
                return Ok(serde_json::to_vec(&serde_json::json!({
                    "event_id": prior,
                    "duplicated": true
                }))
                .unwrap());
            }
        }
        let is_memory = event.namespace == crate::memory::MEMORY_NAMESPACE;
        let event_type = event.event_type.clone();
        let payload_bytes = if is_memory {
            Some(event.payload_bytes.clone())
        } else {
            None
        };
        let event_id = self.ledger.append(event, durability).await?;
        self.append_notify.notify_one();
        if is_memory {
            if let Some(bytes) = payload_bytes {
                if let Ok(payload) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    let seq = self.ledger.last_sequence().await;
                    self.memory_graph.apply_event(seq, &event_type, &payload);
                }
            }
        }
        if let Some(key) = idem {
            self.hot.put(
                &HotKey(format!("idempotency/{producer}/{key}").into_bytes()),
                &HotValue(event_id.to_string().into_bytes()),
            )?;
        }
        Ok(serde_json::to_vec(&serde_json::json!({
            "event_id": event_id.to_string(),
            "duplicated": false
        }))
        .unwrap())
    }

    /// `event.append_batch { events: [...] }` — append several canonical events
    /// in one call. Each item mirrors `event.append` args and MAY carry its own
    /// `idempotency_key` (note: the single key here applies to the whole batch
    /// envelope; per-item keys are preferred for exact dedup). Commits happen
    /// per-item through the same `ledger.append` path, so ordering is the order
    /// of the array and each append gets a deterministic runtime_sequence.
    async fn on_event_append_batch(
        &self,
        args: &serde_json::Value,
        producer: &str,
        _batch_idem: Option<&str>,
    ) -> Result<Vec<u8>, RuntimeError> {
        let events = args.get("events").and_then(|e| e.as_array()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "event.append_batch".into(), detail: "missing events array".into() }
        })?;
        let mut ids = Vec::with_capacity(events.len());
        // Namespace inheritance from the batch envelope: NafSink stamps the canonical
        // namespace (`observability.log.v1`) on the batch envelope, and each item must
        // inherit it unless the item carries its own namespace. Without this, every
        // item fell back to `"default"` -> silent namespace drift between on-disk
        // records and the declared canonical namespace (fresh health records landed
        // under `default` while the dashboard/MCP filtered by `observability.log.v1`,
        // so the two views of "the same stream" diverged). Per-item namespace wins.
        let envelope_ns = args.get("namespace").and_then(|n| n.as_str()).filter(|n| !n.is_empty());
        for item_orig in events.iter() {
            let mut item = item_orig.clone();
            let item_missing_ns = item.get("namespace").and_then(|n| n.as_str()).map(str::is_empty).unwrap_or(true);
            if item_missing_ns {
                if let Some(ns) = envelope_ns {
                    if let serde_json::Value::Object(m) = &mut item {
                        m.insert("namespace".into(), serde_json::Value::String(ns.to_string()));
                    }
                }
            }
            // Envelope default durability mirrors `event.append` (ProjectionOnly unless
            // the caller opts into Durable / Batched).
            let durability = match item.get("durability").and_then(|d| d.as_str()) {
                Some("durable") => Durability::Durable,
                Some("batched") => Durability::BatchedDurable,
                _ => Durability::ProjectionOnly,
            };
            let ev = build_event_from_json(&item, producer)?;
            let idem = item.get("idempotency_key").and_then(|k| k.as_str());
            if let Some(key) = idem {
                let ik = HotKey(format!("idempotency/{producer}/{key}").into_bytes());
                if self.hot.exists(&ik)? {
                    let prior = self
                        .hot
                        .get(&ik)?
                        .map(|v| String::from_utf8_lossy(&v.0).to_string());
                    ids.push(serde_json::json!({
                        "event_id": prior.unwrap_or_default(),
                        "duplicated": true,
                        "order": ids.len(),
                    }));
                    continue;
                }
            }
            let event_id = self.ledger.append(ev, durability).await?;
            if let Some(key) = idem {
                self.hot.put(
                    &HotKey(format!("idempotency/{producer}/{key}").into_bytes()),
                    &HotValue(event_id.to_string().into_bytes()),
                )?;
            }
            ids.push(serde_json::json!({
                "event_id": event_id.to_string(),
                "duplicated": false,
                "order": ids.len(),
            }));
        }
        if !ids.is_empty() {
            self.append_notify.notify_one();
        }
        Ok(serde_json::to_vec(&serde_json::json!({ "appended": ids })).unwrap())
    }

    /// Append a durable canonical mutation delta to the ledger and, only on the
    /// durable ACK, apply it to the collection projection. Returns the event id.
    /// This is THE commit point: the ledger append is durable (fsync) and the
    /// projection is only applied afterwards, so a crash never leaves a half-applied
    /// mutation and the ledger is the authoritative source of truth.
    async fn commit_mutation(
        &self,
        collection: &str,
        delta: &serde_json::Value,
        producer: &str,
        _idempotency_key: Option<&str>,
    ) -> Result<serde_json::Value, RuntimeError> {
        let ev = build_event_from_json(
            &serde_json::json!({
                "namespace": format!("nai.mastra.collection.{collection}"),
                "event_type": "schema.mutation",
                "entity_id": format!("nai.mastra.collection.{collection}"),
                "payload": delta,
            }),
            producer,
        )?;
        // Force Durable regardless of the event default: collection mutations that
        // back Mastra state must be fsynced before we acknowledge them. `append`
        // consumes the event to build/append the frame; we only need the returned
        // event id for the ACK.
        let event_id = self.ledger.append(ev, Durability::Durable).await?;
        // Apply to the projection now that the durable ACK is in.
        {
            let mut store = self.collections.lock().await;
            store.apply_delta(collection, delta)?;
        }
        Ok(serde_json::json!({
            "event_id": event_id.to_string(),
            "collection": collection,
            "acknowledged": true,
        }))
    }

    /// `collection.schema.ensure { schema: {...} }` — register/additively evolve
    /// a Mastra collection schema.
    async fn on_collection_schema_ensure(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let schema = args
            .get("schema")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        if schema.is_null() {
            // Allow passing the schema fields at the top level (`{name, columns,...}`).
            let mut store = self.collections.lock().await;
            let out = store.ensure_schema(args)?;
            return Ok(serde_json::to_vec(&out).unwrap());
        }
        let mut store = self.collections.lock().await;
        let out = store.ensure_schema(&schema)?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `collection.schema.ensure` with the top-level shape also matches arity.
    async fn on_collection_find_one(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.find_one".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        let store = self.collections.lock().await;
        let row = store.find_one(collection, &where_json)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "row": row })).unwrap())
    }

    /// `collection.find_many { collection, where?, order_by?, limit? }`.
    async fn on_collection_find_many(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.find_many".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        let order_by = args.get("order_by").cloned().unwrap_or(serde_json::json!([]));
        let limit = args.get("limit").and_then(|l| l.as_u64()).map(|l| l as usize);
        let store = self.collections.lock().await;
        let rows = store.find_many(collection, &where_json, &order_by, limit)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "rows": rows })).unwrap())
    }

    /// `collection.count { collection, where? }`.
    async fn on_collection_count(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.count".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        let store = self.collections.lock().await;
        let count = store.count(collection, &where_json)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "count": count })).unwrap())
    }

    /// `collection.insert` / `collection.upsert { collection, row, conflict_keys? }`.
    async fn on_collection_upsert(&self, args: &serde_json::Value, is_upsert: bool) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.upsert".into(), detail: "missing collection".into() }
        })?;
        let row = args.get("row").cloned().filter(|v| !v.is_null()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.upsert".into(), detail: "missing row".into() }
        })?;
        let conflict: Vec<String> = args
            .get("conflict_keys")
            .and_then(|c| c.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let tx_id = args.get("tx_id").and_then(|t| t.as_str()).map(str::to_string);
        let mut store = self.collections.lock().await;
        let delta = store.plan_upsert(collection, &row, &conflict)?;
        if let Some(tx) = tx_id {
            store.stage(&tx, collection, delta)?;
            return Ok(serde_json::to_vec(&serde_json::json!({ "staged": true, "tx_id": tx })).unwrap());
        }
        let _ = is_upsert;
        drop(store);
        let out = self
            .commit_mutation(collection, &delta, "nai.npilot.mastra", None)
            .await?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `collection.update_many { collection, where?, set }`.
    async fn on_collection_update_many(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.update_many".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        let set = args.get("set").cloned();
        let tx_id = args.get("tx_id").and_then(|t| t.as_str()).map(str::to_string);
        let mut store = self.collections.lock().await;
        let delta = store.plan_update_many(collection, &where_json, set.as_ref())?;
        if let Some(tx) = tx_id {
            store.stage(&tx, collection, delta)?;
            return Ok(serde_json::to_vec(&serde_json::json!({ "staged": true, "tx_id": tx })).unwrap());
        }
        drop(store);
        let out = self
            .commit_mutation(collection, &delta, "nai.npilot.mastra", None)
            .await?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `collection.delete_many { collection, where? }`.
    async fn on_collection_delete_many(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.delete_many".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        let tx_id = args.get("tx_id").and_then(|t| t.as_str()).map(str::to_string);
        let mut store = self.collections.lock().await;
        let delta = store.plan_update_many(collection, &where_json, None)?;
        if let Some(tx) = tx_id {
            store.stage(&tx, collection, delta)?;
            return Ok(serde_json::to_vec(&serde_json::json!({ "staged": true, "tx_id": tx })).unwrap());
        }
        drop(store);
        let out = self
            .commit_mutation(collection, &delta, "nai.npilot.mastra", None)
            .await?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `collection.update_atomic { collection, where?, set }`.
    /// True read-modify-write: the collection lock is held across plan + durable
    /// commit + projection apply, so a concurrent `update_atomic` (or any other
    /// collection writer) on the same row can never interleave and lose an update.
    /// This is the same single-writer isolation Mastra's LibSQL backend documents.
    async fn on_collection_update_atomic(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let collection = args.get("collection").and_then(|c| c.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "collection.update_atomic".into(), detail: "missing collection".into() }
        })?;
        let where_json = args.get("where").cloned().unwrap_or(serde_json::json!({}));
        // The reducer is expressed declaratively: `set` columns (the caller computed
        // the delta from a `findOne` under an estimate; the host re-reads under the
        // lock and applies exactly the supplied columns).
        let set = args.get("set").cloned().unwrap_or(serde_json::json!({}));
        // Hold the single collection lock across the whole RMW: plan, durable
        // ledger append, and projection apply. No other collection writer can
        // interleave on the same row, so no update is ever lost.
        let mut store = self.collections.lock().await;
        let delta = store.plan_update_many(collection, &where_json, Some(&set))?;
        let ev = build_event_from_json(
            &serde_json::json!({
                "namespace": format!("nai.mastra.collection.{collection}"),
                "event_type": "schema.mutation",
                "entity_id": format!("nai.mastra.collection.{collection}"),
                "payload": delta,
            }),
            "nai.npilot.mastra",
        )?;
        let event_id = self.ledger.append(ev, Durability::Durable).await?;
        store.apply_delta(collection, &delta)?;
        drop(store);
        Ok(serde_json::to_vec(&serde_json::json!({
            "event_id": event_id.to_string(),
            "collection": collection,
            "acknowledged": true,
        }))
        .unwrap())
    }

    /// `transaction.begin {}` → `{ tx_id }`.
    async fn on_tx_begin(&self) -> serde_json::Value {
        let mut store = self.collections.lock().await;
        let tx_id = store.begin();
        serde_json::json!({ "tx_id": tx_id })
    }

    /// `transaction.rollback { tx_id }`.
    async fn on_tx_rollback(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let tx_id = args.get("tx_id").and_then(|t| t.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "transaction.rollback".into(), detail: "missing tx_id".into() }
        })?;
        let mut store = self.collections.lock().await;
        store.rollback(tx_id)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "rolled_back": true })).unwrap())
    }

    /// `transaction.commit { tx_id }` — atomically apply all staged deltas as one
    /// durable ledger event, then apply to the projections.
    async fn on_tx_commit(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let tx_id = args.get("tx_id").and_then(|t| t.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "transaction.commit".into(), detail: "missing tx_id".into() }
        })?;
        let mut store = self.collections.lock().await;
        let deltas = store.commit_plan(tx_id)?;
        if deltas.is_empty() {
            return Ok(serde_json::to_vec(&serde_json::json!({ "committed": true, "events": [] })).unwrap());
        }
        // Group all deltas into one canonical "tx.commit" ledger event.
        let groups: std::collections::BTreeMap<String, Vec<&serde_json::Value>> = {
            let mut m: std::collections::BTreeMap<String, Vec<&serde_json::Value>> = std::collections::BTreeMap::new();
            for (c, d) in &deltas {
                m.entry(c.clone()).or_default().push(d);
            }
            m
        };
        let payload = serde_json::json!({ "collections": groups.iter().map(|(c, ds)| {
            serde_json::json!({ "collection": c, "deltas": ds })
        }).collect::<Vec<_>>() });
        // Build + append one durable event carrying the whole transaction.
        let ev = build_event_from_json(
            &serde_json::json!({
                "namespace": "nai.mastra.tx",
                "event_type": "tx.commit",
                "entity_id": format!("nai.mastra.tx.{tx_id}"),
                "payload": payload,
            }),
            "nai.npilot.mastra",
        )?;
        let event_id = self.ledger.append(ev, Durability::Durable).await?;
        // Apply each delta to the projection after the durable ACK.
        for (c, d) in &deltas {
            store.apply_delta(c, d)?;
        }
        Ok(serde_json::to_vec(&serde_json::json!({
            "committed": true,
            "event_id": event_id.to_string(),
            "tx_id": tx_id,
        }))
        .unwrap())
    }

    /// `runtime.maintenance.status {}` — inspect the cross-process lease.
    /// Never exposes the holder's fencing token.
    fn on_maintenance_status(&self) -> Result<Vec<u8>, RuntimeError> {
        let now = now_ms();
        let status = self.maintenance.inspect_at(now).status_json(now);
        Ok(serde_json::to_vec(&status).unwrap())
    }

    /// `runtime.maintenance.acquire { owner, reason, ttl_ms }` — atomically take
    /// the lease. Success returns the fencing token exactly once; a live foreign
    /// lease refuses with `{ok:false, reason:"locked", holder:{...}}`.
    async fn on_maintenance_acquire(
        &self,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        const METHOD: &str = "runtime.maintenance.acquire";
        let owner = required_str(args, METHOD, "owner")?;
        let reason = required_str(args, METHOD, "reason")?;
        let ttl_ms = required_u64(args, METHOD, "ttl_ms")?;

        // Effective state before the lease exists (no lock can be live here, but
        // degraded/draining are still meaningful `from` states).
        let before = self.effective_status().state;
        let outcome = self.maintenance.acquire(owner, reason, ttl_ms)?;
        if let AcquireOutcome::Acquired {
            lock,
            reclaimed,
            ..
        } = &outcome
        {
            let after = self.effective_status().state;
            let mut detail = format!(
                "maintenance lock acquired by {} ({})",
                lock.owner, lock.reason
            );
            if *reclaimed {
                detail.push_str("; reclaimed an expired lock");
            }
            self.append_state_event(before, after, Some(detail), None)
                .await;
        }
        Ok(serde_json::to_vec(&outcome.to_json()).unwrap())
    }

    /// `runtime.maintenance.release { token }` — release only with the exact
    /// token. A foreign token is refused and the file is left untouched.
    async fn on_maintenance_release(
        &self,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        const METHOD: &str = "runtime.maintenance.release";
        let token = required_str(args, METHOD, "token")?;
        let before = self.effective_status().state;
        let outcome = self.maintenance.release(token)?;
        if let ReleaseOutcome::Released(holder) = &outcome {
            let after = self.effective_status().state;
            self.append_state_event(
                before,
                after,
                Some(format!(
                    "maintenance lock released by {} ({})",
                    holder.owner, holder.reason
                )),
                None,
            )
            .await;
        }
        Ok(serde_json::to_vec(&outcome.to_json()).unwrap())
    }

    /// `runtime.maintenance.extend { token, ttl_ms }` — renew only with the
    /// exact token. An expired lease cannot be renewed; re-acquire instead.
    async fn on_maintenance_extend(
        &self,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        const METHOD: &str = "runtime.maintenance.extend";
        let token = required_str(args, METHOD, "token")?;
        let ttl_ms = required_u64(args, METHOD, "ttl_ms")?;
        let outcome = self.maintenance.extend(token, ttl_ms)?;
        Ok(serde_json::to_vec(&outcome.to_json()).unwrap())
    }

    /// Cached, O(1)-CAS storage status payload (`docs/DASHBOARD_API.md` §1).
    ///
    /// Uses `self.cas.disk_bytes_or_wait()` (a single atomic load once the
    /// one-time startup seed finishes) so `<root>/cas` is never re-walked on
    /// summary polls, and caches the full payload for 5 s unless
    /// `force_refresh` is set (e.g. immediately after prune/self-heal).
    pub fn storage_status_snapshot(&self, force_refresh: bool) -> serde_json::Value {
        const STORAGE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);
        if !force_refresh {
            let guard = self
                .storage_status_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some((at, ref value)) = *guard {
                if at.elapsed() < STORAGE_CACHE_TTL {
                    return value.clone();
                }
            }
        }
        let cas_bytes = self.cas.disk_bytes_or_wait();
        let paths = StoragePaths::from_root(self.config.root.clone());
        let status = storage_status_with_cas_bytes(
            &paths,
            &StorageConfig::default(),
            Some(cas_bytes),
        );
        let mut guard = self
            .storage_status_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *guard = Some((std::time::Instant::now(), status.clone()));
        status
    }

    /// Invalidate the cached storage status snapshot (e.g. after safe prune).
    pub fn invalidate_storage_status_cache(&self) {
        let mut guard = self
            .storage_status_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *guard = None;
    }

    /// `runtime.storage.status {}` — the frozen `docs/DASHBOARD_API.md` §1
    /// `storage` payload for this runtime root. Read-only: sizes are measured
    /// from disk (with O(1) live CAS tracking), missing classes are 0, and an
    /// unavailable free-space probe is `null` + `"unknown"` pressure.
    fn on_storage_status(&self) -> Result<Vec<u8>, RuntimeError> {
        let status = self.storage_status_snapshot(false);
        Ok(serde_json::to_vec(&status).unwrap())
    }

    /// `runtime.maintenance.prune_safe { apply?: bool }` — apply the shared safe
    /// prune plan (stale logs/tmp, expired backups, audit rotation).
    ///
    /// The default is a DRY RUN; `apply` must be exactly `true` to delete.
    /// Refused while a live maintenance lease is held by another actor (the host
    /// must not prune inside someone else's maintenance window). Refusals are
    /// successful NAF calls carrying `{ok:false, error, holder}` — never a
    /// protocol error.
    fn on_prune_safe(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        const METHOD: &str = "runtime.maintenance.prune_safe";
        let inspection = self.maintenance.inspect();
        let refusal = match &inspection {
            LockInspection::Live(record)
                if record.owner != HOST_LEASE_OWNER && record.owner != self.instance_id =>
            {
                Some(serde_json::json!({
                    "schema": 1,
                    "ok": false,
                    "error": "maintenance_locked",
                    "detail": format!(
                        "the maintenance lease is held by {} ({})",
                        record.owner, record.reason
                    ),
                    "holder": record.holder_json(),
                }))
            }
            LockInspection::Unreadable { error, .. } => Some(serde_json::json!({
                "schema": 1,
                "ok": false,
                "error": "maintenance_lock_unreadable",
                "detail": format!("the maintenance lease cannot be trusted: {error}"),
                "holder": serde_json::Value::Null,
            })),
            _ => None,
        };
        if let Some(refusal) = refusal {
            return Ok(serde_json::to_vec(&refusal).unwrap());
        }

        // Exactly `true` applies; anything else (absent, false, a string) is a
        // dry run so a sloppy caller can never delete by accident.
        let apply = matches!(
            args.get("apply").and_then(serde_json::Value::as_bool),
            Some(true)
        );
        let paths = StoragePaths::from_root(self.config.root.clone());
        let cfg = StorageConfig::default();
        let plan = safe_prune_plan(&paths, &cfg);
        let report = apply_prune_items(&paths, &cfg, &plan, !apply, None)
            .map_err(|error| RuntimeError::Backend(format!("{METHOD}: {error}")))?;
        if apply {
            self.invalidate_storage_status_cache();
        }
        let plan_json: Vec<serde_json::Value> = plan
            .iter()
            .map(|item: &PruneItem| {
                serde_json::json!({
                    "path": item.path.display().to_string(),
                    "bytes": item.bytes,
                    "reason": item.reason,
                    "class": item.class,
                })
            })
            .collect();
        Ok(serde_json::to_vec(&serde_json::json!({
            "schema": 1,
            "dry_run": report.dry_run,
            "items": report.items,
            "bytesFreed": report.bytes_freed,
            "auditAppended": report.audit_appended,
            "plan": plan_json,
        }))
        .unwrap())
    }

    /// `lease.claim { lease_id, owner_id, ttl_ms, now_ms? }`.
    async fn on_lease_claim(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let lease_id = args.get("lease_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.claim".into(), detail: "missing lease_id".into() }
        })?;
        let owner_id = args.get("owner_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.claim".into(), detail: "missing owner_id".into() }
        })?;
        let ttl_ms = args.get("ttl_ms").and_then(|x| x.as_i64()).unwrap_or(30_000);
        let now_ms = args.get("now_ms").and_then(|x| x.as_i64()).unwrap_or_else(now_ms);
        let mut store = self.collections.lock().await;
        let out = store.lease_claim(lease_id, owner_id, ttl_ms, now_ms)?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `lease.renew { lease_id, owner_id, ttl_ms, now_ms? }`.
    async fn on_lease_renew(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let lease_id = args.get("lease_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.renew".into(), detail: "missing lease_id".into() }
        })?;
        let owner_id = args.get("owner_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.renew".into(), detail: "missing owner_id".into() }
        })?;
        let ttl_ms = args.get("ttl_ms").and_then(|x| x.as_i64()).unwrap_or(30_000);
        let now_ms = args.get("now_ms").and_then(|x| x.as_i64()).unwrap_or_else(now_ms);
        let mut store = self.collections.lock().await;
        let out = store.lease_renew(lease_id, owner_id, ttl_ms, now_ms)?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `lease.release { lease_id, owner_id }`.
    async fn on_lease_release(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let lease_id = args.get("lease_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.release".into(), detail: "missing lease_id".into() }
        })?;
        let owner_id = args.get("owner_id").and_then(|x| x.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "lease.release".into(), detail: "missing owner_id".into() }
        })?;
        let mut store = self.collections.lock().await;
        let out = store.lease_release(lease_id, owner_id)?;
        Ok(serde_json::to_vec(&out).unwrap())
    }

    /// `event.range { after?, limit?, namespace?, event_type?, entity_id?,
    /// correlation_id? }` — fabric re-read over the canonical ledger. Returns
    /// events in ascending runtime_sequence order. This is how projections
    /// rebuild and how clients verify durable imports (§8/§9 re-read delta).
    ///
    /// CQRS READ PATH (bulkhead): live tail + cursor reads (the dashboard, SSE,
    /// log_tail — the high-frequency path) are served from the in-memory
    /// [`Self::read_model`] hot-queue projection, which a background worker
    /// keeps incrementally fresh. That never touches the ledger append mutex and
    /// is O(limit) regardless of ledger size (runbook OBSERVABILITY_SRE...).
    /// Only non-tail historical/filtered scans (projection rebuilds that ask
    /// for specific namespaces/entities/after) still fall back to `scan_events`
    /// — rare and not on the live-read hot path.
    async fn on_event_range(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        use nai_lattice_ledger::EventScanFilter;
        let tail = args.get("tail").and_then(|v| v.as_bool()).unwrap_or(false);
        let requested_limit = args.get("limit")
            .and_then(|l| l.as_u64()).map(|l| l.clamp(1, 10_000));
        let explicit_after = args.get("after").and_then(|a| a.as_u64());
        let namespace = args.get("namespace").and_then(|n| n.as_str()).map(str::to_string);
        let event_type = args.get("event_type").and_then(|e| e.as_str()).map(str::to_string);
        let entity_id = args.get("entity_id").and_then(|e| e.as_str()).map(str::to_string);
        let correlation_id = args.get("correlation_id").and_then(|c| c.as_str()).map(str::to_string);

        // Read path (see module doc): MCP/CLI prove `scan_events` returns the
        // canonical, FRESH tail (seq 4845) even when the CQRS read-model hot-queue
        // projection is stale/non-initialized (`read_model.tail` returned ~841 on
        // the dashboard while the segment grew). To align ALL readers (dashboard,
        // MCP, CLI, SSE) with the authoritative ledger we serve every range read
        // through the same bounded `scan_events` path — O(delta) via the sealed
        // skip + explicit-after, independent of the read model. The read model
        // stays the bulkheaded fast path for callers that explicitly opt into the
        // hot-queue projection (projection rebuilds / collection, not log tail).
        let hwm = self.ledger.last_sequence().await;
        let bounded_after = if tail {
            let n = requested_limit.unwrap_or(200);
            Some(hwm.saturating_sub(n))
        } else if explicit_after.is_none() {
            if namespace.as_deref() == Some(crate::memory::MEMORY_NAMESPACE) {
                Some(0)
            } else {
                let n = requested_limit.unwrap_or(200);
                Some(hwm.saturating_sub(n))
            }
        } else {
            explicit_after
        };
        let filter = EventScanFilter {
            after: bounded_after,
            limit: if tail { None } else { requested_limit },
            namespace,
            event_type,
            entity_id,
            correlation_id,
        };
        let requested = requested_limit.unwrap_or(200) as usize;
        // CQRS fast path: when the read model is EXACTLY caught up, the live
        // tail/cursor is served from its in-memory hot queue (zero disk I/O).
        // A lagging model falls through to the incremental ledger scan, which
        // now reads only the delta instead of recovering the whole segment.
        if let Some(events) = self.read_model_range_with_tail(hwm, &filter, requested, tail) {
            let out: Vec<serde_json::Value> =
                events.iter().map(canonical_event_json).collect();
            return Ok(serde_json::to_vec(&serde_json::json!({
                "events": out,
                "next_after": out.last().and_then(|e| e["runtime_sequence"].as_u64()),
            }))
            .unwrap());
        }
        self.ledger_scan_reads.fetch_add(1, Ordering::Relaxed);
        let mut events = self.ledger.scan_events(&filter)?;
        if tail {
            let skip = events.len().saturating_sub(requested_limit.unwrap_or(200) as usize);
            events.drain(..skip);
        }
        let out: Vec<serde_json::Value> = events
            .into_iter()
            .map(|ev| {
                serde_json::json!({
                    "runtime_sequence": ev.runtime_sequence,
                    "event_id": ev.event_id.to_string(),
                    "timestamp_utc_ms": ev.timestamp_utc_ms,
                    "namespace": ev.namespace,
                    "entity_id": ev.entity_id.as_ref().map(|g| g.uri.clone()),
                    "event_type": ev.event_type,
                    "correlation_id": ev.correlation_id,
                    "causation_id": ev.causation_id,
                    "producer_app": ev.producer_app,
                    "payload": serde_json::from_slice::<serde_json::Value>(&ev.payload_bytes)
                        .unwrap_or(serde_json::Value::Null),
                })
            })
            .collect();
        Ok(serde_json::to_vec(&serde_json::json!({
            "events": out,
            "next_after": out.last().and_then(|e| e["runtime_sequence"].as_u64()),
        }))
        .unwrap())
    }

    /// Serve a live tail/cursor read from the bounded in-memory read model when
    /// it is exactly caught up (`applied == ledger hwm`). Returns `None` when
    /// the caller must use the ledger: model lagging, cursor older than the
    /// retained window, or a sparse filter that needs a wider historical scan.
    #[cfg_attr(not(test), allow(dead_code))]
    fn read_model_range(
        &self,
        hwm: u64,
        filter: &EventScanFilter,
        limit: usize,
    ) -> Option<Vec<CanonicalEvent>> {
        self.read_model_range_with_tail(hwm, filter, limit, false)
    }

    fn read_model_range_with_tail(
        &self,
        hwm: u64,
        filter: &EventScanFilter,
        limit: usize,
        is_tail: bool,
    ) -> Option<Vec<CanonicalEvent>> {
        if limit == 0 {
            return None;
        }
        let applied = self.read_model.applied_sequence();
        if applied == 0 || applied != hwm {
            return None;
        }
        let capacity = self.read_model.capacity();
        if limit > capacity {
            return None;
        }
        let floor = self.read_model.floor_sequence();
        let mut events = if is_tail && floor > 0 {
            // Once release/retention pruning has trimmed the live hot queue, a
            // live `tail: true` query stays anchored at the active release
            // window (even if fewer than `limit` new events have arrived yet)
            // instead of falling back to disk and pulling old-release entries
            // back into the dashboard/summary.
            self.read_model.tail(capacity)
        } else {
            let oldest = self.read_model.oldest_sequence()?;
            match filter.after {
                Some(after) => {
                    // The cursor must be inside the retained window (or exactly one
                    // before its oldest event). `since` is then complete up to hwm.
                    if after.saturating_add(1) < oldest {
                        return None;
                    }
                    self.read_model.since(after, capacity)
                }
                None => self.read_model.tail(capacity),
            }
        };
        events.retain(|event| event_matches(event, filter));
        if filter.after.is_some() {
            events.truncate(limit);
        } else if events.len() > limit {
            let skip = events.len() - limit;
            events.drain(..skip);
        }
        // When the model is exactly caught up, this IS the authoritative recent
        // window. A sparse namespace legitimately yields fewer than `limit`
        // matches; do not fall back to the ledger just to backfill history (that
        // turned every dashboard summary into a 2000-frame segment read). Older
        // history is requested explicitly with a cursor/time range.
        self.read_model_hits.fetch_add(1, Ordering::Relaxed);
        Some(events)
    }

    async fn on_artifact_put(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let data = if let Some(utf8) = args.get("utf8").and_then(|d| d.as_str()) {
            utf8.as_bytes().to_vec()
        } else {
            let data_b64 = args
                .get("data")
                .and_then(|d| d.as_str())
                .ok_or_else(|| RuntimeError::BadArgs {
                    method: "artifact.put".into(),
                    detail: "missing data or utf8".into(),
                })?;
            base64_decode(data_b64)
                .map_err(|e| RuntimeError::BadArgs { method: "artifact.put".into(), detail: e })?
        };
        let media_type = args.get("media_type").and_then(|m| m.as_str()).unwrap_or("application/octet-stream");
        let logical_type = args.get("logical_type").and_then(|m| m.as_str()).unwrap_or("blob");
        let (hash, deduplicated) =
            self.cas
                .put_with_status(&data, media_type, logical_type, "naf:artifact.put")?;
        Ok(serde_json::to_vec(&serde_json::json!({
            "artifact_uri": format!("artifact://blake3/{}", hash.as_hex()),
            "deduplicated": deduplicated,
            "size": data.len(),
        }))
        .unwrap())
    }

    async fn on_artifact_open(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let uri = args.get("artifact_uri").and_then(|u| u.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "artifact.open".into(), detail: "missing artifact_uri".into() }
        })?;
        let hash = uri
            .strip_prefix("artifact://blake3/")
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "artifact.open".into(),
                detail: "not an artifact://blake3 URI".into(),
            })?;
        let _opened = self.cas.open(hash)?;
        let data = self.cas.read(hash)?;
        let as_utf8 = args.get("encoding").and_then(|e| e.as_str()) == Some("utf8");
        if as_utf8 {
            if let Ok(text) = String::from_utf8(data.clone()) {
                return Ok(serde_json::to_vec(&serde_json::json!({
                    "artifact_uri": uri,
                    "utf8": text,
                    "size": data.len(),
                }))
                .unwrap());
            }
        }
        Ok(serde_json::to_vec(&serde_json::json!({
            "artifact_uri": uri,
            "data": base64_encode(&data),
            "size": data.len(),
        }))
        .unwrap())
    }

    async fn on_artifact_open_range(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let uri = args.get("artifact_uri").and_then(|u| u.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs {
                method: "artifact.open_range".into(),
                detail: "missing artifact_uri".into(),
            }
        })?;
        let hash = uri
            .strip_prefix("artifact://blake3/")
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "artifact.open_range".into(),
                detail: "not an artifact://blake3 URI".into(),
            })?;
        let data = self.cas.read(hash)?;
        let total = data.len();
        let offset = (args.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize).min(total);
        let max_len = args
            .get("len")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(total.saturating_sub(offset));
        let end = offset.saturating_add(max_len).min(total);
        let slice = &data[offset..end];
        Ok(serde_json::to_vec(&serde_json::json!({
            "artifact_uri": uri,
            "data": base64_encode(slice),
            "offset": offset,
            "len": slice.len(),
            "total_size": total,
        }))
        .unwrap())
    }

    async fn on_artifact_verify(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let hash = args
            .get("expected_hash")
            .and_then(|h| h.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "artifact.verify".into(),
                detail: "missing expected_hash".into(),
            })?;
        let ok = self.cas.verify(hash)?;
        Ok(serde_json::to_vec(&serde_json::json!({ "verified": ok })).unwrap())
    }

    async fn on_artifact_delete(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let uris: Vec<String> = if let Some(arr) = args.get("artifact_uris").and_then(|v| v.as_array()) {
            arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()
        } else if let Some(single) = args.get("artifact_uri").and_then(|v| v.as_str()) {
            vec![single.to_string()]
        } else {
            return Err(RuntimeError::BadArgs {
                method: "artifact.delete".into(),
                detail: "missing artifact_uri or artifact_uris".into(),
            });
        };
        let mut deleted = 0usize;
        let mut reclaimed_bytes = 0u64;
        for uri in &uris {
            let hash = uri.strip_prefix("artifact://blake3/").unwrap_or(uri.as_str());
            let bytes = self.cas.delete(hash)?;
            if bytes > 0 {
                deleted += 1;
                reclaimed_bytes += bytes;
            }
        }
        Ok(serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "deleted": deleted,
            "reclaimed_bytes": reclaimed_bytes,
        }))
        .unwrap())
    }

    async fn on_entity_get(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let uri = args.get("uri").and_then(|u| u.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs { method: "entity.get".into(), detail: "missing uri".into() }
        })?;
        let key = HotKey(uri.as_bytes().to_vec());
        match self.hot.get(&key)? {
            Some(v) => Ok(serde_json::to_vec(&serde_json::json!({
                "uri": uri,
                "state": serde_json::from_slice::<serde_json::Value>(&v.0).unwrap_or(serde_json::Value::Null),
            }))
            .unwrap()),
            None => Ok(serde_json::to_vec(&serde_json::json!({ "uri": uri, "state": null })).unwrap()),
        }
    }

    // -------------------------------------------------------------------------
    // `hot.v1` — Ordered transactional LSM hotstore (`FjallTxStore`)
    // -------------------------------------------------------------------------

    fn decode_hot_bytes(raw: &str, b64: bool, method: &str) -> Result<Vec<u8>, RuntimeError> {
        if b64 {
            base64_decode(raw).map_err(|e| RuntimeError::BadArgs {
                method: method.into(),
                detail: e,
            })
        } else {
            Ok(raw.as_bytes().to_vec())
        }
    }

    fn encode_hot_bytes(bytes: Vec<u8>, b64: bool) -> serde_json::Value {
        if b64 {
            serde_json::Value::String(base64_encode(&bytes))
        } else {
            match String::from_utf8(bytes) {
                Ok(s) => serde_json::Value::String(s),
                Err(err) => serde_json::Value::String(base64_encode(err.as_bytes())),
            }
        }
    }

    fn on_hot_get(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let key_str = args.get("key").and_then(|v| v.as_str()).ok_or_else(|| {
            RuntimeError::BadArgs {
                method: "hot.get".into(),
                detail: "missing key".into(),
            }
        })?;
        let key = Self::decode_hot_bytes(key_str, b64, "hot.get")?;
        match self.fjall.get(&key)? {
            Some(val) => Ok(serde_json::to_vec(&serde_json::json!({
                "found": true,
                "value": Self::encode_hot_bytes(val, b64),
            }))
            .unwrap()),
            None => Ok(serde_json::to_vec(&serde_json::json!({
                "found": false,
                "value": serde_json::Value::Null,
            }))
            .unwrap()),
        }
    }

    fn on_hot_get_many(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let arr = args
            .get("keys")
            .and_then(|v| v.as_array())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.get_many".into(),
                detail: "missing keys".into(),
            })?;
        let mut keys = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item.as_str().ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.get_many".into(),
                detail: "key must be string".into(),
            })?;
            keys.push(Self::decode_hot_bytes(s, b64, "hot.get_many")?);
        }
        let raw_vals = self.fjall.get_many(&keys)?;
        let values: Vec<serde_json::Value> = raw_vals
            .into_iter()
            .map(|opt| match opt {
                Some(v) => Self::encode_hot_bytes(v, b64),
                None => serde_json::Value::Null,
            })
            .collect();
        Ok(serde_json::to_vec(&serde_json::json!({ "values": values })).unwrap())
    }

    fn on_hot_scan_prefix(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let prefix_str = args
            .get("prefix")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.scan_prefix".into(),
                detail: "missing prefix".into(),
            })?;
        let prefix = Self::decode_hot_bytes(prefix_str, b64, "hot.scan_prefix")?;
        let limit = args
            .get("limit")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, 50_000));
        let reverse = args.get("reverse").and_then(|v| v.as_bool()).unwrap_or(false);
        let keys_only = args.get("keys_only").and_then(|v| v.as_bool()).unwrap_or(false);
        let rows = if reverse {
            self.fjall.scan_prefix_rev(&prefix, limit)?
        } else {
            self.fjall.scan_prefix(&prefix, limit)?
        };
        let items: Vec<serde_json::Value> = rows
            .into_iter()
            .map(|(k, v)| {
                let k_val = Self::encode_hot_bytes(k, b64);
                if keys_only {
                    serde_json::json!({ "k": k_val })
                } else {
                    serde_json::json!({ "k": k_val, "v": Self::encode_hot_bytes(v, b64) })
                }
            })
            .collect();
        Ok(serde_json::to_vec(&serde_json::json!({ "items": items })).unwrap())
    }

    fn on_hot_scan_range(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let start_str = args
            .get("start")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.scan_range".into(),
                detail: "missing start".into(),
            })?;
        let start = Self::decode_hot_bytes(start_str, b64, "hot.scan_range")?;
        let end = match args.get("end").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => Some(Self::decode_hot_bytes(s, b64, "hot.scan_range")?),
            _ => None,
        };
        let limit = (args.get("limit").and_then(|v| v.as_u64()).unwrap_or(1_000) as usize)
            .clamp(1, 50_000);
        let reverse = args.get("reverse").and_then(|v| v.as_bool()).unwrap_or(false);
        let keys_only = args.get("keys_only").and_then(|v| v.as_bool()).unwrap_or(false);
        let rows = if reverse {
            self.fjall.scan_range_rev(&start, end.as_deref(), limit)?
        } else {
            self.fjall.scan_range(&start, end.as_deref(), limit)?
        };
        let items: Vec<serde_json::Value> = rows
            .into_iter()
            .map(|(k, v)| {
                let k_val = Self::encode_hot_bytes(k, b64);
                if keys_only {
                    serde_json::json!({ "k": k_val })
                } else {
                    serde_json::json!({ "k": k_val, "v": Self::encode_hot_bytes(v, b64) })
                }
            })
            .collect();
        Ok(serde_json::to_vec(&serde_json::json!({ "items": items })).unwrap())
    }

    fn on_hot_write_batch(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let durable_sync = args.get("sync").and_then(|v| v.as_bool()).unwrap_or(false);
        let ops = args
            .get("ops")
            .and_then(|v| v.as_array())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.write_batch".into(),
                detail: "missing ops".into(),
            })?;

        struct DecodedOp {
            put: bool,
            key: Vec<u8>,
            val: Vec<u8>,
            if_absent: bool,
            expect: Option<Option<Vec<u8>>>,
        }

        let mut decoded = Vec::with_capacity(ops.len());
        for item in ops {
            let op_kind = item.get("op").and_then(|v| v.as_str()).unwrap_or("put");
            let put = match op_kind {
                "put" => true,
                "del" | "delete" => false,
                other => {
                    return Err(RuntimeError::BadArgs {
                        method: "hot.write_batch".into(),
                        detail: format!("unknown op {other}"),
                    })
                }
            };
            let k_str = item.get("k").and_then(|v| v.as_str()).ok_or_else(|| {
                RuntimeError::BadArgs {
                    method: "hot.write_batch".into(),
                    detail: "missing k".into(),
                }
            })?;
            let key = Self::decode_hot_bytes(k_str, b64, "hot.write_batch")?;
            let val = if put {
                let v_str = item.get("v").and_then(|v| v.as_str()).unwrap_or("");
                Self::decode_hot_bytes(v_str, b64, "hot.write_batch")?
            } else {
                Vec::new()
            };
            let if_absent = item.get("if_absent").and_then(|v| v.as_bool()).unwrap_or(false);
            let expect = match item.get("expect") {
                None => None,
                Some(serde_json::Value::Null) => Some(None),
                Some(serde_json::Value::String(s)) => {
                    Some(Some(Self::decode_hot_bytes(s, b64, "hot.write_batch")?))
                }
                _ => {
                    return Err(RuntimeError::BadArgs {
                        method: "hot.write_batch".into(),
                        detail: "expect must be string or null".into(),
                    })
                }
            };
            decoded.push(DecodedOp {
                put,
                key,
                val,
                if_absent,
                expect,
            });
        }

        let (applied, skipped) = self.fjall.write_tx(durable_sync, |tx| {
            let mut applied = 0usize;
            let mut skipped = 0usize;
            for op in &decoded {
                if op.if_absent && tx.contains_key(&op.key)? {
                    skipped += 1;
                    continue;
                }
                if let Some(expected) = &op.expect {
                    let current = tx.get(&op.key)?;
                    if &current != expected {
                        skipped += 1;
                        continue;
                    }
                }
                if op.put {
                    tx.insert(&op.key, &op.val);
                } else {
                    tx.remove(&op.key);
                }
                applied += 1;
            }
            Ok((applied, skipped))
        })?;

        Ok(serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "applied": applied,
            "skipped": skipped,
        }))
        .unwrap())
    }

    fn on_hot_delete_prefix(&self, args: &serde_json::Value) -> Result<Vec<u8>, RuntimeError> {
        let b64 = args.get("encoding").and_then(|v| v.as_str()) == Some("b64");
        let durable_sync = args.get("sync").and_then(|v| v.as_bool()).unwrap_or(false);
        let prefix_str = args
            .get("prefix")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "hot.delete_prefix".into(),
                detail: "missing prefix".into(),
            })?;
        let prefix = Self::decode_hot_bytes(prefix_str, b64, "hot.delete_prefix")?;
        let deleted = self.fjall.write_tx(durable_sync, |tx| {
            let existing = tx.scan_prefix(&prefix, None)?;
            let count = existing.len();
            for (k, _) in existing {
                tx.remove(&k);
            }
            Ok(count)
        })?;
        Ok(serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "deleted": deleted,
        }))
        .unwrap())
    }

    fn on_hot_compact(&self) -> Result<Vec<u8>, RuntimeError> {
        self.fjall.compact_all()?;
        let disk_bytes = self.fjall.disk_space().unwrap_or(0);
        Ok(serde_json::to_vec(&serde_json::json!({
            "ok": true,
            "disk_bytes": disk_bytes,
        }))
        .unwrap())
    }

    /// `index.query { dim, value, time_from_ms?, time_to_ms?, limit }` — first-class
    /// multi-dimensional datalake query over the materialized CQRS projection.
    /// `dim` ∈ {namespace, entity, type, producer, correlation}. Optional time
    /// window (ms epoch) bounds the result. Newest-first, `limit` capped defensively.
    /// Returns lightweight `EventMeta` (no payload — the authoritative payload
    /// stays in the ledger; callers fetch it via `event.read_range` by seq).
    fn on_index_query(
        idx: &nai_lattice_ledger::multi_dim::MultiDimIndex,
        args: &serde_json::Value,
    ) -> Result<Vec<u8>, RuntimeError> {
        let dim = args.get("dim").and_then(|d| d.as_str()).unwrap_or("namespace").to_string();
        let value = args
            .get("value")
            .and_then(|v| v.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "index.query".into(),
                detail: "missing value".into(),
            })?
            .to_string();
        let from = args.get("time_from_ms").and_then(|t| t.as_i64());
        let to = args.get("time_to_ms").and_then(|t| t.as_i64());
        let limit = (args.get("limit").and_then(|l| l.as_u64()).unwrap_or(100) as usize).clamp(1, 4096);
        let hits: Vec<serde_json::Value> = match dim.as_str() {
            "namespace" => idx
                .query_namespace(&value, from, to, limit)
                .into_iter()
                .map(|m| serde_json::to_value(m).unwrap_or(serde_json::Value::Null))
                .collect(),
            "entity" => idx
                .query_entity(&value, from, to, limit)
                .into_iter()
                .map(|m| serde_json::to_value(m).unwrap_or(serde_json::Value::Null))
                .collect(),
            "type" => idx
                .query_event_type(&value, from, to, limit)
                .into_iter()
                .map(|m| serde_json::to_value(m).unwrap_or(serde_json::Value::Null))
                .collect(),
            "producer" => idx
                .query_producer(&value, from, to, limit)
                .into_iter()
                .map(|m| serde_json::to_value(m).unwrap_or(serde_json::Value::Null))
                .collect(),
            "correlation" => idx
                .query_correlation(&value, from, to, limit)
                .into_iter()
                .map(|m| serde_json::to_value(m).unwrap_or(serde_json::Value::Null))
                .collect(),
            other => {
                return Err(RuntimeError::BadArgs {
                    method: "index.query".into(),
                    detail: format!("unknown dim {other}"),
                })
            }
        };
        Ok(serde_json::to_vec(&serde_json::json!({
            "dim": dim,
            "hits": hits,
            "count": hits.len(),
            "cursor": idx.applied_sequence(),
        }))
        .unwrap())
    }
}

/// Effective lifecycle view used by health (ledger-independent half).
struct EffectiveStatus {
    state: RuntimeState,
    detail: Option<String>,
    last_error: Option<String>,
    since_unix_ms: i64,
    age_ms: u64,
    uptime_ms: u64,
    maintenance_lock: Option<serde_json::Value>,
}

/// Payload of an `observability.log.v1` / `runtime.state` record.
///
/// Shape is documented in `docs/LIFECYCLE.md`; `eta_ms` is present only when a
/// caller supplied a real estimate (never invented here).
fn lifecycle_event_payload(
    from: RuntimeState,
    to: RuntimeState,
    detail: Option<&str>,
    eta_ms: Option<u64>,
) -> serde_json::Value {
    let mut extras = serde_json::Map::new();
    extras.insert("event_type".into(), serde_json::json!("runtime.state"));
    extras.insert("from".into(), serde_json::json!(from.as_str()));
    extras.insert("to".into(), serde_json::json!(to.as_str()));
    extras.insert("detail".into(), serde_json::json!(detail));
    if let Some(eta_ms) = eta_ms {
        extras.insert("eta_ms".into(), serde_json::json!(eta_ms));
    }
    serde_json::json!({
        "level": "info",
        "component": "lattice.runtime",
        "message": format!("runtime.state {} -> {}", from.as_str(), to.as_str()),
        "extras": serde_json::Value::Object(extras),
    })
}

/// Append one lifecycle record through the runtime's canonical ledger path.
///
/// Uses `Durability::Durable`. The brief asked for a durable-batched record, but
/// `lattice-ledger`'s `BatchedDurable` defers the physical write while advancing
/// the logical tail hash; any later `Durable`/`ProjectionOnly` append from
/// another producer is written first, so the deferred frame lands out of
/// physical order and `segment::recover` stops at the broken hash chain
/// (`frames` up to the break only). That would make lifecycle records — and
/// anything appended after them — invisible to readers until segment rotation.
/// State transitions are rare, so the per-transition fsync is proportional and
/// preserves the chain. Fixing `BatchedDurable` itself is a ledger-layer change,
/// outside this lane's ownership.
///
/// Best-effort at every call site — a failure is recorded as `last_error`, never
/// propagated into the transition.
async fn append_runtime_state_event(
    ledger: &Ledger,
    payload: &serde_json::Value,
) -> Result<(), RuntimeError> {
    let event = build_event_from_json(
        &serde_json::json!({
            "namespace": "observability.log.v1",
            "event_type": "runtime.state",
            "payload": payload,
        }),
        "nai.lattice.runtime",
    )?;
    ledger.append(event, Durability::Durable).await?;
    Ok(())
}

fn required_str<'a>(
    args: &'a serde_json::Value,
    method: &str,
    key: &str,
) -> Result<&'a str, RuntimeError> {
    args.get(key)
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RuntimeError::BadArgs {
            method: method.to_string(),
            detail: format!("missing {key}"),
        })
}

fn required_u64(
    args: &serde_json::Value,
    method: &str,
    key: &str,
) -> Result<u64, RuntimeError> {
    args.get(key)
        .and_then(|value| value.as_u64())
        .filter(|value| *value > 0)
        .ok_or_else(|| RuntimeError::BadArgs {
            method: method.to_string(),
            detail: format!("missing or zero {key}"),
        })
}

/// Apply the exact-match filters of an `EventScanFilter` to a canonical event.
fn event_matches(event: &CanonicalEvent, filter: &EventScanFilter) -> bool {
    if let Some(namespace) = &filter.namespace {
        if event.namespace != *namespace {
            return false;
        }
    }
    if let Some(event_type) = &filter.event_type {
        if event.event_type != *event_type {
            return false;
        }
    }
    if let Some(entity_id) = &filter.entity_id {
        if event.entity_id.as_ref().map(|id| id.uri.as_str()) != Some(entity_id.as_str()) {
            return false;
        }
    }
    if let Some(correlation_id) = &filter.correlation_id {
        if event.correlation_id.as_deref() != Some(correlation_id.as_str()) {
            return false;
        }
    }
    true
}

/// Wire-shape a canonical event exactly like the ledger scan path.
fn canonical_event_json(event: &CanonicalEvent) -> serde_json::Value {
    serde_json::json!({
        "runtime_sequence": event.runtime_sequence,
        "event_id": event.event_id.to_string(),
        "timestamp_utc_ms": event.timestamp_utc_ms,
        "namespace": event.namespace,
        "entity_id": event.entity_id.as_ref().map(|id| id.uri.clone()),
        "event_type": event.event_type,
        "correlation_id": event.correlation_id.clone().unwrap_or_default(),
        "causation_id": event.causation_id.clone().unwrap_or_default(),
        "producer_app": event.producer_app,
        "payload": serde_json::from_slice::<serde_json::Value>(&event.payload_bytes)
            .unwrap_or(serde_json::Value::Null),
    })
}

/// Build a `CanonicalEvent` from NAF JSON event args.
fn build_event_from_json(args: &serde_json::Value, producer: &str) -> Result<CanonicalEvent, RuntimeError> {
    let entity_id = args
        .get("entity_id")
        .and_then(|e| e.as_str())
        .and_then(GlobalId::from_uri);
    let plain = CanonicalEvent {
        event_id: EventId::uuid_v7(),
        runtime_sequence: 0,
        timestamp_utc_ms: args
            .get("timestamp_utc_ms")
            .and_then(|t| t.as_i64())
            .unwrap_or_else(now_ms),
        device_id: uuid::Uuid::now_v7(),
        producer_app: args
            .get("producer_app")
            .and_then(|p| p.as_str())
            .unwrap_or(producer)
            .to_string(),
        producer_version: args.get("producer_version").and_then(|p| p.as_str()).unwrap_or("0").to_string(),
        namespace: args.get("namespace").and_then(|n| n.as_str()).unwrap_or("default").to_string(),
        entity_id,
        event_type: args
            .get("event_type")
            .and_then(|e| e.as_str())
            .ok_or_else(|| RuntimeError::BadArgs {
                method: "event.append".into(),
                detail: "missing event_type".into(),
            })?
            .to_string(),
        schema_version: args.get("schema_version").and_then(|s| s.as_u64()).unwrap_or(1) as u32,
        correlation_id: args.get("correlation_id").and_then(|c| c.as_str()).map(str::to_string),
        causation_id: args.get("causation_id").and_then(|c| c.as_str()).map(str::to_string),
        payload_type: args.get("payload_type").and_then(|p| p.as_str()).unwrap_or("application/json").to_string(),
        payload_bytes: args
            .get("payload")
            .map(|p| serde_json::to_vec(p).unwrap_or_default())
            .unwrap_or_default(),
        artifact_refs: args
            .get("artifact_refs")
            .and_then(|a| a.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str())
                    .filter_map(GlobalId::from_uri)
                    .collect()
            })
            .unwrap_or_default(),
        previous_hash: None,
        frame_hash: None,
    };
    Ok(plain)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| e.to_string())
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lattice_rt_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// A runtime root nested under its own lifecycle base, matching the
    /// canonical `<base>/v1` layout so audit/backups never land in the OS temp
    /// directory itself.
    fn isolated_root() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path().join("v1");
        std::fs::create_dir_all(&root).expect("create root");
        (dir, root)
    }

    fn age_file(path: &std::path::Path, days: u64) {
        let when = std::time::SystemTime::now()
            - std::time::Duration::from_secs(days * 86_400);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open for mtime");
        file.set_modified(when).expect("set modified");
    }

    fn files_under(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, out);
                } else {
                    out.push(path);
                }
            }
        }
        let mut out = Vec::new();
        walk(dir, &mut out);
        out
    }

    fn dispatch_json(
        rt: &LatticeRuntime,
        method: &str,
        args: serde_json::Value,
    ) -> serde_json::Value {
        let raw = rt
            .dispatch(
                method,
                &serde_json::to_vec(&args).unwrap(),
                "lifecycle-test",
                None,
            )
            .unwrap_or_else(|error| panic!("{method} failed: {error}"));
        serde_json::from_slice(&raw).unwrap_or_else(|error| panic!("{method} json: {error}"))
    }

    /// Health keeps every pre-lifecycle field and adds the lifecycle surface;
    /// describe exposes full provenance plus the sorted feature union.
    #[test]
    fn lifecycle_health_and_describe_surface() {
        let root = temp_root("lifecycle_surface");
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 64 * 1024 * 1024,
        })
        .expect("open runtime");

        let health = rt.health();
        assert_eq!(health["state"], "healthy");
        assert!(health["detail"].is_null());
        assert!(health["last_error"].is_null());
        assert!(health["since_unix_ms"].as_i64().unwrap() > 0);
        assert!(health["uptime_ms"].is_u64());
        assert!(health["maintenance_lock"].is_null());
        // Existing fields are preserved.
        assert!(health["runtime_instance_id"].is_string());
        assert!(health["ledger_high_water_mark"].is_u64());
        assert!(health["provider_health"].is_array());
        assert_eq!(health["hot_store"], "surreal");

        let describe = dispatch_json(&rt, "runtime.describe", serde_json::json!({}));
        assert_eq!(describe["name"], "NAI Ambient Fabric");
        assert_eq!(describe["naf_version"], 1);
        assert_eq!(describe["host_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(describe["storage_schema_version"], 1);
        assert_eq!(describe["protocol_min"], 1);
        assert_eq!(describe["protocol_max"], 1);
        assert!(describe["dashboard_version"].is_null());
        assert!(describe["root"].is_string());
        assert_eq!(
            describe["features"],
            serde_json::json!(["hot_v1", "lifecycle_api", "maintenance_api", "storage_api"])
        );

        rt.set_dashboard_version("0.1.0");
        rt.register_host_features(&["shutdown_if_idle", "lifecycle_api", "search_api"]);
        rt.register_host_features(&["sse_resume", "search_api", "  "]);
        let describe = dispatch_json(&rt, "runtime.describe", serde_json::json!({}));
        assert_eq!(describe["dashboard_version"], "0.1.0");
        assert_eq!(
            describe["features"],
            serde_json::json!([
                "hot_v1",
                "lifecycle_api",
                "maintenance_api",
                "search_api",
                "shutdown_if_idle",
                "sse_resume",
                "storage_api"
            ])
        );
        for method in [
            "runtime.maintenance.status",
            "runtime.maintenance.acquire",
            "runtime.maintenance.release",
            "runtime.maintenance.extend",
            "runtime.storage.status",
            "runtime.maintenance.prune_safe",
        ] {
            assert!(
                rt.capabilities().contains(&method),
                "capability list must advertise {method}"
            );
        }

        rt.set_lifecycle_state(RuntimeState::Draining, Some("window closing".into()));
        let draining = rt.health();
        assert_eq!(draining["state"], "draining");
        assert_eq!(draining["detail"], "window closing");
        assert!(
            draining["since_unix_ms"].as_i64().unwrap()
                >= health["since_unix_ms"].as_i64().unwrap()
        );

        rt.set_lifecycle_state(RuntimeState::Degraded, Some("ledger stalled".into()));
        rt.lifecycle().record_error("simulated ledger failure");
        let degraded = rt.health();
        assert_eq!(degraded["state"], "degraded");
        assert_eq!(degraded["detail"], "ledger stalled");
        assert_eq!(degraded["last_error"], "simulated ledger failure");
        assert!(
            degraded["since_unix_ms"].as_i64().unwrap()
                >= draining["since_unix_ms"].as_i64().unwrap()
        );

        let lifecycle = rt.lifecycle_json();
        assert_eq!(lifecycle["state"], "degraded");
        assert_eq!(lifecycle["last_error"], "simulated ledger failure");
        assert!(lifecycle["age_ms"].is_u64());
        assert!(lifecycle["uptime_ms"].is_u64());
        assert!(lifecycle["maintenance_lock"].is_null());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// NAF maintenance lease end-to-end: acquire/status/refuse/extend/release,
    /// health override, and durable `runtime.state` audit records.
    #[test]
    fn maintenance_naf_surface_and_state_events() {
        let root = temp_root("maintenance_naf");
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 64 * 1024 * 1024,
        })
        .expect("open runtime");

        let status = dispatch_json(&rt, "runtime.maintenance.status", serde_json::json!({}));
        assert_eq!(status["ok"], true);
        assert_eq!(status["locked"], false);
        assert!(status["holder"].is_null());

        let acquired = dispatch_json(
            &rt,
            "runtime.maintenance.acquire",
            serde_json::json!({"owner": "acceptance", "reason": "prune", "ttl_ms": 60_000}),
        );
        assert_eq!(acquired["ok"], true);
        assert_eq!(acquired["reclaimed"], false);
        let token = acquired["token"]
            .as_str()
            .expect("acquire returns the token")
            .to_string();
        assert!(!token.is_empty());
        assert_eq!(acquired["lock"]["owner"], "acceptance");
        assert!(
            acquired["lock"].get("token").is_none(),
            "holder JSON must not expose the token"
        );

        let status = dispatch_json(&rt, "runtime.maintenance.status", serde_json::json!({}));
        assert_eq!(status["locked"], true);
        assert_eq!(status["holder"]["owner"], "acceptance");
        assert!(status["holder"].get("token").is_none());
        assert!(status["expires_in_ms"].as_i64().unwrap() > 0);

        // A live lock forces maintenance, even though the controller is healthy.
        let health = rt.health();
        assert_eq!(health["state"], "maintenance");
        assert_eq!(health["maintenance_lock"]["owner"], "acceptance");

        // Degraded wins over the lock, but the holder is still visible.
        rt.set_lifecycle_state(RuntimeState::Degraded, Some("fault while locked".into()));
        let degraded = rt.health();
        assert_eq!(degraded["state"], "degraded");
        assert_eq!(degraded["detail"], "fault while locked");
        assert_eq!(degraded["maintenance_lock"]["owner"], "acceptance");
        rt.set_lifecycle_state(RuntimeState::Healthy, None);

        // Refusals are successful NAF calls carrying `{ok:false,...}`.
        let refused = dispatch_json(
            &rt,
            "runtime.maintenance.acquire",
            serde_json::json!({"owner": "intruder", "reason": "backup", "ttl_ms": 60_000}),
        );
        assert_eq!(refused["ok"], false);
        assert_eq!(refused["reason"], "locked");
        assert_eq!(refused["holder"]["owner"], "acceptance");
        assert!(refused["holder"].get("token").is_none());

        let foreign_release = dispatch_json(
            &rt,
            "runtime.maintenance.release",
            serde_json::json!({"token": "not-the-token"}),
        );
        assert_eq!(foreign_release["ok"], false);
        assert_eq!(foreign_release["reason"], "not_owner");
        assert!(matches!(
            rt.maintenance().inspect(),
            LockInspection::Live(_)
        ));

        let foreign_extend = dispatch_json(
            &rt,
            "runtime.maintenance.extend",
            serde_json::json!({"token": "not-the-token", "ttl_ms": 120_000}),
        );
        assert_eq!(foreign_extend["ok"], false);
        assert_eq!(foreign_extend["reason"], "not_owner");

        let extended = dispatch_json(
            &rt,
            "runtime.maintenance.extend",
            serde_json::json!({"token": token, "ttl_ms": 120_000}),
        );
        assert_eq!(extended["ok"], true);
        assert!(
            extended["lock"]["expires_at_unix_ms"].as_i64().unwrap()
                >= acquired["lock"]["expires_at_unix_ms"].as_i64().unwrap()
        );

        let released = dispatch_json(
            &rt,
            "runtime.maintenance.release",
            serde_json::json!({"token": token}),
        );
        assert_eq!(released["ok"], true);
        assert_eq!(released["released"], true);
        assert!(matches!(
            rt.maintenance().inspect(),
            LockInspection::Absent
        ));
        let health = rt.health();
        assert_eq!(health["state"], "healthy");
        assert!(health["maintenance_lock"].is_null());

        // The lifecycle audit trail is durably visible and carries the documented
        // payload shape (the append helper drains the group commit).
        rt.flush_hotstore();
        let events = dispatch_json(
            &rt,
            "event.read_range",
            serde_json::json!({
                "namespace": "observability.log.v1",
                "event_type": "runtime.state",
                "limit": 100,
            }),
        );
        let events = events["events"].as_array().expect("events array");
        assert!(
            events.len() >= 2,
            "expected lifecycle records, got {}",
            events.len()
        );
        let acquire_event = events
            .iter()
            .find(|event| event["payload"]["message"] == "runtime.state healthy -> maintenance")
            .expect("healthy -> maintenance record");
        assert_eq!(acquire_event["payload"]["level"], "info");
        assert_eq!(acquire_event["payload"]["component"], "lattice.runtime");
        assert_eq!(
            acquire_event["payload"]["extras"]["event_type"],
            "runtime.state"
        );
        assert_eq!(acquire_event["payload"]["extras"]["from"], "healthy");
        assert_eq!(acquire_event["payload"]["extras"]["to"], "maintenance");
        assert!(acquire_event["payload"]["extras"]
            .get("eta_ms")
            .is_none());
        let release_event = events
            .iter()
            .find(|event| event["payload"]["message"] == "runtime.state maintenance -> healthy")
            .expect("maintenance -> healthy record");
        assert_eq!(release_event["payload"]["extras"]["from"], "maintenance");
        assert_eq!(release_event["payload"]["extras"]["to"], "healthy");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// The shared storage payload is served verbatim over NAF and matches the
    /// frozen dashboard §1 shape.
    #[test]
    fn storage_status_naf_surface_matches_the_contract() {
        let (_dir, root) = isolated_root();
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 64 * 1024 * 1024,
        })
        .expect("open runtime");

        let status = dispatch_json(&rt, "runtime.storage.status", serde_json::json!({}));
        assert_eq!(status["schema"], 1);
        assert_eq!(status["root"].as_str().unwrap(), root.display().to_string());
        assert_eq!(
            status["base"].as_str().unwrap(),
            root.parent().unwrap().display().to_string()
        );
        for class in [
            "ledger", "cas", "hot", "search", "vector", "readModels", "logs", "backups",
            "audit",
        ] {
            assert!(
                status["classes"][class].is_u64(),
                "classes.{class} must be a measured number"
            );
        }
        assert_eq!(status["retention"]["logsDays"], 30);
        assert_eq!(status["retention"]["auditDays"], 90);
        assert_eq!(status["retention"]["backupDays"], 14);
        assert_eq!(status["retention"]["runtimeKeep"], 2);
        assert!(status["usedBytes"].is_u64());
        assert!(status["lastPrune"].is_null(), "no audit record exists yet");
        match status["freeBytes"].as_u64() {
            Some(free) => {
                assert!(free > 0);
                let reserve = status["reserveBytes"].as_u64().expect("reserve");
                let budget = status["budgetBytes"].as_u64().expect("budget");
                assert!(reserve >= 20 * 1024 * 1024 * 1024);
                assert!(budget >= 512 * 1024 * 1024);
                assert!(matches!(
                    status["pressure"].as_str(),
                    Some("normal" | "elevated" | "critical")
                ));
            }
            None => {
                assert!(status["budgetBytes"].is_null());
                assert!(status["reserveBytes"].is_null());
                assert_eq!(status["pressure"], "unknown");
            }
        }
    }

    /// `prune_safe` is a dry run unless `apply` is exactly `true`, refuses a
    /// foreign maintenance lease, and a real apply frees only safe items.
    #[test]
    fn prune_safe_defaults_to_dry_run_and_apply_frees_only_safe_items() {
        let (dir, root) = isolated_root();
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 64 * 1024 * 1024,
        })
        .expect("open runtime");
        let old_log = root.join("old.log");
        let live_log = root.join("host-restart.log");
        std::fs::write(&old_log, b"stale").unwrap();
        std::fs::write(&live_log, b"live").unwrap();
        age_file(&old_log, 60);
        let audit_path = dir.path().join("maintenance.audit.jsonl");
        let ledger_before = files_under(&root.join("ledger"));
        let cas_before = files_under(&root.join("cas"));

        let dry = dispatch_json(&rt, "runtime.maintenance.prune_safe", serde_json::json!({}));
        assert_eq!(dry["schema"], 1);
        assert_eq!(dry["dry_run"], true);
        assert_eq!(dry["auditAppended"], false);
        let plan = dry["plan"].as_array().expect("plan array");
        assert!(plan.iter().any(|item| item["path"]
            .as_str()
            .unwrap()
            .ends_with("old.log")));
        assert!(
            !plan.iter().any(|item| item["path"]
                .as_str()
                .unwrap()
                .ends_with("host-restart.log")),
            "the newest log is the live log and must never be planned"
        );
        assert!(old_log.exists(), "a dry run deletes nothing");
        assert!(!audit_path.exists(), "a dry run appends no audit record");

        // Only a boolean `true` applies. A JSON string is not permission.
        let string_apply = dispatch_json(
            &rt,
            "runtime.maintenance.prune_safe",
            serde_json::json!({"apply": "true"}),
        );
        assert_eq!(string_apply["dry_run"], true);
        assert!(old_log.exists());

        // A live foreign lease blocks the operation with a JSON refusal.
        let acquired = dispatch_json(
            &rt,
            "runtime.maintenance.acquire",
            serde_json::json!({"owner": "nai-lattice-cli", "reason": "prune", "ttl_ms": 60_000}),
        );
        let token = acquired["token"].as_str().expect("token").to_string();
        let refused = dispatch_json(
            &rt,
            "runtime.maintenance.prune_safe",
            serde_json::json!({"apply": true}),
        );
        assert_eq!(refused["ok"], false);
        assert_eq!(refused["error"], "maintenance_locked");
        assert_eq!(refused["holder"]["owner"], "nai-lattice-cli");
        assert!(refused["holder"].get("token").is_none());
        assert!(old_log.exists());
        dispatch_json(
            &rt,
            "runtime.maintenance.release",
            serde_json::json!({"token": token}),
        );

        let applied = dispatch_json(
            &rt,
            "runtime.maintenance.prune_safe",
            serde_json::json!({"apply": true}),
        );
        assert_eq!(applied["schema"], 1);
        assert_eq!(applied["dry_run"], false);
        assert_eq!(applied["auditAppended"], true);
        assert!(applied["items"].as_u64().unwrap() >= 1);
        assert!(applied["bytesFreed"].as_u64().unwrap() >= 5);
        assert!(!old_log.exists(), "the stale log is reclaimed");
        assert!(live_log.exists(), "the live log is preserved");
        for path in ledger_before.iter().chain(cas_before.iter()) {
            assert!(path.exists(), "{} must be untouched", path.display());
        }
        assert!(audit_path.exists(), "apply appends the shared audit record");

        let status = dispatch_json(&rt, "runtime.storage.status", serde_json::json!({}));
        assert!(status["lastPrune"]["runUnixMs"].as_u64().unwrap() > 0);
        assert!(
            status["lastPrune"]["bytesFreed"].as_u64().unwrap()
                >= applied["bytesFreed"].as_u64().unwrap()
        );
    }

    /// End-to-end: open a disposable runtime, append a canonical batch via the
    /// public dispatch surface, let the projection worker catch up, then query
    /// the materialized multi-dim index through `index.query` and assert real hits.
    #[test]
    fn multi_dim_index_end_to_end() {
        let root = temp_root("multidim");
        std::env::set_var("NAI_LATTICE_ROOT", &root);
        let cfg = RuntimeConfig::default();
        let rt = LatticeRuntime::open(cfg).expect("open runtime");

        // 1) Append a small canonical batch (namespace observability.log.v1) via
        //    the same dispatch route a producer uses.
let batch = serde_json::json!({
            "namespace": "observability.log.v1",
            "events": [
                {
                    "event_type": "log.record",
                    "payload": { "level": "info", "component": "end2end", "message": "alpha" },
                    "durability": "durable"
                },
                {
                    "event_type": "log.record",
                    "payload": { "level": "warn", "component": "end2end", "message": "bravo" }
                }
            ]
        });
        let _ = rt
            .dispatch("event.append_batch", &serde_json::to_vec(&batch).unwrap(), "e2e-test", None)
            .expect("append_batch");

        // 2) Let the projection worker catch up. Poll (bounded) instead of
        //    assuming one fixed sleep is enough while the rest of the test
        //    suite shares the CPU/disk.
        //
        // 3) Query the multi-dim index by producer through the dispatcher.
        //    Scope to this producer: the runtime itself also writes lifecycle
        //    (`runtime.state`) records into `observability.log.v1`, so a
        //    namespace-only assertion would race with legitimate runtime events.
        let q = serde_json::json!({ "dim": "producer", "value": "e2e-test", "limit": 10 });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let hits = loop {
            std::thread::sleep(std::time::Duration::from_millis(100));
            let raw = rt
                .dispatch("index.query", &serde_json::to_vec(&q).unwrap(), "e2e-test", None)
                .expect("index.query");
            let v: serde_json::Value = serde_json::from_slice(&raw).unwrap();
            let hits = v.get("hits").and_then(|h| h.as_array()).cloned().unwrap_or_default();
            if hits.len() >= 2 {
                break hits;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "multi-dim index did not index both appended events in time (got {})",
                hits.len()
            );
        };
        // Newest-first ordering is not guaranteed across async ticks, but the two
        // events we appended must BOTH be visible.
        assert_eq!(hits.len(), 2, "expected both appended events indexed, got {}", hits.len());

        // 4) Durable cursor advanced past both appended events.
        assert!(rt.multi_dim_index.applied_sequence() >= 2, "index cursor did not advance");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// CQRS equivalence: the in-memory fast path and the authoritative ledger
    /// must return the same events for the same cursor/filter. This covers a
    /// populated namespace and an empty namespace (no accidental fallback).
    #[test]
    fn cqrs_fast_path_and_ledger_are_equivalent_for_same_cursor() {
        let root = temp_root("cqrs-equivalence");
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 128 * 1024 * 1024,
        })
        .expect("open runtime");
        let batch = serde_json::json!({
            "namespace": "observability.log.v1",
            "events": [
                {"event_type": "log.record", "payload": {"message": "e1"}},
                {"event_type": "log.record", "payload": {"message": "e2"}},
                {"event_type": "log.record", "payload": {"message": "e3"}},
                {"event_type": "log.record", "payload": {"message": "e4"}},
                {"event_type": "log.record", "payload": {"message": "e5"}}
            ]
        });
        rt.dispatch(
            "event.append_batch",
            &serde_json::to_vec(&batch).unwrap(),
            "cqrs-test",
            None,
        )
        .expect("append batch");
        let hwm = rt.rt.block_on(rt.ledger.last_sequence());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while rt.read_model.applied_sequence() < hwm {
            assert!(std::time::Instant::now() < deadline, "read model catch-up timeout");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        let filter = EventScanFilter {
            after: Some(hwm.saturating_sub(4)),
            limit: Some(10),
            namespace: Some("observability.log.v1".to_string()),
            ..Default::default()
        };
        let fast = rt
            .read_model_range(hwm, &filter, 10)
            .expect("fast path must be available");
        let ledger = rt.ledger.scan_events(&filter).expect("ledger scan");
        let fast_seq: Vec<u64> = fast.iter().map(|event| event.runtime_sequence).collect();
        let ledger_seq: Vec<u64> = ledger.iter().map(|event| event.runtime_sequence).collect();
        assert_eq!(fast_seq, ledger_seq, "same cursor must yield same order/content");
        assert_eq!(fast_seq.len(), 4);

        let empty_filter = EventScanFilter {
            after: Some(hwm.saturating_sub(4)),
            limit: Some(10),
            namespace: Some("namespace.with.no.events".to_string()),
            ..Default::default()
        };
        let empty_fast = rt
            .read_model_range(hwm, &empty_filter, 10)
            .expect("empty namespace still served from the fresh model");
        let empty_ledger = rt.ledger.scan_events(&empty_filter).expect("ledger scan");
        assert!(empty_fast.is_empty());
        assert!(empty_ledger.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// P0 regression: once the read model is exactly caught up, live tail and
    /// cursor reads must be served from memory (read_model_hits), not a ledger
    /// scan. The wire shape stays identical.
    #[test]
    fn live_tail_and_cursor_use_read_model_when_caught_up() {
        let root = temp_root("readmodel-live");
        // Do not mutate the process-global NAI_LATTICE_ROOT here: Rust tests run
        // in parallel and a sibling test may be opening its own runtime.
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 128 * 1024 * 1024,
        })
        .expect("open runtime");
        let batch = serde_json::json!({
            "namespace": "observability.log.v1",
            "events": [
                {"event_type": "log.record", "payload": {"level": "info", "message": "alpha"}},
                {"event_type": "log.record", "payload": {"level": "info", "message": "bravo"}},
                {"event_type": "log.record", "payload": {"level": "warn", "message": "charlie"}}
            ]
        });
        rt.dispatch(
            "event.append_batch",
            &serde_json::to_vec(&batch).unwrap(),
            "read-model-test",
            None,
        )
        .expect("append batch");

        let hwm = rt.health()["ledger_high_water_mark"]
            .as_u64()
            .expect("hwm");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while rt.read_model.applied_sequence() < hwm {
            assert!(
                std::time::Instant::now() < deadline,
                "read model did not catch up to hwm {hwm}"
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }

        let before = rt
            .read_path_stats()["readModelHits"]
            .as_u64()
            .unwrap_or(0);
        let tail = dispatch_json(
            &rt,
            "event.read_range",
            serde_json::json!({"tail": true, "limit": 2}),
        );
        let events = tail["events"].as_array().expect("tail events");
        assert_eq!(events.len(), 2, "bounded tail length");
        assert_eq!(events[0]["payload"]["message"], "bravo");
        assert_eq!(events[1]["payload"]["message"], "charlie");
        let after_tail = rt
            .read_path_stats()["readModelHits"]
            .as_u64()
            .unwrap_or(0);
        assert!(
            after_tail > before,
            "tail must hit the read model (before={before}, after={after_tail})"
        );

        let cursor = dispatch_json(
            &rt,
            "event.read_range",
            serde_json::json!({"after": hwm.saturating_sub(3), "limit": 10}),
        );
        let cursor_events = cursor["events"].as_array().expect("cursor events");
        assert_eq!(cursor_events.len(), 3, "cursor window");
        assert_eq!(cursor_events[0]["payload"]["message"], "alpha");
        assert_eq!(cursor_events[2]["payload"]["message"], "charlie");
        let after_cursor = rt
            .read_path_stats()["readModelHits"]
            .as_u64()
            .unwrap_or(0);
        assert!(after_cursor > after_tail, "cursor read must hit the read model");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_v1_and_cas_open_range_roundtrip() {
        let (_dir, root) = isolated_root();
        let rt = LatticeRuntime::open(RuntimeConfig {
            root: root.clone(),
            ledger_segment_bytes: 64 * 1024 * 1024,
        })
        .expect("open runtime");

        let w = dispatch_json(
            &rt,
            "hot.write_batch",
            serde_json::json!({
                "ops": [
                    { "op": "put", "k": "kilo/ses/001", "v": "{\"id\":\"001\"}", "if_absent": true },
                    { "op": "put", "k": "kilo/ses/001", "v": "{\"id\":\"overwrite\"}", "if_absent": true },
                    { "op": "put", "k": "kilo/ses/002", "v": "{\"id\":\"002\"}" },
                    { "op": "put", "k": "kilo/ses/003", "v": "{\"id\":\"003\"}" },
                ],
                "sync": true
            }),
        );
        assert_eq!(w["ok"], true);
        assert_eq!(w["applied"], 3);
        assert_eq!(w["skipped"], 1);

        let g1 = dispatch_json(&rt, "hot.get", serde_json::json!({ "key": "kilo/ses/001" }));
        assert_eq!(g1["found"], true);
        assert_eq!(g1["value"], "{\"id\":\"001\"}");

        let gm = dispatch_json(
            &rt,
            "hot.get_many",
            serde_json::json!({ "keys": ["kilo/ses/001", "kilo/ses/missing", "kilo/ses/003"] }),
        );
        assert_eq!(
            gm["values"],
            serde_json::json!(["{\"id\":\"001\"}", null, "{\"id\":\"003\"}"])
        );

        let scan_rev = dispatch_json(
            &rt,
            "hot.scan_prefix",
            serde_json::json!({ "prefix": "kilo/ses/", "reverse": true, "limit": 2 }),
        );
        let items = scan_rev["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["k"], "kilo/ses/003");
        assert_eq!(items[1]["k"], "kilo/ses/002");

        let range = dispatch_json(
            &rt,
            "hot.scan_range",
            serde_json::json!({ "start": "kilo/ses/001", "end": "kilo/ses/003", "keys_only": true }),
        );
        let ritems = range["items"].as_array().unwrap();
        assert_eq!(ritems.len(), 2);
        assert_eq!(ritems[0]["k"], "kilo/ses/001");
        assert_eq!(ritems[1]["k"], "kilo/ses/002");

        let del = dispatch_json(
            &rt,
            "hot.delete_prefix",
            serde_json::json!({ "prefix": "kilo/ses/", "sync": true }),
        );
        assert_eq!(del["deleted"], 3);

        let put1 = dispatch_json(
            &rt,
            "artifact.put",
            serde_json::json!({ "utf8": "hello lattice cas payload" }),
        );
        assert_eq!(put1["deduplicated"], false);
        let uri = put1["artifact_uri"].as_str().unwrap().to_string();

        let put2 = dispatch_json(
            &rt,
            "artifact.put",
            serde_json::json!({ "utf8": "hello lattice cas payload" }),
        );
        assert_eq!(put2["deduplicated"], true);
        assert_eq!(put2["artifact_uri"], uri);

        let slice = dispatch_json(
            &rt,
            "artifact.open_range",
            serde_json::json!({ "artifact_uri": uri, "offset": 6, "len": 7 }),
        );
        assert_eq!(slice["total_size"], 25);
        assert_eq!(slice["len"], 7);

        let _ = std::fs::remove_dir_all(&root);
    }
}

