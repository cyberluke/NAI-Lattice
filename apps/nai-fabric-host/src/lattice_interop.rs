//! Same-origin interoperability policy and FINOS directory gateway.
//!
//! The dashboard never fetches an arbitrary remote URL and never derives an
//! approved origin from a directory record:
//!
//! * `GET /lattice/api/interop/directory` fetches the fixed FINOS directory
//!   upstream, validates redirects/content/size, caches it and revalidates with
//!   ETag/Last-Modified. `connect-src 'self'` remains unchanged.
//! * `GET /lattice/api/interop/policy` returns the fixed approved origin list
//!   used by both the approved FDC3 app profile and the document `frame-src`.
//! * `frame_src_value()` is the single source for both the CSP and the policy;
//!   a blanket `frame-src https:` is deliberately not used.
//!
//! No user-supplied URL, header, credential or redirect may enter the upstream
//! request. The endpoint is a read-only, bounded cache, not a general proxy.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) const DIRECTORY_UPSTREAM: &str = "https://directory.fdc3.finos.org/v2/apps/";
pub(crate) const DIRECTORY_ROUTE: &str = "/lattice/api/interop/directory";
pub(crate) const POLICY_ROUTE: &str = "/lattice/api/interop/policy";
pub(crate) const EVIDENCE_ROUTE: &str = "/lattice/api/interop/evidence";
pub(crate) const POLICY_SCHEMA: &str = "nai.interop.policy.v1";
pub(crate) const EVIDENCE_SCHEMA: &str = "nai.interop.evidence.v1";
pub(crate) const EVIDENCE_RESULT_SCHEMA: &str = "nai.interop.evidence.result.v1";
pub(crate) const APPROVED_APP_ORIGINS: &[&str] = &["https://fdc3.finos.org"];

const MAX_DIRECTORY_BYTES: usize = 512 * 1024;
const MAX_EVIDENCE_BYTES: usize = 64 * 1024;
const MAX_EVIDENCE_EVENTS: usize = 50;
const CACHE_TTL_MS: u64 = 5 * 60 * 1000;
const MIN_FETCH_INTERVAL_MS: u64 = 1_500;
const FETCH_TIMEOUT: Duration = Duration::from_secs(8);

/// The one value used by both the dashboard CSP and the policy endpoint.
pub(crate) fn frame_src_value() -> String {
    let mut value = String::from("'self'");
    for origin in APPROVED_APP_ORIGINS {
        value.push(' ');
        value.push_str(origin);
    }
    value
}

#[derive(Clone)]
struct CacheEntry {
    body: String,
    fetched_at_ms: u64,
    etag: Option<String>,
    last_modified: Option<String>,
}

static CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();
static LAST_FETCH_MS: AtomicU64 = AtomicU64::new(0);
static AGENT: OnceLock<ureq::Agent> = OnceLock::new();

fn cache() -> &'static Mutex<Option<CacheEntry>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

fn agent() -> &'static ureq::Agent {
    AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(4))
            // A redirect is never followed: the fixed upstream may not be
            // replaced by a Location header chosen by the network.
            .redirects(0)
            .user_agent(concat!("NAI-Lattice/", env!("CARGO_PKG_VERSION")))
            .build()
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn read_bounded(reader: &mut dyn Read, max: usize) -> Result<String, String> {
    let mut bytes = Vec::with_capacity(max.min(64 * 1024));
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("read failed: {error}"))?;
        if read == 0 {
            break;
        }
        if bytes.len().saturating_add(read) > max {
            return Err(format!("upstream response exceeds {max} bytes"));
        }
        bytes.extend_from_slice(&buffer[..read]);
    }
    String::from_utf8(bytes).map_err(|_| "upstream response is not UTF-8".into())
}

fn warning_header(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_ascii_graphic() || character == ' ' {
                character
            } else {
                ' '
            }
        })
        .take(300)
        .collect()
}

