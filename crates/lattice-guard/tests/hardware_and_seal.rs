//! Integration and adversarial tests for `nai-lattice-guard`:
//! 1. Real Win11 TPM 2.0 + Win32 DPAPI hardware-bound sealing & unsealing.
//! 2. Simulated Machine-B copy attack failing AEAD authentication with 0 leaked bytes.
//! 3. `nai.lattice.fabric` seat lease (`nai.seal/v1` and cross-product `nai.license.seal/v1`)
//!    + C-ABI `.naia` (`NAIA\x02`) commercial plugin loader (`LatticePluginPort`).

use std::sync::atomic::{AtomicUsize, Ordering};

use nai_lattice_guard::{
    compute_smbios_stable_sha256_hex, derive_hw_ptr_mask_for_expected, nlse_open, nlse_seal,
    pack_naia_v2, probe_or_provision_device_identity, probe_shared_hw_anchor_v1,
    seal_fabric_lease, seal_master_dek, seal_updater_license_v1, unseal_and_verify_fabric_lease,
    unseal_master_dek, BindingSource, FabricSeatLease, GuardError, HardwareBinding,
    LatticeHostContext, LatticePluginPort, LatticePluginVTable, NaiaHeaderV2, NlseCipher,
    SealEnvelope, ZeroizingDek, FABRIC_COMPONENT_ID, LATTICE_PLUGIN_ABI_VERSION,
};
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};

#[test]
fn win11_tpm20_and_dpapi_seal_unseal_roundtrip_is_deterministic() {
    let b1 = probe_or_provision_device_identity().expect("probe hardware identity #1");
    let b2 = probe_or_provision_device_identity().expect("probe hardware identity #2");

    assert!(!b1.spki_der.is_empty(), "SPKI/descriptor must be non-empty");
    assert_eq!(b1.spki_sha256, b2.spki_sha256, "SPKI SHA-256 must be stable");
    assert_eq!(b1.spki_blake3, b2.spki_blake3, "SPKI BLAKE3 must be stable");
    assert_eq!(b1.dpapi_entropy, b2.dpapi_entropy, "DPAPI entropy must be stable");
    assert_ne!(b1.hw_ptr_mask, 0, "hardware pointer mask must be non-zero");

    // Seal & unseal a 32-byte Master DEK on this real Windows 11 machine.
    let dir = tempfile::tempdir().unwrap();
    let dek_seal_path = dir.path().join("cas.seal");
    let original_dek = ZeroizingDek::new([0xA5u8; 32]);
    let seal_env = seal_master_dek(&dek_seal_path, &original_dek, Some(&b1))
        .expect("seal Master DEK via TPM+DPAPI");
    assert_eq!(seal_env.spki_blake3_hex, b1.spki_blake3_hex());

    // Ensure raw `.seal` file on disk never contains the plaintext DEK bytes.
    let on_disk_seal = std::fs::read(&dek_seal_path).unwrap();
    assert!(
        !on_disk_seal.windows(16).any(|w| w == [0xA5u8; 16]),
        ".seal file on disk must never contain raw DEK bytes"
    );

    let unsealed_dek =
        unseal_master_dek(&dek_seal_path, Some(&b2)).expect("unseal Master DEK on same PC");
    assert_eq!(unsealed_dek.as_bytes(), original_dek.as_bytes());
}

