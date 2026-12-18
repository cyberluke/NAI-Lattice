//! `"NLSE\x01"` Sealed CAS / Segment Envelope (at-rest authenticated encryption).
//!
//! # Wire Layout (76 bytes overhead: 60B header + ciphertext + 16B tag)
//! ```text
//! offset 0..5   (5B):  magic = b"NLSE\x01"
//! offset 5..6   (1B):  cipher_id (0x01 = ChaCha20-Poly1305, 0x02 = AES-256-GCM)
//! offset 6..8   (2B):  flags (u16 LE, 0)
//! offset 8..16  (8B):  plaintext_len (u64 LE)
//! offset 16..48 (32B): plain_blake3 (32B raw BLAKE3 digest of plaintext)
//! offset 48..60 (12B): nonce (12B CSPRNG IV)
//! offset 60..60+N:     ciphertext (N == plaintext_len)
//! offset 60+N..76+N:   tag (16B AEAD tag over AAD = header[0..60] || context_id)
//! ```

use std::path::Path;

use crate::aead::{
    aes_256_gcm_open, aes_256_gcm_seal, chacha20_poly1305_open, chacha20_poly1305_seal,
    zeroize_slice,
};
use crate::seal::{seal_master_dek, unseal_master_dek, ZeroizingDek};
use crate::tpm::{csprng_fill, HardwareBinding};
use crate::GuardError;

/// 5-byte magic identifying a Lattice Sealed Envelope v1.
pub const NLSE_MAGIC: [u8; 5] = *b"NLSE\x01";

/// Fixed header size in bytes.
pub const NLSE_HEADER_LEN: usize = 60;

/// AEAD authentication tag size in bytes.
pub const NLSE_TAG_LEN: usize = 16;

/// Minimum valid `"NLSE\x01"` blob size (`60 + 0 + 16 = 76` bytes).
pub const NLSE_MIN_LEN: usize = NLSE_HEADER_LEN + NLSE_TAG_LEN;

/// Default filename for a CAS root's hardware-sealed Master DEK.
pub const CAS_SEAL_FILENAME: &str = "cas.seal";

/// Supported AEAD ciphers inside `"NLSE\x01"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NlseCipher {
    ChaCha20Poly1305 = 0x01,
    Aes256Gcm = 0x02,
}

impl NlseCipher {
    fn from_byte(b: u8) -> Result<Self, GuardError> {
        match b {
            0x01 => Ok(NlseCipher::ChaCha20Poly1305),
            0x02 => Ok(NlseCipher::Aes256Gcm),
            other => Err(GuardError::MalformedEnvelope(format!(
                "unsupported NLSE cipher id {other:#04x}"
            ))),
        }
    }
}

fn derive_object_dek(master_dek: &[u8; 32], context_id: &[u8]) -> [u8; 32] {
    let mut ikm = Vec::with_capacity(32 + context_id.len());
    ikm.extend_from_slice(master_dek);
    ikm.extend_from_slice(context_id);
    let subkey = blake3::derive_key("nai.lattice.nlse.object-dek.v1", &ikm);
    zeroize_slice(&mut ikm);
    subkey
}

fn build_nlse_aad(header_60: &[u8; NLSE_HEADER_LEN], context_id: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(NLSE_HEADER_LEN + context_id.len());
    aad.extend_from_slice(header_60);
    aad.extend_from_slice(context_id);
    aad
}

/// True when `bytes` is a structurally valid `"NLSE\x01"` sealed blob.
///
/// When `expected_plain_blake3_hex` is supplied, also checks that `bytes` is not
/// a coincidental unencrypted blob whose raw content happens to hash to
/// `expected_plain_blake3_hex`.
pub fn is_nlse_blob(bytes: &[u8], expected_plain_blake3_hex: Option<&str>) -> bool {
    if bytes.len() < NLSE_MIN_LEN || bytes[0..5] != NLSE_MAGIC {
        return false;
    }
    if NlseCipher::from_byte(bytes[5]).is_err() {
        return false;
    }
    let plain_len = u64::from_le_bytes([
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15],
    ]);
    if (bytes.len() as u64) != plain_len.saturating_add(NLSE_MIN_LEN as u64) {
        return false;
    }
    if let Some(expected_hex) = expected_plain_blake3_hex {
        // If the raw file bytes themselves hash to `expected_hex`, it is an unencrypted raw object.
        if blake3::hash(bytes).to_hex().as_str() == expected_hex {
            return false;
        }
    }
    true
}

