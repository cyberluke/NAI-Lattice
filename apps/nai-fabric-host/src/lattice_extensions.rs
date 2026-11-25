//! Installed analytical extensions (`nai.module.v1`).
//!
//! The dashboard bundle is embedded and immutable; vendor modules are not. This
//! module is the host half of the extension contract:
//!
//! * discover installed packages under the per-user extensions root
//!   (`%LOCALAPPDATA%\NAI\Lattice\extensions`, overridable with
//!   `NAI_LATTICE_EXTENSIONS_DIR` for tests/QA);
//! * verify every declared SHA-256 before the shell may load a module;
//! * serve only manifest-declared files, with traversal protection, an
//!   extension-specific CSP that forbids network egress, and no directory
//!   listing.
//!
//! Installation itself is an installer/NAI OS responsibility, not a dashboard
//! mutation. The catalog reports state; it never changes files on disk.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ring::signature::{UnparsedPublicKey, ED25519};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) const CATALOG_SCHEMA: &str = "nai.extensions.catalog.v1";
pub(crate) const MANIFEST_NAME: &str = "module.json";
const MANIFEST_SCHEMA: &str = "nai.module.v1";
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
const MAX_SIGNATURE_BYTES: u64 = 16 * 1024;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 256;
const CACHE_TTL: Duration = Duration::from_secs(3);
const SIGNATURE_NAME: &str = "module.sig";
const SIGNATURE_SCHEMA: &str = "nai.module.signature.v1";

/// Independent identity for the sandbox bridge/SDK contract. It is deliberately
/// not the host version or the dashboard version: those move independently.
pub(crate) const SDK_PROTOCOL: &str = "nai.module.sdk.v1";
pub(crate) const SDK_VERSION: u32 = 1;

/// Capabilities a manifest may request from the shell. This is the host/shell
/// allowlist; an unknown value invalidates the manifest instead of being
/// silently granted.
pub(crate) const MODULE_CAPABILITIES: &[&str] = &[
    "telemetry.read",
    "telemetry.subscribe",
    "fdc3.broadcast",
    "fdc3.intent",
    "investigation.read",
    "investigation.control",
    "workspace.config",
    "catalog.open",
    "ticker.read",
    "ticker.control",
];

/// The host-side identity used to decide extension compatibility. The native
/// host is authoritative for this decision; the dashboard must consume it.
#[derive(Clone, Debug)]
pub(crate) struct HostIdentity {
    pub version: String,
    pub dashboard_version: String,
    pub sdk_protocol: String,
    pub sdk_version: u32,
    pub manifest_schema: String,
    pub capabilities: Vec<String>,
}

impl HostIdentity {
    pub(crate) fn production() -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION").to_string(),
            dashboard_version: crate::lattice_assets::bundle_version().to_string(),
            sdk_protocol: SDK_PROTOCOL.to_string(),
            sdk_version: SDK_VERSION,
            manifest_schema: MANIFEST_SCHEMA.to_string(),
            capabilities: crate::lattice_dashboard::HOST_FEATURES
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
        }
    }

    fn identity_json(&self) -> Value {
        json!({
            "nativeHost": self.version,
            "dashboardBundle": self.dashboard_version,
            "extensionSdk": {
                "protocol": self.sdk_protocol,
                "version": self.sdk_version,
            },
            "manifestSchema": self.manifest_schema,
            "extensionPackage": "id@version",
            "externalProductRuntime": "manifest.product",
        })
    }

    fn host_json(&self) -> Value {
        json!({
            "version": self.version,
            "dashboardVersion": self.dashboard_version,
            "sdk": {
                "protocol": self.sdk_protocol,
                "version": self.sdk_version,
            },
            "manifestSchema": self.manifest_schema,
            "capabilities": self.capabilities,
            "protocolMin": 1,
            "protocolMax": 1,
            "storageSchema": 1,
        })
    }
}


/// Trusted extension-publisher keys. Publisher authenticity is verified with
/// Ed25519 over the exact `module.json` bytes; this is independent of the
/// per-file SHA-256 integrity map. Rotate by adding a new key id, never by
/// reusing a key id for different bytes.
struct PublisherKey {
    key_id: &'static str,
    vendor_id: &'static str,
    public_key_hex: &'static str,
}

const TRUSTED_PUBLISHER_KEYS: &[PublisherKey] = &[PublisherKey {
    key_id: "nai-lattice-release-2026-11",
    vendor_id: "nanotrik",
    public_key_hex: "c59c5adbfb915787aab05f0363cf1f324c887414daaee6635297aab0f0ef1e47",
}];

