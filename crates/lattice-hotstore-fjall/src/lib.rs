//! Fjall-backed `HotStore` and transactional `SingleWriterTxDatabase` adapters (Lattice spec §13).
//!
//! Keeps `FjallHotStore` intact for existing NAI Lattice `HotStore` callers, and adds
//! `FjallTxStore` backed by `fjall::SingleWriterTxDatabase` for single-writer ACID
//! read-modify-write transactions, secondary-index atomicity, ordered prefix/range scans,
//! exclusive directory locking, and `PersistMode::SyncAll` durability.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fmt;
use std::ops::Bound;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::ThreadId;

use fjall::{
    Database, Keyspace, KeyspaceCreateOptions, PersistMode, Readable, SingleWriterTxDatabase,
    SingleWriterTxKeyspace, SingleWriterWriteTx, Snapshot,
};
use nai_lattice_hotstore::{HotKey, HotStore, HotStoreError, HotValue};

/// Fjall hot-store adapter. Uses a single logical keyspace for all keyspaces.
pub struct FjallHotStore {
    db: Database,
    defaults: Keyspace,
}

impl fmt::Debug for FjallHotStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FjallHotStore").finish()
    }
}

/// Options for opening a Fjall hot store.
#[derive(Debug, Clone)]
pub struct FjallOptions {
    pub path: PathBuf,
    pub keyspace_name: String,
}

impl FjallOptions {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            keyspace_name: "default".to_string(),
        }
    }
}

impl FjallHotStore {
    /// Open (or create) the Fjall database + default keyspace.
    pub fn open(opts: FjallOptions) -> Result<Self, HotStoreError> {
        std::fs::create_dir_all(&opts.path)
            .map_err(|e| HotStoreError::Io(e))?;
        let db = Database::builder(&opts.path)
            .open()
            .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
        let defaults = db
            .keyspace(&opts.keyspace_name, KeyspaceCreateOptions::default)
            .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
        Ok(Self { db, defaults })
    }
}

impl HotStore for FjallHotStore {
    fn get(&self, key: &HotKey) -> Result<Option<HotValue>, HotStoreError> {
        self.defaults
            .get(&key.0)
            .map(|v| v.map(|iv| HotValue(iv.to_vec())))
            .map_err(|e| HotStoreError::Backend(format!("{e}")))
    }

    fn put(&self, key: &HotKey, value: &HotValue) -> Result<(), HotStoreError> {
        self.defaults
            .insert(key.0.to_vec(), value.0.to_vec())
            .map_err(|e| HotStoreError::Backend(format!("{e}")))
    }

    fn delete(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        let exists = self.exists(key)?;
        self.defaults
            .remove(key.0.clone())
            .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
        Ok(exists)
    }

    fn exists(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        self.defaults
            .contains_key(&key.0)
            .map_err(|e| HotStoreError::Backend(format!("{e}")))
    }

    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<HotKey>, HotStoreError> {
        let mut keys = Vec::new();
        for guard in self.defaults.prefix(prefix) {
            let k = guard
                .key()
                .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
            keys.push(HotKey(k.to_vec()));
        }
        Ok(keys)
    }

    fn scan_range(
        &self,
        start: &HotKey,
        end_exclusive: Option<&HotKey>,
        limit: usize,
    ) -> Result<Vec<(HotKey, HotValue)>, HotStoreError> {
        let limit = limit.max(1);
        let mut out = Vec::new();
        let end = end_exclusive
            .map(|key| key.0.clone())
            .unwrap_or_else(|| vec![0xFF; start.0.len().max(1) + 1]);
        for guard in self.defaults.range(start.0.as_slice()..end.as_slice()) {
            if out.len() >= limit {
                break;
            }
            let key = guard
                .key()
                .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
            let value = self
                .defaults
                .get(&key)
                .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
            let Some(value) = value else { continue };
            out.push((HotKey(key.to_vec()), HotValue(value.to_vec())));
        }
        Ok(out)
    }

    fn write_batch(&self, ops: &[(HotKey, Option<HotValue>)]) -> Result<(), HotStoreError> {
        for (key, value) in ops {
            match value {
                Some(value) => self
                    .defaults
                    .insert(key.0.clone(), value.0.clone())
                    .map_err(|e| HotStoreError::Backend(format!("{e}")))?,
                None => {
                    self.defaults
                        .remove(key.0.clone())
                        .map_err(|e| HotStoreError::Backend(format!("{e}")))?;
                }
            }
        }
        self.db
            .persist(PersistMode::SyncAll)
            .map_err(|e| HotStoreError::Backend(format!("{e}")))
    }