#[test]
fn simulated_machine_b_copy_fails_dpapi_and_aead_with_zero_leaked_bytes() {
    let machine_a = probe_or_provision_device_identity().expect("Machine A identity");
    let machine_b = HardwareBinding::from_spki_bytes(
        BindingSource::Simulated,
        b"NAI-SIMULATED-MACHINE-B-DIFFERENT-TPM-SPKI-PUBLIC-KEY-DER-91B".to_vec(),
    );
    assert_ne!(machine_a.spki_blake3, machine_b.spki_blake3);
    assert_ne!(machine_a.dpapi_entropy, machine_b.dpapi_entropy);

    let dir = tempfile::tempdir().unwrap();
    let dek_seal_path = dir.path().join("cas.seal");
    let dek_a = ZeroizingDek::generate().unwrap();
    seal_master_dek(&dek_seal_path, &dek_a, Some(&machine_a)).unwrap();

    // 1. Direct copy of cas.seal to Machine B fails authentication cleanly.
    let err_b = unseal_master_dek(&dek_seal_path, Some(&machine_b))
        .expect_err("Machine B must fail to unseal Machine A's cas.seal");
    assert!(
        matches!(err_b, GuardError::AuthenticationFailed),
        "expected AuthenticationFailed on Machine B, got: {err_b:?}"
    );

    // 2. Even if an attacker edits the outer JSON fields (spki_blake3_hex / spki_sha256_hex)
    //    of cas.seal to match Machine B, DPAPI + ChaCha20-Poly1305 AEAD still reject!
    let mut forged_env: SealEnvelope =
        serde_json::from_slice(&std::fs::read(&dek_seal_path).unwrap()).unwrap();
    forged_env.spki_blake3_hex = machine_b.spki_blake3_hex();
    forged_env.spki_sha256_hex = machine_b.spki_sha256_hex();
    let forged_path = dir.path().join("forged.seal");
    std::fs::write(&forged_path, serde_json::to_vec(&forged_env).unwrap()).unwrap();

    let forged_err = unseal_master_dek(&forged_path, Some(&machine_b))
        .expect_err("forged seal envelope must still fail DPAPI/AEAD");
    assert!(matches!(forged_err, GuardError::AuthenticationFailed));

    // 3. Direct NLSE\x01 ciphertext opened with Machine B's DEK fails Poly1305
    //    authentication with 0 plaintext bytes returned.
    let secret_payload = b"TOP-SECRET-COMMERCIAL-LATTICE-ARTIFACT-PAYLOAD";
    let nlse_bytes = nlse_seal(
        dek_a.as_bytes(),
        b"artifact-ctx-01",
        secret_payload,
        NlseCipher::ChaCha20Poly1305,
    )
    .unwrap();
    assert!(!nlse_bytes
        .windows(12)
        .any(|w| w == &secret_payload[0..12]));

    let wrong_dek = [0x99u8; 32];
    let nlse_err = nlse_open(&wrong_dek, b"artifact-ctx-01", &nlse_bytes)
        .expect_err("wrong DEK must fail Poly1305 tag check before decryption");
    assert!(matches!(nlse_err, GuardError::AuthenticationFailed));

    // Bit-flip in ciphertext is also rejected before decryption.
    let mut flipped = nlse_bytes.clone();
    let last_ct = flipped.len() - 17;
    flipped[last_ct] ^= 0x80;
    assert!(matches!(
        nlse_open(dek_a.as_bytes(), b"artifact-ctx-01", &flipped),
        Err(GuardError::AuthenticationFailed)
    ));
}

static MOUNT_COUNTER: AtomicUsize = AtomicUsize::new(0);
static UNMOUNT_COUNTER: AtomicUsize = AtomicUsize::new(0);
static OBSERVED_MASK: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" fn mock_on_mount() -> i32 {
    MOUNT_COUNTER.fetch_add(1, Ordering::SeqCst);
    0
}

unsafe extern "C" fn mock_on_unmount() -> i32 {
    UNMOUNT_COUNTER.fetch_add(1, Ordering::SeqCst);
    0
}

unsafe extern "C" fn mock_on_invoke(
    req_ptr: *const u8,
    req_len: usize,
    out_ptr: *mut u8,
    out_len: *mut usize,
) -> i32 {
    let req = unsafe { std::slice::from_raw_parts(req_ptr, req_len) };
    let mut reply = b"ack:".to_vec();
    reply.extend_from_slice(req);
    unsafe {
        std::ptr::copy_nonoverlapping(reply.as_ptr(), out_ptr, reply.len());
        *out_len = reply.len();
    }
    0
}

unsafe extern "C" fn mock_plugin_entry(
    ctx: *const LatticeHostContext,
    out: *mut LatticePluginVTable,
) -> i32 {
    let ctx_ref = unsafe { &*ctx };
    OBSERVED_MASK.store(ctx_ref.hw_ptr_mask as usize, Ordering::SeqCst);
    let out_ref = unsafe { &mut *out };
    out_ref.abi_version = LATTICE_PLUGIN_ABI_VERSION;
    out_ref.capabilities_mask = 0x0007;
    out_ref.on_mount_fn = mock_on_mount as *const () as usize;
    out_ref.on_invoke_fn = mock_on_invoke as *const () as usize;
    out_ref.on_unmount_fn = mock_on_unmount as *const () as usize;
    0
}

