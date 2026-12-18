//! SurrealKV-backed `HotStore` (production hot store, Lattice spec §13).
//!
//! SurrealKV's commit pipeline needs a Tokio reactor. This adapter owns a
//! dedicated runtime on its own worker thread, fully decoupled from any caller
//! runtime (sync or async). Every operation is shipped to that thread and run
//! with `block_on`, so callers never need a runtime and can never hit
//! "blocking inside a runtime". `Durability::Immediate` is used for `Durable`
//! semantics; the default commit is `Eventual` (batched) which suits
//! `BatchedDurable`.

use std::fmt;
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::Arc;

use nai_lattice_hotstore::{HotKey, HotStore, HotStoreError, HotValue};
use surrealkv::{Durability, LSMIterator, Tree, TreeBuilder};

/// SurrealKV hot-store adapter.
///
/// ## Shutdown contract
///
/// The store owns a SurrealKV `Tree` and the Tokio runtime that drives it.
/// Both are destroyed on a dedicated closer thread started at `open()` time,
/// never on whichever thread happens to release the store: dropping a runtime
/// from inside an async executor panics, and SurrealKV's own `Tree::drop`
/// schedules its cleanup on the *current* runtime. Closing is synchronous and
/// observable — when `close()` (or `drop`) returns, admitted commits have been
/// drained, the tree is released and the database directory can be reopened
/// immediately.
pub struct SurrealKvHotStore {
    /// Unique owner. It is never shared, so final-owner detection is plain
    /// ownership rather than an `Arc::strong_count` check-then-act.
    worker: Option<Worker>,
    closer: Option<WorkerCloser>,
    /// When true every commit requests `Durability::Immediate`.
    durable: bool,
}

struct Worker {
    rt: tokio::runtime::Runtime,
    tree: Arc<Tree>,
}

impl Worker {
    /// Drain admitted commits and close SurrealKV before its runtime dies.
    ///
    /// Ordering is load-bearing: `Tree::drop` schedules its cleanup with
    /// `rt::try_spawn` on the current runtime. Dropping the runtime first
    /// leaves that spawn without a reactor ("No runtime available for closing
    /// the store correctly") and the directory unreleased. So the tree is
    /// closed explicitly and dropped while `rt` is still alive.
    fn close(self) {
        let Worker { rt, tree } = self;
        let close_result = rt.block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(15), tree.close()).await
        });
        match close_result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::error!(%error, "SurrealKV tree close failed"),
            Err(_elapsed) => {
                tracing::warn!(
                    "SurrealKV graceful close timed out after 15s; abandoning background compactions"
                );
                tree.abandon();
            }
        }
        // `Tree::drop` now observes `is_closed` and does not schedule again.
        drop(tree);
        drop(rt);
    }
}

struct CloseRequest {
    worker: Worker,
    done: mpsc::SyncSender<()>,
}

/// Dedicated OS thread that performs the final SurrealKV/Tokio destruction.
///
/// It is created in `open()` so thread-spawn failure is reported while the
/// store is being constructed, not while resources are being released. The
/// thread exits when the channel closes and `close()` joins it, which gives
/// shutdown a deterministic completion boundary.
struct WorkerCloser {
    tx: Option<mpsc::Sender<CloseRequest>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl WorkerCloser {
    fn start() -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel::<CloseRequest>();
        let thread = std::thread::Builder::new()
            .name("surrealkv-worker-close".to_string())
            .spawn(move || {
                while let Ok(request) = rx.recv() {
                    request.worker.close();
                    let _ = request.done.send(());
                }
            })?;
        Ok(Self {
            tx: Some(tx),
            thread: Some(thread),
        })
    }

    /// Ship the worker to the closer thread and wait for destruction to finish.
    /// The worker is returned only when the closer thread is unavailable.
    fn close(&mut self, worker: Worker) -> Result<(), Worker> {
        let Some(tx) = self.tx.take() else {
            return Err(worker);
        };
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(0);
        let result = match tx.send(CloseRequest {
            worker,
            done: done_tx,
        }) {
            Ok(()) => {
                let _ = done_rx.recv();
                Ok(())
            }
            Err(mpsc::SendError(request)) => Err(request.worker),
        };
        drop(tx);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        result
    }
}

