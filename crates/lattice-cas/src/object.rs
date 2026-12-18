//! Owned CAS byte store (Lattice spec §10) with optional hardware-bound
//! `"NLSE\x01"` at-rest authenticated encryption.
//!
//! Path layout: `<root>/cas/objects/<first2>/<rest>`. Whole-object BLAKE3 of the
//! logical plaintext is ALWAYS the canonical identity; on-disk bytes are either
//! raw unencrypted blobs (legacy/default when unsealed) or `"NLSE\x01"` AEAD
//! envelopes whenever `<cas_root>/cas.seal` (or `<parent>/device.seal`) is
//! provisioned or `LATTICE_SEALED_AT_REST=1`.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use nai_lattice_core::{ArtifactManifest, Blake3Hash, ChunkDescriptor, ChunkManifest};
use nai_lattice_guard::{
    is_nlse_blob, CasSealer, GuardError, HardwareBinding, CAS_SEAL_FILENAME,
};

use crate::{CasError, OpenedArtifact, RangeRead};

enum SealerState {
    /// No `.seal` key provisioned and `LATTICE_SEALED_AT_REST` not set.
    Disabled,
    /// Active hardware-unsealed DEK: newly written objects are `"NLSE\x01"`
    /// sealed, while legacy unencrypted blobs remain transparently readable.
    Unlocked(CasSealer),
    /// A `.seal` file is present on disk (e.g. copied from another PC) and
    /// failed TPM/DPAPI hardware unsealing on this machine. Fails closed!
    Locked(String),
}

/// Owned object store rooted at `<cas_root>`.
pub struct ObjectStore {
    cas_root: PathBuf,
    /// After `put`, a manifest writer is expected to record the artifact.
    manifest: crate::manifest::ManifestStore,
    sealer: SealerState,
}

impl ObjectStore {
    pub fn new(cas_root: PathBuf) -> std::io::Result<Self> {
        create_shard_dirs(&cas_root)?;
        let manifest = crate::manifest::ManifestStore::new(cas_root.join("manifests"));
        let sealer = resolve_initial_sealer(&cas_root)?;
        Ok(Self {
            cas_root,
            manifest,
            sealer,
        })
    }

    /// Open a CAS store and guarantee hardware-bound `"NLSE\x01"` at-rest
    /// sealing is provisioned (`<cas_root>/cas.seal`) and unlocked on this PC.
    pub fn open_sealed(
        cas_root: PathBuf,
        binding: Option<&HardwareBinding>,
    ) -> Result<Self, CasError> {
        create_shard_dirs(&cas_root)?;
        let manifest = crate::manifest::ManifestStore::new(cas_root.join("manifests"));
        let sealer = CasSealer::open_or_provision(&cas_root, binding)?;
        Ok(Self {
            cas_root,
            manifest,
            sealer: SealerState::Unlocked(sealer),
        })
    }

    /// Construct an [`ObjectStore`] with an explicit [`CasSealer`].
    pub fn with_sealer(cas_root: PathBuf, sealer: CasSealer) -> std::io::Result<Self> {
        create_shard_dirs(&cas_root)?;
        let manifest = crate::manifest::ManifestStore::new(cas_root.join("manifests"));
        Ok(Self {
            cas_root,
            manifest,
            sealer: SealerState::Unlocked(sealer),
        })
    }

    /// Construct an [`ObjectStore`] bound to a specific [`HardwareBinding`] against
    /// an existing `<cas_root>/cas.seal` (used in cross-machine adversarial tests).
    pub fn open_with_binding(
        cas_root: PathBuf,
        binding: &HardwareBinding,
    ) -> Result<Self, CasError> {
        create_shard_dirs(&cas_root)?;
        let manifest = crate::manifest::ManifestStore::new(cas_root.join("manifests"));
        let sealer = match CasSealer::open_existing(&cas_root, Some(binding)) {
            Ok(Some(s)) => SealerState::Unlocked(s),
            Ok(None) => SealerState::Disabled,
            Err(err) => SealerState::Locked(err.to_string()),
        };
        Ok(Self {
            cas_root,
            manifest,
            sealer,
        })
    }

    /// True when newly written objects are encrypted with `"NLSE\x01"`.
    pub fn is_sealing_enabled(&self) -> bool {
        matches!(self.sealer, SealerState::Unlocked(_))
    }

    /// Diagnostic reason when a `.seal` file exists on disk but failed hardware unsealing.
    pub fn sealer_lock_reason(&self) -> Option<&str> {
        match &self.sealer {
            SealerState::Locked(reason) => Some(reason.as_str()),
            _ => None,
        }
    }