fn write_json<W: Write>(
    writer: &mut W,
    status: u16,
    reason: &str,
    body: &str,
    source: Option<&str>,
    warning: Option<&str>,
) {
    let mut headers = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(source) = source {
        headers.push_str(&format!("X-NAI-Interop-Source: {source}\r\n"));
    }
    if let Some(warning) = warning {
        if !warning.is_empty() {
            headers.push_str(&format!(
                "X-NAI-Interop-Warning: {}\r\n",
                warning_header(warning)
            ));
        }
    }
    headers.push_str("\r\n");
    let _ = writer.write_all(headers.as_bytes());
    let _ = writer.write_all(body.as_bytes());
}

fn serve_policy<W: Write>(writer: &mut W) {
    let body = json!({
        "schema": POLICY_SCHEMA,
        "provider": "NAI Lattice Fabric Host",
        "providerVersion": env!("CARGO_PKG_VERSION"),
        "fdc3Version": "3.0.0",
        "directoryUrl": DIRECTORY_ROUTE,
        "approvedOrigins": APPROVED_APP_ORIGINS,
        "frameOrigins": APPROVED_APP_ORIGINS,
    })
    .to_string();
    write_json(writer, 200, "OK", &body, Some("policy"), None);
}

fn serve_cached<W: Write>(writer: &mut W, entry: &CacheEntry, warning: Option<&str>) {
    write_json(writer, 200, "OK", &entry.body, Some("cached"), warning);
}

fn fetch_directory(force: bool) -> Result<(String, Option<String>, Option<String>), String> {
    let now = now_ms();
    if !force {
        if let Ok(guard) = cache().lock() {
            if let Some(entry) = guard.as_ref() {
                if now.saturating_sub(entry.fetched_at_ms) <= CACHE_TTL_MS {
                    return Ok((
                        entry.body.clone(),
                        entry.etag.clone(),
                        entry.last_modified.clone(),
                    ));
                }
            }
        }
    }
    let last = LAST_FETCH_MS.load(Ordering::Relaxed);
    if now.saturating_sub(last) < MIN_FETCH_INTERVAL_MS {
        return Err("directory refresh is rate limited".into());
    }
    LAST_FETCH_MS.store(now, Ordering::Relaxed);

    let mut request = agent()
        .get(DIRECTORY_UPSTREAM)
        .timeout(FETCH_TIMEOUT)
        .set("Accept", "application/json")
        .set("Cache-Control", "no-store");
    if let Ok(guard) = cache().lock() {
        if let Some(entry) = guard.as_ref() {
            if let Some(etag) = entry.etag.as_deref() {
                request = request.set("If-None-Match", etag);
            }
            if let Some(last_modified) = entry.last_modified.as_deref() {
                request = request.set("If-Modified-Since", last_modified);
            }
        }
    }
    match request.call() {
        Ok(response) => {
            let etag = response.header("ETag").map(str::to_string);
            let last_modified = response.header("Last-Modified").map(str::to_string);
            let mut reader = response.into_reader();
            let body = read_bounded(&mut reader, MAX_DIRECTORY_BYTES)?;
            let parsed: Value =
                serde_json::from_str(&body).map_err(|_| "upstream directory is not JSON".to_string())?;
            let applications = parsed
                .get("applications")
                .and_then(Value::as_array)
                .ok_or_else(|| "upstream directory has no applications array".to_string())?;
            if applications.len() > 200 {
                return Err("upstream directory exceeds the 200-application bound".into());
            }
            if let Ok(mut guard) = cache().lock() {
                *guard = Some(CacheEntry {
                    body: body.clone(),
                    fetched_at_ms: now,
                    etag: etag.clone(),
                    last_modified: last_modified.clone(),
                });
            }
            Ok((body, etag, last_modified))
        }
        Err(ureq::Error::Status(304, _)) => {
            if let Ok(mut guard) = cache().lock() {
                if let Some(entry) = guard.as_mut() {
                    entry.fetched_at_ms = now;
                    return Ok((
                        entry.body.clone(),
                        entry.etag.clone(),
                        entry.last_modified.clone(),
                    ));
                }
            }
            Err("upstream returned 304 without a cache".into())
        }
        Err(ureq::Error::Status(status, _)) if (300..400).contains(&status) => {
            Err(format!("upstream redirect rejected ({status})"))
        }
        Err(ureq::Error::Status(status, _)) => Err(format!("upstream HTTP {status}")),
        Err(error) => Err(format!("upstream request failed: {error}")),
    }
}