impl Drop for WorkerCloser {
    fn drop(&mut self) {
        // Closing the channel makes the thread exit; joining proves it did.
        drop(self.tx.take());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Destroy a worker without ever dropping its runtime on an async executor.
///
/// Last-resort path, used only when the closer thread could not be created or
/// died. Leaking is deliberate: it cannot panic and preserves the invariant
/// that a Tokio runtime is never dropped inside another runtime.
fn dispose_without_executor(worker: Worker) -> Result<(), HotStoreError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        tracing::error!("cannot close SurrealKV on an async executor; worker leaked");
        std::mem::forget(worker);
        Err(HotStoreError::Backend(
            "SurrealKV close unavailable on an async executor".to_string(),
        ))
    } else {
        worker.close();
        Ok(())
    }
}

impl fmt::Debug for SurrealKvHotStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SurrealKvHotStore")
            .field("durable", &self.durable)
            .finish()
    }
}

impl Drop for SurrealKvHotStore {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            tracing::error!(%error, "SurrealKV hot store closed without releasing its worker");
        }
    }
}

/// Options for opening a SurrealKV hot store.
#[derive(Debug, Clone)]
pub struct SurrealKvOptions {
    pub path: PathBuf,
    pub durable: bool,
}

impl SurrealKvOptions {
    pub fn new(path: PathBuf) -> Self {
        Self { path, durable: false }
    }
}

impl SurrealKvHotStore {
    /// Open (or create) the SurrealKV tree on a dedicated worker thread.
    pub fn open(opts: SurrealKvOptions) -> Result<Self, HotStoreError> {
        std::fs::create_dir_all(&opts.path).map_err(HotStoreError::Io)?;

        // Cross a thread boundary so we never create a runtime while another
        // runtime is active on the caller thread. Build the tree there, and
        // surface a spawn failure as an error instead of panicking.
        let path = opts.path.clone();
        let (tx, rx): (mpsc::Sender<Result<Worker, String>>, mpsc::Receiver<Result<Worker, String>>) =
            mpsc::channel();
        let tx_for_error = tx.clone();
        std::thread::scope(|scope| {
            let spawned = std::thread::Builder::new()
                .name("surrealkv-worker-open".to_string())
                .spawn_scoped(scope, move || {
                    let rt = match tokio::runtime::Builder::new_multi_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(rt) => rt,
                        Err(e) => {
                            let _ = tx.send(Err(format!("rt: {e}")));
                            return;
                        }
                    };
                    let tree = rt.block_on(async move {
                        let memtable_bytes = configured_hot_memtable_bytes();
                        TreeBuilder::new()
                            .with_path(path)
                            .with_max_memtable_size(memtable_bytes)
                            .with_block_cache_capacity(16 * 1024 * 1024)
                            .with_memtable_stall_threshold(4)
                            .with_l0_stall_threshold(20)
                            .with_flush_on_close(true)
                            .build_async()
                            .await
                            .map_err(|e| format!("{e}"))
                    });
                    match tree {
                        Ok(tree) => {
                            let _ = tx.send(Ok(Worker {
                                rt,
                                tree: Arc::new(tree),
                            }));
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e));
                        }
                    }
                });
            if let Err(error) = spawned {
                let _ = tx_for_error.send(Err(format!("open worker thread: {error}")));
            }
        });
        let worker = rx
            .recv()
            .map_err(|e| HotStoreError::Backend(format!("open channel: {e}")))?
            .map_err(HotStoreError::Backend)?;

        // The closer thread is part of the open contract: if it cannot be
        // created now, fail here rather than discovering it at shutdown.
        let closer = match WorkerCloser::start() {
            Ok(closer) => closer,
            Err(error) => {
                let _ = dispose_without_executor(worker);
                return Err(HotStoreError::Backend(format!("closer thread: {error}")));
            }
        };

        Ok(Self {
            worker: Some(worker),
            closer: Some(closer),
            durable: opts.durable,
        })
    }

    /// Close the store and wait until SurrealKV has released the database.
    ///
    /// Idempotent. Once it returns, the same directory can be reopened in this
    /// process — including on Windows, where the database files are locked
    /// while the tree is open.
    pub fn close(&mut self) -> Result<(), HotStoreError> {
        let Some(worker) = self.worker.take() else {
            return Ok(());
        };
        match self.closer.as_mut() {
            Some(closer) => match closer.close(worker) {
                Ok(()) => Ok(()),
                Err(worker) => dispose_without_executor(worker),
            },
            None => dispose_without_executor(worker),
        }
    }
}