    /// The on-disk path for a whole-object hash (sharded).
    pub fn object_path_for(&self, hash: &str) -> PathBuf {
        let (a, b) = split_hash(hash);
        self.cas_root.join("objects").join(a).join(b)
    }

    /// Store bytes, confirm the BLAKE3 whole-object hash, optionally seal with
    /// `"NLSE\x01"`, write atomically to the sharded path, and persist a manifest.
    pub fn put(
        &self,
        bytes: &[u8],
        media_type: &str,
        logical_type: &str,
        provenance: &str,
    ) -> Result<Blake3Hash, CasError> {
        let (hash, _dedup) = self.put_with_status(bytes, media_type, logical_type, provenance)?;
        Ok(hash)
    }

    /// Store bytes and return `(Blake3Hash, deduplicated)`. When the verified
    /// object and manifest already exist on disk, skips redundant temp-file
    /// creation and `sync_all()` I/O completely.
    pub fn put_with_status(
        &self,
        bytes: &[u8],
        media_type: &str,
        logical_type: &str,
        provenance: &str,
    ) -> Result<(Blake3Hash, bool), CasError> {
        if matches!(self.sealer, SealerState::Locked(_)) {
            return Err(CasError::Sealed(GuardError::AuthenticationFailed));
        }
        let digest = blake3::hash(bytes);
        let hash = digest.to_hex().to_string();
        let (a, b) = split_hash(&hash);
        let dir = self.cas_root.join("objects").join(a);
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(b);

        if path.exists() {
            let existing = self.read(&hash)?;
            if existing != bytes {
                return Err(CasError::HashMismatch {
                    expected: hash,
                    got: blake3::hash(&existing).to_hex().to_string(),
                });
            }
            if self.manifest.read(&hash).is_err() {
                let manifest = self.manifest.create(
                    &hash,
                    bytes.len() as u64,
                    media_type,
                    logical_type,
                    provenance,
                    None,
                    vec![],
                    vec![],
                )?;
                self.manifest.write(&hash, &manifest)?;
            }
            return Ok((Blake3Hash(hash), true));
        }

        let payload_to_write: Vec<u8>;
        let write_slice: &[u8] = match &self.sealer {
            SealerState::Disabled => bytes,
            SealerState::Unlocked(sealer) => {
                payload_to_write = sealer.seal_object(&hash, bytes)?;
                &payload_to_write
            }
            SealerState::Locked(_) => {
                return Err(CasError::Sealed(GuardError::AuthenticationFailed));
            }
        };

        // Write to a temp file then atomic rename -> crash-safe.
        let tmp = dir.join(format!(
            ".tmp-{}-{}",
            std::process::id(),
            uuid::Uuid::now_v7().simple()
        ));
        {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(write_slice)?;
            f.sync_all()?;
        }
        let deduplicated = if path.exists() {
            // Race: another writer landed first; verify logical plaintext identity before reuse.
            let existing = self.read(&hash)?;
            if existing != bytes {
                let _ = std::fs::remove_file(&tmp);
                return Err(CasError::HashMismatch {
                    expected: hash,
                    got: blake3::hash(&existing).to_hex().to_string(),
                });
            }
            let _ = std::fs::remove_file(&tmp);
            true
        } else {
            std::fs::rename(&tmp, &path)?;
            false
        };

        let manifest = self.manifest.create(
            &hash,
            bytes.len() as u64,
            media_type,
            logical_type,
            provenance,
            None,
            vec![],
            vec![],
        )?;
        self.manifest.write(&hash, &manifest)?;
        Ok((Blake3Hash(hash), deduplicated))
    }

    /// Read and authenticate the full logical plaintext bytes of `hash`.
    ///
    /// - Transparently decrypts `"NLSE\x01"` envelopes using the machine's
    ///   TPM+DPAPI-unsealed DEK, failing closed with `0` plaintext bytes leaked
    ///   when copied to another machine or tampered with.
    /// - Seamlessly reads existing unencrypted CAS blobs and confirms their BLAKE3.
    pub fn read(&self, hash: &str) -> Result<Vec<u8>, CasError> {
        let path = self.object_path_for(hash);
        if !path.exists() {
            return Err(CasError::NotFound(hash.to_string()));
        }
        let raw = std::fs::read(&path)?;
        if is_nlse_blob(&raw, Some(hash)) {
            let plain = match &self.sealer {
                SealerState::Unlocked(sealer) => sealer.open_object(hash, &raw)?,
                SealerState::Locked(_) => {
                    return Err(CasError::Sealed(GuardError::AuthenticationFailed));
                }
                SealerState::Disabled => {
                    // Check if cas.seal was provisioned after ObjectStore::new.
                    match CasSealer::open_existing(&self.cas_root, None)? {
                        Some(sealer) => sealer.open_object(hash, &raw)?,
                        None => return Err(CasError::Sealed(GuardError::AuthenticationFailed)),
                    }
                }
            };
            let got = blake3::hash(&plain).to_hex().to_string();
            if got != hash {
                return Err(CasError::HashMismatch {
                    expected: hash.to_string(),
                    got,
                });
            }
            Ok(plain)
        } else {
            let got = blake3::hash(&raw).to_hex().to_string();
            if got != hash {
                return Err(CasError::HashMismatch {
                    expected: hash.to_string(),
                    got,
                });
            }
            Ok(raw)
        }
    }

