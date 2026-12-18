//! Hardware-bound guard, key sealing, `"NLSE\x01"` AEAD envelope, and `.naia`
//! C-ABI commercial plugin loader for NAI Lattice on Windows 11 Home & Pro.

pub mod aead;
pub mod envelope;
pub mod plugin;
pub mod seal;
pub mod tpm;

use std::ffi::CStr;
use std::sync::atomic::{AtomicU64, Ordering};

pub use crate::aead::{
    aes_256_gcm_open, aes_256_gcm_seal, chacha20_poly1305_open, chacha20_poly1305_seal,
    zeroize_slice,
};
pub use crate::envelope::{
    is_nlse_blob, nlse_logical_len, nlse_open, nlse_seal, CasSealer, NlseCipher, CAS_SEAL_FILENAME,
    NLSE_HEADER_LEN, NLSE_MAGIC, NLSE_MIN_LEN, NLSE_TAG_LEN,
};
pub use crate::plugin::{
    host_verify_fabric_lease_cabi, pack_naia_v2, LatticeHostContext, LatticePluginEntryFn,
    LatticePluginPort, LatticePluginVTable, MountedPluginInfo, NaiaHeaderV2,
    LATTICE_PLUGIN_ABI_VERSION, NAIA_V2_MAGIC,
};
pub use crate::seal::{
    default_fabric_lease_path, seal_bytes_with_binding, seal_fabric_lease, seal_master_dek,
    seal_updater_license_v1, unseal_and_verify_fabric_lease, unseal_bytes_with_binding,
    unseal_master_dek, FabricSeatLease, SealEnvelope, UpdaterLicenseSealV1, ZeroizingDek,
    FABRIC_LEASE_SCHEMA, SEAL_SCHEMA, UPDATER_LICENSE_SEAL_SCHEMA,
};
pub use crate::tpm::{
    compute_smbios_stable_sha256_hex, csprng_fill, dpapi_protect, dpapi_unprotect,
    probe_or_provision_device_identity, probe_shared_hw_anchor_v1, BindingSource, HardwareBinding,
    SharedHwAnchorV1,
};

/// Canonical commercial component ID for NAI Lattice fabric extensions.
pub const FABRIC_COMPONENT_ID: &str = "nai.lattice.fabric";

/// CNG TPM 2.0 provider name on Windows 11 Home & Pro.
pub const TPM_PROVIDER_NAME: &str = "Microsoft Platform Crypto Provider";

/// Non-exportable TPM-resident device key name for NAI Lattice.
pub const TPM_DEVICE_KEY_NAME: &str = "NAI.Lattice.DeviceKey.v1";

/// C-string domain constants kept as null-terminated C literals so LLVM IR
/// obfuscation passes (`-kagura-str` and `-kagura-moka`) encrypt every literal
/// in `.rdata` and decode only at runtime.
#[inline(never)]
pub fn kagura_protected_fabric_id() -> &'static str {
    const C: &CStr = c"nai.lattice.fabric";
    C.to_str().unwrap_or("nai.lattice.fabric")
}

#[inline(never)]
pub fn kagura_protected_tpm_provider() -> &'static str {
    const C: &CStr = c"Microsoft Platform Crypto Provider";
    C.to_str().unwrap_or("Microsoft Platform Crypto Provider")
}

#[inline(never)]
pub fn kagura_protected_device_key_name() -> &'static str {
    const C: &CStr = c"NAI.Lattice.DeviceKey.v1";
    C.to_str().unwrap_or("NAI.Lattice.DeviceKey.v1")
}

#[inline(never)]
pub fn kagura_protected_seal_domain() -> &'static str {
    const C: &CStr = c"nai.lattice.seal.kek.v1::hardware-bound-commercial-guard";
    C.to_str().unwrap_or("nai.lattice.seal.kek.v1")
}

