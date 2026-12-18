//! Explicit runtime capability policy for the fabric host.
//!
//! The host binary is capability-complete: FINOS directory access, the FDC3
//! preview route and remote application embedding are compiled in for every
//! ordinary build. They are **not enabled by compilation**. Enabling remote
//! embedding requires a per-profile capability policy that names the profile,
//! the security boundary and an operator authorization with an expiry.
//!
//! Fail-closed rules:
//!
//! * no policy file → remote embedding is disabled;
//! * malformed policy, profile mismatch, unqualified boundary, missing/expired
//!   authorization → remote embedding is disabled and the reason is exposed;
//! * `NAI_LATTICE_REMOTE_APPS` can only **veto** an enabled policy; it can never
//!   enable remote embedding on its own. `runtime-policy`/`policy`/`default`
//!   mean "no veto" for products that forward the manifest value verbatim.
//!
//! Profiles are independent:
//!
//! * `standalone` — user/operator policy at
//!   `%LOCALAPPDATA%\NAI\Lattice\capability-policy.json` (or
//!   `NAI_LATTICE_CAPABILITY_POLICY`);
//! * `nai-os` — product-owned policy path supplied by the integrating host,
//!   after its native security boundary has been qualified;
//! * `restricted` — default; remote embedding always disabled.
//!
//! The host never reads a policy from the runtime ledger or from a remote
//! source. The policy file is local, bounded and parsed strictly.

use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const POLICY_SCHEMA: &str = "nai.lattice.capability-policy.v1";
pub(crate) const PROFILE_ENV: &str = "NAI_LATTICE_CAPABILITY_PROFILE";
pub(crate) const POLICY_ENV: &str = "NAI_LATTICE_CAPABILITY_POLICY";
pub(crate) const LEGACY_REMOTE_ENV: &str = "NAI_LATTICE_REMOTE_APPS";
pub(crate) const DEFAULT_PROFILE: &str = "restricted";
const MAX_POLICY_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Profile {
    Restricted,
    Standalone,
    NaiOs,
}