/// Per-user extension root. `NAI_LATTICE_EXTENSIONS_DIR` exists for QA and
/// packaged products; production uses the stable per-user location.
pub(crate) fn extensions_root() -> Option<PathBuf> {
    if let Some(value) = std::env::var_os("NAI_LATTICE_EXTENSIONS_DIR") {
        let path = PathBuf::from(value);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }
    std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join("NAI").join("Lattice").join("extensions"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn mtime_ms(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn valid_module_id(value: &str) -> bool {
    let mut parts = value.split('.');
    let first = match parts.next() {
        Some(part) => part,
        None => return false,
    };
    if first.is_empty()
        || !first.starts_with(|c: char| c.is_ascii_lowercase())
        || !first.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        || parts.clone().count() == 0
    {
        return false;
    }
    parts.all(|part| {
        !part.is_empty()
            && part.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    })
}

fn valid_version(value: &str) -> bool {
    if value.is_empty() || value.len() > 64 || value.contains('/') || value.contains('\\') {
        return false;
    }
    let core = value.split('-').next().unwrap_or("");
    let mut parts = core.split('.');
    let (a, b, c) = (parts.next(), parts.next(), parts.next());
    matches!((a, b, c), (Some(a), Some(b), Some(c))
        if !a.is_empty()
            && !b.is_empty()
            && !c.is_empty()
            && a.chars().all(|x| x.is_ascii_digit())
            && b.chars().all(|x| x.is_ascii_digit())
            && c.chars().all(|x| x.is_ascii_digit()))
        && parts.next().is_none()
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '+')
}

/// Package-relative path only. Rejects absolute paths, drive/stream
/// separators, encoded traversal and backslashes before any filesystem call.
fn safe_relative_path(value: &str) -> bool {
    if value.is_empty() || value.len() > 260 {
        return false;
    }
    if value.starts_with('/') || value.starts_with('\\') {
        return false;
    }
    if value.contains('\\') || value.contains(':') || value.contains('%') {
        return false;
    }
    value
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn read_manifest(package_root: &Path) -> Result<(Value, Vec<u8>), String> {
    let path = package_root.join(MANIFEST_NAME);
    let meta = std::fs::metadata(&path).map_err(|error| format!("module.json is unreadable: {error}"))?;
    if !meta.is_file() {
        return Err("module.json is not a file".to_string());
    }
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err("module.json is too large".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|error| format!("module.json is unreadable: {error}"))?;
    let manifest: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("module.json is invalid JSON: {error}"))?;
    Ok((manifest, bytes))
}

struct ManifestFacts {
    id: String,
    version: String,
    entry: String,
    files: Vec<(String, String)>,
    min_lattice_version: String,
    sdk_protocol: String,
    sdk_min_version: u32,
    required_host_capabilities: Vec<String>,
}

fn manifest_facts(manifest: &Value, dir_id: &str, dir_version: &str) -> Result<ManifestFacts, String> {
    let obj = manifest.as_object().ok_or("manifest must be an object")?;
    let schema = obj.get("schema").and_then(Value::as_str).unwrap_or("");
    if schema != MANIFEST_SCHEMA {
        return Err(format!("schema must be {MANIFEST_SCHEMA}"));
    }
    let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
    let version = obj.get("version").and_then(Value::as_str).unwrap_or("");
    if !valid_module_id(id) {
        return Err("manifest id is invalid".to_string());
    }
    if !valid_version(version) {
        return Err("manifest version is invalid".to_string());
    }
    if id != dir_id {
        return Err(format!("manifest id {id} does not match directory {dir_id}"));
    }
    if version != dir_version {
        return Err(format!("manifest version {version} does not match directory {dir_version}"));
    }
    let entry = obj.get("entry").and_then(Value::as_str).unwrap_or("");
    if !safe_relative_path(entry) || !entry.ends_with(".html") {
        return Err("manifest entry must be a package-relative .html path".to_string());
    }
    let min_lattice_version = obj
        .get("minLatticeVersion")
        .and_then(Value::as_str)
        .unwrap_or("0.0.0")
        .to_string();
    if crate::activation::compare_versions(&min_lattice_version, &min_lattice_version).is_none() {
        return Err("manifest minLatticeVersion must be semver".to_string());
    }
    let sdk_protocol = match obj.get("sdk") {
        None => SDK_PROTOCOL.to_string(),
        Some(sdk) => {
            let sdk = sdk.as_object().ok_or("manifest sdk must be an object")?;
            sdk.get("protocol")
                .and_then(Value::as_str)
                .unwrap_or(SDK_PROTOCOL)
                .to_string()
        }
    };
    let sdk_min_version = match obj.get("sdk").and_then(|sdk| sdk.get("minVersion")) {
        None => SDK_VERSION,
        Some(value) => value
            .as_u64()
            .filter(|value| *value <= u32::MAX as u64)
            .map(|value| value as u32)
            .ok_or("manifest sdk.minVersion must be a non-negative integer")?,
    };
    let required_host_capabilities = match obj.get("requiresHostCapabilities") {
        None => Vec::new(),
        Some(value) => value
            .as_array()
            .ok_or("manifest requiresHostCapabilities must be an array")?
            .iter()
            .map(|entry| {
                entry
                    .as_str()
                    .filter(|entry| !entry.trim().is_empty())
                    .map(str::to_string)
                    .ok_or("manifest requiresHostCapabilities entries must be strings")
            })
            .collect::<Result<Vec<_>, _>>()?,
    };
    let capabilities = obj
        .get("capabilities")
        .and_then(Value::as_array)
        .ok_or("manifest capabilities is missing")?
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .filter(|entry| MODULE_CAPABILITIES.contains(entry))
                .map(str::to_string)
                .ok_or_else(|| "manifest requests an unknown capability".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(publisher) = obj.get("publisher").and_then(Value::as_object) {
        let vendor_id = obj
            .get("vendor")
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if publisher.get("vendorId").and_then(Value::as_str) != Some(vendor_id) {
            return Err("manifest publisher.vendorId must match vendor.id".to_string());
        }
    }
    let _ = capabilities;
    let integrity = obj
        .get("integrity")
        .and_then(Value::as_object)
        .ok_or("manifest integrity is missing")?;
    if integrity.get("algorithm").and_then(Value::as_str) != Some("sha256") {
        return Err("integrity.algorithm must be sha256".to_string());
    }
    let files_obj = integrity
        .get("files")
        .and_then(Value::as_object)
        .ok_or("integrity.files is missing")?;
    if files_obj.is_empty() {
        return Err("integrity.files is empty".to_string());
    }
    if files_obj.len() > MAX_FILES {
        return Err(format!("integrity.files exceeds {MAX_FILES} files"));
    }
    let mut files = Vec::with_capacity(files_obj.len());
    for (path, digest) in files_obj {
        if !safe_relative_path(path) {
            return Err(format!("integrity path is not package-relative: {path}"));
        }
        let digest = digest.as_str().unwrap_or("");
        if digest.len() != 64 || !digest.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
            return Err(format!("integrity digest for {path} must be 64 lowercase hex characters"));
        }
        files.push((path.clone(), digest.to_string()));
    }
    if !files.iter().any(|(path, _)| path == entry) {
        return Err("entry must be listed in integrity.files".to_string());
    }
    Ok(ManifestFacts {
        id: id.to_string(),
        version: version.to_string(),
        entry: entry.to_string(),
        files,
        min_lattice_version,
        sdk_protocol,
        sdk_min_version,
        required_host_capabilities,
    })
}

struct IntegrityReport {
    verified: bool,
    files_checked: usize,
    error: Option<String>,
}

fn verify_files(package_root: &Path, facts: &ManifestFacts) -> IntegrityReport {
    let mut checked = 0usize;
    for (relative, expected) in &facts.files {
        let path = package_root.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(error) => {
                return IntegrityReport {
                    verified: false,
                    files_checked: checked,
                    error: Some(format!("{relative} is missing: {error}")),
                }
            }
        };
        if !meta.is_file() {
            return IntegrityReport {
                verified: false,
                files_checked: checked,
                error: Some(format!("{relative} is not a file")),
            };
        }
        if meta.len() > MAX_FILE_BYTES {
            return IntegrityReport {
                verified: false,
                files_checked: checked,
                error: Some(format!("{relative} exceeds {MAX_FILE_BYTES} bytes")),
            };
        }
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                return IntegrityReport {
                    verified: false,
                    files_checked: checked,
                    error: Some(format!("{relative} is unreadable: {error}")),
                }
            }
        };
        checked += 1;
        if &sha256_hex(&bytes) != expected {
            return IntegrityReport {
                verified: false,
                files_checked: checked,
                error: Some(format!("{relative} does not match its integrity digest")),
            };
        }
    }
    IntegrityReport {
        verified: true,
        files_checked: checked,
        error: None,
    }
}