    /// Confirm an existing object's whole-object hash matches `expected`.
    pub fn verify(&self, expected: &str) -> Result<bool, CasError> {
        let path = self.object_path_for(expected);
        if !path.exists() {
            return Ok(false);
        }
        let mut f = std::fs::File::open(&path)?;
        let mut prefix = [0u8; 64];
        let prefix_n = f.read(&mut prefix)?;
        if prefix_n >= 16 && &prefix[0..5] == &nai_lattice_guard::NLSE_MAGIC {
            drop(f);
            let raw = std::fs::read(&path)?;
            if is_nlse_blob(&raw, Some(expected)) {
                let plain = self.read(expected)?;
                let got = blake3::hash(&plain).to_hex().to_string();
                return Ok(got == expected);
            }
            return Ok(blake3::hash(&raw).to_hex().as_str() == expected);
        }

        let mut hasher = blake3::Hasher::new();
        hasher.update(&prefix[..prefix_n]);
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let got = hasher.finalize().to_hex().to_string();
        Ok(got == expected)
    }

    /// Open an artifact by hash: returns manifest + owned path + logical byte size.
    ///
    /// When the object is sealed (`"NLSE\x01"`), authenticates the envelope first
    /// so an unauthorized machine cannot even open metadata as ready.
    pub fn open(&self, hash: &str) -> Result<OpenedArtifact, CasError> {
        let path = self.object_path_for(hash);
        if !path.exists() {
            return Err(CasError::NotFound(hash.to_string()));
        }
        let manifest = self
            .manifest
            .read(hash)?
            .ok_or_else(|| CasError::NotFound(format!("manifest for {hash}")))?;

        let meta_len = std::fs::metadata(&path)?.len();
        let mut f = std::fs::File::open(&path)?;
        let mut prefix = [0u8; 16];
        let n = f.read(&mut prefix)?;
        drop(f);

        let size = if nai_lattice_guard::nlse_logical_len(&prefix[..n], meta_len).is_some() {
            let plain = self.read(hash)?;
            plain.len() as u64
        } else {
            meta_len
        };

        Ok(OpenedArtifact {
            manifest,
            owned_path: path,
            size,
        })
    }

    /// Read a logical byte range of an owned object (transparently decrypting
    /// `"NLSE\x01"` objects while streaming raw ranges for unencrypted objects).
    pub fn open_range(&self, hash: &str, start: u64, end: u64) -> Result<RangeRead, CasError> {
        let path = self.object_path_for(hash);
        if !path.exists() {
            return Err(CasError::NotFound(hash.to_string()));
        }
        let meta_len = std::fs::metadata(&path)?.len();
        let mut f = std::fs::File::open(&path)?;
        let mut prefix = [0u8; 16];
        let n = f.read(&mut prefix)?;

        if nai_lattice_guard::nlse_logical_len(&prefix[..n], meta_len).is_some() {
            drop(f);
            let plain = self.read(hash)?;
            let size = plain.len() as u64;
            if start > size || end > size || start >= end {
                return Err(CasError::RangeOutOfBounds { start, end, size });
            }
            let data = plain[start as usize..end as usize].to_vec();
            return Ok(RangeRead { data, start, end });
        }

        let size = meta_len;
        if start > size || end > size || start >= end {
            return Err(CasError::RangeOutOfBounds { start, end, size });
        }
        use std::io::{Seek, SeekFrom};
        f.seek(SeekFrom::Start(start))?;
        let len = (end - start) as usize;
        let mut data = vec![0u8; len];
        f.read_exact(&mut data)?;
        Ok(RangeRead { data, start, end })
    }

