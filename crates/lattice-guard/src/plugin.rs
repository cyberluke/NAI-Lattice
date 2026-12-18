//! C-ABI `.naia` (`NAIA\x02`) commercial extension plugin loader (`LatticePluginPort`).
//!
//! Aligned 1:1 with the NAI component container contract (`NAIA\x02` + `u32 BE`
//! headerLen + UTF-8 JSON header passed verbatim as AES-256-GCM AAD +
//! `"NAI-COMPONENT-CONTAINER-V1|..."` Ed25519 signature + 12B IV + 16B tag +
//! ciphertext). Enforces hardware-bound `nai.lattice.fabric` seat lease
//! verification BEFORE decrypting or mounting any commercial `.naia` extension.

use std::path::{Path, PathBuf};

use ring::signature::{UnparsedPublicKey, ED25519};
use sha2::{Digest, Sha256};

use crate::aead::{
    aes_256_gcm_open, aes_256_gcm_seal, chacha20_poly1305_open, chacha20_poly1305_seal, ct_eq,
    zeroize_slice,
};
use crate::seal::{
    default_fabric_lease_path, unseal_and_verify_fabric_lease, FabricSeatLease,
};
use crate::tpm::{
    csprng_fill, hex_encode, probe_or_provision_device_identity, HardwareBinding,
};
use crate::{kagura_protected_fabric_id, GuardError, FABRIC_COMPONENT_ID};

/// 5-byte magic for commercial `.naia` v2 extension packages.
pub const NAIA_V2_MAGIC: [u8; 5] = *b"NAIA\x02";

/// C-ABI contract version (`1.0`).
pub const LATTICE_PLUGIN_ABI_VERSION: u32 = 0x0001_0000;

/// Authenticated JSON header embedded as AAD in a `NAIA\x02` package.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NaiaHeaderV2 {
    pub schema: String,
    pub component_id: String,
    #[serde(default)]
    pub sku_id: String,
    #[serde(default)]
    pub plugin_id: String,
    pub version: String,
    #[serde(default)]
    pub customer_id: String,
    #[serde(default = "default_naia_cipher")]
    pub cipher: String,
    pub sha256_plain: String,
    #[serde(default)]
    pub ed25519_pub_hex: String,
    #[serde(default)]
    pub ed25519_sig_hex: String,
    #[serde(default)]
    pub built_at: String,
}

impl NaiaHeaderV2 {
    pub fn effective_plugin_id(&self) -> &str {
        if !self.plugin_id.is_empty() {
            &self.plugin_id
        } else {
            &self.component_id
        }
    }

    pub fn effective_sku_id(&self) -> &str {
        if !self.sku_id.is_empty() {
            &self.sku_id
        } else {
            &self.component_id
        }
    }
}

fn default_naia_cipher() -> String {
    "aes-256-gcm".to_string()
}

/// Host context passed across the C-ABI boundary to a `.naia` plugin's
/// `nai_lattice_plugin_entry` symbol.
#[repr(C)]
pub struct LatticeHostContext {
    pub abi_version: u32,
    pub reserved: u32,
    pub hw_ptr_mask: u64,
    pub device_spki_blake3: [u8; 32],
    pub verify_fabric_lease: unsafe extern "C" fn(*const u8, usize) -> i32,
}

/// Plugin descriptor populated by `nai_lattice_plugin_entry`.
#[repr(C)]
pub struct LatticePluginVTable {
    pub abi_version: u32,
    pub capabilities_mask: u64,
    pub plugin_id_ptr: *const u8,
    pub plugin_id_len: usize,
    pub on_mount_fn: usize,
    pub on_invoke_fn: usize,
    pub on_unmount_fn: usize,
}

/// C-ABI entry symbol exported by native `.naia` plugins.
pub type LatticePluginEntryFn =
    unsafe extern "C" fn(*const LatticeHostContext, *mut LatticePluginVTable) -> i32;

type PluginLifecycleFn = unsafe extern "C" fn() -> i32;
type PluginInvokeFn = unsafe extern "C" fn(*const u8, usize, *mut u8, *mut usize) -> i32;

/// Summary of a mounted commercial `.naia` plugin.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MountedPluginInfo {
    pub plugin_id: String,
    pub version: String,
    pub capabilities_mask: u64,
    pub seat_id: String,
    pub sku_id: String,
}