struct PublisherReport {
    verified: bool,
    key_id: Option<String>,
    vendor_id: Option<String>,
    error: Option<String>,
}

fn decode_hex(value: &str) -> Option<Vec<u8>> {
    if value.is_empty() || value.len() % 2 != 0 || !value.is_ascii() {
        return None;
    }
    let mut out = Vec::with_capacity(value.len() / 2);
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let pair = std::str::from_utf8(&bytes[index..index + 2]).ok()?;
        out.push(u8::from_str_radix(pair, 16).ok()?);
        index += 2;
    }
    Some(out)
}

/// Publisher authenticity: the detached `module.sig` is an Ed25519 signature
/// over the exact manifest bytes. A package can have perfect file hashes and
/// still fail this check, and vice versa; the catalog reports both separately.
fn verify_publisher(
    package_root: &Path,
    manifest_bytes: &[u8],
    manifest: &Value,
    keys: &[PublisherKey],
) -> PublisherReport {
    let publisher = manifest.get("publisher");
    let key_id = publisher
        .and_then(|value| value.get("keyId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let vendor_id = publisher
        .and_then(|value| value.get("vendorId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let algorithm = publisher
        .and_then(|value| value.get("algorithm"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let Some(key_id_value) = key_id.as_deref() else {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("manifest publisher.keyId is missing".to_string()),
        };
    };
    let Some(vendor_id_value) = vendor_id.as_deref() else {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("manifest publisher.vendorId is missing".to_string()),
        };
    };
    if algorithm != "ed25519" {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("manifest publisher.algorithm must be ed25519".to_string()),
        };
    }
    let Some(trusted) = keys
        .iter()
        .find(|key| key.key_id == key_id_value && key.vendor_id == vendor_id_value)
    else {
        let untrusted = key_id_value.to_string();
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some(format!("publisher key {untrusted} is not trusted")),
        };
    };

    let signature_path = package_root.join(SIGNATURE_NAME);
    let meta = match std::fs::metadata(&signature_path) {
        Ok(meta) => meta,
        Err(error) => {
            return PublisherReport {
                verified: false,
                key_id,
                vendor_id,
                error: Some(format!("module.sig is missing: {error}")),
            }
        }
    };
    if !meta.is_file() || meta.len() > MAX_SIGNATURE_BYTES {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("module.sig is missing, not a file, or too large".to_string()),
        };
    }
    let envelope_bytes = match std::fs::read(&signature_path) {
        Ok(bytes) => bytes,
        Err(error) => {
            return PublisherReport {
                verified: false,
                key_id,
                vendor_id,
                error: Some(format!("module.sig is unreadable: {error}")),
            }
        }
    };
    let envelope: Value = match serde_json::from_slice(&envelope_bytes) {
        Ok(value) => value,
        Err(error) => {
            return PublisherReport {
                verified: false,
                key_id,
                vendor_id,
                error: Some(format!("module.sig is invalid JSON: {error}")),
            }
        }
    };
    let envelope_key = envelope.get("keyId").and_then(Value::as_str).unwrap_or("");
    let envelope_vendor = envelope.get("vendorId").and_then(Value::as_str).unwrap_or("");
    let envelope_algorithm = envelope.get("algorithm").and_then(Value::as_str).unwrap_or("");
    let schema = envelope.get("schema").and_then(Value::as_str).unwrap_or("");
    if schema != SIGNATURE_SCHEMA
        || envelope_algorithm != "ed25519"
        || envelope_key != key_id_value
        || envelope_vendor != vendor_id_value
    {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("module.sig does not match the manifest publisher".to_string()),
        };
    }
    let Some(public_key) = decode_hex(trusted.public_key_hex) else {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("trusted publisher key is malformed".to_string()),
        };
    };
    let Some(signature) = envelope
        .get("signatureHex")
        .and_then(Value::as_str)
        .and_then(decode_hex)
    else {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("module.sig signatureHex is missing or invalid".to_string()),
        };
    };
    if public_key.len() != 32 || signature.len() != 64 {
        return PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("publisher public key or signature has the wrong length".to_string()),
        };
    }
    match UnparsedPublicKey::new(&ED25519, &public_key).verify(manifest_bytes, &signature) {
        Ok(()) => PublisherReport {
            verified: true,
            key_id,
            vendor_id,
            error: None,
        },
        Err(_) => PublisherReport {
            verified: false,
            key_id,
            vendor_id,
            error: Some("publisher signature does not verify".to_string()),
        },
    }
}

