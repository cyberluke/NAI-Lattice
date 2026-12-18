//! Dual-layer hardware-bound `.seal` persistence for 32-byte Lattice Master DEKs
//! and `nai.lattice.fabric` commercial seat leases.
//!
//! Supports BOTH:
//! 1. Lattice's native `nai.seal/v1` (ChaCha20-Poly1305 + Win32 DPAPI bound to
//!    `NAI.Lattice.DeviceKey.v1` SPKI SHA-256 + BLAKE3), AND
//! 2. Cross-product `nai.license.seal/v1` (HKDF-SHA256 + Win32 DPAPI + AES-256-GCM
//!    written by `nai-updater-service` for `%LOCALAPPDATA%\NAI\Licenses\nai.lattice.fabric.seal`).

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};

use crate::aead::{
    aes_256_gcm_open, aes_256_gcm_seal, chacha20_poly1305_open, chacha20_poly1305_seal, ct_eq,
    zeroize_slice,
};
use crate::tpm::{
    csprng_fill, dpapi_protect, dpapi_unprotect, hex_encode, probe_or_provision_device_identity,
    probe_shared_hw_anchor_v1, HardwareBinding, SharedHwAnchorV1,
};
use crate::{
    kagura_protected_fabric_id, kagura_protected_seal_domain, GuardError, FABRIC_COMPONENT_ID,
};

/// Lattice native `.seal` JSON schema identifier.
pub const SEAL_SCHEMA: &str = "nai.seal/v1";

/// Cross-product Updater `.seal` JSON schema identifier.
pub const UPDATER_LICENSE_SEAL_SCHEMA: &str = "nai.license.seal/v1";

/// Commercial seat lease schema identifier.
pub const FABRIC_LEASE_SCHEMA: &str = "nai.lattice.lease.v1";

/// 32-byte Master DEK that volatile-zeroizes its key material on drop.
#[derive(Clone)]
pub struct ZeroizingDek([u8; 32]);

impl ZeroizingDek {
    pub fn new(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    pub fn generate() -> Result<Self, GuardError> {
        let mut bytes = [0u8; 32];
        csprng_fill(&mut bytes)?;
        Ok(Self(bytes))
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl Drop for ZeroizingDek {
    fn drop(&mut self) {
        zeroize_slice(&mut self.0);
    }
}

impl std::fmt::Debug for ZeroizingDek {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ZeroizingDek([REDACTED-32B])")
    }
}

/// Serialized `.seal` file stored at `<cas_root>/cas.seal` or
/// `%LOCALAPPDATA%\NAI\Licenses\<id>.seal`.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct SealEnvelope {
    pub schema: String,
    pub component_id: String,
    pub binding_source: String,
    pub spki_sha256_hex: String,
    pub spki_blake3_hex: String,
    pub nonce_hex: String,
    pub dpapi_protected_b64: String,
    pub created_at_ms: u64,
}

/// Cross-product `nai.license.seal/v1` outer envelope written by `nai-updater-service`.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterLicenseSealV1 {
    pub schema: String,
    pub sku_id: String,
    pub tier: String,
    pub hardware_backed_tpm: bool,
    pub iv_hex: String,
    pub tag_hex: String,
    pub dpapi_blob_b64: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdaterLicenseInnerV1 {
    pub sku_id: String,
    #[serde(default)]
    pub customer_id: String,
    pub device_hw_digest: String,
    pub tpm_spki_sha256: String,
    #[serde(default)]
    pub hardware_backed_tpm: bool,
    #[serde(default)]
    pub dek_hex: String,
    #[serde(default)]
    pub issued_at_sec: u64,
    #[serde(default)]
    pub expires_at_sec: u64,
}

/// Commercial seat lease payload verified for `nai.lattice.fabric`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FabricSeatLease {
    pub schema: String,
    pub component_id: String,
    pub sku_id: String,
    pub seat_id: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: Option<u64>,
    pub device_spki_sha256_hex: String,
    pub device_spki_blake3_hex: String,
    #[serde(default)]
    pub package_dek_hex: Option<String>,
    pub capabilities: Vec<String>,
}