impl Profile {
    fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "restricted" => Ok(Self::Restricted),
            "standalone" => Ok(Self::Standalone),
            "nai-os" | "nai_os" | "naios" => Ok(Self::NaiOs),
            other => Err(format!(
                "unknown capability profile {other:?}; expected restricted, standalone or nai-os"
            )),
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Restricted => "restricted",
            Self::Standalone => "standalone",
            Self::NaiOs => "nai-os",
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PolicyFile {
    #[serde(default)]
    schema: String,
    #[serde(default)]
    profile: String,
    #[serde(default)]
    remote_applications: RemoteApplications,
    #[serde(default)]
    security_boundary: SecurityBoundary,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteApplications {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    authorization: Option<Authorization>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Authorization {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    reference: String,
    #[serde(default)]
    authorized_at_unix_ms: i64,
    #[serde(default)]
    expires_at_unix_ms: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecurityBoundary {
    #[serde(default)]
    qualified: bool,
    #[serde(default)]
    reference: String,
}

#[derive(Debug, Clone)]
pub(crate) struct Decision {
    pub(crate) profile: String,
    pub(crate) source: String,
    pub(crate) policy_path: Option<String>,
    pub(crate) remote_apps: bool,
    pub(crate) authorization_kind: Option<String>,
    pub(crate) authorization_reference: Option<String>,
    pub(crate) authorization_expires_at_unix_ms: Option<i64>,
    pub(crate) security_boundary_qualified: bool,
    pub(crate) error: Option<String>,
}

static DECISION: OnceLock<Decision> = OnceLock::new();

/// Resolve the capability policy once per process, before the first request is
/// served. A missing policy is a valid restricted state, not a crash.
pub(crate) fn initialize() -> &'static Decision {
    DECISION.get_or_init(|| {
        load_decision(
            std::env::var(PROFILE_ENV).ok(),
            std::env::var(POLICY_ENV).ok(),
            std::env::var(LEGACY_REMOTE_ENV).ok(),
            std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
        )
    })
}

pub(crate) fn decision() -> &'static Decision {
    initialize()
}

pub(crate) fn remote_apps_enabled() -> bool {
    decision().remote_apps
}

pub(crate) fn policy_fields() -> Value {
    let decision = decision();
    json!({
        "capabilityProfile": decision.profile,
        "capabilityPolicySource": decision.source,
        "capabilityPolicyPath": decision.policy_path,
        "capabilityPolicyError": decision.error,
        "remoteApplicationsEnabled": decision.remote_apps,
        "remoteApplicationsAuthorization": match (
            &decision.authorization_kind,
            &decision.authorization_reference,
            decision.authorization_expires_at_unix_ms,
        ) {
            (Some(kind), Some(reference), Some(expires_at_unix_ms)) => json!({
                "kind": kind,
                "reference": reference,
                "expiresAtUnixMs": expires_at_unix_ms,
            }),
            _ => Value::Null,
        },
        "securityBoundaryQualified": decision.security_boundary_qualified,
    })
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn default_policy_path(local_app_data: Option<PathBuf>) -> Option<PathBuf> {
    local_app_data.map(|base| {
        base.join("NAI")
            .join("Lattice")
            .join("capability-policy.json")
    })
}

/// Legacy environment values. The old switch may only restrict.
fn legacy_veto(value: Option<&str>) -> Result<Option<bool>, String> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    match value.to_ascii_lowercase().as_str() {
        // Products forward the host-manifest value verbatim. These are not a
        // policy decision and must not be treated as an enable.
        "runtime-policy" | "policy" | "default" | "manifest" => Ok(None),
        "0" | "false" | "off" | "disabled" => Ok(Some(false)),
        "1" | "true" | "on" | "enabled" => Ok(Some(true)),
        other => Err(format!(
            "invalid {LEGACY_REMOTE_ENV} value {other:?}; expected 0/1, true/false, enabled/disabled or runtime-policy"
        )),
    }
}

fn load_decision(
    profile_env: Option<String>,
    policy_env: Option<String>,
    legacy_env: Option<String>,
    local_app_data: Option<PathBuf>,
) -> Decision {
    let mut error: Option<String> = None;

    let expected = match profile_env.as_deref() {
        None => Profile::Restricted,
        Some(value) => match Profile::parse(value) {
            Ok(profile) => profile,
            Err(message) => {
                error = Some(message);
                Profile::Restricted
            }
        },
    };

    let explicit_path = policy_env
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let has_explicit_path = explicit_path.is_some();
    let policy_path = explicit_path.or_else(|| default_policy_path(local_app_data));
    let policy_path_string = policy_path
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned());

    let mut source = "default-fail-closed".to_string();
    let mut remote_apps = false;
    let mut authorization_kind = None;
    let mut authorization_reference = None;
    let mut authorization_expires_at_unix_ms = None;
    let mut security_boundary_qualified = false;

    if let Some(path) = policy_path.as_deref() {
        // A missing default policy is the normal restricted state, not an
        // error. A missing explicitly configured policy is an error.
        if !has_explicit_path && !path.exists() {
            // Keep source = default-fail-closed and remote_apps = false.
        } else {
        match read_policy(path) {
            Ok(policy) => {
                source = "policy-file".to_string();
                security_boundary_qualified = policy.security_boundary.qualified;
                match Profile::parse(&policy.profile) {
                    Ok(policy_profile) => {
                        if policy_profile != expected {
                            error = Some(format!(
                                "capability policy profile {:?} does not match the configured profile {:?}",
                                policy_profile.as_str(),
                                expected.as_str()
                            ));
                        } else if policy.schema != POLICY_SCHEMA {
                            error = Some(format!(
                                "capability policy schema {:?} is not {POLICY_SCHEMA}",
                                policy.schema
                            ));
                        } else if policy.remote_applications.enabled {
                            match validate_remote_enable(&policy, now_unix_ms()) {
                                Ok((kind, reference, expires_at)) => {
                                    remote_apps = true;
                                    authorization_kind = Some(kind);
                                    authorization_reference = Some(reference);
                                    authorization_expires_at_unix_ms = Some(expires_at);
                                }
                                Err(message) => error = Some(message),
                            }
                        }
                    }
                    Err(message) => error = Some(message),
                }
            }
            Err(message) => {
                source = "policy-unreadable".to_string();
                error = Some(message);
            }
        }
        }
    } else if expected != Profile::Restricted {
        error = Some(format!(
            "profile {:?} requires a capability policy file, but none is configured",
            expected.as_str()
        ));
    }

    match legacy_veto(legacy_env.as_deref()) {
        Ok(Some(false)) => {
            if remote_apps {
                source = format!("{source}+env-veto");
                remote_apps = false;
            }
        }
        Ok(Some(true)) => {
            if !remote_apps {
                error = Some(format!(
                    "{LEGACY_REMOTE_ENV}=1 cannot enable remote applications; a capability policy with an authorized, unexpired security boundary is required"
                ));
            }
        }
        Ok(None) => {}
        Err(message) => {
            if remote_apps {
                source = format!("{source}+env-invalid-veto");
                remote_apps = false;
            }
            if error.is_none() {
                error = Some(message);
            }
        }
    }

    Decision {
        profile: expected.as_str().to_string(),
        source,
        policy_path: policy_path_string,
        remote_apps,
        authorization_kind,
        authorization_reference,
        authorization_expires_at_unix_ms,
        security_boundary_qualified,
        error,
    }
}

fn read_policy(path: &Path) -> Result<PolicyFile, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("capability policy {} is unreadable: {error}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!(
            "capability policy {} is not a regular file",
            path.display()
        ));
    }
    if metadata.len() > MAX_POLICY_BYTES {
        return Err(format!(
            "capability policy {} exceeds {MAX_POLICY_BYTES} bytes",
            path.display()
        ));
    }
    let raw = std::fs::read(path)
        .map_err(|error| format!("capability policy {} is unreadable: {error}", path.display()))?;
    serde_json::from_slice::<PolicyFile>(&raw)
        .map_err(|error| format!("capability policy {} is invalid JSON: {error}", path.display()))
}