fn compatibility_report(host: &HostIdentity, facts: &ManifestFacts) -> Value {
    let mut report = json!({
        "state": "unresolved",
        "reason": Value::Null,
        "source": "host",
        "hostVersion": host.version,
        "requiredHostVersion": facts.min_lattice_version,
        "sdk": {
            "hostProtocol": host.sdk_protocol,
            "hostVersion": host.sdk_version,
            "requiredProtocol": facts.sdk_protocol,
            "requiredMinVersion": facts.sdk_min_version,
        },
        "missingCapabilities": [],
    });
    if host.version.trim().is_empty() {
        report["reason"] = Value::from("host identity is unavailable");
        return report;
    }
    let Some(ordering) =
        crate::activation::compare_versions(&host.version, &facts.min_lattice_version)
    else {
        report["reason"] = Value::from("host or required version is not semver");
        return report;
    };
    if ordering == std::cmp::Ordering::Less {
        report["state"] = Value::from("incompatible");
        report["reason"] = Value::from(format!(
            "native host {} is older than required {}",
            host.version, facts.min_lattice_version
        ));
        return report;
    }
    if facts.sdk_protocol != host.sdk_protocol {
        report["state"] = Value::from("incompatible");
        report["reason"] = Value::from(format!(
            "extension requires SDK protocol {} but host supports {}",
            facts.sdk_protocol, host.sdk_protocol
        ));
        return report;
    }
    if facts.sdk_min_version > host.sdk_version {
        report["state"] = Value::from("incompatible");
        report["reason"] = Value::from(format!(
            "extension requires SDK version {} but host supports {}",
            facts.sdk_min_version, host.sdk_version
        ));
        return report;
    }
    let missing: Vec<String> = facts
        .required_host_capabilities
        .iter()
        .filter(|capability| !host.capabilities.iter().any(|available| available == *capability))
        .cloned()
        .collect();
    if !missing.is_empty() {
        report["state"] = Value::from("incompatible");
        report["reason"] = Value::from(format!(
            "required host capabilities are unavailable: {}",
            missing.join(", ")
        ));
        report["missingCapabilities"] = json!(missing);
        return report;
    }
    report["state"] = Value::from("compatible");
    report
}