/// Inspect the first 60 bytes of a file/slice and return `Some(logical_plaintext_len)`
/// if it is a valid `"NLSE\x01"` header matching `physical_file_len`.
pub fn nlse_logical_len(header_prefix: &[u8], physical_file_len: u64) -> Option<u64> {
    if header_prefix.len() < 16 || header_prefix[0..5] != NLSE_MAGIC {
        return None;
    }
    if NlseCipher::from_byte(header_prefix[5]).is_err() {
        return None;
    }
    let plain_len = u64::from_le_bytes([
        header_prefix[8],
        header_prefix[9],
        header_prefix[10],
        header_prefix[11],
        header_prefix[12],
        header_prefix[13],
        header_prefix[14],
        header_prefix[15],
    ]);
    (physical_file_len == plain_len.checked_add(NLSE_MIN_LEN as u64)?).then_some(plain_len)
}

/// Encrypt `plaintext` into an `"NLSE\x01"` envelope bound to `master_dek` and `context_id`.
#[inline(never)]
pub fn nlse_seal(
    master_dek: &[u8; 32],
    context_id: &[u8],
    plaintext: &[u8],
    cipher: NlseCipher,
) -> Result<Vec<u8>, GuardError> {
    let mut nonce = [0u8; 12];
    csprng_fill(&mut nonce)?;

    let plain_blake3 = *blake3::hash(plaintext).as_bytes();
    let mut header = [0u8; NLSE_HEADER_LEN];
    header[0..5].copy_from_slice(&NLSE_MAGIC);
    header[5] = cipher as u8;
    header[6..8].copy_from_slice(&0u16.to_le_bytes());
    header[8..16].copy_from_slice(&(plaintext.len() as u64).to_le_bytes());
    header[16..48].copy_from_slice(&plain_blake3);
    header[48..60].copy_from_slice(&nonce);

    let aad = build_nlse_aad(&header, context_id);
    let mut obj_dek = derive_object_dek(master_dek, context_id);

    let (ct, tag) = match cipher {
        NlseCipher::ChaCha20Poly1305 => {
            Ok(chacha20_poly1305_seal(&obj_dek, &nonce, &aad, plaintext))
        }
        NlseCipher::Aes256Gcm => aes_256_gcm_seal(&obj_dek, &nonce, &aad, plaintext),
    }?;
    zeroize_slice(&mut obj_dek);

    let mut out = Vec::with_capacity(NLSE_HEADER_LEN + ct.len() + NLSE_TAG_LEN);
    out.extend_from_slice(&header);
    out.extend_from_slice(&ct);
    out.extend_from_slice(&tag);
    Ok(out)
}

/// Authenticate and decrypt an `"NLSE\x01"` envelope.
///
/// Fails closed with `GuardError::AuthenticationFailed` and `0` plaintext bytes
/// materialized if either `master_dek`, `context_id`, header AAD, or ciphertext
/// was altered or belongs to another machine.
#[inline(never)]
pub fn nlse_open(
    master_dek: &[u8; 32],
    context_id: &[u8],
    sealed_bytes: &[u8],
) -> Result<Vec<u8>, GuardError> {
    if sealed_bytes.len() < NLSE_MIN_LEN || sealed_bytes[0..5] != NLSE_MAGIC {
        return Err(GuardError::MalformedEnvelope(
            "missing NLSE\\x01 header magic".into(),
        ));
    }
    let cipher = NlseCipher::from_byte(sealed_bytes[5])?;
    let plain_len = u64::from_le_bytes([
        sealed_bytes[8],
        sealed_bytes[9],
        sealed_bytes[10],
        sealed_bytes[11],
        sealed_bytes[12],
        sealed_bytes[13],
        sealed_bytes[14],
        sealed_bytes[15],
    ]);
    let expected_total = (NLSE_MIN_LEN as u64)
        .checked_add(plain_len)
        .ok_or_else(|| GuardError::MalformedEnvelope("NLSE length overflow".into()))?;
    if (sealed_bytes.len() as u64) != expected_total {
        return Err(GuardError::MalformedEnvelope(format!(
            "NLSE length mismatch: header declares {plain_len} plain bytes, file has {} total bytes",
            sealed_bytes.len()
        )));
    }

    let mut header = [0u8; NLSE_HEADER_LEN];
    header.copy_from_slice(&sealed_bytes[0..NLSE_HEADER_LEN]);
    let mut expected_blake3 = [0u8; 32];
    expected_blake3.copy_from_slice(&header[16..48]);
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&header[48..60]);

    let ct_end = sealed_bytes.len() - NLSE_TAG_LEN;
    let ciphertext = &sealed_bytes[NLSE_HEADER_LEN..ct_end];
    let mut tag = [0u8; NLSE_TAG_LEN];
    tag.copy_from_slice(&sealed_bytes[ct_end..]);

    let aad = build_nlse_aad(&header, context_id);
    let mut obj_dek = derive_object_dek(master_dek, context_id);

    let opened = match cipher {
        NlseCipher::ChaCha20Poly1305 => {
            chacha20_poly1305_open(&obj_dek, &nonce, &aad, ciphertext, &tag)
        }
        NlseCipher::Aes256Gcm => aes_256_gcm_open(&obj_dek, &nonce, &aad, ciphertext, &tag),
    };
    zeroize_slice(&mut obj_dek);

    let mut plaintext = opened?;
    let actual_blake3 = *blake3::hash(&plaintext).as_bytes();
    if !crate::aead::ct_eq(&actual_blake3, &expected_blake3) {
        zeroize_slice(&mut plaintext);
        return Err(GuardError::AuthenticationFailed);
    }
    Ok(plaintext)
}