struct MountedPluginHandle {
    info: MountedPluginInfo,
    hw_ptr_mask: usize,
    masked_on_invoke: usize,
    masked_on_unmount: usize,
    #[cfg(windows)]
    hmodule: isize,
}

impl Drop for MountedPluginHandle {
    fn drop(&mut self) {
        if self.masked_on_unmount != 0 {
            let raw_unmount = self.masked_on_unmount ^ self.hw_ptr_mask;
            if raw_unmount != 0 {
                unsafe {
                    let unmount: PluginLifecycleFn = std::mem::transmute(raw_unmount);
                    let _ = unmount();
                }
            }
        }
        #[cfg(windows)]
        if self.hmodule != 0 {
            unsafe {
                let _ = win_loader::FreeLibrary(self.hmodule);
            }
        }
    }
}

/// C-ABI callback exposed in [`LatticeHostContext::verify_fabric_lease`].
pub unsafe extern "C" fn host_verify_fabric_lease_cabi(
    seal_path_ptr: *const u8,
    seal_path_len: usize,
) -> i32 {
    let path_opt = if !seal_path_ptr.is_null() && seal_path_len > 0 {
        let slice = unsafe { std::slice::from_raw_parts(seal_path_ptr, seal_path_len) };
        std::str::from_utf8(slice).ok().map(PathBuf::from)
    } else {
        default_fabric_lease_path()
    };
    let Some(path) = path_opt else {
        return 0;
    };
    match unseal_and_verify_fabric_lease(&path, None) {
        Ok(_) => 1,
        Err(_) => 0,
    }
}

/// Pack a plaintext binary/module into a `NAIA\x02` encrypted commercial package.
///
/// Layout (1:1 with `pack-nai-component.mjs`):
/// `"NAIA\x02"` (5B) + `u32 BE headerLen` (4B) + JSON header (`headerBytes`,
/// passed verbatim as AES-256-GCM AAD) + 12B IV + 16B AEAD tag + ciphertext.
pub fn pack_naia_v2(
    mut header: NaiaHeaderV2,
    plaintext_module: &[u8],
    package_key: &[u8; 32],
) -> Result<Vec<u8>, GuardError> {
    header.schema = "nai.naia/v2".to_string();
    if header.component_id.is_empty() {
        header.component_id = kagura_protected_fabric_id().to_string();
    }
    if header.sku_id.is_empty() {
        header.sku_id = header.component_id.clone();
    }
    let mut sha = Sha256::new();
    sha.update(plaintext_module);
    header.sha256_plain = hex_encode(&sha.finalize());

    let header_bytes = serde_json::to_vec(&header)
        .map_err(|e| GuardError::MalformedEnvelope(format!("encode NAIA header: {e}")))?;
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| GuardError::MalformedEnvelope("NAIA header too large".into()))?;

    let mut iv = [0u8; 12];
    csprng_fill(&mut iv)?;

    // Verbatim JSON header bytes as AAD (matches `pack-nai-component.mjs` 1:1).
    let (ct, tag) = match header.cipher.as_str() {
        "chacha20-poly1305" => Ok(chacha20_poly1305_seal(
            package_key,
            &iv,
            &header_bytes,
            plaintext_module,
        )),
        _ => aes_256_gcm_seal(package_key, &iv, &header_bytes, plaintext_module),
    }?;

    let mut out = Vec::with_capacity(9 + header_bytes.len() + 12 + 16 + ct.len());
    out.extend_from_slice(&NAIA_V2_MAGIC);
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(&iv);
    out.extend_from_slice(&tag);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Host port managing commercial `.naia` Lattice extensions.
pub struct LatticePluginPort {
    binding: HardwareBinding,
    lease_seal_path: Option<PathBuf>,
    mounted: Vec<MountedPluginHandle>,
}

impl LatticePluginPort {
    pub fn new(binding: HardwareBinding, lease_seal_path: Option<PathBuf>) -> Self {
        Self {
            binding,
            lease_seal_path: lease_seal_path.or_else(default_fabric_lease_path),
            mounted: Vec::new(),
        }
    }

    pub fn from_host_environment() -> Result<Self, GuardError> {
        let binding = probe_or_provision_device_identity()?;
        Ok(Self::new(binding, default_fabric_lease_path()))
    }