fn module_entry(
    root: &Path,
    id: &str,
    version: &str,
    keys: &[PublisherKey],
    host: &HostIdentity,
) -> Value {
    let package_root = root.join(id).join(version);
    match read_manifest(&package_root) {
        Ok((manifest, bytes)) => {
            let manifest_sha = sha256_hex(&bytes);
            match manifest_facts(&manifest, id, version) {
                Ok(facts) => {
                    let integrity = verify_files(&package_root, &facts);
                    let publisher = verify_publisher(&package_root, &bytes, &manifest, keys);
                    let compatibility = compatibility_report(host, &facts);
                    let compatible = compatibility["state"].as_str() == Some("compatible");
                    let loadable = integrity.verified && publisher.verified && compatible;
                    let error = integrity
                        .error
                        .clone()
                        .or_else(|| publisher.error.clone())
                        .or_else(|| {
                            if compatible {
                                None
                            } else {
                                compatibility["reason"].as_str().map(str::to_string)
                            }
                        });
                    let (name, vendor, product) = (
                        manifest.get("name").and_then(Value::as_str).unwrap_or(""),
                        manifest
                            .get("vendor")
                            .and_then(|v| v.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or(""),
                        manifest.get("product").and_then(Value::as_str).unwrap_or(""),
                    );
                    json!({
                        "id": id,
                        "version": version,
                        "name": name,
                        "vendor": vendor,
                        "product": product,
                        "entryUrl": format!("/lattice/extensions/{id}/{version}/{}", facts.entry),
                        "manifestSha256": manifest_sha,
                        "installedAtUnixMs": mtime_ms(&package_root),
                        "loadable": loadable,
                        "error": error,
                        "identity": {
                            "package": format!("{id}@{version}"),
                            "manifestSchema": host.manifest_schema,
                            "productRuntime": product,
                        },
                        "compatibility": compatibility,
                        "integrity": {
                            "algorithm": "sha256",
                            "verified": integrity.verified,
                            "filesChecked": integrity.files_checked,
                            "filesDeclared": facts.files.len(),
                        },
                        "publisher": {
                            "verified": publisher.verified,
                            "keyId": publisher.key_id,
                            "vendorId": publisher.vendor_id,
                            "error": publisher.error,
                        },
                        "manifest": manifest,
                    })
                }
                Err(error) => json!({
                    "id": id,
                    "version": version,
                    "name": "",
                    "vendor": "",
                    "product": "",
                    "entryUrl": Value::Null,
                    "manifestSha256": manifest_sha,
                    "installedAtUnixMs": mtime_ms(&package_root),
                    "loadable": false,
                    "error": error,
                    "identity": {
                        "package": format!("{id}@{version}"),
                        "manifestSchema": host.manifest_schema,
                        "productRuntime": Value::Null,
                    },
                    "compatibility": {
                        "state": "unresolved",
                        "reason": "manifest is invalid",
                        "source": "host",
                        "hostVersion": host.version,
                        "requiredHostVersion": Value::Null,
                        "sdk": Value::Null,
                        "missingCapabilities": [],
                    },
                    "integrity": {"algorithm":"sha256","verified":false,"filesChecked":0,"filesDeclared":0},
                    "publisher": {"verified": false, "keyId": Value::Null, "vendorId": Value::Null, "error": "manifest is invalid"},
                    "manifest": manifest,
                }),
            }
        }
        Err(error) => json!({
            "id": id,
            "version": version,
            "name": "",
            "vendor": "",
            "product": "",
            "entryUrl": Value::Null,
            "manifestSha256": Value::Null,
            "installedAtUnixMs": mtime_ms(&package_root),
            "loadable": false,
            "error": error,
            "identity": {
                "package": format!("{id}@{version}"),
                "manifestSchema": host.manifest_schema,
                "productRuntime": Value::Null,
            },
            "compatibility": {
                "state": "unresolved",
                "reason": "manifest is unavailable",
                "source": "host",
                "hostVersion": host.version,
                "requiredHostVersion": Value::Null,
                "sdk": Value::Null,
                "missingCapabilities": [],
            },
            "integrity": {"algorithm":"sha256","verified":false,"filesChecked":0,"filesDeclared":0},
            "publisher": {"verified": false, "keyId": Value::Null, "vendorId": Value::Null, "error": "manifest is unavailable"},
            "manifest": Value::Null,
        }),
    }
}

fn catalog_for_root(root: &Path) -> Value {
    catalog_for_root_with_keys(root, TRUSTED_PUBLISHER_KEYS)
}

fn catalog_for_root_with_keys(root: &Path, keys: &[PublisherKey]) -> Value {
    catalog_for_root_with_identity(root, keys, &HostIdentity::production())
}

fn catalog_for_root_with_identity(
    root: &Path,
    keys: &[PublisherKey],
    host: &HostIdentity,
) -> Value {
    let mut modules: Vec<Value> = Vec::new();
    let state = match std::fs::read_dir(root) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    continue;
                }
                let id = entry.file_name().to_string_lossy().to_string();
                if !valid_module_id(&id) {
                    continue;
                }
                let version_root = entry.path();
                let Ok(versions) = std::fs::read_dir(&version_root) else {
                    continue;
                };
                for version_entry in versions.flatten() {
                    if !version_entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        continue;
                    }
                    let version = version_entry.file_name().to_string_lossy().to_string();
                    if !valid_version(&version) {
                        continue;
                    }
                    modules.push(module_entry(root, &id, &version, keys, host));
                }
            }
            "ready"
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => "missing",
        Err(_) => "unreadable",
    };
    modules.sort_by(|a, b| {
        let key = |value: &Value| {
            (
                value.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                value.get("version").and_then(Value::as_str).unwrap_or("").to_string(),
            )
        };
        key(a).cmp(&key(b))
    });
    json!({
        "schema": CATALOG_SCHEMA,
        "state": state,
        "generatedAtUnixMs": now_ms(),
        "host": host.host_json(),
        "identities": host.identity_json(),
        "modules": modules,
    })
}

static CACHE: OnceLock<Mutex<Option<(Instant, Value)>>> = OnceLock::new();

/// Catalog JSON for the active process, cached briefly so a 15 s dashboard poll
/// does not re-hash every installed package on each request.
pub(crate) fn catalog() -> Value {
    let root = match extensions_root() {
        Some(root) => root,
        None => {
            let host = HostIdentity::production();
            return json!({
                "schema": CATALOG_SCHEMA,
                "state": "unavailable",
                "generatedAtUnixMs": now_ms(),
                "host": host.host_json(),
                "identities": host.identity_json(),
                "modules": [],
                "detail": "LOCALAPPDATA is not available",
            })
        }
    };
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = match cache.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some((at, value)) = guard.as_ref() {
        if at.elapsed() < CACHE_TTL {
            return value.clone();
        }
    }
    let value = catalog_for_root(&root);
    *guard = Some((Instant::now(), value.clone()));
    value
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn csp_origin(host: Option<&str>) -> String {
    let candidate = host.unwrap_or("127.0.0.1").trim();
    if !candidate.is_empty()
        && candidate
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    {
        format!("http://{candidate}")
    } else {
        "http://127.0.0.1".to_string()
    }
}

fn not_found<W: Write>(w: &mut W, status: u16, reason: &str, error: &str) {
    let body = json!({"error": error});
    let body = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string());
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = w.write_all(head.as_bytes());
    let _ = w.write_all(body.as_bytes());
}

/// Serve `/lattice/extensions/<id>/<version>/<path>`. Returns `false` when the
/// request does not belong to the extension namespace (caller falls through).
pub(crate) fn serve<W: Write>(w: &mut W, request_path: &str, host: Option<&str>) -> bool {
    let Some(root) = extensions_root() else {
        return serve_with_root(w, request_path, host, None);
    };
    serve_with_root(w, request_path, host, Some(&root))
}

