//! Win11 TPM 2.0 (`Microsoft Platform Crypto Provider`) + Win32 DPAPI +
//! composite machine fallback hardware binding, including 1:1 cross-product
//! `NAI-HW-ANCHOR-V1` derivation for `nai.license.seal/v1` interop.

use sha2::{Digest, Sha256};

use crate::{
    kagura_protected_device_key_name, kagura_protected_tpm_provider, GuardError,
};

/// Origin of a [`HardwareBinding`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum BindingSource {
    /// Hardware-resident non-exportable TPM 2.0 key via `Microsoft Platform Crypto Provider`.
    #[serde(rename = "tpm20_pcp")]
    Tpm20PlatformCrypto,
    /// Composite OS + motherboard + volume fingerprint when TPM 2.0 PCP is unavailable.
    #[serde(rename = "composite_machine")]
    CompositeMachineFallback,
    /// Explicit synthetic identity used only in deterministic cross-machine tests.
    #[serde(rename = "simulated")]
    Simulated,
}

impl BindingSource {
    pub fn as_str(self) -> &'static str {
        match self {
            BindingSource::Tpm20PlatformCrypto => "tpm20_pcp",
            BindingSource::CompositeMachineFallback => "composite_machine",
            BindingSource::Simulated => "simulated",
        }
    }
}

/// Canonical `NAI-HW-ANCHOR-V1` anchor shared with `nai-updater-service` and `nai-license-guard`.
#[derive(Clone, Debug)]
pub struct SharedHwAnchorV1 {
    /// `"tpm2-ncrypt"` or `"dpapi-CompositeHw"`.
    pub tier: String,
    pub hardware_backed_tpm: bool,
    pub tpm_spki_sha256: [u8; 32],
    pub device_hw_digest: [u8; 32],
    pub smbios_sha256_hex: String,
}

impl SharedHwAnchorV1 {
    pub fn tpm_spki_sha256_hex(&self) -> String {
        hex_encode(&self.tpm_spki_sha256)
    }

    pub fn device_hw_digest_hex(&self) -> String {
        hex_encode(&self.device_hw_digest)
    }
}

/// Resolved hardware identity for the current Windows 11 seat.
#[derive(Clone, Debug)]
pub struct HardwareBinding {
    pub source: BindingSource,
    /// Raw SubjectPublicKeyInfo (SPKI) DER bytes (or canonical machine descriptor on fallback).
    pub spki_der: Vec<u8>,
    /// SHA-256 digest of `spki_der`.
    pub spki_sha256: [u8; 32],
    /// BLAKE3 digest of `spki_der`.
    pub spki_blake3: [u8; 32],
    /// 64-byte optional entropy passed to `CryptProtectData` / `CryptUnprotectData`
    /// (`[0..32]` = `spki_sha256`, `[32..64]` = domain-separated BLAKE3 KDF over both digests).
    pub dpapi_entropy: [u8; 64],
    /// Non-zero 64-bit hardware cookie used to XOR-mask C-ABI vtable pointers at rest in RAM.
    pub hw_ptr_mask: u64,
}

impl HardwareBinding {
    /// Construct a deterministic [`HardwareBinding`] from SPKI DER or canonical identity bytes.
    pub fn from_spki_bytes(source: BindingSource, spki_der: Vec<u8>) -> Self {
        let spki_sha256 = sha256_bytes(&spki_der);
        let spki_blake3 = *blake3::hash(&spki_der).as_bytes();

        let mut combined = [0u8; 64];
        combined[0..32].copy_from_slice(&spki_sha256);
        combined[32..64].copy_from_slice(&spki_blake3);

        let derived_half = blake3::derive_key("nai.lattice.dpapi.entropy.v1", &combined);
        let mut dpapi_entropy = [0u8; 64];
        dpapi_entropy[0..32].copy_from_slice(&spki_sha256);
        dpapi_entropy[32..64].copy_from_slice(&derived_half);

        let mask_material = blake3::derive_key("nai.lattice.hw_ptr_mask.v1", &dpapi_entropy);
        let raw_mask = u64::from_le_bytes([
            mask_material[0],
            mask_material[1],
            mask_material[2],
            mask_material[3],
            mask_material[4],
            mask_material[5],
            mask_material[6],
            mask_material[7],
        ]);
        let hw_ptr_mask = if raw_mask == 0 {
            0x4E41_495F_4C41_5455
        } else {
            raw_mask
        };

        Self {
            source,
            spki_der,
            spki_sha256,
            spki_blake3,
            dpapi_entropy,
            hw_ptr_mask,
        }
    }