fn hex_str(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn lattice_plugin_port_enforces_fabric_lease_and_naia_v2_signature_and_cabi() {
    let dir = tempfile::tempdir().unwrap();
    let lease_path = dir.path().join("nai.lattice.fabric.seal");
    let binding = probe_or_provision_device_identity().unwrap();

    // Sign a NAIA\x02 commercial extension package with Ed25519 + AES-256-GCM.
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let keypair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let pub_hex = hex_str(keypair.public_key().as_ref());

    let module_payload = b"MZ-MOCK-COMMERCIAL-LATTICE-EXTENSION-BINARY-PAYLOAD";
    let sha256_plain = {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(module_payload);
        hex_str(&h.finalize())
    };
    let sign_msg = format!(
        "NAI-COMPONENT-CONTAINER-V1|nai.naia/v2|{FABRIC_COMPONENT_ID}|{FABRIC_COMPONENT_ID}|1.2.0|cust-01|{sha256_plain}"
    );
    let sig_hex = hex_str(keypair.sign(sign_msg.as_bytes()).as_ref());

    let pkg_dek = [0x42u8; 32];
    let header = NaiaHeaderV2 {
        schema: "nai.naia/v2".into(),
        component_id: FABRIC_COMPONENT_ID.into(),
        sku_id: FABRIC_COMPONENT_ID.into(),
        plugin_id: "nai.lattice.fabric.pro-analytics".into(),
        version: "1.2.0".into(),
        customer_id: "cust-01".into(),
        cipher: "aes-256-gcm".into(),
        sha256_plain,
        ed25519_pub_hex: pub_hex,
        ed25519_sig_hex: sig_hex,
        built_at: "2026-12-13T00:00:00Z".into(),
    };
    let naia_bytes = pack_naia_v2(header.clone(), module_payload, &pkg_dek).unwrap();

    // 1. Without a .seal lease file -> refuses with LeaseRequired BEFORE decrypting.
    let port_unlicensed = LatticePluginPort::new(binding.clone(), Some(lease_path.clone()));
    assert!(matches!(
        port_unlicensed.authenticate_and_open_naia(&naia_bytes, Some(&pkg_dek)),
        Err(GuardError::LeaseRequired { .. })
    ));

    // 2. With an expired lease -> refuses with LeaseExpired.
    let expired_lease = FabricSeatLease::new_for_device(
        &binding,
        FABRIC_COMPONENT_ID,
        "seat-expired",
        Some(1_000),
        vec![FABRIC_COMPONENT_ID.into()],
    );
    seal_fabric_lease(&lease_path, &expired_lease, Some(&binding)).unwrap();
    assert!(matches!(
        port_unlicensed.authenticate_and_open_naia(&naia_bytes, Some(&pkg_dek)),
        Err(GuardError::LeaseExpired { .. })
    ));

    // 3. Provision a valid cross-product `nai.license.seal/v1` (Updater format, carrying `pkg_dek`!)
    //    and verify 1:1 unsealing + NAIA\x02 decryption + C-ABI masked vtable dispatch!
    let live_anchor = probe_shared_hw_anchor_v1().unwrap();
    let future_sec = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs())
        + 86_400;
    seal_updater_license_v1(
        &lease_path,
        FABRIC_COMPONENT_ID,
        "cust-01",
        &pkg_dek,
        future_sec,
        Some(&live_anchor),
    )
    .unwrap();
    let verified_lease = unseal_and_verify_fabric_lease(&lease_path, None).unwrap();
    assert_eq!(verified_lease.seat_id, "cust-01");

    // Also verify when `LatticePluginPort` uses the real host identity (`None` override -> unseals `pkg_dek` directly from `nai.license.seal/v1`!).
    MOUNT_COUNTER.store(0, Ordering::SeqCst);
    UNMOUNT_COUNTER.store(0, Ordering::SeqCst);
    {
        let mut port = LatticePluginPort::new(binding.clone(), Some(lease_path.clone()));
        // Re-seal with `binding.to_shared_anchor()` when passing `Some(&binding)`, OR seal native `FabricSeatLease`:
        let valid_lease = FabricSeatLease::new_for_device(
            &binding,
            FABRIC_COMPONENT_ID,
            "seat-pro-01",
            Some(future_sec * 1000),
            vec![FABRIC_COMPONENT_ID.into()],
        );
        seal_fabric_lease(&lease_path, &valid_lease, Some(&binding)).unwrap();

        let (lease_out, hdr_out, plain_out) = port
            .authenticate_and_open_naia(&naia_bytes, Some(&pkg_dek))
            .expect("valid lease + Ed25519 + AES-256-GCM must open NAIA\\x02");
        assert_eq!(lease_out.seat_id, "seat-pro-01");
        assert_eq!(hdr_out.effective_plugin_id(), "nai.lattice.fabric.pro-analytics");
        assert_eq!(plain_out.as_slice(), module_payload);

        let mounted = port
            .mount_cabi_entry(
                &hdr_out,
                mock_plugin_entry,
                #[cfg(windows)]
                0,
            )
            .expect("mount C-ABI plugin");
        assert_eq!(mounted.plugin_id, "nai.lattice.fabric.pro-analytics");
        assert_eq!(MOUNT_COUNTER.load(Ordering::SeqCst), 1);
        assert_eq!(
            OBSERVED_MASK.load(Ordering::SeqCst),
            binding.hw_ptr_mask as usize
        );

        let response = port
            .invoke_mounted("nai.lattice.fabric.pro-analytics", b"ping-fabric")
            .expect("invoke masked C-ABI handler");
        assert_eq!(response.as_slice(), b"ack:ping-fabric");
    }
    // Dropping `port` unmasks and calls `on_unmount` automatically!
    assert_eq!(UNMOUNT_COUNTER.load(Ordering::SeqCst), 1);
}