/// Reusable CAS / segment sealer holding an unsealed per-machine 32-byte Master DEK.
#[derive(Clone, Debug)]
pub struct CasSealer {
    dek: ZeroizingDek,
    cipher: NlseCipher,
}

impl CasSealer {
    pub fn from_dek(dek: ZeroizingDek) -> Self {
        Self {
            dek,
            cipher: NlseCipher::ChaCha20Poly1305,
        }
    }

    pub fn with_cipher(mut self, cipher: NlseCipher) -> Self {
        self.cipher = cipher;
        self
    }

    /// Open an existing `<cas_root>/cas.seal` or provision a new TPM+DPAPI-bound
    /// Master DEK at `<cas_root>/cas.seal`.
    pub fn open_or_provision(
        cas_root: &Path,
        binding: Option<&HardwareBinding>,
    ) -> Result<Self, GuardError> {
        let seal_path = cas_root.join(CAS_SEAL_FILENAME);
        if seal_path.is_file() {
            let dek = unseal_master_dek(&seal_path, binding)?;
            return Ok(Self::from_dek(dek));
        }
        let dek = ZeroizingDek::generate()?;
        seal_master_dek(&seal_path, &dek, binding)?;
        Ok(Self::from_dek(dek))
    }

    /// Open an existing `<cas_root>/cas.seal` without provisioning a new one.
    pub fn open_existing(
        cas_root: &Path,
        binding: Option<&HardwareBinding>,
    ) -> Result<Option<Self>, GuardError> {
        let cas_seal = cas_root.join(CAS_SEAL_FILENAME);
        if cas_seal.is_file() {
            return unseal_master_dek(&cas_seal, binding).map(|d| Some(Self::from_dek(d)));
        }
        // Also check parent `<lattice_root>/device.seal` when CAS lives at `<root>/cas`.
        if let Some(parent_seal) = cas_root.parent().map(|p| p.join("device.seal")) {
            if parent_seal.is_file() {
                return unseal_master_dek(&parent_seal, binding).map(|d| Some(Self::from_dek(d)));
            }
        }
        Ok(None)
    }

    pub fn seal_object(&self, object_hash_hex: &str, plaintext: &[u8]) -> Result<Vec<u8>, GuardError> {
        nlse_seal(
            self.dek.as_bytes(),
            object_hash_hex.as_bytes(),
            plaintext,
            self.cipher,
        )
    }

    pub fn open_object(
        &self,
        object_hash_hex: &str,
        on_disk_bytes: &[u8],
    ) -> Result<Vec<u8>, GuardError> {
        if is_nlse_blob(on_disk_bytes, Some(object_hash_hex)) {
            nlse_open(self.dek.as_bytes(), object_hash_hex.as_bytes(), on_disk_bytes)
        } else {
            Ok(on_disk_bytes.to_vec())
        }
    }
}