    pub fn spki_sha256_hex(&self) -> String {
        hex_encode(&self.spki_sha256)
    }

    pub fn spki_blake3_hex(&self) -> String {
        hex_encode(&self.spki_blake3)
    }

    /// Synthesize a matching [`SharedHwAnchorV1`] from this binding (used when an
    /// explicit `HardwareBinding` is injected in unit/adversarial tests).
    pub fn to_shared_anchor(&self) -> SharedHwAnchorV1 {
        let (tier, hw_tpm, tpm_sha) = match self.source {
            BindingSource::Tpm20PlatformCrypto => ("tpm2-ncrypt", true, self.spki_sha256),
            BindingSource::CompositeMachineFallback | BindingSource::Simulated => {
                ("dpapi-CompositeHw", false, self.spki_sha256)
            }
        };
        let preimage = format!(
            "NAI-HW-ANCHOR-V1|tier={tier}|tpm={}|blake3={}",
            hex_encode(&tpm_sha),
            self.spki_blake3_hex()
        );
        SharedHwAnchorV1 {
            tier: tier.to_string(),
            hardware_backed_tpm: hw_tpm,
            tpm_spki_sha256: tpm_sha,
            device_hw_digest: sha256_bytes(preimage.as_bytes()),
            smbios_sha256_hex: "0".repeat(64),
        }
    }
}

fn smbios_latin1_trimmed(slice: &[u8]) -> String {
    let is_ws = |b: u8| matches!(b, b' ' | b'\t' | b'\r' | b'\n');
    let start = slice.iter().position(|&b| !is_ws(b)).unwrap_or(slice.len());
    let end = slice
        .iter()
        .rposition(|&b| !is_ws(b))
        .map(|p| p + 1)
        .unwrap_or(start);
    slice[start..end].iter().map(|&b| b as char).collect()
}

/// Canonical BIOS-update-safe & RAM-swap-safe SMBIOS Type-1 + Type-2 parser.
///
/// Extracts only the first Type 1 System UUID (`formatted[8..24]`) + System Serial
/// (`formatted[7]`) and the first Type 2 Baseboard Serial (`formatted[7]`) from a raw
/// `'RSMB'` firmware buffer (`GetSystemFirmwareTable(0x52534D42, 0, ...)`), ignoring
/// Type 0 (BIOS flashes) and Type 17 (RAM swaps).
pub fn compute_smbios_stable_sha256_hex(raw_rsmb: &[u8]) -> String {
    if raw_rsmb.len() <= 8 {
        return "0".repeat(64);
    }
    let table = &raw_rsmb[8..];
    let n = table.len();
    let mut i = 0usize;
    let mut sys_uuid_hex = String::new();
    let mut sys_serial = String::new();
    let mut board_serial = String::new();

    while i + 4 <= n {
        let t = table[i];
        let len = table[i + 1] as usize;
        if len < 4 || i + len > n {
            break;
        }
        let formatted = &table[i..i + len];
        let mut cur = i + len;
        let mut strings: Vec<String> = Vec::new();

        if cur < n && table[cur] == 0 {
            if cur + 1 < n && table[cur + 1] == 0 {
                cur += 2;
            } else {
                cur += 1;
            }
        } else {
            while cur < n {
                let Some(rel_end) = table[cur..n].iter().position(|&b| b == 0) else {
                    cur = n;
                    break;
                };
                let end = cur + rel_end;
                if end == cur {
                    cur += 1;
                    break;
                }
                strings.push(smbios_latin1_trimmed(&table[cur..end]));
                cur = end + 1;
                if cur < n && table[cur] == 0 {
                    cur += 1;
                    break;
                }
            }
        }

        let get_str_1based = |idx: u8| -> &str {
            if idx == 0 || (idx as usize) > strings.len() {
                ""
            } else {
                strings[(idx as usize) - 1].as_str()
            }
        };

        if t == 1 && sys_uuid_hex.is_empty() {
            if len >= 24 {
                sys_uuid_hex = hex_encode(&formatted[8..24]);
            }
            if len > 7 {
                sys_serial = get_str_1based(formatted[7]).to_ascii_lowercase();
            }
        }
        if t == 2 && board_serial.is_empty() {
            if len > 7 {
                board_serial = get_str_1based(formatted[7]).to_ascii_lowercase();
            }
        }
        if t == 127 {
            break;
        }
        i = cur;
    }

    if sys_uuid_hex.is_empty() && sys_serial.is_empty() && board_serial.is_empty() {
        return "0".repeat(64);
    }
    let canon = format!("uuid={sys_uuid_hex}|sys_sn={sys_serial}|board_sn={board_serial}");
    hex_encode(&sha256_bytes(canon.as_bytes()))
}

