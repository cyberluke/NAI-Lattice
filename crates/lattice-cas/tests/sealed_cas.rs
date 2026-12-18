//! End-to-end tests for hardware-bound `"NLSE\x01"` Sealed CAS / Segment Encryption:
//! 1. Real Win11 TPM 2.0 + Win32 DPAPI sealing & transparent read/range/verify/report.
//! 2. 100% backwards-compatible read of pre-existing unencrypted CAS blobs alongside
//!    newly sealed `"NLSE\x01"` blobs.
//! 3. Simulated Machine-B directory copy failing AEAD authentication with `0`
//!    plaintext bytes leaked (plus cross-hash file-swap attack rejection).

use nai_lattice_cas::{cas_report, CasError, ObjectStore, NLSE_MAGIC};
use nai_lattice_guard::{
    probe_or_provision_device_identity, BindingSource, GuardError, HardwareBinding,
};

#[test]
fn real_tpm_dpapi_sealed_cas_roundtrip_and_segment_encryption() {
    let dir = tempfile::tempdir().unwrap();
    let cas_root = dir.path().join("cas");
    let store = ObjectStore::open_sealed(cas_root.clone(), None)
        .expect("provision & open hardware-sealed CAS on Win11");
    assert!(store.is_sealing_enabled());
    assert!(cas_root.join("cas.seal").is_file());

    let secret_artifact =
        b"CONFIDENTIAL-COMMERCIAL-MODEL-WEIGHTS-AND-GRAPH-SNAPSHOT-DO-NOT-LEAK-PLAIN";
    let hash = store
        .put(
            secret_artifact,
            "application/octet-stream",
            "model-shard",
            "sealed-cas-test",
        )
        .expect("put sealed artifact");
    let hash_hex = hash.as_hex().to_string();

    // Canonical identity is still whole-object BLAKE3 of the logical plaintext.
    assert_eq!(hash_hex, blake3::hash(secret_artifact).to_hex().as_str());

    // On-disk bytes MUST begin with `NLSE\x01` and MUST NOT expose plaintext substrings.
    let raw_on_disk = std::fs::read(store.object_path_for(&hash_hex)).unwrap();
    assert_eq!(&raw_on_disk[0..5], &NLSE_MAGIC);
    assert_eq!(raw_on_disk.len(), secret_artifact.len() + 76);
    assert!(
        !raw_on_disk
            .windows(16)
            .any(|w| w == &secret_artifact[0..16]),
        "on-disk CAS file must never contain plaintext bytes"
    );

    // Transparent read, verify, open, open_range, and cas_report on this machine.
    assert!(store.verify(&hash_hex).unwrap());
    let decrypted = store.read(&hash_hex).unwrap();
    assert_eq!(decrypted.as_slice(), secret_artifact);

    let opened = store.open(&hash_hex).unwrap();
    assert_eq!(opened.size, secret_artifact.len() as u64);

    let range = store.open_range(&hash_hex, 13, 33).unwrap();
    assert_eq!(range.data.as_slice(), &secret_artifact[13..33]);

    // Reopening via plain `ObjectStore::new(cas_root)` auto-detects `cas.seal` and unlocks!
    let reopened = ObjectStore::new(cas_root.clone()).unwrap();
    assert!(reopened.is_sealing_enabled());
    assert_eq!(reopened.read(&hash_hex).unwrap(), secret_artifact);

    // `cas_report` recognizes NLSE\x01 logical size and reports 0 corrupt entries.
    let report = cas_report(&cas_root).unwrap();
    assert_eq!(report.objects, 1);
    assert_eq!(report.manifests, 1);
    assert_eq!(report.total_bytes, secret_artifact.len() as u64);
    assert!(
        report.corrupt_index.is_empty(),
        "corrupt_index must be empty, got: {:?}",
        report.corrupt_index
    );

    // Segment sealing / opening roundtrip.
    let raw_seg = b"NAIZ-LEDGER-SEGMENT-BLOCK-CONFIDENTIAL-EVENTS";
    let sealed_seg = store.seal_segment("seg-000001", raw_seg).unwrap();
    assert_eq!(&sealed_seg[0..5], &NLSE_MAGIC);
    assert_eq!(
        store.open_segment("seg-000001", &sealed_seg).unwrap(),
        raw_seg
    );
}