    fn flush(&self) -> Result<(), HotStoreError> {
        self.db
            .persist(PersistMode::SyncAll)
            .map_err(|e| HotStoreError::Backend(format!("{e}")))
    }
}

fn map_fjall_err(err: fjall::Error) -> HotStoreError {
    match err {
        fjall::Error::Locked => {
            HotStoreError::Backend("locked: database directory is held by another handle".into())
        }
        fjall::Error::Io(io_err) => HotStoreError::Io(io_err),
        other => HotStoreError::Backend(format!("{other}")),
    }
}

/// Options for opening a transactional [`FjallTxStore`] backed by `fjall::SingleWriterTxDatabase`.
#[derive(Debug, Clone)]
pub struct FjallTxOptions {
    pub path: PathBuf,
    pub keyspace_name: String,
    pub cache_size_bytes: Option<u64>,
    pub worker_threads: Option<usize>,
    pub manual_journal_persist: bool,
}

impl FjallTxOptions {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            keyspace_name: "default".to_string(),
            cache_size_bytes: None,
            worker_threads: None,
            manual_journal_persist: false,
        }
    }

    #[must_use]
    pub fn with_keyspace(mut self, name: impl Into<String>) -> Self {
        self.keyspace_name = name.into();
        self
    }

    #[must_use]
    pub fn with_cache_size_bytes(mut self, bytes: u64) -> Self {
        self.cache_size_bytes = Some(bytes);
        self
    }

    #[must_use]
    pub fn with_worker_threads(mut self, threads: usize) -> Self {
        self.worker_threads = Some(threads.max(1));
        self
    }

    #[must_use]
    pub fn with_manual_journal_persist(mut self, manual: bool) -> Self {
        self.manual_journal_persist = manual;
        self
    }
}

struct TxGate {
    owner: Mutex<Option<ThreadId>>,
    cv: Condvar,
}

impl TxGate {
    fn new() -> Self {
        Self {
            owner: Mutex::new(None),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self) -> Result<(), HotStoreError> {
        let me = std::thread::current().id();
        let mut guard = self
            .owner
            .lock()
            .map_err(|_| HotStoreError::Backend("tx gate poisoned".into()))?;
        if guard.as_ref() == Some(&me) {
            return Err(HotStoreError::Backend(
                "tx_busy: re-entrant write transaction on the same thread".into(),
            ));
        }
        while guard.is_some() {
            guard = self
                .cv
                .wait(guard)
                .map_err(|_| HotStoreError::Backend("tx gate poisoned".into()))?;
        }
        *guard = Some(me);
        Ok(())
    }

    fn release(&self) {
        if let Ok(mut guard) = self.owner.lock() {
            *guard = None;
            self.cv.notify_all();
        }
    }
}

struct TxGateGuard<'a>(&'a TxGate);

impl Drop for TxGateGuard<'_> {
    fn drop(&mut self) {
        self.0.release();
    }
}

struct FjallTxStoreInner {
    db: SingleWriterTxDatabase,
    defaults: SingleWriterTxKeyspace,
    tx_gate: TxGate,
}

/// Transactional single-writer Fjall store backed by `fjall::SingleWriterTxDatabase`.
///
/// Guarantees:
/// - Exclusive directory lock (`db.lock`) against second-handle/second-process opens on the same path.
/// - Serialized single-writer RMW transactions (`write_tx` / `begin_tx`) with snapshot isolation,
///   read-your-own-writes, ordered prefix/range scans, and `PersistMode::SyncAll` durability.
/// - Multiple independent profile directories can be opened concurrently in the same process.
#[derive(Clone)]
pub struct FjallTxStore {
    inner: Arc<FjallTxStoreInner>,
}

impl fmt::Debug for FjallTxStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FjallTxStore")
            .field("keyspace_count", &self.inner.db.keyspace_count())
            .finish()
    }
}