    pub fn hardware_binding(&self) -> &HardwareBinding {
        &self.binding
    }

    pub fn hw_ptr_mask(&self) -> u64 {
        self.binding.hw_ptr_mask
    }

    pub fn mounted_plugins(&self) -> Vec<MountedPluginInfo> {
        self.mounted.iter().map(|m| m.info.clone()).collect()
    }

    /// Gate 1: Verify an unexpired hardware-bound `nai.lattice.fabric` seat lease
    /// before touching any commercial `.naia` payload.
    pub fn verify_fabric_seat(&self) -> Result<FabricSeatLease, GuardError> {
        let path = self.lease_seal_path.as_ref().ok_or_else(|| {
            GuardError::LeaseRequired {
                component_id: FABRIC_COMPONENT_ID.to_string(),
                reason: "no license directory configured".into(),
            }
        })?;
        unseal_and_verify_fabric_lease(path, Some(&self.binding))
    }

    /// Gate 1 + Gate 2: Verify `nai.lattice.fabric` seat lease, then authenticate
    /// and decrypt a `NAIA\x02` package (using `override_key` or the DEK unsealed
    /// from an Updater `nai.license.seal/v1` lease).
    pub fn authenticate_and_open_naia(
        &self,
        naia_bytes: &[u8],
        override_key: Option<&[u8; 32]>,
    ) -> Result<(FabricSeatLease, NaiaHeaderV2, Vec<u8>), GuardError> {
        let lease = self.verify_fabric_seat()?;

        if naia_bytes.len() < 9 + 12 + 16 || naia_bytes[0..5] != NAIA_V2_MAGIC {
            return Err(GuardError::MalformedEnvelope(
                "missing NAIA\\x02 magic".into(),
            ));
        }
        let header_len = u32::from_be_bytes([
            naia_bytes[5],
            naia_bytes[6],
            naia_bytes[7],
            naia_bytes[8],
        ]) as usize;
        let header_end = 9usize
            .checked_add(header_len)
            .ok_or_else(|| GuardError::MalformedEnvelope("NAIA header overflow".into()))?;
        let ct_offset = header_end
            .checked_add(28)
            .ok_or_else(|| GuardError::MalformedEnvelope("NAIA offset overflow".into()))?;
        if naia_bytes.len() < ct_offset {
            return Err(GuardError::MalformedEnvelope(
                "truncated NAIA\\x02 envelope".into(),
            ));
        }

        let header_slice = &naia_bytes[9..header_end];
        let header: NaiaHeaderV2 = serde_json::from_slice(header_slice)
            .map_err(|e| GuardError::MalformedEnvelope(format!("invalid NAIA header JSON: {e}")))?;
        if header.schema != "nai.naia/v2" {
            return Err(GuardError::MalformedEnvelope(format!(
                "unsupported NAIA schema: {}",
                header.schema
            )));
        }
        if header.component_id != FABRIC_COMPONENT_ID
            && header.effective_sku_id() != FABRIC_COMPONENT_ID
        {
            return Err(GuardError::LeaseRequired {
                component_id: header.component_id,
                reason: format!("host port only admits {FABRIC_COMPONENT_ID} plugins"),
            });
        }

        // Optional Ed25519 publisher authenticity (`NAI-COMPONENT-CONTAINER-V1|...` or raw header).
        if !header.ed25519_pub_hex.is_empty() || !header.ed25519_sig_hex.is_empty() {
            let pub_bytes = decode_hex_vec(&header.ed25519_pub_hex)?;
            let sig_bytes = decode_hex_vec(&header.ed25519_sig_hex)?;
            let canonical_msg = format!(
                "NAI-COMPONENT-CONTAINER-V1|{}|{}|{}|{}|{}|{}",
                header.schema,
                header.component_id,
                header.effective_sku_id(),
                header.version,
                header.customer_id,
                header.sha256_plain
            );
            let verifier = UnparsedPublicKey::new(&ED25519, &pub_bytes);
            if verifier.verify(canonical_msg.as_bytes(), &sig_bytes).is_err() {
                verifier
                    .verify(header_slice, &sig_bytes)
                    .map_err(|_| GuardError::AuthenticationFailed)?;
            }
        }

        let lease_dek = lease.decoded_package_dek()?;
        let dek_ref: &[u8; 32] = match (override_key, lease_dek.as_ref()) {
            (Some(k), _) => k,
            (None, Some(z)) => z.as_bytes(),
            (None, None) => {
                return Err(GuardError::LeaseRequired {
                    component_id: FABRIC_COMPONENT_ID.to_string(),
                    reason: "no package DEK available in lease or caller".into(),
                })
            }
        };

        let mut iv = [0u8; 12];
        iv.copy_from_slice(&naia_bytes[header_end..header_end + 12]);
        let mut tag = [0u8; 16];
        tag.copy_from_slice(&naia_bytes[header_end + 12..ct_offset]);
        let ciphertext = &naia_bytes[ct_offset..];

        let mut plaintext = match header.cipher.as_str() {
            "chacha20-poly1305" => {
                chacha20_poly1305_open(dek_ref, &iv, header_slice, ciphertext, &tag)?
            }
            "aes-256-gcm" => aes_256_gcm_open(dek_ref, &iv, header_slice, ciphertext, &tag)?,
            other => {
                return Err(GuardError::MalformedEnvelope(format!(
                    "unsupported NAIA cipher: {other}"
                )))
            }
        };

        let mut sha = Sha256::new();
        sha.update(&plaintext);
        let actual_sha256 = hex_encode(&sha.finalize());
        if !ct_eq(actual_sha256.as_bytes(), header.sha256_plain.as_bytes()) {
            zeroize_slice(&mut plaintext);
            return Err(GuardError::AuthenticationFailed);
        }

        Ok((lease, header, plaintext))
    }

