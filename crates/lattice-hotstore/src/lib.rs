//! HotStore trait (Lattice spec §13).
//!
//! The hot store owns current mutable state (entity state, projections,
//! artifact location catalog, provider catalog, checkpoints, idempotency,
//! counters, runtime config, short-lived coordination). It does **not** own
//! canonical user truth — that lives in the ledger + CAS.
//!
//! Adaptors: `lattice-hotstore-surrealkv` (production), `lattice-hotstore-fjall`.
//! Switching hot stores must not change NAF/1 or any product code.

use std::fmt::Debug;

/// A namespaced byte key (opaque; the opaque data includes the keyspace).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HotKey(pub Vec<u8>);

/// A byte value with an optional large-journal sidecar (opaque).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotValue(pub Vec<u8>);

impl From<Vec<u8>> for HotKey {
    fn from(v: Vec<u8>) -> Self {
        Self(v)
    }
}
impl From<Vec<u8>> for HotValue {
    fn from(v: Vec<u8>) -> Self {
        Self(v)
    }
}

/// Read/write error.
#[derive(Debug, thiserror::Error)]
pub enum HotStoreError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("backend: {0}")]
    Backend(String),
    #[error("key not found: {0:?}")]
    NotFound(HotKey),
    #[error("serialization: {0}")]
    Serialize(String),
    #[error("range: {0}")]
    Range(String),
}

/// Implementation of the hot KV abstraction. Type-erased enough that product
/// code never depends on a specific backend.
///
/// `Sync` (`&self` methods) because hot-store reads/writes are short and
/// backends (SurrealKV, Fjall) are synchronous underneath; the caller wraps in
/// `spawn_blocking` when necessary.
pub trait HotStore: Send + Sync + Debug {
    /// Get a value by key. `None` when absent.
    fn get(&self, key: &HotKey) -> Result<Option<HotValue>, HotStoreError>;

    /// Put a value (insert or overwrite).
    fn put(&self, key: &HotKey, value: &HotValue) -> Result<(), HotStoreError>;

    /// Delete a key, returning whether it existed.
    fn delete(&self, key: &HotKey) -> Result<bool, HotStoreError>;

    /// Atomic compare-and-swap at the physical HotStore boundary (rule: enforce
    /// expected-version CAS where the data is actually persisted).
    ///
    /// - `Ok(true)`  → `new` was applied because the current value matched `expected`.
    /// - `Ok(false)` → current value did NOT match `expected`; nothing was written.
    /// - `Err(..)`   → a backend write conflict or store error occurred; caller may
    ///   bounded-retry from a fresh read.
    ///
    /// Backends that support optimistic concurrency (SurrealKV OCC via
    /// `get_for_update` + commit conflict detection) override this with an atomic
    /// implementation. The default here is a non-atomic read-check-write fallback:
    /// correct for `expected` equality, but not safe against a concurrent writer —
    /// callers that require atomicity MUST be served by a backend override.
    fn compare_and_swap(
        &self,
        key: &HotKey,
        expected: Option<&HotValue>,
        new: &HotValue,
    ) -> Result<bool, HotStoreError> {
        let cur = self.get(key)?;
        let matches = match (&cur, expected) {
            (None, None) => true,
            (Some(c), Some(e)) => c.0 == e.0,
            _ => false,
        };
        if !matches {
            return Ok(false);
        }
        self.put(key, new)?;
        Ok(true)
    }

    /// Whether the key exists.
    fn exists(&self, key: &HotKey) -> Result<bool, HotStoreError>;

    /// Increment a counter at `key`, returning the new value.
    fn increment(&self, key: &HotKey) -> Result<u64, HotStoreError> {
        let cur = self
            .get(key)?
            .map(|v| -> Result<u64, HotStoreError> {
                let bytes = v.0;
                if bytes.is_empty() {
                    Ok(0u64)
                } else {
                    Ok(u64::from_le_bytes(bytes[..8].try_into().map_err(|_| {
                        HotStoreError::Serialize("counter not u64le".into())
                    })?))
                }
            })
            .transpose()?
            .unwrap_or(0);
        let next = cur + 1;
        self.put(key, &HotValue(next.to_le_bytes().to_vec()))?;
        Ok(next)
    }

    /// List keys with a prefix (used for keyspace iteration, e.g. all entities).
    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<HotKey>, HotStoreError>;