impl FabricSeatLease {
    /// Construct a new seat lease bound to `binding`.
    pub fn new_for_device(
        binding: &HardwareBinding,
        sku_id: impl Into<String>,
        seat_id: impl Into<String>,
        expires_at_ms: Option<u64>,
        capabilities: Vec<String>,
    ) -> Self {
        Self {
            schema: FABRIC_LEASE_SCHEMA.to_string(),
            component_id: kagura_protected_fabric_id().to_string(),
            sku_id: sku_id.into(),
            seat_id: seat_id.into(),
            issued_at_ms: now_unix_ms(),
            expires_at_ms,
            device_spki_sha256_hex: binding.spki_sha256_hex(),
            device_spki_blake3_hex: binding.spki_blake3_hex(),
            package_dek_hex: None,
            capabilities,
        }
    }

    /// Extract the optional 32-byte component DEK embedded in an Updater-issued `.seal`.
    pub fn decoded_package_dek(&self) -> Result<Option<ZeroizingDek>, GuardError> {
        match &self.package_dek_hex {
            Some(h) if !h.is_empty() => Ok(Some(ZeroizingDek::new(hex_decode_fixed::<32>(h)?))),
            _ => Ok(None),
        }
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn derive_seal_kek(binding: &HardwareBinding, component_id: &str) -> [u8; 32] {
    let mut ikm = Vec::with_capacity(64 + component_id.len());
    ikm.extend_from_slice(&binding.spki_sha256);
    ikm.extend_from_slice(&binding.spki_blake3);
    ikm.extend_from_slice(component_id.as_bytes());
    let kek = blake3::derive_key(kagura_protected_seal_domain(), &ikm);
    zeroize_slice(&mut ikm);
    kek
}

fn seal_aad(component_id: &str, spki_sha256_hex: &str, spki_blake3_hex: &str) -> Vec<u8> {
    format!("{SEAL_SCHEMA}|{component_id}|{spki_sha256_hex}|{spki_blake3_hex}").into_bytes()
}

pub(crate) fn hex_decode_fixed<const N: usize>(hex: &str) -> Result<[u8; N], GuardError> {
    if hex.len() != N * 2 {
        return Err(GuardError::MalformedEnvelope(format!(
            "expected {} hex chars, got {}",
            N * 2,
            hex.len()
        )));
    }
    let mut out = [0u8; N];
    for i in 0..N {
        out[i] = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)
            .map_err(|e| GuardError::MalformedEnvelope(format!("invalid hex: {e}")))?;
    }
    Ok(out)
}

struct HkdfLen64;
impl KeyType for HkdfLen64 {
    fn len(&self) -> usize {
        64
    }
}

fn derive_updater_seal_okm64(anchor: &SharedHwAnchorV1, sku_id: &str) -> Result<[u8; 64], GuardError> {
    let mut ikm = [0u8; 64];
    ikm[0..32].copy_from_slice(&anchor.device_hw_digest);
    ikm[32..64].copy_from_slice(&anchor.tpm_spki_sha256);
    let salt = Salt::new(HKDF_SHA256, b"NAI-SEAL-HKDF-SALT-V1");
    let prk = salt.extract(&ikm);
    zeroize_slice(&mut ikm);

    let info_str = format!("NAI-SEAL-WRAP-V1|{sku_id}");
    let info_slices = [info_str.as_bytes()];
    let okm = prk
        .expand(&info_slices, HkdfLen64)
        .map_err(|_| GuardError::AuthenticationFailed)?;
    let mut out = [0u8; 64];
    okm.fill(&mut out)
        .map_err(|_| GuardError::AuthenticationFailed)?;
    Ok(out)
}

/// Seal a cross-product `nai.license.seal/v1` file compatible 1:1 with `nai-updater-service`.
pub fn seal_updater_license_v1(
    seal_path: &Path,
    sku_id: &str,
    customer_id: &str,
    dek: &[u8; 32],
    expires_at_sec: u64,
    anchor_override: Option<&SharedHwAnchorV1>,
) -> Result<UpdaterLicenseSealV1, GuardError> {
    let owned_anchor;
    let anchor = match anchor_override {
        Some(a) => a,
        None => {
            owned_anchor = probe_shared_hw_anchor_v1()?;
            &owned_anchor
        }
    };
    let mut okm = derive_updater_seal_okm64(anchor, sku_id)?;
    let mut dpapi_entropy = [0u8; 32];
    let mut seal_aes_key = [0u8; 32];
    dpapi_entropy.copy_from_slice(&okm[0..32]);
    seal_aes_key.copy_from_slice(&okm[32..64]);
    zeroize_slice(&mut okm);

    let now_sec = now_unix_ms() / 1000;
    let hw_hex = anchor.device_hw_digest_hex();
    let inner = UpdaterLicenseInnerV1 {
        sku_id: sku_id.to_string(),
        customer_id: customer_id.to_string(),
        device_hw_digest: hw_hex.clone(),
        tpm_spki_sha256: anchor.tpm_spki_sha256_hex(),
        hardware_backed_tpm: anchor.hardware_backed_tpm,
        dek_hex: hex_encode(dek),
        issued_at_sec: now_sec,
        expires_at_sec,
    };
    let mut inner_bytes = serde_json::to_vec(&inner)
        .map_err(|e| GuardError::MalformedEnvelope(format!("encode updater inner: {e}")))?;

    let mut iv = [0u8; 12];
    csprng_fill(&mut iv)?;
    let aad = format!(
        "{UPDATER_LICENSE_SEAL_SCHEMA}|{sku_id}|{}|{hw_hex}",
        anchor.tier
    );

    let seal_res = aes_256_gcm_seal(&seal_aes_key, &iv, aad.as_bytes(), &inner_bytes);
    zeroize_slice(&mut seal_aes_key);
    zeroize_slice(&mut inner_bytes);
    let (mut ciphertext, tag) = seal_res?;

    let dpapi_res = dpapi_protect(&ciphertext, &dpapi_entropy);
    zeroize_slice(&mut dpapi_entropy);
    zeroize_slice(&mut ciphertext);
    let dpapi_blob = dpapi_res?;

    let outer = UpdaterLicenseSealV1 {
        schema: UPDATER_LICENSE_SEAL_SCHEMA.to_string(),
        sku_id: sku_id.to_string(),
        tier: anchor.tier.clone(),
        hardware_backed_tpm: anchor.hardware_backed_tpm,
        iv_hex: hex_encode(&iv),
        tag_hex: hex_encode(&tag),
        dpapi_blob_b64: BASE64.encode(&dpapi_blob),
    };
    write_json_atomic(seal_path, &outer)?;
    Ok(outer)
}

fn unseal_updater_license_v1(
    outer: &UpdaterLicenseSealV1,
    expected_sku_id: &str,
    binding_override: Option<&HardwareBinding>,
) -> Result<FabricSeatLease, GuardError> {
    if outer.sku_id != expected_sku_id {
        return Err(GuardError::MalformedEnvelope(format!(
            "seal skuId mismatch: expected {expected_sku_id}, got {}",
            outer.sku_id
        )));
    }
    let anchor = match binding_override {
        Some(b) => b.to_shared_anchor(),
        None => probe_shared_hw_anchor_v1()?,
    };
    let mut okm = derive_updater_seal_okm64(&anchor, &outer.sku_id)?;
    let mut dpapi_entropy = [0u8; 32];
    let mut seal_aes_key = [0u8; 32];
    dpapi_entropy.copy_from_slice(&okm[0..32]);
    seal_aes_key.copy_from_slice(&okm[32..64]);
    zeroize_slice(&mut okm);

    let iv: [u8; 12] = hex_decode_fixed(&outer.iv_hex)?;
    let tag: [u8; 16] = hex_decode_fixed(&outer.tag_hex)?;
    let dpapi_blob = BASE64
        .decode(&outer.dpapi_blob_b64)
        .map_err(|e| GuardError::MalformedEnvelope(format!("base64 decode: {e}")))?;

    let dpapi_res = dpapi_unprotect(&dpapi_blob, &dpapi_entropy);
    zeroize_slice(&mut dpapi_entropy);
    let mut ciphertext = match dpapi_res {
        Ok(ct) => ct,
        Err(_) => {
            zeroize_slice(&mut seal_aes_key);
            return Err(GuardError::AuthenticationFailed);
        }
    };

    let hw_hex = anchor.device_hw_digest_hex();
    let aad = format!(
        "{UPDATER_LICENSE_SEAL_SCHEMA}|{}|{}|{hw_hex}",
        outer.sku_id, anchor.tier
    );
    let plain_res = aes_256_gcm_open(&seal_aes_key, &iv, aad.as_bytes(), &ciphertext, &tag);
    zeroize_slice(&mut seal_aes_key);
    zeroize_slice(&mut ciphertext);
    let mut plain = plain_res?;

    let inner: UpdaterLicenseInnerV1 = match serde_json::from_slice(&plain) {
        Ok(v) => {
            zeroize_slice(&mut plain);
            v
        }
        Err(e) => {
            zeroize_slice(&mut plain);
            return Err(GuardError::MalformedEnvelope(format!("inner seal json: {e}")));
        }
    };

    if !ct_eq(inner.device_hw_digest.as_bytes(), hw_hex.as_bytes()) {
        return Err(GuardError::DeviceMismatch {
            expected_blake3: inner.device_hw_digest,
            actual_blake3: hw_hex,
        });
    }
    if inner.expires_at_sec > 0 {
        let now_ms = now_unix_ms();
        let exp_ms = inner.expires_at_sec.saturating_mul(1000);
        if now_ms >= exp_ms {
            return Err(GuardError::LeaseExpired {
                expired_at_ms: exp_ms,
                now_ms,
            });
        }
    }

    let blake3_hex = blake3::hash(&anchor.device_hw_digest).to_hex().to_string();
    Ok(FabricSeatLease {
        schema: FABRIC_LEASE_SCHEMA.to_string(),
        component_id: FABRIC_COMPONENT_ID.to_string(),
        sku_id: inner.sku_id,
        seat_id: if inner.customer_id.is_empty() {
            "local-seat".to_string()
        } else {
            inner.customer_id
        },
        issued_at_ms: inner.issued_at_sec.saturating_mul(1000),
        expires_at_ms: (inner.expires_at_sec > 0).then_some(inner.expires_at_sec * 1000),
        device_spki_sha256_hex: inner.tpm_spki_sha256,
        device_spki_blake3_hex: blake3_hex,
        package_dek_hex: (!inner.dek_hex.is_empty()).then_some(inner.dek_hex),
        capabilities: vec!["nai.lattice.fabric".to_string()],
    })
}

/// Seal arbitrary secret bytes to `binding` using ChaCha20-Poly1305 + Win32 DPAPI.
#[inline(never)]
pub fn seal_bytes_with_binding(
    binding: &HardwareBinding,
    component_id: &str,
    secret_plaintext: &[u8],
) -> Result<SealEnvelope, GuardError> {
    let spki_sha256_hex = binding.spki_sha256_hex();
    let spki_blake3_hex = binding.spki_blake3_hex();

    let mut kek = derive_seal_kek(binding, component_id);
    let mut nonce = [0u8; 12];
    csprng_fill(&mut nonce)?;
    let aad = seal_aad(component_id, &spki_sha256_hex, &spki_blake3_hex);

    let (ct, tag) = chacha20_poly1305_seal(&kek, &nonce, &aad, secret_plaintext);
    zeroize_slice(&mut kek);

    let mut aead_bundle = Vec::with_capacity(ct.len() + 16);
    aead_bundle.extend_from_slice(&ct);
    aead_bundle.extend_from_slice(&tag);

    let dpapi_blob = dpapi_protect(&aead_bundle, &binding.dpapi_entropy)?;
    zeroize_slice(&mut aead_bundle);

    Ok(SealEnvelope {
        schema: SEAL_SCHEMA.to_string(),
        component_id: component_id.to_string(),
        binding_source: binding.source.as_str().to_string(),
        spki_sha256_hex,
        spki_blake3_hex,
        nonce_hex: hex_encode(&nonce),
        dpapi_protected_b64: BASE64.encode(&dpapi_blob),
        created_at_ms: now_unix_ms(),
    })
}

/// Unseal a [`SealEnvelope`] against `binding`, verifying DPAPI entropy AND
/// ChaCha20-Poly1305 AEAD tag before returning any plaintext bytes.
#[inline(never)]
pub fn unseal_bytes_with_binding(
    binding: &HardwareBinding,
    expected_component_id: &str,
    envelope: &SealEnvelope,
) -> Result<Vec<u8>, GuardError> {
    if envelope.schema != SEAL_SCHEMA {
        return Err(GuardError::MalformedEnvelope(format!(
            "unsupported seal schema: {}",
            envelope.schema
        )));
    }
    if envelope.component_id != expected_component_id {
        return Err(GuardError::MalformedEnvelope(format!(
            "seal component mismatch: expected {expected_component_id}, got {}",
            envelope.component_id
        )));
    }

    let nonce: [u8; 12] = hex_decode_fixed(&envelope.nonce_hex)?;
    let dpapi_blob = BASE64
        .decode(&envelope.dpapi_protected_b64)
        .map_err(|e| GuardError::MalformedEnvelope(format!("base64 decode: {e}")))?;

    let mut aead_bundle = match dpapi_unprotect(&dpapi_blob, &binding.dpapi_entropy) {
        Ok(bytes) => bytes,
        Err(_) => return Err(GuardError::AuthenticationFailed),
    };

    if aead_bundle.len() < 16 {
        zeroize_slice(&mut aead_bundle);
        return Err(GuardError::MalformedEnvelope("short AEAD bundle".into()));
    }

    let ct_end = aead_bundle.len() - 16;
    let mut tag = [0u8; 16];
    tag.copy_from_slice(&aead_bundle[ct_end..]);

    let actual_sha256_hex = binding.spki_sha256_hex();
    let actual_blake3_hex = binding.spki_blake3_hex();
    let aad = seal_aad(expected_component_id, &actual_sha256_hex, &actual_blake3_hex);

    let mut kek = derive_seal_kek(binding, expected_component_id);
    let opened = chacha20_poly1305_open(&kek, &nonce, &aad, &aead_bundle[..ct_end], &tag);
    zeroize_slice(&mut kek);
    zeroize_slice(&mut aead_bundle);

    let plaintext = opened?;

    if envelope.spki_blake3_hex != actual_blake3_hex {
        let mut wiped = plaintext;
        zeroize_slice(&mut wiped);
        return Err(GuardError::DeviceMismatch {
            expected_blake3: envelope.spki_blake3_hex.clone(),
            actual_blake3: actual_blake3_hex,
        });
    }

    Ok(plaintext)
}

/// Write a sealed 32-byte Master DEK atomically to `seal_path`.
pub fn seal_master_dek(
    seal_path: &Path,
    dek: &ZeroizingDek,
    binding: Option<&HardwareBinding>,
) -> Result<SealEnvelope, GuardError> {
    let owned_binding;
    let b = match binding {
        Some(b) => b,
        None => {
            owned_binding = probe_or_provision_device_identity()?;
            &owned_binding
        }
    };
    let env = seal_bytes_with_binding(b, "nai.lattice.cas.dek", dek.as_bytes())?;
    write_json_atomic(seal_path, &env)?;
    Ok(env)
}

/// Read and unseal a 32-byte Master DEK from `seal_path`.
pub fn unseal_master_dek(
    seal_path: &Path,
    binding: Option<&HardwareBinding>,
) -> Result<ZeroizingDek, GuardError> {
    let raw = std::fs::read(seal_path)?;
    let env: SealEnvelope = serde_json::from_slice(&raw)
        .map_err(|e| GuardError::MalformedEnvelope(format!("parse seal json: {e}")))?;
    let owned_binding;
    let b = match binding {
        Some(b) => b,
        None => {
            owned_binding = probe_or_provision_device_identity()?;
            &owned_binding
        }
    };
    let mut plain = unseal_bytes_with_binding(b, "nai.lattice.cas.dek", &env)?;
    if plain.len() != 32 {
        zeroize_slice(&mut plain);
        return Err(GuardError::MalformedEnvelope(format!(
            "expected 32-byte DEK, got {}",
            plain.len()
        )));
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&plain);
    zeroize_slice(&mut plain);
    Ok(ZeroizingDek::new(arr))
}

/// Default per-user license seal path: `%LOCALAPPDATA%\NAI\Licenses\nai.lattice.fabric.seal`
/// (overridable via `NAI_LATTICE_LICENSE_DIR`).
pub fn default_fabric_lease_path() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("NAI_LATTICE_LICENSE_DIR") {
        let p = PathBuf::from(dir);
        if !p.as_os_str().is_empty() {
            return Some(p.join(format!("{FABRIC_COMPONENT_ID}.seal")));
        }
    }
    std::env::var_os("LOCALAPPDATA").map(|local| {
        PathBuf::from(local)
            .join("NAI")
            .join("Licenses")
            .join(format!("{FABRIC_COMPONENT_ID}.seal"))
    })
}

