//! Hardware-bound C-ABI guard & `.naia` commercial extension port (`LatticePluginPort`)
//! for `nai-fabric-host`.
//!
//! Exports:
//! - `__nai_hw_ptr_mask`: 64-bit hardware-derived pointer/instruction mask set
//!   at startup from Win11 TPM 2.0 (`NAI.Lattice.DeviceKey.v1`).
//! - `nai_get_hw_ptr_mask()`: C-ABI function returning the active mask.
//! - `nai_lattice_verify_fabric_lease(path_ptr, path_len)`: C-ABI entry point
//!   verifying an active `nai.lattice.fabric` seat lease on this machine.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use nai_lattice_guard::{
    derive_hw_ptr_mask_for_expected, host_verify_fabric_lease_cabi, init_process_hw_ptr_mask,
    kagura_protected_device_key_name, kagura_protected_fabric_id, kagura_protected_seal_domain,
    kagura_protected_tpm_provider, nlse_open, nlse_seal, probe_or_provision_device_identity,
    seal_bytes_with_binding, unseal_bytes_with_binding, LatticePluginPort, NlseCipher,
};

/// Exported PE DATA symbol consumed by commercial `.naia` plugins and MOKA/Kagura
/// pointer-masking stubs (`0` on authorized hardware, non-canonical `0x8000...|1`
/// poison mask when a foreign `.seal` mismatches this PC).
#[no_mangle]
pub static __nai_hw_ptr_mask: AtomicU64 = AtomicU64::new(0);

/// Exported C-ABI getter for `__nai_hw_ptr_mask`.
#[no_mangle]
pub extern "C" fn nai_get_hw_ptr_mask() -> u64 {
    __nai_hw_ptr_mask.load(Ordering::SeqCst)
}

/// Exported C-ABI verifier for `nai.lattice.fabric` seat leases.
#[no_mangle]
pub unsafe extern "C" fn nai_lattice_verify_fabric_lease(
    seal_path_ptr: *const u8,
    seal_path_len: usize,
) -> i32 {
    unsafe { host_verify_fabric_lease_cabi(seal_path_ptr, seal_path_len) }
}

static HOST_PLUGIN_PORT: OnceLock<Mutex<Option<LatticePluginPort>>> = OnceLock::new();

/// Initialize `__nai_hw_ptr_mask` and the singleton `LatticePluginPort` from
/// Win11 TPM 2.0 / composite hardware identity.
pub(crate) fn init_host_hardware_guard() -> u64 {
    let mask = init_process_hw_ptr_mask();
    __nai_hw_ptr_mask.store(mask, Ordering::SeqCst);
    let _ = HOST_PLUGIN_PORT.get_or_init(|| {
        Mutex::new(LatticePluginPort::from_host_environment().ok())
    });
    mask
}

/// Access the host's [`LatticePluginPort`] singleton.
#[allow(dead_code)]
pub(crate) fn with_plugin_port<F, R>(f: F) -> Result<R, String>
where
    F: FnOnce(&mut LatticePluginPort) -> Result<R, nai_lattice_guard::GuardError>,
{
    init_host_hardware_guard();
    let lock = HOST_PLUGIN_PORT
        .get()
        .ok_or_else(|| "plugin port uninitialized".to_string())?;
    let mut guard = lock
        .lock()
        .map_err(|_| "plugin port lock poisoned".to_string())?;
    let port = guard
        .as_mut()
        .ok_or_else(|| "hardware binding unavailable for plugin port".to_string())?;
    f(port).map_err(|e| e.to_string())
}

/// Verify `nai.lattice.fabric` seat lease when a commercial extension package
/// declares `"license": "nai.lattice.fabric"` or ships a `.naia` module binary.
pub(crate) fn verify_commercial_extension_gate(
    package_root: &Path,
    manifest: &serde_json::Value,
) -> Result<(), String> {
    let requires_fabric_lease = manifest
        .get("license")
        .and_then(|l| {
            l.as_str().or_else(|| l.get("sku").and_then(|s| s.as_str()))
        })
        .map(|sku| sku == nai_lattice_guard::FABRIC_COMPONENT_ID)
        .unwrap_or(false)
        || manifest
            .get("commercial")
            .and_then(|c| c.as_bool())
            .unwrap_or(false)
        || has_naia_artifact(package_root);

    if !requires_fabric_lease {
        return Ok(());
    }

    with_plugin_port(|port| port.verify_fabric_seat().map(|_| ()))
}