impl FjallTxStore {
    /// Open or recover a `SingleWriterTxDatabase` at `opts.path`.
    pub fn open(opts: FjallTxOptions) -> Result<Self, HotStoreError> {
        std::fs::create_dir_all(&opts.path).map_err(HotStoreError::Io)?;
        let mut builder = SingleWriterTxDatabase::builder(&opts.path)
            .manual_journal_persist(opts.manual_journal_persist);
        if let Some(cache_bytes) = opts.cache_size_bytes {
            builder = builder.cache_size(cache_bytes);
        }
        if let Some(threads) = opts.worker_threads {
            builder = builder.worker_threads(threads);
        }
        let db = builder.open().map_err(map_fjall_err)?;
        let defaults = db
            .keyspace(&opts.keyspace_name, KeyspaceCreateOptions::default)
            .map_err(map_fjall_err)?;
        Ok(Self {
            inner: Arc::new(FjallTxStoreInner {
                db,
                defaults,
                tx_gate: TxGate::new(),
            }),
        })
    }

    /// Open or create an additional named keyspace inside the same `SingleWriterTxDatabase`.
    pub fn keyspace(&self, name: &str) -> Result<SingleWriterTxKeyspace, HotStoreError> {
        self.inner
            .db
            .keyspace(name, KeyspaceCreateOptions::default)
            .map_err(map_fjall_err)
    }

    /// Access the default transactional keyspace handle.
    #[must_use]
    pub fn default_keyspace(&self) -> &SingleWriterTxKeyspace {
        &self.inner.defaults
    }