/// Seal a [`FabricSeatLease`] to `seal_path`.
pub fn seal_fabric_lease(
    seal_path: &Path,
    lease: &FabricSeatLease,
    binding: Option<&HardwareBinding>,
) -> Result<SealEnvelope, GuardError> {
    let owned_binding;
    let b = match binding {
        Some(b) => b,
        None => {
            owned_binding = probe_or_provision_device_identity()?;
            &owned_binding
        }
    };
    let mut json_bytes = serde_json::to_vec(lease)
        .map_err(|e| GuardError::MalformedEnvelope(format!("encode lease: {e}")))?;
    let env = seal_bytes_with_binding(b, FABRIC_COMPONENT_ID, &json_bytes)?;
    zeroize_slice(&mut json_bytes);
    write_json_atomic(seal_path, &env)?;
    Ok(env)
}

/// Unseal and validate a [`FabricSeatLease`] at `seal_path` (supporting BOTH
/// `nai.seal/v1` AND `nai-updater-service`'s `nai.license.seal/v1`).
pub fn unseal_and_verify_fabric_lease(
    seal_path: &Path,
    binding: Option<&HardwareBinding>,
) -> Result<FabricSeatLease, GuardError> {
    if !seal_path.is_file() {
        return Err(GuardError::LeaseRequired {
            component_id: FABRIC_COMPONENT_ID.to_string(),
            reason: format!("missing seal file at {}", seal_path.display()),
        });
    }
    let raw = std::fs::read(seal_path)?;
    let probe: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|e| GuardError::MalformedEnvelope(format!("parse lease seal: {e}")))?;

    if probe.get("schema").and_then(|s| s.as_str()) == Some(UPDATER_LICENSE_SEAL_SCHEMA) {
        let outer: UpdaterLicenseSealV1 = serde_json::from_slice(&raw)
            .map_err(|e| GuardError::MalformedEnvelope(format!("parse updater seal: {e}")))?;
        return unseal_updater_license_v1(&outer, FABRIC_COMPONENT_ID, binding);
    }

    let env: SealEnvelope = serde_json::from_slice(&raw)
        .map_err(|e| GuardError::MalformedEnvelope(format!("parse lease seal: {e}")))?;

    let owned_binding;
    let b = match binding {
        Some(b) => b,
        None => {
            owned_binding = probe_or_provision_device_identity()?;
            &owned_binding
        }
    };

    let mut plain = unseal_bytes_with_binding(b, FABRIC_COMPONENT_ID, &env)?;
    let lease: FabricSeatLease = match serde_json::from_slice(&plain) {
        Ok(l) => {
            zeroize_slice(&mut plain);
            l
        }
        Err(e) => {
            zeroize_slice(&mut plain);
            return Err(GuardError::MalformedEnvelope(format!("lease json: {e}")));
        }
    };

    if lease.schema != FABRIC_LEASE_SCHEMA || lease.component_id != FABRIC_COMPONENT_ID {
        return Err(GuardError::LeaseRequired {
            component_id: FABRIC_COMPONENT_ID.to_string(),
            reason: "invalid lease schema or component_id".into(),
        });
    }
    if lease.device_spki_blake3_hex != b.spki_blake3_hex()
        || lease.device_spki_sha256_hex != b.spki_sha256_hex()
    {
        return Err(GuardError::DeviceMismatch {
            expected_blake3: lease.device_spki_blake3_hex,
            actual_blake3: b.spki_blake3_hex(),
        });
    }
    if let Some(exp) = lease.expires_at_ms {
        let now = now_unix_ms();
        if now >= exp {
            return Err(GuardError::LeaseExpired {
                expired_at_ms: exp,
                now_ms: now,
            });
        }
    }

    Ok(lease)
}

fn write_json_atomic<T: serde::Serialize>(path: &Path, val: &T) -> Result<(), GuardError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_vec_pretty(val)
        .map_err(|e| GuardError::MalformedEnvelope(format!("serialize seal: {e}")))?;
    let tmp = path.with_extension(format!("seal.tmp-{}", std::process::id()));
    {
        use std::io::Write as _;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&json)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}