fn serve_directory<W: Write>(writer: &mut W, force: bool) {
    // Fresh cache is served without touching the network; a forced refresh
    // still validates redirects and the upstream body.
    let cached = cache().lock().ok().and_then(|guard| guard.clone());
    if !force {
        if let Some(entry) = cached.as_ref() {
            if now_ms().saturating_sub(entry.fetched_at_ms) <= CACHE_TTL_MS {
                serve_cached(writer, entry, None);
                return;
            }
        }
    }
    match fetch_directory(force) {
        Ok((body, _, _)) => {
            write_json(writer, 200, "OK", &body, Some("live"), None);
        }
        Err(error) => {
            if let Some(entry) = cached {
                serve_cached(writer, &entry, Some(&format!("{error}; serving last validated cache")));
            } else {
                write_json(
                    writer,
                    502,
                    "Bad Gateway",
                    &json!({"schema":"nai.interop.error.v1","error":error}).to_string(),
                    Some("unavailable"),
                    Some(&error),
                );
            }
        }
    }
}

fn is_refresh(request_path: &str) -> bool {
    request_path
        .split('?')
        .nth(1)
        .map(|query| {
            query
                .split('&')
                .any(|part| part == "refresh=1" || part == "force=1")
        })
        .unwrap_or(false)
}

fn string_field<'a>(value: &'a Value, key: &str, max: usize) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| text.len() <= max)
}

fn evidence_identifier(value: Option<&Value>) -> Option<Value> {
    let record = value?.as_object()?;
    for key in record.keys() {
        if key != "appId" && key != "instanceId" {
            return None;
        }
    }
    let app_id = record.get("appId")?.as_str()?;
    if app_id.is_empty() || app_id.len() > 200 {
        return None;
    }
    let instance = record.get("instanceId").and_then(Value::as_str);
    if instance.is_some_and(|text| text.is_empty() || text.len() > 200) {
        return None;
    }
    Some(json!({
        "appId": app_id,
        "instanceId": instance,
    }))
}

fn evidence_summary(value: Option<&Value>) -> Option<Value> {
    let summary = value?.as_object()?;
    if summary.len() > 32 {
        return None;
    }
    let mut safe = serde_json::Map::new();
    for (key, entry) in summary {
        if key.len() > 64 {
            return None;
        }
        let value = match entry {
            Value::Null => Value::Null,
            Value::Bool(value) => Value::Bool(*value),
            Value::Number(value) => Value::Number(value.clone()),
            Value::String(text) if text.len() <= 200 => Value::String(text.clone()),
            _ => return None,
        };
        safe.insert(key.clone(), value);
    }
    Some(Value::Object(safe))
}

fn evidence_metadata(value: Option<&Value>) -> Option<Value> {
    let metadata = value?.as_object()?;
    for key in metadata.keys() {
        if !matches!(
            key.as_str(),
            "hasSignature" | "hasAntiReplay" | "hasCustom" | "customBytes"
        ) {
            return None;
        }
    }
    Some(json!({
        "hasSignature": metadata.get("hasSignature").and_then(Value::as_bool).unwrap_or(false),
        "hasAntiReplay": metadata.get("hasAntiReplay").and_then(Value::as_bool).unwrap_or(false),
        "hasCustom": metadata.get("hasCustom").and_then(Value::as_bool).unwrap_or(false),
        "customBytes": metadata.get("customBytes").and_then(Value::as_u64).unwrap_or(0),
    }))
}

