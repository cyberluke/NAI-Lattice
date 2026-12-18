//! Emits a real Win11 TPM 2.0 + DPAPI hardware-sealed `cas.seal` + `"NLSE\x01"`
//! CAS object into `<out_dir>` for physical Machine-B (`192.168.1.19`) copy-rejection
//! verification, verifying local roundtrip and 0-byte plaintext exposure on disk.

use std::path::PathBuf;

use nai_lattice_cas::{ObjectStore, NLSE_MAGIC};
use nai_lattice_guard::{probe_or_provision_device_identity, probe_shared_hw_anchor_v1};

fn main() {
    let out_arg = std::env::args()
        .nth(1)
        .expect("usage: emit_sealed_cas_bundle <out_dir>");
    let out_dir = PathBuf::from(out_arg);
    let cas_root = out_dir.join("lattice-cas");
    std::fs::create_dir_all(&cas_root).expect("create cas_root");

    let binding = probe_or_provision_device_identity().expect("probe Lattice device identity");
    let anchor = probe_shared_hw_anchor_v1().expect("probe shared NAI-HW-ANCHOR-V1");

    let store = ObjectStore::open_sealed(cas_root.clone(), Some(&binding))
        .expect("open_sealed CAS on Machine A");
    assert!(store.is_sealing_enabled(), "CAS sealing must be active");

    let confidential_payload =
        b"NAI-LATTICE-COMMERCIAL-GRAPH-BLUEPRINT-CONFIDENTIAL-MACHINE-A-ONLY-V284";
    let hash = store
        .put(
            confidential_payload,
            "application/octet-stream",
            "blueprint",
            "machine-b-verify",
        )
        .expect("seal CAS object");
    let hash_hex = hash.as_hex().to_string();

    let obj_path = store.object_path_for(&hash_hex);
    let seal_path = cas_root.join("cas.seal");
    let raw_disk = std::fs::read(&obj_path).expect("read raw NLSE disk file");
    assert_eq!(&raw_disk[0..5], &NLSE_MAGIC, "missing NLSE\\x01 magic");
    assert!(
        !raw_disk
            .windows(16)
            .any(|w| w == &confidential_payload[0..16]),
        "plaintext leaked in on-disk NLSE blob"
    );

    let roundtrip = store.read(&hash_hex).expect("Machine A read sealed CAS");
    assert_eq!(roundtrip.as_slice(), confidential_payload);

    let flat_nlse = out_dir.join(format!("{hash_hex}.nlse"));
    let flat_cas_seal = out_dir.join("cas.seal");
    std::fs::copy(&obj_path, &flat_nlse).expect("copy flat .nlse");
    std::fs::copy(&seal_path, &flat_cas_seal).expect("copy flat cas.seal");

    let summary = serde_json::json!({
        "ok": true,
        "bindingSource": binding.source.as_str(),
        "latticeSpkiSha256": binding.spki_sha256_hex(),
        "latticeSpkiBlake3": binding.spki_blake3_hex(),
        "sharedSmbiosSha256": anchor.smbios_sha256_hex,
        "sharedDeviceHwDigest": anchor.device_hw_digest_hex(),
        "sharedTpmSpkiSha256": anchor.tpm_spki_sha256_hex(),
        "objectHashHex": hash_hex,
        "logicalPlainBytes": confidential_payload.len(),
        "physicalNlseBytes": raw_disk.len(),
        "casSealPath": flat_cas_seal.to_string_lossy(),
        "nlseBlobPath": flat_nlse.to_string_lossy(),
        "machineARoundtripOk": true,
        "zeroPlaintextOnDisk": true,
    });
    println!("{}", summary);
}