pub(crate) fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut sha = Sha256::new();
    sha.update(data);
    let digest = sha.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// Probe or provision the hardware-bound device identity (`NAI.Lattice.DeviceKey.v1`)
/// on Windows 11 Home & Pro. Cached per-process after the first successful hardware probe.
#[inline(never)]
pub fn probe_or_provision_device_identity() -> Result<HardwareBinding, GuardError> {
    static CACHED_DEVICE_IDENTITY: std::sync::OnceLock<HardwareBinding> =
        std::sync::OnceLock::new();
    if let Some(cached) = CACHED_DEVICE_IDENTITY.get() {
        return Ok(cached.clone());
    }
    let resolved = probe_or_provision_device_identity_uncached()?;
    Ok(CACHED_DEVICE_IDENTITY
        .get_or_init(|| resolved)
        .clone())
}

fn probe_or_provision_device_identity_uncached() -> Result<HardwareBinding, GuardError> {
    #[cfg(windows)]
    {
        match win32::probe_or_create_tpm_spki(kagura_protected_device_key_name()) {
            Ok(spki_der) => Ok(HardwareBinding::from_spki_bytes(
                BindingSource::Tpm20PlatformCrypto,
                spki_der,
            )),
            Err(_tpm_err) => {
                let fallback = win32::collect_composite_machine_descriptor()?;
                Ok(HardwareBinding::from_spki_bytes(
                    BindingSource::CompositeMachineFallback,
                    fallback,
                ))
            }
        }
    }
    #[cfg(not(windows))]
    {
        let host = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_else(|_| "non-windows-lattice-host".to_string());
        let desc = format!("NAI.Lattice.CompositeMachine.v1:{host}").into_bytes();
        Ok(HardwareBinding::from_spki_bytes(
            BindingSource::CompositeMachineFallback,
            desc,
        ))
    }
}

/// Compute the cross-product `NAI-HW-ANCHOR-V1` fingerprint (`NAI.ComponentGuard.DeviceKey.v1`
/// + MachineGuid + RSMB + CPUID + OS volume serial) matching `nai-updater-service` 1:1.
pub fn probe_shared_hw_anchor_v1() -> Result<SharedHwAnchorV1, GuardError> {
    #[cfg(windows)]
    {
        win32::compute_shared_hw_anchor_v1()
    }
    #[cfg(not(windows))]
    {
        Ok(probe_or_provision_device_identity()?.to_shared_anchor())
    }
}

/// Fill `dest` with OS CSPRNG bytes (`BCryptGenRandom` on Windows).
pub fn csprng_fill(dest: &mut [u8]) -> Result<(), GuardError> {
    #[cfg(windows)]
    {
        win32::bcrypt_gen_random(dest)
    }
    #[cfg(not(windows))]
    {
        use ring::rand::{SecureRandom, SystemRandom};
        SystemRandom::new()
            .fill(dest)
            .map_err(|_| GuardError::HardwareUnavailable("SystemRandom failed".into()))
    }
}