fn append_evidence(event: &Value) -> bool {
    let Some(record) = event.as_object() else {
        return false;
    };
    const ALLOWED: &[&str] = &[
        "at",
        "kind",
        "direction",
        "channel",
        "source",
        "destination",
        "contextType",
        "intent",
        "resolution",
        "fdc3TraceId",
        "latticeTraceId",
        "payloadBytes",
        "failureClass",
        "summary",
        "metadata",
    ];
    if record.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return false;
    }
    let Some(kind) = string_field(event, "kind", 80) else {
        return false;
    };
    let Some(direction) = string_field(event, "direction", 20) else {
        return false;
    };
    let Some(channel) = string_field(event, "channel", 120) else {
        return false;
    };
    let source = match record.get("source") {
        None | Some(Value::Null) => None,
        Some(value) => match evidence_identifier(Some(value)) {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let destination = match record.get("destination") {
        None | Some(Value::Null) => None,
        Some(value) => match evidence_identifier(Some(value)) {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let summary = match record.get("summary") {
        None | Some(Value::Null) => None,
        Some(value) => match evidence_summary(Some(value)) {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let metadata = match record.get("metadata") {
        None | Some(Value::Null) => None,
        Some(value) => match evidence_metadata(Some(value)) {
            Some(value) => Some(value),
            None => return false,
        },
    };
    let Some(runtime) = crate::gastown_orto::RUNTIME.get() else {
        return false;
    };
    let lattice_trace = string_field(event, "latticeTraceId", 200)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let trace = lattice_trace.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let fdc3_trace = string_field(event, "fdc3TraceId", 200)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let failure_class = string_field(event, "failureClass", 80);
    let failed = failure_class.is_some_and(|value| !value.is_empty())
        || record.get("resolution").and_then(Value::as_str) == Some("failed")
        || kind.ends_with(".failed");
    let extras = json!({
        "schema": EVIDENCE_SCHEMA,
        "at": string_field(event, "at", 80),
        "kind": kind,
        "direction": direction,
        "channel": channel,
        "source": source,
        "destination": destination,
        "contextType": string_field(event, "contextType", 200),
        "intent": string_field(event, "intent", 200),
        "resolution": string_field(event, "resolution", 40),
        "fdc3TraceId": fdc3_trace,
        "latticeTraceId": lattice_trace,
        "payloadBytes": record.get("payloadBytes").and_then(Value::as_u64).unwrap_or(0),
        "failureClass": failure_class,
        "summary": summary,
        "metadata": metadata,
        "forwardedSignature": record
            .get("metadata")
            .and_then(|value| value.get("hasSignature"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "forwardedAntiReplay": record
            .get("metadata")
            .and_then(|value| value.get("hasAntiReplay"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        // Presence is not verification. These remain false until a trusted
        // verifier actually checks the detached signature and replay claims.
        "signatureVerified": false,
        "replayProtectionEnforced": false,
    });
    let args = json!({
        "namespace": "observability.log.v1",
        "event_type": "log.record",
        "correlation_id": &trace,
        "durability": "durable",
        "payload": {
            "ts_ms": now_ms(),
            "level": if failed { "warn" } else { "info" },
            "component": "interop.fdc3",
            "trace_id": &trace,
            "message": format!("interop.{kind}"),
            "extras": extras,
        }
    });
    runtime
        .dispatch(
            "event.append",
            &serde_json::to_vec(&args).unwrap_or_default(),
            "nai-lattice-interop",
            None,
        )
        .is_ok()
}

fn serve_evidence<W: Write>(writer: &mut W, body: &[u8]) {
    if body.len() > MAX_EVIDENCE_BYTES {
        write_json(
            writer,
            413,
            "Payload Too Large",
            &json!({"schema":"nai.interop.error.v1","error":"evidence batch exceeds 64 KiB"}).to_string(),
            Some("unavailable"),
            None,
        );
        return;
    }
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => {
            write_json(
                writer,
                400,
                "Bad Request",
                &json!({"schema":"nai.interop.error.v1","error":"evidence body is not JSON"}).to_string(),
                Some("unavailable"),
                None,
            );
            return;
        }
    };
    if parsed.get("schema").and_then(Value::as_str) != Some(EVIDENCE_SCHEMA) {
        write_json(
            writer,
            400,
            "Bad Request",
            &json!({"schema":"nai.interop.error.v1","error":"unexpected evidence schema"}).to_string(),
            Some("unavailable"),
            None,
        );
        return;
    }
    let Some(events) = parsed.get("events").and_then(Value::as_array) else {
        write_json(
            writer,
            400,
            "Bad Request",
            &json!({"schema":"nai.interop.error.v1","error":"events array is required"}).to_string(),
            Some("unavailable"),
            None,
        );
        return;
    };
    if events.len() > MAX_EVIDENCE_EVENTS {
        write_json(
            writer,
            413,
            "Payload Too Large",
            &json!({"schema":"nai.interop.error.v1","error":"too many evidence events"}).to_string(),
            Some("unavailable"),
            None,
        );
        return;
    }
    let mut accepted = 0usize;
    let mut dropped = 0usize;
    for event in events {
        if append_evidence(event) {
            accepted += 1;
        } else {
            dropped += 1;
        }
    }
    let status = if accepted > 0 { 202 } else { 503 };
    let reason = if accepted > 0 { "Accepted" } else { "Service Unavailable" };
    write_json(
        writer,
        status,
        reason,
        &json!({
            "schema": EVIDENCE_RESULT_SCHEMA,
            "accepted": accepted,
            "dropped": dropped,
            "canonical": accepted > 0,
        })
        .to_string(),
        Some(if accepted > 0 { "canonical" } else { "unavailable" }),
        None,
    );
}
/// Dispatches the interoperability namespace. Returns false for an unknown
/// route so the main router can continue.
pub(crate) fn serve<W: Write>(
    writer: &mut W,
    method: &str,
    request_path: &str,
    body: &[u8],
) -> bool {
    let route = request_path.split('?').next().unwrap_or(request_path);
    match route {
        DIRECTORY_ROUTE => {
            if method != "GET" {
                write_json(
                    writer,
                    405,
                    "Method Not Allowed",
                    &json!({"schema":"nai.interop.error.v1","error":"directory requires GET"}).to_string(),
                    Some("unavailable"),
                    None,
                );
                return true;
            }
            serve_directory(writer, is_refresh(request_path));
            true
        }
        POLICY_ROUTE => {
            if method != "GET" {
                write_json(
                    writer,
                    405,
                    "Method Not Allowed",
                    &json!({"schema":"nai.interop.error.v1","error":"policy requires GET"}).to_string(),
                    Some("unavailable"),
                    None,
                );
                return true;
            }
            serve_policy(writer);
            true
        }
        EVIDENCE_ROUTE => {
            if method != "POST" {
                write_json(
                    writer,
                    405,
                    "Method Not Allowed",
                    &json!({"schema":"nai.interop.error.v1","error":"evidence requires POST"}).to_string(),
                    Some("unavailable"),
                    None,
                );
                return true;
            }
            serve_evidence(writer, body);
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_policy_is_an_explicit_origin_allowlist() {
        let value = frame_src_value();
        assert!(value.starts_with("'self'"));
        assert!(value.contains("https://fdc3.finos.org"));
        assert!(!value.contains("*"));
        assert!(!value.trim_end().ends_with("https:"));
    }

    #[test]
    fn approved_origins_are_fixed_and_https() {
        assert_eq!(APPROVED_APP_ORIGINS, &["https://fdc3.finos.org"]);
        for origin in APPROVED_APP_ORIGINS {
            assert!(origin.starts_with("https://"));
            assert!(!origin.contains('*'));
        }
    }
}