impl SurrealKvHotStore {
    /// Run an async `op` on a dedicated thread using the worker runtime, so
    /// callers that are themselves inside another Tokio runtime never conflict.
    #[inline]
    fn on_worker<F, Fut, T>(&self, op: F) -> Result<T, HotStoreError>
    where
        F: FnOnce(Arc<Tree>) -> Fut + Send,
        Fut: std::future::Future<Output = Result<T, surrealkv::Error>> + Send,
        T: Send,
    {
        let worker = self
            .worker
            .as_ref()
            .ok_or_else(|| HotStoreError::Backend("hot store is closed".to_string()))?;
        let out = std::thread::scope(|s| {
            s.spawn(move || {
                let tree = worker.tree.clone();
                worker.rt.block_on(async move { op(tree).await })
            })
            .join()
            .expect("worker thread")
        });
        out.map_err(|e: surrealkv::Error| HotStoreError::Backend(format!("{e}")))
    }
}

impl HotStore for SurrealKvHotStore {
    fn get(&self, key: &HotKey) -> Result<Option<HotValue>, HotStoreError> {
        let k = key.0.clone();
        self.on_worker(move |tree| async move {
            let tx = tree.begin()?;
            let v = tx.get(k)?;
            Ok(v.map(|v| HotValue(v.to_vec())))
        })
    }

    fn put(&self, key: &HotKey, value: &HotValue) -> Result<(), HotStoreError> {
        let k = key.0.clone();
        let v = value.0.clone();
        let durable = self.durable;
        self.on_worker(move |tree| async move {
            let mut tx = tree.begin()?;
            if durable {
                tx.set_durability(Durability::Immediate);
            }
            tx.set(k, v)?;
            tx.commit().await?;
            Ok(())
        })
    }

    fn delete(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        let k = key.0.clone();
        self.on_worker(move |tree| async move {
            let exists = tree.begin()?.get(k.clone())?.is_some();
            let mut tx = tree.begin()?;
            tx.delete(k)?;
            tx.commit().await?;
            Ok(exists)
        })
    }

    /// Atomic compare-and-swap via SurrealKV's OCC conflict detection.
    ///
    /// SurrealKV has no `compare-and-swap` primitive, but its write transaction
    /// supports optimistic concurrency: `get_for_update` puts the key into the
    /// transaction's conflict oracle, and `commit()` returns
    /// `Error::TransactionWriteConflict` if an unseen concurrent writer modified
    /// that key within the conflict window. We implement:
    ///   begin → tx.get_for_update(key)
    ///   if current bytes != expected bytes → commit (no write) → Ok(false)
    ///   else tx.set(new), commit → Ok(true); on write-conflict → Err.
    fn compare_and_swap(
        &self,
        key: &HotKey,
        expected: Option<&HotValue>,
        new: &HotValue,
    ) -> Result<bool, HotStoreError> {
        let k = key.0.clone();
        let exp = expected.map(|v| v.0.clone());
        let nv = new.0.clone();
        let durable = self.durable;
        // `on_worker` requires the async block to resolve to Result<_, surrealkv::Error>;
        // a back-end write conflict is surfaced as surrealkv::Error::TransactionWriteConflict
        // and then converted to HotStoreError::Backend by on_worker.
        self.on_worker(move |tree| async move {
            let mut tx = tree.begin()?;
            // get_for_update joins the key to the commit-time conflict oracle.
            let cur: Option<Vec<u8>> = tx.get_for_update(k.clone())?.map(|v| v.to_vec());
            let matches = match (&cur, &exp) {
                (None, None) => true,
                (Some(c), Some(e)) => c == e,
                _ => false,
            };
            if !matches {
                // Expected mismatch: commit the no-op read txn and report not-applied.
                tx.commit().await?;
                return Ok(false);
            }
            if durable {
                tx.set_durability(surrealkv::Durability::Immediate);
            }
            tx.set(k, nv)?;
            // A concurrent writer to this key inside the conflict window makes
            // commit() return Error::TransactionWriteConflict, propagating to the
            // caller as HotStoreError::Backend (bounded-retry at the caller).
            tx.commit().await?;
            Ok(true)
        })
    }