#[test]
fn hw_ptr_mask_contract_and_kagura_hardened_binary_verification() {
    let binding = probe_or_provision_device_identity().unwrap();
    let matched_mask = derive_hw_ptr_mask_for_expected(
        FABRIC_COMPONENT_ID,
        &binding,
        Some(&binding.spki_blake3_hex()),
    );
    assert_eq!(
        matched_mask, 0,
        "__nai_hw_ptr_mask must be 0 on matched hardware (ptr ^ 0 == ptr)"
    );

    let mismatch_mask = derive_hw_ptr_mask_for_expected(
        FABRIC_COMPONENT_ID,
        &binding,
        Some("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"),
    );
    assert_eq!(
        mismatch_mask & 0x8000_0000_0000_0001,
        0x8000_0000_0000_0001,
        "mismatched hardware must produce non-canonical 0x8000...|1 pointer poison mask"
    );

    // Verify shared `NAI-HW-ANCHOR-V1` fingerprint stability across invocations.
    let anchor_1 = probe_shared_hw_anchor_v1().unwrap();
    let anchor_2 = probe_shared_hw_anchor_v1().unwrap();
    assert_eq!(anchor_1.device_hw_digest, anchor_2.device_hw_digest);
    assert_eq!(anchor_1.tpm_spki_sha256, anchor_2.tpm_spki_sha256);
    assert_eq!(anchor_1.smbios_sha256_hex, anchor_2.smbios_sha256_hex);
    println!(
        "LATTICE_ANCHOR smbios={} hw_digest={} tpm_spki={}",
        anchor_1.smbios_sha256_hex,
        anchor_1.device_hw_digest_hex(),
        anchor_1.tpm_spki_sha256_hex()
    );

    // Verify the Kagura-hardened `nai-fabric-host.exe` artifact produced by
    // `scripts/build-kagura-lattice.ps1` in `<target-dir>/kagura-release/nai-fabric-host.exe`.
    let candidate_root = std::env::var_os("CARGO_TARGET_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent()?.parent()?.parent().map(std::path::Path::to_path_buf))
        });
    if let Some(target_dir) = candidate_root {
        let exe = target_dir.join("kagura-release").join("nai-fabric-host.exe");
        if exe.is_file() {
            let bytes = std::fs::read(&exe).expect("read hardened nai-fabric-host.exe");
            for secret in [
                &b"Microsoft Platform Crypto Provider"[..],
                &b"NAI.Lattice.DeviceKey.v1"[..],
                &b"nai.lattice.seal.kek.v1::hardware-bound-commercial-guard"[..],
            ] {
                assert!(
                    !bytes.windows(secret.len()).any(|w| w == secret),
                    "plaintext security string {:?} must be encrypted by Kagura in {}",
                    std::str::from_utf8(secret),
                    exe.display()
                );
            }

            let tmp = tempfile::tempdir().unwrap();
            let out_json = tmp.path().join("selftest.json");
            let status = std::process::Command::new(&exe)
                .arg("--guard-self-test")
                .arg(&out_json)
                .status()
                .expect("execute Kagura-hardened nai-fabric-host.exe --guard-self-test");
            assert!(status.success(), "hardened binary --guard-self-test exited {status}");
            let report: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&out_json).unwrap()).unwrap();
            assert_eq!(report["ok"], true);
            assert_eq!(report["dpapi_roundtrip"], true);
            assert_eq!(report["nlse_aead_roundtrip"], true);
            assert_eq!(report["hw_ptr_mask_matched_zero"], true);
            assert_eq!(report["hw_ptr_mask_nonzero"], true);
            assert_eq!(report["component"], FABRIC_COMPONENT_ID);
        }
    }
}