    /// Mount an in-process C-ABI entry function after verifying `nai.lattice.fabric`
    /// seat lease.
    pub fn mount_cabi_entry(
        &mut self,
        header: &NaiaHeaderV2,
        entry: LatticePluginEntryFn,
        #[cfg(windows)] hmodule: isize,
    ) -> Result<MountedPluginInfo, GuardError> {
        let lease = self.verify_fabric_seat()?;
        let mask_u64 = self.binding.hw_ptr_mask;
        let ctx = LatticeHostContext {
            abi_version: LATTICE_PLUGIN_ABI_VERSION,
            reserved: 0,
            hw_ptr_mask: mask_u64,
            device_spki_blake3: self.binding.spki_blake3,
            verify_fabric_lease: host_verify_fabric_lease_cabi,
        };
        let mut vtable = LatticePluginVTable {
            abi_version: 0,
            capabilities_mask: 0,
            plugin_id_ptr: std::ptr::null(),
            plugin_id_len: 0,
            on_mount_fn: 0,
            on_invoke_fn: 0,
            on_unmount_fn: 0,
        };

        let rc = unsafe { entry(&ctx, &mut vtable) };
        if rc != 0 || vtable.abi_version != LATTICE_PLUGIN_ABI_VERSION {
            return Err(GuardError::PluginLoad(format!(
                "plugin entry returned rc={rc}, abi={:#010x}",
                vtable.abi_version
            )));
        }

        if vtable.on_mount_fn != 0 {
            let mount_rc = unsafe {
                let on_mount: PluginLifecycleFn = std::mem::transmute(vtable.on_mount_fn);
                on_mount()
            };
            if mount_rc != 0 {
                return Err(GuardError::PluginLoad(format!(
                    "plugin on_mount failed with rc={mount_rc}"
                )));
            }
        }

        let ptr_mask = mask_u64 as usize;
        let info = MountedPluginInfo {
            plugin_id: header.effective_plugin_id().to_string(),
            version: header.version.clone(),
            capabilities_mask: vtable.capabilities_mask,
            seat_id: lease.seat_id,
            sku_id: lease.sku_id,
        };
        self.mounted.push(MountedPluginHandle {
            info: info.clone(),
            hw_ptr_mask: ptr_mask,
            masked_on_invoke: if vtable.on_invoke_fn == 0 {
                0
            } else {
                vtable.on_invoke_fn ^ ptr_mask
            },
            masked_on_unmount: if vtable.on_unmount_fn == 0 {
                0
            } else {
                vtable.on_unmount_fn ^ ptr_mask
            },
            #[cfg(windows)]
            hmodule,
        });
        Ok(info)
    }