    /// Snapshot point read in the default keyspace.
    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let val = snap
            .get(&self.inner.defaults, key)
            .map_err(map_fjall_err)?;
        Ok(val.map(|v| v.to_vec()))
    }

    /// Snapshot key existence check in the default keyspace.
    pub fn contains_key(&self, key: &[u8]) -> Result<bool, HotStoreError> {
        let snap = self.inner.db.read_tx();
        snap.contains_key(&self.inner.defaults, key)
            .map_err(map_fjall_err)
    }

    /// Ordered prefix scan over a consistent read snapshot.
    /// `limit == Some(n)` caps returned entries to `n`; `None` returns all matching keys.
    pub fn scan_prefix(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let mut out = Vec::new();
        for guard in snap.prefix(&self.inner.defaults, prefix) {
            if let Some(max) = limit {
                if out.len() >= max {
                    break;
                }
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Ordered prefix scan in descending key order over a consistent read snapshot.
    pub fn scan_prefix_rev(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let mut out = Vec::new();
        for guard in snap.prefix(&self.inner.defaults, prefix).rev() {
            if let Some(max) = limit {
                if out.len() >= max {
                    break;
                }
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Ordered, bounded range scan `[start, end_exclusive)` over a consistent read snapshot.
    pub fn scan_range(
        &self,
        start: &[u8],
        end_exclusive: Option<&[u8]>,
        limit: usize,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let bounds: (Bound<&[u8]>, Bound<&[u8]>) = (
            Bound::Included(start),
            match end_exclusive {
                Some(end) => Bound::Excluded(end),
                None => Bound::Unbounded,
            },
        );
        let mut out = Vec::new();
        for guard in snap.range::<&[u8], _>(&self.inner.defaults, bounds) {
            if out.len() >= limit {
                break;
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Ordered, bounded descending range scan `[start, end_exclusive)` over a consistent read snapshot.
    pub fn scan_range_rev(
        &self,
        start: &[u8],
        end_exclusive: Option<&[u8]>,
        limit: usize,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let bounds: (Bound<&[u8]>, Bound<&[u8]>) = (
            Bound::Included(start),
            match end_exclusive {
                Some(end) => Bound::Excluded(end),
                None => Bound::Unbounded,
            },
        );
        let mut out = Vec::new();
        for guard in snap.range::<&[u8], _>(&self.inner.defaults, bounds).rev() {
            if out.len() >= limit {
                break;
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Batch snapshot point reads in the default keyspace under a single MVCC snapshot.
    pub fn get_many(&self, keys: &[Vec<u8>]) -> Result<Vec<Option<Vec<u8>>>, HotStoreError> {
        let snap = self.inner.db.read_tx();
        let mut out = Vec::with_capacity(keys.len());
        for key in keys {
            let val = snap
                .get(&self.inner.defaults, key)
                .map_err(map_fjall_err)?;
            out.push(val.map(|v| v.to_vec()));
        }
        Ok(out)
    }

    /// Flush active journal to disk with `PersistMode::SyncAll`.
    pub fn persist_sync(&self) -> Result<(), HotStoreError> {
        self.inner
            .db
            .persist(PersistMode::SyncAll)
            .map_err(map_fjall_err)
    }

    /// Return Fjall's reported database disk usage in bytes.
    pub fn disk_space(&self) -> Result<u64, HotStoreError> {
        self.inner.db.disk_space().map_err(map_fjall_err)
    }

    /// Rotate active memtable to disk and perform synchronous major compaction on the default
    /// keyspace to reclaim overwritten versions and tombstones.
    pub fn compact_all(&self) -> Result<(), HotStoreError> {
        let ks = self.inner.defaults.inner();
        ks.rotate_memtable_and_wait().map_err(map_fjall_err)?;
        ks.major_compact().map_err(map_fjall_err)
    }

    /// Execute an atomic single-writer read-modify-write transaction using `SingleWriterTxDatabase::write_tx()`.
    ///
    /// When `durable_sync` is true, configures `PersistMode::SyncAll` on the transaction commit
    /// and ensures journal durability before returning.
    pub fn write_tx<F, R>(&self, durable_sync: bool, f: F) -> Result<R, HotStoreError>
    where
        F: FnOnce(&mut FjallWriteTx<'_, '_>) -> Result<R, HotStoreError>,
    {
        self.inner.tx_gate.acquire()?;
        let _gate_guard = TxGateGuard(&self.inner.tx_gate);

        let mut tx = self.inner.db.write_tx();
        tx = tx.durability(Some(if durable_sync {
            PersistMode::SyncAll
        } else {
            PersistMode::Buffer
        }));

        let result = {
            let mut wrapper = FjallWriteTx {
                tx: &mut tx,
                defaults: &self.inner.defaults,
                wrote: false,
            };
            let res = f(&mut wrapper)?;
            (res, wrapper.wrote)
        };

        tx.commit().map_err(map_fjall_err)?;
        if durable_sync && result.1 {
            // `PersistMode::SyncAll` on the transaction already synced the batch;
            // explicit persist ensures even manual-persist configs flush cleanly.
            self.inner
                .db
                .persist(PersistMode::SyncAll)
                .map_err(map_fjall_err)?;
        }
        Ok(result.0)
    }

    /// Begin a handle-based single-writer transaction (for C ABI / FFI callers).
    ///
    /// Acquires the single-writer transaction gate, captures a consistent `Snapshot`
    /// (`db.read_tx()`), and commits atomically via `db.write_tx()` on `commit()`.
    pub fn begin_tx(&self) -> Result<FjallTxHandle, HotStoreError> {
        self.inner.tx_gate.acquire()?;
        let snapshot = self.inner.db.read_tx();
        Ok(FjallTxHandle {
            inner: Arc::clone(&self.inner),
            snapshot,
            staged: BTreeMap::new(),
            active: true,
        })
    }
}

/// Active closure-scoped write transaction over `SingleWriterTxDatabase`.
pub struct FjallWriteTx<'a, 'tx> {
    tx: &'a mut SingleWriterWriteTx<'tx>,
    defaults: &'a SingleWriterTxKeyspace,
    wrote: bool,
}

impl<'a, 'tx> FjallWriteTx<'a, 'tx> {
    /// Read a key from the default keyspace (with read-your-own-writes isolation).
    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>, HotStoreError> {
        let val = self.tx.get(self.defaults, key).map_err(map_fjall_err)?;
        Ok(val.map(|v| v.to_vec()))
    }

    /// Check key existence in the default keyspace (with RYOW).
    pub fn contains_key(&self, key: &[u8]) -> Result<bool, HotStoreError> {
        self.tx
            .contains_key(self.defaults, key)
            .map_err(map_fjall_err)
    }

    /// Ordered prefix scan in the default keyspace (with RYOW).
    pub fn scan_prefix(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let mut out = Vec::new();
        for guard in self.tx.prefix(self.defaults, prefix) {
            if let Some(max) = limit {
                if out.len() >= max {
                    break;
                }
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Ordered range scan `[start, end_exclusive)` in the default keyspace (with RYOW).
    pub fn scan_range(
        &self,
        start: &[u8],
        end_exclusive: Option<&[u8]>,
        limit: usize,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let bounds: (Bound<&[u8]>, Bound<&[u8]>) = (
            Bound::Included(start),
            match end_exclusive {
                Some(end) => Bound::Excluded(end),
                None => Bound::Unbounded,
            },
        );
        let mut out = Vec::new();
        for guard in self.tx.range::<&[u8], _>(self.defaults, bounds) {
            if out.len() >= limit {
                break;
            }
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            out.push((k.to_vec(), v.to_vec()));
        }
        Ok(out)
    }

    /// Insert or overwrite a key in the default keyspace.
    pub fn insert(&mut self, key: &[u8], value: &[u8]) {
        self.wrote = true;
        self.tx.insert(self.defaults, key.to_vec(), value.to_vec());
    }

    /// Remove a key from the default keyspace.
    pub fn remove(&mut self, key: &[u8]) {
        self.wrote = true;
        self.tx.remove(self.defaults, key.to_vec());
    }

    /// Read from a specific named keyspace inside the same transaction.
    pub fn get_in(
        &self,
        ks: &SingleWriterTxKeyspace,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, HotStoreError> {
        let val = self.tx.get(ks, key).map_err(map_fjall_err)?;
        Ok(val.map(|v| v.to_vec()))
    }

    /// Insert into a specific named keyspace inside the same transaction.
    pub fn insert_in(&mut self, ks: &SingleWriterTxKeyspace, key: &[u8], value: &[u8]) {
        self.wrote = true;
        self.tx.insert(ks, key.to_vec(), value.to_vec());
    }

    /// Remove from a specific named keyspace inside the same transaction.
    pub fn remove_in(&mut self, ks: &SingleWriterTxKeyspace, key: &[u8]) {
        self.wrote = true;
        self.tx.remove(ks, key.to_vec());
    }
}

/// Handle-based single-writer transaction (used by FFI / cross-call boundaries).
pub struct FjallTxHandle {
    inner: Arc<FjallTxStoreInner>,
    snapshot: Snapshot,
    staged: BTreeMap<Vec<u8>, Option<Vec<u8>>>,
    active: bool,
}

impl Drop for FjallTxHandle {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.inner.tx_gate.release();
        }
    }
}

impl FjallTxHandle {
    /// Read a key with read-your-own-writes semantics against the tx snapshot.
    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>, HotStoreError> {
        if let Some(entry) = self.staged.get(key) {
            return Ok(entry.clone());
        }
        let val = self
            .snapshot
            .get(&self.inner.defaults, key)
            .map_err(map_fjall_err)?;
        Ok(val.map(|v| v.to_vec()))
    }

    /// Stage an insert/overwrite.
    pub fn put(&mut self, key: &[u8], value: &[u8]) {
        self.staged.insert(key.to_vec(), Some(value.to_vec()));
    }

    /// Stage a delete.
    pub fn delete(&mut self, key: &[u8]) {
        self.staged.insert(key.to_vec(), None);
    }

    /// Ordered prefix scan merging snapshot + staged RYOW writes/deletes.
    pub fn scan_prefix(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>, HotStoreError> {
        let mut snap_iter = self.snapshot.prefix(&self.inner.defaults, prefix);
        let mut staged_iter = self
            .staged
            .range(prefix.to_vec()..)
            .take_while(|(k, _)| k.starts_with(prefix));

        let mut next_snap = next_kv(&mut snap_iter)?;
        let mut next_staged = staged_iter.next();
        let mut out = Vec::new();

        while limit.map_or(true, |max| out.len() < max) {
            match (&next_snap, next_staged) {
                (None, None) => break,
                (Some((sk, sv)), None) => {
                    out.push((sk.clone(), sv.clone()));
                    next_snap = next_kv(&mut snap_iter)?;
                }
                (None, Some((tk, tv))) => {
                    if let Some(v) = tv {
                        out.push((tk.clone(), v.clone()));
                    }
                    next_staged = staged_iter.next();
                }
                (Some((sk, sv)), Some((tk, tv))) => match sk.as_slice().cmp(tk.as_slice()) {
                    std::cmp::Ordering::Less => {
                        out.push((sk.clone(), sv.clone()));
                        next_snap = next_kv(&mut snap_iter)?;
                    }
                    std::cmp::Ordering::Equal => {
                        if let Some(v) = tv {
                            out.push((tk.clone(), v.clone()));
                        }
                        next_snap = next_kv(&mut snap_iter)?;
                        next_staged = staged_iter.next();
                    }
                    std::cmp::Ordering::Greater => {
                        if let Some(v) = tv {
                            out.push((tk.clone(), v.clone()));
                        }
                        next_staged = staged_iter.next();
                    }
                },
            }
        }
        Ok(out)
    }

    /// Commit staged mutations atomically through `SingleWriterTxDatabase::write_tx()`.
    pub fn commit(mut self, durable_sync: bool) -> Result<(), HotStoreError> {
        let staged = std::mem::take(&mut self.staged);
        if staged.is_empty() {
            return Ok(());
        }

        let mut tx = self.inner.db.write_tx();
        tx = tx.durability(Some(if durable_sync {
            PersistMode::SyncAll
        } else {
            PersistMode::Buffer
        }));
        for (k, v) in staged {
            match v {
                Some(val) => tx.insert(&self.inner.defaults, k, val),
                None => tx.remove(&self.inner.defaults, k),
            }
        }
        tx.commit().map_err(map_fjall_err)?;
        if durable_sync {
            self.inner
                .db
                .persist(PersistMode::SyncAll)
                .map_err(map_fjall_err)?;
        }
        Ok(())
    }

    /// Roll back and discard staged writes.
    pub fn rollback(self) {
        drop(self);
    }
}

fn next_kv(iter: &mut fjall::Iter) -> Result<Option<(Vec<u8>, Vec<u8>)>, HotStoreError> {
    match iter.next() {
        None => Ok(None),
        Some(guard) => {
            let (k, v) = guard.into_inner().map_err(map_fjall_err)?;
            Ok(Some((k.to_vec(), v.to_vec())))
        }
    }
}

impl HotStore for FjallTxStore {
    fn get(&self, key: &HotKey) -> Result<Option<HotValue>, HotStoreError> {
        self.get(&key.0).map(|opt| opt.map(HotValue))
    }

    fn put(&self, key: &HotKey, value: &HotValue) -> Result<(), HotStoreError> {
        self.write_tx(false, |tx| {
            tx.insert(&key.0, &value.0);
            Ok(())
        })
    }

    fn delete(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        self.write_tx(false, |tx| {
            let existed = tx.contains_key(&key.0)?;
            tx.remove(&key.0);
            Ok(existed)
        })
    }

    fn compare_and_swap(
        &self,
        key: &HotKey,
        expected: Option<&HotValue>,
        new: &HotValue,
    ) -> Result<bool, HotStoreError> {
        self.write_tx(true, |tx| {
            let cur = tx.get(&key.0)?;
            let matches = match (cur.as_deref(), expected) {
                (None, None) => true,
                (Some(c), Some(e)) => c == e.0.as_slice(),
                _ => false,
            };
            if !matches {
                return Ok(false);
            }
            tx.insert(&key.0, &new.0);
            Ok(true)
        })
    }

    fn exists(&self, key: &HotKey) -> Result<bool, HotStoreError> {
        self.contains_key(&key.0)
    }

    fn increment(&self, key: &HotKey) -> Result<u64, HotStoreError> {
        self.write_tx(false, |tx| {
            let cur = tx
                .get(&key.0)?
                .map(|bytes| -> Result<u64, HotStoreError> {
                    if bytes.is_empty() {
                        Ok(0u64)
                    } else if bytes.len() < 8 {
                        Err(HotStoreError::Serialize("counter not u64le".into()))
                    } else {
                        Ok(u64::from_le_bytes(bytes[..8].try_into().map_err(|_| {
                            HotStoreError::Serialize("counter not u64le".into())
                        })?))
                    }
                })
                .transpose()?
                .unwrap_or(0);
            let next = cur + 1;
            tx.insert(&key.0, &next.to_le_bytes());
            Ok(next)
        })
    }

    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<HotKey>, HotStoreError> {
        self.scan_prefix(prefix, None)
            .map(|pairs| pairs.into_iter().map(|(k, _)| HotKey(k)).collect())
    }

    fn scan_range(
        &self,
        start: &HotKey,
        end_exclusive: Option<&HotKey>,
        limit: usize,
    ) -> Result<Vec<(HotKey, HotValue)>, HotStoreError> {
        self.scan_range(&start.0, end_exclusive.map(|k| k.0.as_slice()), limit.max(1))
            .map(|pairs| {
                pairs
                    .into_iter()
                    .map(|(k, v)| (HotKey(k), HotValue(v)))
                    .collect()
            })
    }

    fn write_batch(&self, ops: &[(HotKey, Option<HotValue>)]) -> Result<(), HotStoreError> {
        self.write_tx(true, |tx| {
            for (key, value) in ops {
                match value {
                    Some(v) => tx.insert(&key.0, &v.0),
                    None => tx.remove(&key.0),
                }
            }
            Ok(())
        })
    }

    fn batch_is_atomic(&self) -> bool {
        true
    }

    fn flush(&self) -> Result<(), HotStoreError> {
        self.persist_sync()
    }

    fn compact_all(&self) -> Result<(), HotStoreError> {
        self.compact_all()
    }
}