/// Seal `plaintext` via Win32 DPAPI (`CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN`
/// and `entropy`).
pub fn dpapi_protect(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, GuardError> {
    #[cfg(windows)]
    {
        win32::crypt_protect_data(plaintext, entropy)
    }
    #[cfg(not(windows))]
    {
        let mut key = blake3::derive_key("nai.lattice.dpapi.nonwin.v1", entropy);
        let mut nonce = [0u8; 12];
        csprng_fill(&mut nonce)?;
        let (ct, tag) = crate::aead::chacha20_poly1305_seal(&key, &nonce, entropy, plaintext);
        crate::aead::zeroize_slice(&mut key);
        let mut out = Vec::with_capacity(12 + ct.len() + 16);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        out.extend_from_slice(&tag);
        Ok(out)
    }
}

/// Unseal `protected` via Win32 DPAPI (`CryptUnprotectData` with `CRYPTPROTECT_UI_FORBIDDEN`
/// and `entropy`).
pub fn dpapi_unprotect(protected: &[u8], entropy: &[u8]) -> Result<Vec<u8>, GuardError> {
    #[cfg(windows)]
    {
        win32::crypt_unprotect_data(protected, entropy)
    }
    #[cfg(not(windows))]
    {
        if protected.len() < 28 {
            return Err(GuardError::MalformedEnvelope("short nonwin dpapi blob".into()));
        }
        let mut nonce = [0u8; 12];
        nonce.copy_from_slice(&protected[0..12]);
        let ct_end = protected.len() - 16;
        let mut tag = [0u8; 16];
        tag.copy_from_slice(&protected[ct_end..]);
        let mut key = blake3::derive_key("nai.lattice.dpapi.nonwin.v1", entropy);
        let res =
            crate::aead::chacha20_poly1305_open(&key, &nonce, entropy, &protected[12..ct_end], &tag);
        crate::aead::zeroize_slice(&mut key);
        res
    }
}

#[cfg(windows)]
mod win32 {
    use std::ffi::c_void;
    use std::ptr;

    use super::{hex_encode, sha256_bytes, SharedHwAnchorV1};
    use crate::aead::zeroize_slice;
    use crate::GuardError;

    type NcryptHandle = usize;
    type SecurityStatus = i32;
    type NtStatus = i32;
    type Hkey = isize;

    const ERROR_SUCCESS: i32 = 0;
    const NCRYPT_SILENT_FLAG: u32 = 0x0000_0040;
    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x0000_0001;
    const X509_ASN_ENCODING: u32 = 0x0000_0001;
    const X509_PUBLIC_KEY_INFO: *const u8 = 8usize as *const u8;
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    const BCRYPT_ECDSA_P256_MAGIC: u32 = 0x3153_4345; // 'ECS1'
    const BCRYPT_ECDH_P256_MAGIC: u32 = 0x314B_4345; // 'ECK1'
    const HKEY_LOCAL_MACHINE: Hkey = -2147483646isize; // 0x80000002
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const RRF_SUBKEY_WOW6464KEY: u32 = 0x0001_0000;
    const RSMB_PROVIDER: u32 = 0x5253_4D42; // 'RSMB'

    /// Standard 26-byte RFC 5480 ASN.1 SubjectPublicKeyInfo prefix for uncompressed P-256 (`secp256r1`)
    /// plus `0x04` uncompressed point tag = 27 bytes total before `X[32] || Y[32]`.
    const P256_SPKI_DER_PREFIX_WITH_04: [u8; 27] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
        0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
    ];

    #[repr(C)]
    struct CryptoApiBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[repr(C)]
    struct BcryptEccKeyBlob {
        dw_magic: u32,
        cb_key: u32,
    }

    #[link(name = "ncrypt")]
    extern "system" {
        fn NCryptOpenStorageProvider(
            ph_provider: *mut NcryptHandle,
            psz_provider_name: *const u16,
            dw_flags: u32,
        ) -> SecurityStatus;

        fn NCryptOpenKey(
            h_provider: NcryptHandle,
            ph_key: *mut NcryptHandle,
            psz_key_name: *const u16,
            dw_legacy_key_spec: u32,
            dw_flags: u32,
        ) -> SecurityStatus;

        fn NCryptCreatePersistedKey(
            h_provider: NcryptHandle,
            ph_key: *mut NcryptHandle,
            psz_alg_id: *const u16,
            psz_key_name: *const u16,
            dw_legacy_key_spec: u32,
            dw_flags: u32,
        ) -> SecurityStatus;

        fn NCryptSetProperty(
            h_object: NcryptHandle,
            psz_property: *const u16,
            pb_input: *const u8,
            cb_input: u32,
            dw_flags: u32,
        ) -> SecurityStatus;

        fn NCryptFinalizeKey(h_key: NcryptHandle, dw_flags: u32) -> SecurityStatus;

        fn NCryptExportKey(
            h_key: NcryptHandle,
            h_export_key: NcryptHandle,
            psz_blob_type: *const u16,
            p_parameter_list: *const c_void,
            pb_output: *mut u8,
            cb_output: u32,
            pcb_result: *mut u32,
            dw_flags: u32,
        ) -> SecurityStatus;

        fn NCryptFreeObject(h_object: NcryptHandle) -> SecurityStatus;
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const CryptoApiBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const CryptoApiBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut CryptoApiBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const CryptoApiBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const CryptoApiBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut CryptoApiBlob,
        ) -> i32;

        fn CryptExportPublicKeyInfo(
            h_crypt_prov_or_ncrypt_key: usize,
            dw_key_spec: u32,
            dw_cert_encoding_type: u32,
            p_info: *mut u8,
            pcb_info: *mut u32,
        ) -> i32;

        fn CryptEncodeObjectEx(
            dw_cert_encoding_type: u32,
            lpsz_struct_type: *const u8,
            pv_struct_info: *const c_void,
            dw_flags: u32,
            p_encode_para: *const c_void,
            pv_encoded: *mut u8,
            pcb_encoded: *mut u32,
        ) -> i32;
    }

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> NtStatus;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: Hkey,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut u8,
            pcb_data: *mut u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn GetLastError() -> u32;
        fn GetWindowsDirectoryW(lp_buffer: *mut u16, u_size: u32) -> u32;
        fn GetSystemFirmwareTable(
            firmware_table_provider_signature: u32,
            firmware_table_id: u32,
            p_firmware_table_buffer: *mut u8,
            buffer_size: u32,
        ) -> u32;
        fn GetVolumeInformationW(
            lp_root_path_name: *const u16,
            lp_volume_name_buffer: *mut u16,
            n_volume_name_size: u32,
            lp_volume_serial_number: *mut u32,
            lp_maximum_component_length: *mut u32,
            lp_file_system_flags: *mut u32,
            lp_file_system_name_buffer: *mut u16,
            n_file_system_name_size: u32,
        ) -> i32;
        fn GetComputerNameExW(
            name_type: u32,
            lp_buffer: *mut u16,
            n_size: *mut u32,
        ) -> i32;
    }

    struct NcryptGuard(NcryptHandle);
    impl Drop for NcryptGuard {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    let _ = NCryptFreeObject(self.0);
                }
            }
        }
    }

    fn wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) fn bcrypt_gen_random(dest: &mut [u8]) -> Result<(), GuardError> {
        if dest.is_empty() {
            return Ok(());
        }
        let status = unsafe {
            BCryptGenRandom(
                ptr::null_mut(),
                dest.as_mut_ptr(),
                dest.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(GuardError::HardwareUnavailable(format!(
                "BCryptGenRandom failed: {status:#010x}"
            )));
        }
        Ok(())
    }

    pub(super) fn probe_or_create_tpm_spki(key_name: &str) -> Result<Vec<u8>, GuardError> {
        static TPM_PROVISION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = TPM_PROVISION_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let provider_w = wide_nul(super::kagura_protected_tpm_provider());
        let key_name_w = wide_nul(key_name);

        let mut raw_prov: NcryptHandle = 0;
        let status = unsafe { NCryptOpenStorageProvider(&mut raw_prov, provider_w.as_ptr(), 0) };
        if status != ERROR_SUCCESS || raw_prov == 0 {
            return Err(GuardError::HardwareUnavailable(format!(
                "NCryptOpenStorageProvider(TPM) failed: {status:#010x}"
            )));
        }
        let prov = NcryptGuard(raw_prov);

        let try_open = |prov_h: NcryptHandle| -> Option<NcryptGuard> {
            let mut raw_k: NcryptHandle = 0;
            let mut st = unsafe {
                NCryptOpenKey(prov_h, &mut raw_k, key_name_w.as_ptr(), 0, NCRYPT_SILENT_FLAG)
            };
            if st != ERROR_SUCCESS {
                st = unsafe { NCryptOpenKey(prov_h, &mut raw_k, key_name_w.as_ptr(), 0, 0) };
            }
            (st == ERROR_SUCCESS && raw_k != 0).then(|| NcryptGuard(raw_k))
        };

        if let Some(key_guard) = try_open(prov.0) {
            return export_spki_der(key_guard.0);
        }

        let mut raw_key: NcryptHandle = 0;
        let ecdsa_w = wide_nul("ECDSA_P256");
        let mut create_status = unsafe {
            NCryptCreatePersistedKey(
                prov.0,
                &mut raw_key,
                ecdsa_w.as_ptr(),
                key_name_w.as_ptr(),
                0,
                0,
            )
        };
        // Cross-process race: another process finalized the same TPM key concurrently.
        // Retry opening with bounded backoff before attempting RSA fallback.
        if create_status != ERROR_SUCCESS {
            for _ in 0..5 {
                std::thread::sleep(std::time::Duration::from_millis(40));
                if let Some(key_guard) = try_open(prov.0) {
                    return export_spki_der(key_guard.0);
                }
            }
            let rsa_w = wide_nul("RSA");
            create_status = unsafe {
                NCryptCreatePersistedKey(
                    prov.0,
                    &mut raw_key,
                    rsa_w.as_ptr(),
                    key_name_w.as_ptr(),
                    0,
                    0,
                )
            };
        }
        if create_status != ERROR_SUCCESS || raw_key == 0 {
            return Err(GuardError::HardwareUnavailable(format!(
                "NCryptCreatePersistedKey({key_name}) failed: {create_status:#010x}"
            )));
        }
        let key_guard = NcryptGuard(raw_key);
        // Explicitly pin Export Policy = 0 (non-exportable hardware key).
        let export_prop_w = wide_nul("Export Policy");
        let zero_policy: u32 = 0;
        unsafe {
            let _ = NCryptSetProperty(
                key_guard.0,
                export_prop_w.as_ptr(),
                &zero_policy as *const u32 as *const u8,
                4,
                NCRYPT_SILENT_FLAG,
            );
        }
        let mut fin_status = unsafe { NCryptFinalizeKey(key_guard.0, NCRYPT_SILENT_FLAG) };
        if fin_status != ERROR_SUCCESS {
            fin_status = unsafe { NCryptFinalizeKey(key_guard.0, 0) };
        }
        if fin_status != ERROR_SUCCESS {
            return Err(GuardError::HardwareUnavailable(format!(
                "NCryptFinalizeKey({key_name}) failed: {fin_status:#010x}"
            )));
        }
        export_spki_der(key_guard.0)
    }

    fn export_spki_der(key_handle: NcryptHandle) -> Result<Vec<u8>, GuardError> {
        // Prefer deterministic 91-byte RFC 5480 P-256 SPKI DER from ECCPUBLICBLOB first
        // so Rust, C++, and NativeAOT produce byte-for-byte identical P-256 SPKI DER.
        let ecc_blob_w = wide_nul("ECCPUBLICBLOB");
        let mut blob_len: u32 = 0;
        let st1 = unsafe {
            NCryptExportKey(
                key_handle,
                0,
                ecc_blob_w.as_ptr(),
                ptr::null(),
                ptr::null_mut(),
                0,
                &mut blob_len,
                0,
            )
        };
        if st1 == ERROR_SUCCESS && blob_len >= 72 {
            let mut blob = vec![0u8; blob_len as usize];
            let st2 = unsafe {
                NCryptExportKey(
                    key_handle,
                    0,
                    ecc_blob_w.as_ptr(),
                    ptr::null(),
                    blob.as_mut_ptr(),
                    blob_len,
                    &mut blob_len,
                    0,
                )
            };
            if st2 == ERROR_SUCCESS && (blob_len as usize) >= 72 {
                let hdr = unsafe { &*(blob.as_ptr() as *const BcryptEccKeyBlob) };
                if (hdr.dw_magic == BCRYPT_ECDSA_P256_MAGIC
                    || hdr.dw_magic == BCRYPT_ECDH_P256_MAGIC)
                    && hdr.cb_key == 32
                {
                    let mut spki = Vec::with_capacity(91);
                    spki.extend_from_slice(&P256_SPKI_DER_PREFIX_WITH_04);
                    spki.extend_from_slice(&blob[8..72]);
                    return Ok(spki);
                }
            }
        }

        // Generic ASN.1 SubjectPublicKeyInfo fallback (e.g. RSA-2048 TPM key).
        let mut info_len: u32 = 0;
        let ok = unsafe {
            CryptExportPublicKeyInfo(key_handle, 0, X509_ASN_ENCODING, ptr::null_mut(), &mut info_len)
        };
        if ok != 0 && info_len > 0 {
            let mut info_buf = vec![0u8; info_len as usize];
            let ok2 = unsafe {
                CryptExportPublicKeyInfo(
                    key_handle,
                    0,
                    X509_ASN_ENCODING,
                    info_buf.as_mut_ptr(),
                    &mut info_len,
                )
            };
            if ok2 != 0 {
                let mut der_len: u32 = 0;
                let enc1 = unsafe {
                    CryptEncodeObjectEx(
                        X509_ASN_ENCODING,
                        X509_PUBLIC_KEY_INFO,
                        info_buf.as_ptr() as *const c_void,
                        0,
                        ptr::null(),
                        ptr::null_mut(),
                        &mut der_len,
                    )
                };
                if enc1 != 0 && der_len > 0 {
                    let mut der = vec![0u8; der_len as usize];
                    let enc2 = unsafe {
                        CryptEncodeObjectEx(
                            X509_ASN_ENCODING,
                            X509_PUBLIC_KEY_INFO,
                            info_buf.as_ptr() as *const c_void,
                            0,
                            ptr::null(),
                            der.as_mut_ptr(),
                            &mut der_len,
                        )
                    };
                    if enc2 != 0 {
                        der.truncate(der_len as usize);
                        return Ok(der);
                    }
                }
            }
        }

        Err(GuardError::HardwareUnavailable(
            "failed to export public SPKI from TPM key".into(),
        ))
    }

    fn read_reg_sz_64(subkey: &str, value: &str) -> Option<String> {
        let sub_w = wide_nul(subkey);
        let val_w = wide_nul(value);
        let flags = RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY;
        let mut cb: u32 = 0;
        let st = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                sub_w.as_ptr(),
                val_w.as_ptr(),
                flags,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut cb,
            )
        };
        if st != ERROR_SUCCESS || cb < 2 {
            return None;
        }
        let mut buf = vec![0u8; cb as usize];
        let st2 = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                sub_w.as_ptr(),
                val_w.as_ptr(),
                flags,
                ptr::null_mut(),
                buf.as_mut_ptr(),
                &mut cb,
            )
        };
        if st2 != ERROR_SUCCESS {
            return None;
        }
        let u16_len = (cb as usize) / 2;
        let wide = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u16, u16_len) };
        let trimmed = wide.split(|&c| c == 0).next().unwrap_or(wide);
        let s = String::from_utf16_lossy(trimmed).trim().to_string();
        (!s.is_empty()).then_some(s)
    }

    fn os_volume_serial_hex8() -> String {
        let mut win_dir = [0u16; 260];
        let n = unsafe { GetWindowsDirectoryW(win_dir.as_mut_ptr(), 260) };
        let drive_letter = if n >= 2 && win_dir[1] == b':' as u16 {
            win_dir[0]
        } else {
            b'C' as u16
        };
        let root_w: [u16; 4] = [drive_letter, b':' as u16, b'\\' as u16, 0];
        let mut serial: u32 = 0;
        let ok = unsafe {
            GetVolumeInformationW(
                root_w.as_ptr(),
                ptr::null_mut(),
                0,
                &mut serial,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                0,
            )
        };
        if ok != 0 {
            format!("{serial:08x}")
        } else {
            "00000000".to_string()
        }
    }

    fn rsmb_sha256_hex() -> String {
        let sz = unsafe { GetSystemFirmwareTable(RSMB_PROVIDER, 0, ptr::null_mut(), 0) };
        if sz <= 8 || sz > 16 * 1024 * 1024 {
            return "0".repeat(64);
        }
        let mut buf = vec![0u8; sz as usize];
        let read = unsafe { GetSystemFirmwareTable(RSMB_PROVIDER, 0, buf.as_mut_ptr(), sz) };
        if read != sz {
            return "0".repeat(64);
        }
        super::compute_smbios_stable_sha256_hex(&buf)
    }

    fn cpuid_stable_hex() -> String {
        #[cfg(target_arch = "x86_64")]
        {
            let res = std::arch::x86_64::__cpuid_count(1, 0);
            format!(
                "{:08x}{:08x}{:08x}{:08x}",
                res.eax,
                res.ebx & 0x00FF_FFFF,
                res.ecx,
                res.edx
            )
        }
        #[cfg(not(target_arch = "x86_64"))]
        {
            "0".repeat(32)
        }
    }

    pub(super) fn compute_shared_hw_anchor_v1() -> Result<SharedHwAnchorV1, GuardError> {
        let (tier, hw_tpm, tpm_sha256, tpm_hex) =
            match probe_or_create_tpm_spki("NAI.ComponentGuard.DeviceKey.v1") {
                Ok(spki_der) => {
                    let sha = sha256_bytes(&spki_der);
                    let hex = hex_encode(&sha);
                    ("tpm2-ncrypt", true, sha, hex)
                }
                Err(_) => ("dpapi-CompositeHw", false, [0u8; 32], "0".repeat(64)),
            };

        let guid_lower = read_reg_sz_64("SOFTWARE\\Microsoft\\Cryptography", "MachineGuid")
            .map(|g| {
                g.chars()
                    .filter(|c| !c.is_ascii_whitespace() && *c > '\x20' && *c < '\x7f')
                    .map(|c| c.to_ascii_lowercase())
                    .collect::<String>()
            })
            .filter(|g| !g.is_empty())
            .unwrap_or_else(|| "unknown-guid".to_string());
        let smbios_hex = rsmb_sha256_hex();
        let cpu_hex = cpuid_stable_hex();
        let vol_hex = os_volume_serial_hex8();

        let preimage = format!(
            "NAI-HW-ANCHOR-V1|tier={tier}|tpm={tpm_hex}|guid={guid_lower}|smbios={smbios_hex}|cpu={cpu_hex}|vol={vol_hex}"
        );
        let device_hw_digest = sha256_bytes(preimage.as_bytes());
        Ok(SharedHwAnchorV1 {
            tier: tier.to_string(),
            hardware_backed_tpm: hw_tpm,
            tpm_spki_sha256: tpm_sha256,
            device_hw_digest,
            smbios_sha256_hex: smbios_hex,
        })
    }

    pub(super) fn collect_composite_machine_descriptor() -> Result<Vec<u8>, GuardError> {
        let machine_guid =
            read_reg_sz_64("SOFTWARE\\Microsoft\\Cryptography", "MachineGuid").unwrap_or_default();
        let cpu_name = read_reg_sz_64(
            "HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0",
            "ProcessorNameString",
        )
        .unwrap_or_default();
        let bios_product =
            read_reg_sz_64("HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemProductName")
                .unwrap_or_default();
        let vol_hex = os_volume_serial_hex8();

        let mut host_len: u32 = 256;
        let mut host_buf = vec![0u16; host_len as usize];
        let host_name = unsafe {
            if GetComputerNameExW(5, host_buf.as_mut_ptr(), &mut host_len) != 0 {
                String::from_utf16_lossy(&host_buf[..host_len as usize])
            } else {
                String::new()
            }
        };

        if machine_guid.is_empty() && vol_hex == "00000000" && host_name.is_empty() {
            return Err(GuardError::HardwareUnavailable(
                "composite machine identity sources all empty".into(),
            ));
        }

        Ok(format!(
            "NAI.Lattice.CompositeMachine.v1|guid={machine_guid}|vol={vol_hex}|cpu={cpu_name}|bios={bios_product}|host={host_name}"
        )
        .into_bytes())
    }

    pub(super) fn crypt_protect_data(
        plaintext: &[u8],
        entropy: &[u8],
    ) -> Result<Vec<u8>, GuardError> {
        let in_blob = CryptoApiBlob {
            cb_data: plaintext.len() as u32,
            pb_data: if plaintext.is_empty() {
                ptr::null_mut()
            } else {
                plaintext.as_ptr() as *mut u8
            },
        };
        let entropy_blob = CryptoApiBlob {
            cb_data: entropy.len() as u32,
            pb_data: if entropy.is_empty() {
                ptr::null_mut()
            } else {
                entropy.as_ptr() as *mut u8
            },
        };
        let mut out_blob = CryptoApiBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                if entropy.is_empty() {
                    ptr::null()
                } else {
                    &entropy_blob
                },
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            let code = unsafe { GetLastError() };
            return Err(GuardError::Dpapi {
                code,
                context: "CryptProtectData failed".into(),
            });
        }

        let protected = unsafe {
            let slice = std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize);
            let vec = slice.to_vec();
            let _ = LocalFree(out_blob.pb_data as *mut c_void);
            vec
        };
        Ok(protected)
    }

    pub(super) fn crypt_unprotect_data(
        protected: &[u8],
        entropy: &[u8],
    ) -> Result<Vec<u8>, GuardError> {
        if protected.is_empty() {
            return Err(GuardError::MalformedEnvelope("empty DPAPI blob".into()));
        }
        let in_blob = CryptoApiBlob {
            cb_data: protected.len() as u32,
            pb_data: protected.as_ptr() as *mut u8,
        };
        let entropy_blob = CryptoApiBlob {
            cb_data: entropy.len() as u32,
            pb_data: if entropy.is_empty() {
                ptr::null_mut()
            } else {
                entropy.as_ptr() as *mut u8
            },
        };
        let mut out_blob = CryptoApiBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                if entropy.is_empty() {
                    ptr::null()
                } else {
                    &entropy_blob
                },
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || (out_blob.cb_data > 0 && out_blob.pb_data.is_null()) {
            let code = unsafe { GetLastError() };
            return Err(GuardError::Dpapi {
                code,
                context: "CryptUnprotectData rejected blob or TPM entropy".into(),
            });
        }

        let plain = unsafe {
            if out_blob.cb_data == 0 {
                if !out_blob.pb_data.is_null() {
                    let _ = LocalFree(out_blob.pb_data as *mut c_void);
                }
                Vec::new()
            } else {
                let slice =
                    std::slice::from_raw_parts_mut(out_blob.pb_data, out_blob.cb_data as usize);
                let vec = slice.to_vec();
                zeroize_slice(slice);
                let _ = LocalFree(out_blob.pb_data as *mut c_void);
                vec
            }
        };
        Ok(plain)
    }
}