/// Process-wide hardware pointer mask cache (`0` when hardware matches, non-canonical
/// `0x8000... | 1` poison mask when a foreign `.seal` mismatches this PC, matching
/// Kagura `-kagura-spaghetti-vm` and `nai_moka_guard` 1:1).
static ACTIVE_HW_PTR_MASK: AtomicU64 = AtomicU64::new(0);

/// Derive the `__nai_hw_ptr_mask` value for `component_id`: returns `0` when
/// `expected_blake3_hex` matches `binding.spki_blake3_hex()`, or a non-zero
/// non-canonical 64-bit scramble (`| 0x8000_0000_0000_0001`) on mismatch.
#[inline(never)]
pub fn derive_hw_ptr_mask_for_expected(
    component_id: &str,
    binding: &HardwareBinding,
    expected_blake3_hex: Option<&str>,
) -> u64 {
    let actual_hex = binding.spki_blake3_hex();
    if let Some(exp) = expected_blake3_hex {
        if aead::ct_eq(actual_hex.as_bytes(), exp.as_bytes()) {
            return 0;
        }
        let preimage = format!("NAI-KAGURA-HW-PTR-MASK-V1|{component_id}|{actual_hex}|{exp}");
        let digest = tpm::sha256_bytes(preimage.as_bytes());
        let raw = u64::from_le_bytes([
            digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
        ]);
        return raw | 0x8000_0000_0000_0001;
    }
    0
}

/// Initialize (or refresh) the process-wide `__nai_hw_ptr_mask` from the
/// current machine's TPM 2.0 binding and optional `nai.lattice.fabric.seal`.
///
/// - Legitimate host (no foreign `.seal` present): `0` (`ptr ^ 0 == ptr`).
/// - Foreign/tampered `.seal` copied from another PC: non-canonical `0x8000... | 1` poison mask.
#[inline(never)]
pub fn init_process_hw_ptr_mask() -> u64 {
    let Ok(binding) = probe_or_provision_device_identity() else {
        let poison = 0x8000_4E41_495F_0001u64;
        ACTIVE_HW_PTR_MASK.store(poison, Ordering::SeqCst);
        return poison;
    };
    let mask = match default_fabric_lease_path() {
        Some(path) if path.is_file() => match unseal_and_verify_fabric_lease(&path, Some(&binding))
        {
            Ok(_) => 0u64,
            Err(GuardError::LeaseExpired { .. }) => 0u64,
            Err(_) => derive_hw_ptr_mask_for_expected(
                FABRIC_COMPONENT_ID,
                &binding,
                Some("foreign-or-tampered-seal"),
            ),
        },
        _ => 0u64,
    };
    ACTIVE_HW_PTR_MASK.store(mask, Ordering::SeqCst);
    mask
}

/// Read the active 64-bit hardware pointer mask.
#[inline]
pub fn current_hw_ptr_mask() -> u64 {
    ACTIVE_HW_PTR_MASK.load(Ordering::SeqCst)
}

/// Errors returned by `nai-lattice-guard`.
#[derive(Debug, thiserror::Error)]
pub enum GuardError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("hardware binding unavailable: {0}")]
    HardwareUnavailable(String),
    #[error("dpapi seal/unseal failed (code {code:#010x}): {context}")]
    Dpapi { code: u32, context: String },
    #[error("aead authentication failed: ciphertext or hardware key mismatch")]
    AuthenticationFailed,
    #[error("malformed sealed envelope: {0}")]
    MalformedEnvelope(String),
    #[error("device binding mismatch: sealed for {expected_blake3}, current device is {actual_blake3}")]
    DeviceMismatch {
        expected_blake3: String,
        actual_blake3: String,
    },
    #[error("commercial seat lease required for {component_id}: {reason}")]
    LeaseRequired {
        component_id: String,
        reason: String,
    },
    #[error("commercial seat lease expired at {expired_at_ms} (now {now_ms})")]
    LeaseExpired { expired_at_ms: u64, now_ms: u64 },
    #[error("plugin load failed: {0}")]
    PluginLoad(String),
}