fn has_naia_artifact(package_root: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(package_root) else {
        return false;
    };
    entries.flatten().any(|e| {
        e.path()
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("naia"))
            .unwrap_or(false)
    })
}

/// Non-destructive self-test invoked via `nai-fabric-host.exe --guard-self-test`.
/// Exercises TPM 2.0 + DPAPI seal/unseal, NLSE v1 AEAD roundtrip, Kagura-encrypted
/// C-string runtime decryption, and `__nai_hw_ptr_mask` export without touching
/// the live `%LOCALAPPDATA%\NAI\Lattice` named pipe.
pub(crate) fn run_guard_self_test(out_file: Option<&str>) -> i32 {
    use std::io::Write as _;
    let emit = |val: serde_json::Value| {
        let line = val.to_string();
        if let Some(p) = out_file {
            let _ = std::fs::write(p, format!("{line}\n"));
        }
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    };
    let mask = init_host_hardware_guard();
    let binding = match probe_or_provision_device_identity() {
        Ok(b) => b,
        Err(err) => {
            emit(serde_json::json!({
                "ok": false,
                "stage": "probe_or_provision_device_identity",
                "error": err.to_string(),
            }));
            return 1;
        }
    };

    // 1. Live TPM+DPAPI seal/unseal roundtrip in RAM.
    let probe_secret = b"NAI-LATTICE-KAGURA-TPM-DPAPI-SELFTEST-SECRET-32B";
    let env = match seal_bytes_with_binding(
        &binding,
        kagura_protected_fabric_id(),
        probe_secret,
    ) {
        Ok(e) => e,
        Err(err) => {
            emit(serde_json::json!({
                "ok": false,
                "stage": "seal_bytes_with_binding",
                "error": err.to_string(),
            }));
            return 2;
        }
    };
    let unsealed = match unseal_bytes_with_binding(
        &binding,
        kagura_protected_fabric_id(),
        &env,
    ) {
        Ok(p) => p,
        Err(err) => {
            emit(serde_json::json!({
                "ok": false,
                "stage": "unseal_bytes_with_binding",
                "error": err.to_string(),
            }));
            return 3;
        }
    };
    if unsealed.as_slice() != probe_secret {
        return 4;
    }

    // 2. NLSE v1 AEAD roundtrip.
    let dek = [0x5Au8; 32];
    let sealed_blob = match nlse_seal(&dek, b"selftest-ctx", b"nlse-payload", NlseCipher::ChaCha20Poly1305) {
        Ok(b) => b,
        Err(_) => return 5,
    };
    let opened_blob = match nlse_open(&dek, b"selftest-ctx", &sealed_blob) {
        Ok(p) => p,
        Err(_) => return 6,
    };
    if opened_blob.as_slice() != b"nlse-payload" {
        return 7;
    }

    let mismatch_poison = derive_hw_ptr_mask_for_expected(
        kagura_protected_fabric_id(),
        &binding,
        Some("0000000000000000000000000000000000000000000000000000000000000000"),
    );

    emit(serde_json::json!({
        "ok": true,
        "component": kagura_protected_fabric_id(),
        "tpm_provider": kagura_protected_tpm_provider(),
        "device_key": kagura_protected_device_key_name(),
        "seal_domain_ready": !kagura_protected_seal_domain().is_empty(),
        "binding_source": binding.source.as_str(),
        "spki_blake3_prefix": &binding.spki_blake3_hex()[..16],
        "hw_ptr_mask_hex": format!("{:#018x}", nai_get_hw_ptr_mask()),
        "hw_ptr_mask_matched_zero": mask == 0 && nai_get_hw_ptr_mask() == 0,
        "mismatch_poison_mask_hex": format!("{mismatch_poison:#018x}"),
        "hw_ptr_mask_nonzero": (mismatch_poison & 0x8000_0000_0000_0001) == 0x8000_0000_0000_0001,
        "dpapi_roundtrip": true,
        "nlse_aead_roundtrip": true,
    }));
    0
}