fn validate_remote_enable(
    policy: &PolicyFile,
    now_ms: i64,
) -> Result<(String, String, i64), String> {
    if !policy.security_boundary.qualified {
        return Err(
            "remote applications require security_boundary.qualified=true".to_string(),
        );
    }
    if policy.security_boundary.reference.trim().is_empty() {
        return Err(
            "remote applications require a non-empty security_boundary.reference".to_string(),
        );
    }
    let authorization = policy
        .remote_applications
        .authorization
        .as_ref()
        .ok_or_else(|| "remote applications require an authorization object".to_string())?;
    if authorization.kind.trim().is_empty() {
        return Err("authorization.kind must not be empty".to_string());
    }
    if authorization.reference.trim().is_empty() {
        return Err("authorization.reference must not be empty".to_string());
    }
    if authorization.authorized_at_unix_ms <= 0 {
        return Err("authorization.authorized_at_unix_ms must be a positive timestamp".to_string());
    }
    if authorization.expires_at_unix_ms <= now_ms {
        return Err(format!(
            "authorization expired at {} (now {now_ms})",
            authorization.expires_at_unix_ms
        ));
    }
    Ok((
        authorization.kind.clone(),
        authorization.reference.clone(),
        authorization.expires_at_unix_ms,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_policy(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nai-capability-policy-test-{}-{}",
            std::process::id(),
            name
        ));
        fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("policy.json");
        fs::write(&path, body).expect("write policy");
        path
    }

    const AUTHORIZED: &str = r#"{
        "schema": "nai.lattice.capability-policy.v1",
        "profile": "standalone",
        "remoteApplications": {
            "enabled": true,
            "authorization": {
                "kind": "cto",
                "reference": "CTO-2026-11-28",
                "authorizedAtUnixMs": 1795800000000,
                "expiresAtUnixMs": 9999999999999
            }
        },
        "securityBoundary": {
            "qualified": true,
            "reference": "standalone browser sandbox"
        }
    }"#;

    #[test]
    fn missing_policy_fails_closed() {
        let decision = load_decision(
            Some("standalone".into()),
            Some(
                std::env::temp_dir()
                    .join("nai-capability-missing-policy.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            None,
            None,
        );
        assert!(!decision.remote_apps);
        assert!(decision.error.is_some());
    }

    #[test]
    fn authorized_standalone_policy_enables_remote_apps() {
        let path = temp_policy("authorized", AUTHORIZED);
        let decision = load_decision(
            Some("standalone".into()),
            Some(path.to_string_lossy().into_owned()),
            None,
            None,
        );
        assert!(decision.remote_apps, "{:?}", decision.error);
        assert_eq!(decision.profile, "standalone");
        assert_eq!(
            decision.authorization_reference.as_deref(),
            Some("CTO-2026-11-28")
        );
        assert!(decision.security_boundary_qualified);
    }

    #[test]
    fn profile_mismatch_fails_closed() {
        let path = temp_policy("profile-mismatch", AUTHORIZED);
        let decision = load_decision(
            Some("nai-os".into()),
            Some(path.to_string_lossy().into_owned()),
            None,
            None,
        );
        assert!(!decision.remote_apps);
        assert!(decision.error.unwrap_or_default().contains("does not match"));
    }

    #[test]
    fn unqualified_boundary_fails_closed() {
        let path = temp_policy(
            "unqualified",
            &AUTHORIZED.replace("\"qualified\": true", "\"qualified\": false"),
        );
        let decision = load_decision(
            Some("standalone".into()),
            Some(path.to_string_lossy().into_owned()),
            None,
            None,
        );
        assert!(!decision.remote_apps);
    }

    #[test]
    fn expired_authorization_fails_closed() {
        let path = temp_policy(
            "expired",
            &AUTHORIZED.replace("9999999999999", "1"),
        );
        let decision = load_decision(
            Some("standalone".into()),
            Some(path.to_string_lossy().into_owned()),
            None,
            None,
        );
        assert!(!decision.remote_apps);
    }

    #[test]
    fn legacy_enable_cannot_enable_without_policy() {
        let decision = load_decision(
            Some("standalone".into()),
            Some(
                std::env::temp_dir()
                    .join("nai-capability-no-policy.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            Some("1".into()),
            None,
        );
        assert!(!decision.remote_apps);
        assert!(decision.error.unwrap_or_default().contains("cannot enable"));
    }

    #[test]
    fn legacy_off_vetoes_authorized_policy() {
        let path = temp_policy("veto", AUTHORIZED);
        let decision = load_decision(
            Some("standalone".into()),
            Some(path.to_string_lossy().into_owned()),
            Some("0".into()),
            None,
        );
        assert!(!decision.remote_apps);
        assert!(decision.source.contains("env-veto"));
    }

    #[test]
    fn manifest_runtime_policy_value_is_not_a_veto_or_enable() {
        let path = temp_policy("runtime-policy", AUTHORIZED);
        let decision = load_decision(
            Some("standalone".into()),
            Some(path.to_string_lossy().into_owned()),
            Some("runtime-policy".into()),
            None,
        );
        assert!(decision.remote_apps, "{:?}", decision.error);
    }

    #[test]
    fn restricted_profile_rejects_standalone_policy() {
        let path = temp_policy("restricted", AUTHORIZED);
        let decision = load_decision(
            None,
            Some(path.to_string_lossy().into_owned()),
            None,
            None,
        );
        assert!(!decision.remote_apps);
        assert_eq!(decision.profile, "restricted");
    }
}