    /// Seal an immutable ledger/analytical segment buffer with `"NLSE\x01"` when
    /// sealing is active, or return `raw_segment` unchanged when unsealed.
    pub fn seal_segment(&self, segment_id: &str, raw_segment: &[u8]) -> Result<Vec<u8>, CasError> {
        match &self.sealer {
            SealerState::Disabled => Ok(raw_segment.to_vec()),
            SealerState::Unlocked(sealer) => Ok(sealer.seal_object(segment_id, raw_segment)?),
            SealerState::Locked(_) => Err(CasError::Sealed(GuardError::AuthenticationFailed)),
        }
    }

    /// Open a segment buffer, transparently decrypting `"NLSE\x01"` envelopes and
    /// passing unencrypted segments through unchanged.
    pub fn open_segment(&self, segment_id: &str, bytes: &[u8]) -> Result<Vec<u8>, CasError> {
        if is_nlse_blob(bytes, None) {
            match &self.sealer {
                SealerState::Unlocked(sealer) => Ok(sealer.open_object(segment_id, bytes)?),
                SealerState::Locked(_) | SealerState::Disabled => {
                    Err(CasError::Sealed(GuardError::AuthenticationFailed))
                }
            }
        } else {
            Ok(bytes.to_vec())
        }
    }

    pub fn root(&self) -> &Path {
        &self.cas_root
    }

    pub fn manifest_store(&self) -> &crate::manifest::ManifestStore {
        &self.manifest
    }

    /// Remove an unreferenced CAS object and its manifest, returning the physical
    /// bytes reclaimed (`0` when the object was already absent).
    pub fn delete(&self, hash: &str) -> Result<u64, CasError> {
        if hash.len() < 4 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(CasError::Manifest(format!("invalid hash {hash}")));
        }
        let path = self.object_path_for(hash);
        let mut reclaimed = 0u64;
        if path.exists() {
            if let Ok(meta) = std::fs::metadata(&path) {
                reclaimed += meta.len();
            }
            let _ = std::fs::remove_file(&path);
        }
        let _ = self.manifest.delete(hash);
        Ok(reclaimed)
    }
}

fn sealed_at_rest_env_enabled() -> bool {
    matches!(
        std::env::var("LATTICE_SEALED_AT_REST")
            .ok()
            .as_deref()
            .map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn resolve_initial_sealer(cas_root: &Path) -> std::io::Result<SealerState> {
    let seal_exists = cas_root.join(CAS_SEAL_FILENAME).is_file()
        || cas_root
            .parent()
            .map(|p| p.join("device.seal").is_file())
            .unwrap_or(false);

    if seal_exists {
        return Ok(match CasSealer::open_existing(cas_root, None) {
            Ok(Some(sealer)) => SealerState::Unlocked(sealer),
            Ok(None) => SealerState::Disabled,
            Err(err) => SealerState::Locked(err.to_string()),
        });
    }

    if sealed_at_rest_env_enabled() {
        return match CasSealer::open_or_provision(cas_root, None) {
            Ok(sealer) => Ok(SealerState::Unlocked(sealer)),
            Err(err) => Err(std::io::Error::other(format!(
                "LATTICE_SEALED_AT_REST=1 provisioning failed: {err}"
            ))),
        };
    }

    Ok(SealerState::Disabled)
}

/// Split a 64-hex hash into `(first2, rest)`.
fn split_hash(hash: &str) -> (String, String) {
    let (a, rest) = hash.split_at(2);
    (a.to_string(), rest.to_string())
}

fn create_shard_dirs(root: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(root.join("objects"))?;
    // Pre-create all 256 shard dirs to avoid per-write create_dir_all.
    for i in 0u8..=255 {
        std::fs::create_dir_all(root.join("objects").join(format!("{i:02x}")))?;
    }
    std::fs::create_dir_all(root.join("manifests"))?;
    Ok(())
}

/// True when the artifact exceeds the FastCDC chunking threshold (spec §10:
/// optional content-defined chunk manifest for files > 64 MiB).
pub fn should_chunk(manifest: &ArtifactManifest) -> bool {
    manifest.size > 64 * 1024 * 1024
}

/// Produce a trivial single-chunk descriptor (identity chunk) as a placeholder
/// until FastCDC is wired. Whole-object BLAKE3 remains canonical identity.
pub fn identity_chunk_manifest(hash: &str, size: u64) -> ChunkManifest {
    ChunkManifest {
        chunk_size_min: 1024 * 1024,
        chunk_size_avg: 4 * 1024 * 1024,
        chunk_size_max: 16 * 1024 * 1024,
        chunks: vec![ChunkDescriptor {
            offset: 0,
            length: size,
            hash: Blake3Hash(hash.to_string()),
        }],
    }
}