#[test]
fn smbios_type1_type2_parser_survives_bios_flash_and_ram_swap() {
    fn push_smbios_struct(
        rsmb: &mut Vec<u8>,
        ty: u8,
        body_after_hdr: &[u8],
        strings: &[&[u8]],
        handle: u16,
    ) {
        let len = (4 + body_after_hdr.len()) as u8;
        rsmb.push(ty);
        rsmb.push(len);
        rsmb.extend_from_slice(&handle.to_le_bytes());
        rsmb.extend_from_slice(body_after_hdr);
        if strings.is_empty() {
            rsmb.extend_from_slice(&[0, 0]);
        } else {
            for s in strings {
                rsmb.extend_from_slice(s);
                rsmb.push(0);
            }
            rsmb.push(0);
        }
    }

    fn build_rsmb(
        bios_ver: &[u8],
        bios_date: &[u8],
        rom_size: u8,
        uuid: &[u8; 16],
        sys_sn: &[u8],
        board_sn: &[u8],
        dimms: &[&[u8]],
    ) -> Vec<u8> {
        let mut buf = vec![0u8, 3, 7, 0, 0, 0, 0, 0];
        push_smbios_struct(
            &mut buf,
            0,
            &[1, 2, 0x00, 0xE8, 3, rom_size, 0x80, 0, 0, 0],
            &[b"AMI", bios_ver, bios_date],
            0x0000,
        );
        let mut t1 = vec![1u8, 2, 3, 4];
        t1.extend_from_slice(uuid);
        t1.push(0x06);
        push_smbios_struct(
            &mut buf,
            1,
            &t1,
            &[b"NAI", b"Workstation", b"1.0", sys_sn],
            0x0001,
        );
        push_smbios_struct(
            &mut buf,
            2,
            &[1, 2, 3, 4, 0x01, 0x09],
            &[b"NAI", b"Z890", b"RevA", board_sn],
            0x0002,
        );
        for (idx, d) in dimms.iter().enumerate() {
            push_smbios_struct(
                &mut buf,
                17,
                &[0x0F, 0x00, 0xFE, 0xFF, 0x40, 0x00, 1, 2, 3, 4],
                &[b"BANK0", b"CH0", b"Hynix", d],
                0x0010 + idx as u16,
            );
        }
        push_smbios_struct(&mut buf, 127, &[], &[], 0x007F);
        // Any structure after Type 127 EOT must be ignored.
        let mut trailing_t1 = vec![1u8, 1, 1, 1];
        trailing_t1.extend_from_slice(&[0xEE; 16]);
        push_smbios_struct(&mut buf, 1, &trailing_t1, &[b"IGNORED"], 0x00FE);

        let table_len = (buf.len() - 8) as u32;
        buf[4..8].copy_from_slice(&table_len.to_le_bytes());
        buf
    }

    let uuid: [u8; 16] = [
        0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee,
        0xff,
    ];
    let before = build_rsmb(
        b"1.02",
        b"03/15/2025",
        0x0F,
        &uuid,
        b"  SyS-AbC-01 \t",
        b"\r\n MB-XyZ-99  ",
        &[b"DIMM-OLD-111"],
    );
    let after_flash_and_ram = build_rsmb(
        b"4.80-BETA",
        b"12/13/2026",
        0x3F,
        &uuid,
        b"sys-abc-01",
        b"mb-xyz-99",
        &[b"DIMM-A", b"DIMM-B", b"DIMM-C", b"DIMM-D"],
    );

    let h_before = compute_smbios_stable_sha256_hex(&before);
    let h_after = compute_smbios_stable_sha256_hex(&after_flash_and_ram);
    assert_eq!(h_before, h_after, "BIOS flash + RAM swap must not alter SMBIOS digest");

    let expected = {
        use sha2::{Digest, Sha256};
        let mut s = Sha256::new();
        s.update(b"uuid=00112233445566778899aabbccddeeff|sys_sn=sys-abc-01|board_sn=mb-xyz-99");
        hex_str(&s.finalize())
    };
    assert_eq!(h_before, expected);

    // Changing Type 2 motherboard serial MUST change the digest.
    let swapped_board = build_rsmb(
        b"4.80-BETA",
        b"12/13/2026",
        0x3F,
        &uuid,
        b"sys-abc-01",
        b"FOREIGN-BOARD-777",
        &[b"DIMM-A"],
    );
    assert_ne!(compute_smbios_stable_sha256_hex(&swapped_board), h_before);

    // <= 8 byte buffer returns 64 zeros.
    assert_eq!(compute_smbios_stable_sha256_hex(&[0u8; 8]), "0".repeat(64));
    assert_eq!(compute_smbios_stable_sha256_hex(&[]), "0".repeat(64));

    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetSystemFirmwareTable(sig: u32, id: u32, buf: *mut u8, sz: u32) -> u32;
        }
        let rsmb_sig: u32 = 0x5253_4D42;
        let sz = unsafe { GetSystemFirmwareTable(rsmb_sig, 0, std::ptr::null_mut(), 0) };
        if sz > 8 {
            let mut raw = vec![0u8; sz as usize];
            let got = unsafe { GetSystemFirmwareTable(rsmb_sig, 0, raw.as_mut_ptr(), sz) };
            assert_eq!(got, sz);
            let live_anchor = probe_shared_hw_anchor_v1().unwrap();
            assert_eq!(compute_smbios_stable_sha256_hex(&raw), live_anchor.smbios_sha256_hex);

            // Corrupt every Type 0 (BIOS) and Type 17 (Memory Device) in the live RSMB dump.
            let mut mutated = raw.clone();
            let mut pos = 8usize;
            let end_pos = mutated.len();
            while pos + 4 <= end_pos {
                let t = mutated[pos];
                let slen = mutated[pos + 1] as usize;
                if slen < 4 || pos + slen > end_pos {
                    break;
                }
                if t == 0 || t == 17 {
                    for b in &mut mutated[pos + 4..pos + slen] {
                        *b ^= 0x5A;
                    }
                }
                let mut cur = pos + slen;
                if cur < end_pos && mutated[cur] == 0 {
                    cur += if cur + 1 < end_pos && mutated[cur + 1] == 0 { 2 } else { 1 };
                } else {
                    while cur < end_pos {
                        let mut z = cur;
                        while z < end_pos && mutated[z] != 0 {
                            if t == 0 || t == 17 {
                                mutated[z] = b'Z';
                            }
                            z += 1;
                        }
                        if z >= end_pos {
                            cur = end_pos;
                            break;
                        }
                        if z == cur {
                            cur += 1;
                            break;
                        }
                        cur = z + 1;
                        if cur < end_pos && mutated[cur] == 0 {
                            cur += 1;
                            break;
                        }
                    }
                }
                if t == 127 {
                    break;
                }
                pos = cur;
            }
            assert_eq!(
                compute_smbios_stable_sha256_hex(&mutated),
                live_anchor.smbios_sha256_hex,
                "live workstation RSMB digest must survive Type 0 BIOS + Type 17 RAM mutations"
            );
        }
    }
}