    /// Invoke a mounted plugin's C-ABI `on_invoke` handler by unmasking its
    /// function pointer transiently with `hw_ptr_mask`.
    pub fn invoke_mounted(&self, plugin_id: &str, request: &[u8]) -> Result<Vec<u8>, GuardError> {
        let handle = self
            .mounted
            .iter()
            .find(|m| m.info.plugin_id == plugin_id)
            .ok_or_else(|| GuardError::PluginLoad(format!("plugin not mounted: {plugin_id}")))?;
        if handle.masked_on_invoke == 0 {
            return Err(GuardError::PluginLoad(format!(
                "plugin {plugin_id} has no invoke handler"
            )));
        }
        let raw_fn = handle.masked_on_invoke ^ handle.hw_ptr_mask;
        let mut out_buf = vec![0u8; 64 * 1024];
        let mut out_len = out_buf.len();
        let rc = unsafe {
            let invoke: PluginInvokeFn = std::mem::transmute(raw_fn);
            invoke(
                request.as_ptr(),
                request.len(),
                out_buf.as_mut_ptr(),
                &mut out_len,
            )
        };
        if rc != 0 {
            return Err(GuardError::PluginLoad(format!(
                "plugin {plugin_id} invoke failed rc={rc}"
            )));
        }
        out_buf.truncate(out_len.min(out_buf.len()));
        Ok(out_buf)
    }

    /// Authenticate, decrypt, and dynamically load a Windows `.naia` native DLL plugin.
    #[cfg(windows)]
    pub fn mount_naia_dll(
        &mut self,
        naia_bytes: &[u8],
        override_key: Option<&[u8; 32]>,
        staging_dir: &Path,
    ) -> Result<MountedPluginInfo, GuardError> {
        let (_lease, header, mut dll_bytes) =
            self.authenticate_and_open_naia(naia_bytes, override_key)?;
        std::fs::create_dir_all(staging_dir)?;
        let safe_name = header
            .effective_plugin_id()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>();
        let dll_path = staging_dir.join(format!("{safe_name}-{}.dll", header.version));
        std::fs::write(&dll_path, &dll_bytes)?;
        zeroize_slice(&mut dll_bytes);

        let wide: Vec<u16> = dll_path
            .as_os_str()
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let hmodule = unsafe {
            win_loader::LoadLibraryExW(
                wide.as_ptr(),
                0,
                win_loader::LOAD_WITH_ALTERED_SEARCH_PATH,
            )
        };
        if hmodule == 0 {
            return Err(GuardError::PluginLoad(format!(
                "LoadLibraryExW failed for {}",
                dll_path.display()
            )));
        }
        let sym = b"nai_lattice_plugin_entry\0";
        let proc_addr = unsafe { win_loader::GetProcAddress(hmodule, sym.as_ptr()) };
        if proc_addr.is_null() {
            unsafe {
                let _ = win_loader::FreeLibrary(hmodule);
            }
            return Err(GuardError::PluginLoad(
                "missing symbol nai_lattice_plugin_entry".into(),
            ));
        }
        let entry: LatticePluginEntryFn = unsafe { std::mem::transmute(proc_addr) };
        match self.mount_cabi_entry(&header, entry, hmodule) {
            Ok(info) => Ok(info),
            Err(err) => {
                unsafe {
                    let _ = win_loader::FreeLibrary(hmodule);
                }
                Err(err)
            }
        }
    }
}

fn decode_hex_vec(hex: &str) -> Result<Vec<u8>, GuardError> {
    if hex.len() % 2 != 0 {
        return Err(GuardError::MalformedEnvelope("odd-length hex string".into()));
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for i in 0..(hex.len() / 2) {
        out.push(
            u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)
                .map_err(|e| GuardError::MalformedEnvelope(format!("hex decode: {e}")))?,
        );
    }
    Ok(out)
}

#[cfg(windows)]
mod win_loader {
    use std::ffi::c_void;

    pub(super) const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    extern "system" {
        pub(super) fn LoadLibraryExW(
            lp_lib_file_name: *const u16,
            h_file: isize,
            dw_flags: u32,
        ) -> isize;
        pub(super) fn GetProcAddress(h_module: isize, lp_proc_name: *const u8) -> *const c_void;
        pub(super) fn FreeLibrary(h_lib_module: isize) -> i32;
    }
}