fn serve_with_root<W: Write>(
    w: &mut W,
    request_path: &str,
    host: Option<&str>,
    root: Option<&Path>,
) -> bool {
    let path_only = request_path.split(['?', '#']).next().unwrap_or(request_path);
    let Some(rest) = path_only.strip_prefix("/lattice/extensions/") else {
        return false;
    };
    if rest.is_empty() {
        not_found(w, 400, "Bad Request", "missing extension path");
        return true;
    }
    let segments: Vec<&str> = rest.split('/').collect();
    if segments.len() < 3 {
        not_found(w, 400, "Bad Request", "extension path requires id/version/file");
        return true;
    }
    let (id, version) = (segments[0], segments[1]);
    if !valid_module_id(id) || !valid_version(version) {
        not_found(w, 400, "Bad Request", "invalid extension id or version");
        return true;
    }
    let relative = segments[2..].join("/");
    if !safe_relative_path(&relative) {
        not_found(w, 400, "Bad Request", "invalid extension asset path");
        return true;
    }
    let Some(root) = root else {
        not_found(w, 404, "Not Found", "extension root is unavailable");
        return true;
    };
    let package_root = root.join(id).join(version);
    let Ok((manifest, _)) = read_manifest(&package_root) else {
        not_found(w, 404, "Not Found", "extension manifest is unavailable");
        return true;
    };
    let Ok(facts) = manifest_facts(&manifest, id, version) else {
        not_found(w, 409, "Conflict", "extension manifest is invalid");
        return true;
    };
    let Some(expected) = facts.files.iter().find(|(path, _)| path == &relative) else {
        not_found(w, 404, "Not Found", "file is not declared by the extension manifest");
        return true;
    };
    let file_path = package_root.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
    let canonical_root = match std::fs::canonicalize(&package_root) {
        Ok(path) => path,
        Err(_) => {
            not_found(w, 404, "Not Found", "extension package is unavailable");
            return true;
        }
    };
    let canonical_file = match std::fs::canonicalize(&file_path) {
        Ok(path) => path,
        Err(_) => {
            not_found(w, 404, "Not Found", "extension asset is unavailable");
            return true;
        }
    };
    if !canonical_file.starts_with(&canonical_root) {
        not_found(w, 403, "Forbidden", "extension asset escapes its package");
        return true;
    }
    let meta = match std::fs::metadata(&canonical_file) {
        Ok(meta) if meta.is_file() => meta,
        _ => {
            not_found(w, 404, "Not Found", "extension asset is not a file");
            return true;
        }
    };
    if meta.len() > MAX_FILE_BYTES {
        not_found(w, 413, "Payload Too Large", "extension asset is too large");
        return true;
    }
    let bytes = match std::fs::read(&canonical_file) {
        Ok(bytes) => bytes,
        Err(_) => {
            not_found(w, 404, "Not Found", "extension asset is unreadable");
            return true;
        }
    };
    if sha256_hex(&bytes) != expected.1 {
        // A package modified after installation is not served: integrity is a
        // runtime gate, not a one-time installer checkbox.
        not_found(w, 409, "Conflict", "extension asset failed integrity verification");
        return true;
    }
    let origin = csp_origin(host);
    // Limit script/style/font loads to THIS package's versioned path. The
    // opaque-origin frame cannot read the parent, and it cannot pull arbitrary
    // dashboard assets into its realm either.
    let package_prefix = format!("{origin}/lattice/extensions/{id}/{version}/");
    let csp = format!(
        "default-src 'none'; script-src {package_prefix}; style-src {package_prefix} 'unsafe-inline'; img-src {package_prefix} data:; font-src {package_prefix} data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"
    );
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {len}\r\nCache-Control: private, no-cache\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {csp}\r\nConnection: close\r\n\r\n",
        ct = content_type(&relative),
        len = bytes.len(),
    );
    let _ = w.write_all(head.as_bytes());
    let _ = w.write_all(&bytes);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::fs;

    struct TestKey {
        pair: Ed25519KeyPair,
        publisher: PublisherKey,
    }

    fn sha256(bytes: &[u8]) -> String {
        sha256_hex(bytes)
    }

    fn test_key() -> TestKey {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("generate test key");
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("load test key");
        let public_hex = pair
            .public_key()
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let public_key_hex: &'static str = Box::leak(public_hex.into_boxed_str());
        TestKey {
            pair,
            publisher: PublisherKey {
                key_id: "test-publisher-2026",
                vendor_id: "nanotrik",
                public_key_hex,
            },
        }
    }

    fn write_package(
        root: &Path,
        id: &str,
        version: &str,
        tamper: bool,
        key: Option<&TestKey>,
    ) -> PathBuf {
        let package = root.join(id).join(version);
        fs::create_dir_all(&package).unwrap();
        let html = b"<!doctype html><title>extension</title>";
        let js = b"window.addEventListener('message',()=>{});";
        fs::write(package.join("index.html"), html).unwrap();
        fs::write(
            package.join("app.js"),
            if tamper { &b"evil()"[..] } else { &js[..] },
        )
        .unwrap();
        let mut manifest = json!({
            "schema": MANIFEST_SCHEMA,
            "id": id,
            "name": "Test Module",
            "description": "test",
            "version": version,
            "vendor": {"id": "nanotrik", "name": "NANOTRIK.AI"},
            "product": "test",
            "minLatticeVersion": "0.1.0",
            "entry": "index.html",
            "integrity": {"algorithm":"sha256","files":{
                "index.html": sha256(html),
                "app.js": sha256(js),
            }},
            "themeContract": "nai.theme.v1",
            "minSize": {"width": 320, "height": 220},
            "capabilities": ["telemetry.read"],
            "fdc3": {"contexts":{"publishes":[],"subscribes":[]},"intents":{"raises":[],"handles":[]}},
            "dataSources": [],
            "lifecycle": {"activation":"lazy"}
        });
        if let Some(key) = key {
            manifest["publisher"] = json!({
                "vendorId": "nanotrik",
                "keyId": key.publisher.key_id,
                "algorithm": "ed25519"
            });
        }
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        fs::write(package.join(MANIFEST_NAME), &manifest_bytes).unwrap();
        if let Some(key) = key {
            let signature = key.pair.sign(&manifest_bytes);
            let envelope = json!({
                "schema": SIGNATURE_SCHEMA,
                "algorithm": "ed25519",
                "keyId": key.publisher.key_id,
                "vendorId": key.publisher.vendor_id,
                "signatureHex": signature.as_ref().iter().map(|byte| format!("{byte:02x}")).collect::<String>()
            });
            fs::write(
                package.join(SIGNATURE_NAME),
                serde_json::to_vec_pretty(&envelope).unwrap(),
            )
            .unwrap();
        }
        package
    }

    fn rewrite_manifest(package: &Path, key: &TestKey, mutate: impl FnOnce(&mut Value)) {
        let path = package.join(MANIFEST_NAME);
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).expect("manifest");
        mutate(&mut manifest);
        let bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        fs::write(&path, &bytes).unwrap();
        let signature = key.pair.sign(&bytes);
        let envelope = json!({
            "schema": SIGNATURE_SCHEMA,
            "algorithm": "ed25519",
            "keyId": key.publisher.key_id,
            "vendorId": key.publisher.vendor_id,
            "signatureHex": signature.as_ref().iter().map(|byte| format!("{byte:02x}")).collect::<String>()
        });
        fs::write(
            package.join(SIGNATURE_NAME),
            serde_json::to_vec_pretty(&envelope).unwrap(),
        )
        .unwrap();
    }

    fn host_identity(version: &str, dashboard_version: &str) -> HostIdentity {
        HostIdentity {
            version: version.to_string(),
            dashboard_version: dashboard_version.to_string(),
            sdk_protocol: SDK_PROTOCOL.to_string(),
            sdk_version: SDK_VERSION,
            manifest_schema: MANIFEST_SCHEMA.to_string(),
            capabilities: vec!["extensions_api".to_string(), "fabric_log_projection".to_string()],
        }
    }

    #[test]
    fn host_version_not_dashboard_version_controls_compatibility() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        rewrite_manifest(&package, &key, |manifest| {
            manifest["minLatticeVersion"] = json!("0.1.5");
        });
        let host = host_identity("0.1.5", "0.1.0");
        let catalog = catalog_for_root_with_identity(root.path(), &[key.publisher], &host);
        let module = &catalog["modules"][0];
        assert_eq!(module["compatibility"]["state"], "compatible");
        assert_eq!(module["compatibility"]["hostVersion"], "0.1.5");
        assert_eq!(module["compatibility"]["requiredHostVersion"], "0.1.5");
        assert_eq!(module["loadable"], true);
        assert_eq!(catalog["identities"]["nativeHost"], "0.1.5");
        assert_eq!(catalog["identities"]["dashboardBundle"], "0.1.0");
    }

    #[test]
    fn older_host_rejects_newer_minimum_even_when_dashboard_matches() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        rewrite_manifest(&package, &key, |manifest| {
            manifest["minLatticeVersion"] = json!("0.1.5");
        });
        let host = host_identity("0.1.4", "0.1.0");
        let catalog = catalog_for_root_with_identity(root.path(), &[key.publisher], &host);
        let module = &catalog["modules"][0];
        assert_eq!(module["compatibility"]["state"], "incompatible");
        assert_eq!(module["loadable"], false);
        assert!(module["compatibility"]["reason"]
            .as_str()
            .unwrap()
            .contains("older than required"));
    }

    #[test]
    fn unsupported_sdk_requirement_is_incompatible() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        rewrite_manifest(&package, &key, |manifest| {
            manifest["sdk"] = json!({"protocol": SDK_PROTOCOL, "minVersion": 2});
        });
        let host = host_identity("0.1.5", "0.1.0");
        let catalog = catalog_for_root_with_identity(root.path(), &[key.publisher], &host);
        let module = &catalog["modules"][0];
        assert_eq!(module["compatibility"]["state"], "incompatible");
        assert_eq!(module["loadable"], false);
        assert!(module["compatibility"]["reason"]
            .as_str()
            .unwrap()
            .contains("SDK version"));
    }

    #[test]
    fn unavailable_required_host_capability_is_explicitly_incompatible() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        rewrite_manifest(&package, &key, |manifest| {
            manifest["requiresHostCapabilities"] = json!(["gpu.metrics"]);
        });
        let host = host_identity("0.1.5", "0.1.0");
        let catalog = catalog_for_root_with_identity(root.path(), &[key.publisher], &host);
        let module = &catalog["modules"][0];
        assert_eq!(module["compatibility"]["state"], "incompatible");
        assert_eq!(module["loadable"], false);
        assert_eq!(module["compatibility"]["missingCapabilities"], json!(["gpu.metrics"]));
    }

    #[test]
    fn unavailable_host_identity_is_unresolved_not_compatible() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        rewrite_manifest(&package, &key, |manifest| {
            manifest["minLatticeVersion"] = json!("0.1.5");
        });
        let host = host_identity("", "0.1.0");
        let catalog = catalog_for_root_with_identity(root.path(), &[key.publisher], &host);
        let module = &catalog["modules"][0];
        assert_eq!(module["compatibility"]["state"], "unresolved");
        assert_eq!(module["loadable"], false);
        assert!(module["compatibility"]["reason"]
            .as_str()
            .unwrap()
            .contains("host identity"));
    }

    #[test]
    fn valid_signed_package_is_loadable_and_catalogued() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        let catalog = catalog_for_root_with_keys(root.path(), &[key.publisher]);
        assert_eq!(catalog["state"], "ready");
        let module = &catalog["modules"][0];
        assert_eq!(module["id"], "nai.test.module");
        assert_eq!(module["loadable"], true);
        assert_eq!(module["integrity"]["verified"], true);
        assert_eq!(module["publisher"]["verified"], true);
        assert_eq!(module["publisher"]["keyId"], "test-publisher-2026");
        assert_eq!(module["entryUrl"], "/lattice/extensions/nai.test.module/1.0.0/index.html");
    }

    #[test]
    fn tampered_file_fails_integrity_but_publisher_still_verifies() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        write_package(root.path(), "nai.test.module", "1.0.0", true, Some(&key));
        let catalog = catalog_for_root_with_keys(root.path(), &[key.publisher]);
        let module = &catalog["modules"][0];
        assert_eq!(module["loadable"], false);
        assert_eq!(module["integrity"]["verified"], false);
        assert_eq!(module["publisher"]["verified"], true);
        assert!(module["error"].as_str().unwrap().contains("integrity"));
    }

    #[test]
    fn unsigned_package_is_not_loadable_even_with_perfect_hashes() {
        let root = tempfile::tempdir().unwrap();
        write_package(root.path(), "nai.test.module", "1.0.0", false, None);
        let catalog = catalog_for_root(root.path());
        let module = &catalog["modules"][0];
        assert_eq!(module["integrity"]["verified"], true);
        assert_eq!(module["publisher"]["verified"], false);
        assert_eq!(module["loadable"], false);
        assert!(module["error"].as_str().unwrap().contains("publisher"));
    }

    #[test]
    fn valid_integrity_with_bad_signature_is_not_loadable() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        let signature_path = package.join(SIGNATURE_NAME);
        let mut envelope: Value = serde_json::from_slice(&fs::read(&signature_path).unwrap()).unwrap();
        let mut signature = envelope["signatureHex"].as_str().unwrap().to_string();
        let last = signature.pop().unwrap();
        signature.push(if last == '0' { '1' } else { '0' });
        envelope["signatureHex"] = json!(signature);
        fs::write(&signature_path, serde_json::to_vec(&envelope).unwrap()).unwrap();
        let catalog = catalog_for_root_with_keys(root.path(), &[key.publisher]);
        let module = &catalog["modules"][0];
        assert_eq!(module["integrity"]["verified"], true);
        assert_eq!(module["publisher"]["verified"], false);
        assert_eq!(module["loadable"], false);
        assert!(module["error"].as_str().unwrap().contains("signature"));
    }

    #[test]
    fn unknown_publisher_key_is_not_loadable() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        let catalog = catalog_for_root_with_keys(root.path(), &[]);
        let module = &catalog["modules"][0];
        assert_eq!(module["publisher"]["verified"], false);
        assert_eq!(module["loadable"], false);
        assert!(module["error"].as_str().unwrap().contains("not trusted"));
    }

    #[test]
    fn missing_root_is_reported_as_missing() {
        let root = tempfile::tempdir().unwrap();
        let catalog = catalog_for_root(&root.path().join("absent"));
        assert_eq!(catalog["state"], "missing");
        assert_eq!(catalog["modules"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn version_directory_mismatch_is_rejected() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        let package = write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(package.join(MANIFEST_NAME)).unwrap()).unwrap();
        manifest["version"] = json!("2.0.0");
        fs::write(package.join(MANIFEST_NAME), serde_json::to_vec(&manifest).unwrap()).unwrap();
        let catalog = catalog_for_root_with_keys(root.path(), &[key.publisher]);
        assert_eq!(catalog["modules"][0]["loadable"], false);
        assert!(catalog["modules"][0]["error"].as_str().unwrap().contains("does not match"));
    }

    #[test]
    fn serve_returns_csp_and_blocks_network_egress() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        let mut response = Vec::new();
        assert!(serve_with_root(
            &mut response,
            "/lattice/extensions/nai.test.module/1.0.0/index.html",
            Some("127.0.0.1:8787"),
            Some(root.path())
        ));
        let response = String::from_utf8_lossy(&response);
        assert!(response.starts_with("HTTP/1.1 200 OK"));
        assert!(response.contains("connect-src 'none'"));
        assert!(response.contains("script-src http://127.0.0.1:8787"));
        assert!(response.contains("<!doctype html>"));
    }

    #[test]
    fn serve_rejects_undeclared_and_traversal_paths() {
        let root = tempfile::tempdir().unwrap();
        let key = test_key();
        write_package(root.path(), "nai.test.module", "1.0.0", false, Some(&key));
        for path in [
            "/lattice/extensions/nai.test.module/1.0.0/../module.json",
            "/lattice/extensions/nai.test.module/1.0.0/%2e%2e/module.json",
            "/lattice/extensions/nai.test.module/1.0.0/module.json",
            "/lattice/extensions/nai.test.module/1.0.0/module.sig",
        ] {
            let mut response = Vec::new();
            assert!(
                serve_with_root(&mut response, path, Some("127.0.0.1:8787"), Some(root.path())),
                "{path}"
            );
            let response = String::from_utf8_lossy(&response);
            assert!(!response.starts_with("HTTP/1.1 200"), "{path}: {response}");
        }
    }

    #[test]
    fn id_and_version_validation_is_strict() {
        assert!(valid_module_id("nai.lusi.engine"));
        assert!(!valid_module_id("Nai.Lusi"));
        assert!(!valid_module_id("nai"));
        assert!(!valid_module_id("nai..engine"));
        assert!(valid_version("1.0.0"));
        assert!(valid_version("1.0.0-beta.1"));
        assert!(!valid_version("../1.0.0"));
        assert!(!valid_version("1.0"));
    }
}