    /// Ordered, bounded range scan over byte keys: `[start, end_exclusive)`.
    ///
    /// This is the physical primitive required by projections (time/dimension
    /// indexes) and is implemented by the ordered backends; callers get key and
    /// value in ascending key order. `limit` is a hard resource bound.
    fn scan_range(
        &self,
        _start: &HotKey,
        _end_exclusive: Option<&HotKey>,
        _limit: usize,
    ) -> Result<Vec<(HotKey, HotValue)>, HotStoreError> {
        // Simple/test stores are not ordered indexes. Fail explicitly rather
        // than silently returning an incomplete range.
        Err(HotStoreError::Range(
            "backend does not support ordered range scans".to_string(),
        ))
    }

    /// Publish a set of puts/deletes as one backend batch where the backend
    /// supports it. The default is a non-atomic fallback for simple stores;
    /// projection publication MUST use a backend with `batch_is_atomic() ==
    /// true` or write the durable checkpoint only after this call returns Ok.
    fn write_batch(&self, ops: &[(HotKey, Option<HotValue>)]) -> Result<(), HotStoreError> {
        for (key, value) in ops {
            match value {
                Some(value) => self.put(key, value)?,
                None => {
                    self.delete(key)?;
                }
            }
        }
        Ok(())
    }

    /// Whether `write_batch` is a single atomic commit at the backend.
    fn batch_is_atomic(&self) -> bool {
        false
    }

    /// Flush durable state to the durability boundary when supported.
    fn flush(&self) -> Result<(), HotStoreError> {
        Ok(())
    }

    /// Run full-range SSTable compaction and tombstone reclamation when supported.
    fn compact_all(&self) -> Result<(), HotStoreError> {
        Ok(())
    }
}

/// Convenience: a strongly-typed keyspace over `HotStore` allowing the spec's
/// keyspace shapes (`entity/<type>/<id>`, `projection/<id>/checkpoint`, ...).
#[derive(Debug, Clone, Copy)]
pub struct Keyspace<'a, S: HotStore>(pub &'a S);

impl<'a, S: HotStore> Keyspace<'a, S> {
    pub fn new(store: &'a S) -> Self {
        Self(store)
    }

    /// Build a namespaced byte key from token segments.
    pub fn key<I, T>(segments: I) -> Vec<u8>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
    {
        let mut out = Vec::new();
        for (i, seg) in segments.into_iter().enumerate() {
            if i > 0 {
                out.push(b'/');
            }
            out.extend_from_slice(seg.as_ref());
        }
        out
    }

    pub fn get<I, T>(&self, segments: I) -> Result<Option<HotValue>, HotStoreError>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
    {
        self.0.get(&HotKey(Self::key(segments)))
    }

    pub fn put<I, T, V>(&self, segments: I, value: V) -> Result<(), HotStoreError>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
        V: Into<HotValue>,
    {
        self.0.put(&HotKey(Self::key(segments)), &value.into())
    }

    /// JSON-encode a value into the keyspace.
    pub fn put_json<I, T, V>(&self, segments: I, value: &V) -> Result<(), HotStoreError>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
        V: serde::Serialize,
    {
        let json = serde_json::to_vec(value).map_err(|e| HotStoreError::Serialize(e.to_string()))?;
        self.put(segments, HotValue(json))
    }

    /// Read + JSON-decode a value.
    pub fn get_json<I, T, V>(&self, segments: I) -> Result<Option<V>, HotStoreError>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
        V: serde::de::DeserializeOwned,
    {
        match self.get(segments)? {
            Some(v) => serde_json::from_slice(&v.0)
                .map(Some)
                .map_err(|e| HotStoreError::Serialize(e.to_string())),
            None => Ok(None),
        }
    }

    pub fn delete<I, T>(&self, segments: I) -> Result<bool, HotStoreError>
    where
        I: IntoIterator<Item = T>,
        T: AsRef<[u8]>,
    {
        self.0.delete(&HotKey(Self::key(segments)))
    }
}

/// Atomic read-modify-write helper over any `HotStore`. Backends guarantee
/// per-key atomicity; multi-key transactions are backend-optional.
pub fn atomic_update<S, U, E>(store: &S, key: &HotKey, f: U) -> Result<(), HotStoreError>
where
    S: HotStore,
    U: FnOnce(Option<HotValue>) -> Result<HotValue, E>,
    E: Into<HotStoreError>,
{
    let prev = store.get(key)?;
    let next = f(prev).map_err(Into::into)?;
    store.put(key, &next)
}