    fn exists(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        let k = key.0.clone();
        self.on_worker(move |tree| async move {
            let tx = tree.begin()?;
            Ok(tx.get(k)?.is_some())
        })
    }

    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<HotKey>, HotStoreError> {
        let start = prefix.to_vec();
        let end = prefix_end(prefix);
        self.on_worker(move |tree| async move {
            let tx = tree.begin()?;
            let mut keys = Vec::new();
            let mut iter = tx.range(start, end)?;
            let mut ok = iter.seek_first()?;
            while ok {
                keys.push(HotKey(iter.key().user_key().to_vec()));
                ok = iter.next()?;
            }
            Ok(keys)
        })
    }

    fn scan_range(
        &self,
        start: &HotKey,
        end_exclusive: Option<&HotKey>,
        limit: usize,
    ) -> Result<Vec<(HotKey, HotValue)>, HotStoreError> {
        let start = start.0.clone();
        let end = end_exclusive
            .map(|key| key.0.clone())
            .unwrap_or_else(|| prefix_end(&start));
        let limit = limit.max(1);
        self.on_worker(move |tree| async move {
            let tx = tree.begin()?;
            let mut out = Vec::new();
            let mut iter = tx.range(start, end)?;
            let mut ok = iter.seek_first()?;
            while ok && out.len() < limit {
                let key = iter.key().user_key().to_vec();
                let value = tx
                    .get(key.clone())?
                    .map(|value| value.to_vec())
                    .unwrap_or_default();
                out.push((HotKey(key), HotValue(value)));
                ok = iter.next()?;
            }
            Ok(out)
        })
    }

    fn write_batch(&self, ops: &[(HotKey, Option<HotValue>)]) -> Result<(), HotStoreError> {
        let ops: Vec<(Vec<u8>, Option<Vec<u8>>)> = ops
            .iter()
            .map(|(key, value)| {
                (
                    key.0.clone(),
                    value.as_ref().map(|value| value.0.clone()),
                )
            })
            .collect();
        let durable = self.durable;
        self.on_worker(move |tree| async move {
            let mut tx = tree.begin()?;
            if durable {
                tx.set_durability(Durability::Immediate);
            }
            for (key, value) in ops {
                match value {
                    Some(value) => tx.set(key, value)?,
                    None => tx.delete(key)?,
                }
            }
            tx.commit().await?;
            Ok(())
        })
    }

    fn batch_is_atomic(&self) -> bool {
        true
    }

    fn flush(&self) -> Result<(), HotStoreError> {
        // `Eventual` commits are admitted but not fsynced. `flush` is the
        // documented barrier for `BatchedDurable` callers: sync the WAL so a
        // subsequent crash cannot lose an acknowledged batch.
        self.on_worker(|tree| async move { tree.flush_wal(true) })
    }

    fn compact_all(&self) -> Result<(), HotStoreError> {
        self.on_worker(|tree| async move {
            tree.compact_range(None, None, &surrealkv::CompactRangeOptions::default())
        })
    }
}

fn configured_hot_memtable_bytes() -> usize {
    const DEFAULT_MB: usize = 16;
    let mb = std::env::var("NAI_LATTICE_HOT_MEMTABLE_MB")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|&v| (4..=128).contains(&v))
        .unwrap_or(DEFAULT_MB);
    mb * 1024 * 1024
}

/// Compute the exclusive upper bound for `[prefix .. prefix+1)` scanning.
fn prefix_end(prefix: &[u8]) -> Vec<u8> {
    let mut end = prefix.to_vec();
    for i in (0..end.len()).rev() {
        if end[i] < 0xFF {
            end[i] += 1;
            end.truncate(i + 1);
            return end;
        }
    }
    vec![0xFF; prefix.len() + 1]
}