#[test]
fn backwards_compatible_unencrypted_cas_blobs_coexist_100_percent() {
    let dir = tempfile::tempdir().unwrap();
    let cas_root = dir.path().join("cas");

    // Step 1: Write legacy unencrypted blobs before sealing is enabled.
    let legacy_store = ObjectStore::new(cas_root.clone()).unwrap();
    assert!(!legacy_store.is_sealing_enabled());
    let legacy_data = b"existing unencrypted workspace artifact from live v1/cas";
    let legacy_hash = legacy_store
        .put(legacy_data, "text/plain", "legacy-note", "pre-seal")
        .unwrap()
        .0;
    assert_eq!(
        std::fs::read(legacy_store.object_path_for(&legacy_hash)).unwrap(),
        legacy_data
    );

    // Step 2: Enable hardware-bound sealing on the SAME CAS root and write new sealed blobs.
    let sealed_store = ObjectStore::open_sealed(cas_root.clone(), None).unwrap();
    assert!(sealed_store.is_sealing_enabled());

    let new_secret = b"newly written commercial sealed blob after upgrade";
    let new_hash = sealed_store
        .put(new_secret, "application/octet-stream", "sealed-blob", "post-seal")
        .unwrap()
        .0;
    assert_eq!(
        &std::fs::read(sealed_store.object_path_for(&new_hash)).unwrap()[0..5],
        &NLSE_MAGIC
    );

    // Both the pre-existing unencrypted blob AND the newly sealed blob read, range-read,
    // verify, deduplicate, and pass `cas_report` seamlessly!
    assert!(sealed_store.verify(&legacy_hash).unwrap());
    assert_eq!(sealed_store.read(&legacy_hash).unwrap(), legacy_data);
    assert_eq!(
        sealed_store.open_range(&legacy_hash, 9, 20).unwrap().data,
        &legacy_data[9..20]
    );

    assert!(sealed_store.verify(&new_hash).unwrap());
    assert_eq!(sealed_store.read(&new_hash).unwrap(), new_secret);
    assert_eq!(
        sealed_store.open_range(&new_hash, 6, 18).unwrap().data,
        &new_secret[6..18]
    );

    let report = cas_report(&cas_root).unwrap();
    assert_eq!(report.objects, 2);
    assert_eq!(report.manifests, 2);
    assert!(report.corrupt_index.is_empty());
}

#[test]
fn machine_b_copied_cas_directory_and_swapped_blobs_fail_closed_zero_leak() {
    let dir = tempfile::tempdir().unwrap();
    let cas_root = dir.path().join("cas");

    let machine_a = probe_or_provision_device_identity().unwrap();
    let store_a = ObjectStore::open_sealed(cas_root.clone(), Some(&machine_a)).unwrap();

    let payload_1 = b"PROPRIETARY-PIPELINE-BLUEPRINT-A";
    let payload_2 = b"PROPRIETARY-PIPELINE-BLUEPRINT-B";
    let h1 = store_a
        .put(payload_1, "application/json", "blueprint", "machine-a")
        .unwrap()
        .0;
    let h2 = store_a
        .put(payload_2, "application/json", "blueprint", "machine-a")
        .unwrap()
        .0;

    // Simulate copying `%LOCALAPPDATA%\NAI\Lattice\v1\cas` to Machine B.
    let machine_b = HardwareBinding::from_spki_bytes(
        BindingSource::Simulated,
        b"MACHINE-B-FOREIGN-MOTHERBOARD-AND-TPM-KEY".to_vec(),
    );
    let store_b = ObjectStore::open_with_binding(cas_root.clone(), &machine_b).unwrap();
    assert!(
        !store_b.is_sealing_enabled(),
        "Machine B must enter Locked state when cas.seal fails TPM/DPAPI unseal"
    );

    // Every read/open/open_range/verify on Machine B fails closed with AuthenticationFailed!
    for op_err in [
        store_b.read(&h1).unwrap_err(),
        store_b.open(&h1).err().unwrap(),
        store_b.open_range(&h1, 0, 8).err().unwrap(),
        store_b.verify(&h1).unwrap_err(),
    ] {
        assert!(
            matches!(op_err, CasError::Sealed(GuardError::AuthenticationFailed)),
            "expected Sealed(AuthenticationFailed) on Machine B, got: {op_err:?}"
        );
    }

    // Even on Machine A, swapping object h2's ciphertext onto object h1's path is caught
    // by per-hash HKDF/BLAKE3 subkey + context_id AAD binding!
    let h2_bytes = std::fs::read(store_a.object_path_for(&h2)).unwrap();
    std::fs::write(store_a.object_path_for(&h1), &h2_bytes).unwrap();
    assert!(matches!(
        store_a.read(&h1),
        Err(CasError::Sealed(GuardError::AuthenticationFailed))
    ));
}
