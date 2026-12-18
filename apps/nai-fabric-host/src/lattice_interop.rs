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
//! * `GET /lattice/api/interop/preview?appId=...` serves a tiny same-origin
//!   preview document whose CSP frames exactly one origin from the current
//!   validated FINOS directory snapshot. It is not a proxy: the remote document
//!   is still loaded by the browser directly from its own origin, and the
//!   preview document has no scripts and no relay.
//! * `frame_src_value()` is the single source for both the CSP and the policy;
//!   a blanket `frame-src https:` is deliberately not used.
//!
//! No user-supplied URL, header, credential or redirect may enter the upstream
//! request. The endpoint is a read-only, bounded cache, not a general proxy.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

pub(crate) const DIRECTORY_UPSTREAM: &str = "https://directory.fdc3.finos.org/v2/apps/";
pub(crate) const DIRECTORY_ROUTE: &str = "/lattice/api/interop/directory";
pub(crate) const POLICY_ROUTE: &str = "/lattice/api/interop/policy";
pub(crate) const PREVIEW_ROUTE: &str = "/lattice/api/interop/preview";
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
///
/// This is a runtime decision from `capability_policy`; it is no longer an
/// environment-only switch. The compile-time restricted feature remains a hard
/// override for special-purpose builds.
fn remote_apps_enabled() -> bool {
    if cfg!(feature = "restricted-remote-apps") {
        return false;
    }
    crate::capability_policy::remote_apps_enabled()
}

fn frame_src_value_for(remote_apps: bool) -> String {
    let mut value = String::from("'self'");
    if remote_apps {
        for origin in APPROVED_APP_ORIGINS {
            value.push(' ');
            value.push_str(origin);
        }
    }
    value
}

pub(crate) fn frame_src_value() -> String {
    frame_src_value_for(remote_apps_enabled())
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
/// Serializes directory refreshes so an older in-flight response cannot
/// overwrite a newer validated snapshot.
static FETCH_LOCK: Mutex<()> = Mutex::new(());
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

fn write_json_with_extra<W: Write>(
    writer: &mut W,
    status: u16,
    reason: &str,
    body: &str,
    source: Option<&str>,
    warning: Option<&str>,
    extra: &[(&str, String)],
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
    for (name, value) in extra {
        headers.push_str(&format!("{name}: {}\r\n", warning_header(value)));
    }
    headers.push_str("\r\n");
    let _ = writer.write_all(headers.as_bytes());
    let _ = writer.write_all(body.as_bytes());
}

fn write_json<W: Write>(
    writer: &mut W,
    status: u16,
    reason: &str,
    body: &str,
    source: Option<&str>,
    warning: Option<&str>,
) {
    write_json_with_extra(writer, status, reason, body, source, warning, &[]);
}

/// Directory responses expose both clocks separately: when the upstream
/// content last changed (`Content-Last-Modified`/ETag) and when this host last
/// successfully revalidated it (`Fetched-At`). A 304 changes only the latter.
fn write_directory_json<W: Write>(
    writer: &mut W,
    status: u16,
    reason: &str,
    body: &str,
    source: Option<&str>,
    warning: Option<&str>,
    entry: Option<&CacheEntry>,
) {
    let mut extra: Vec<(&str, String)> = Vec::new();
    if let Some(entry) = entry {
        if entry.fetched_at_ms > 0 {
            extra.push((
                "X-NAI-Interop-Fetched-At",
                entry.fetched_at_ms.to_string(),
            ));
        }
        if let Some(last_modified) = entry.last_modified.as_deref() {
            extra.push(("X-NAI-Interop-Content-Last-Modified", last_modified.to_string()));
        }
        if let Some(etag) = entry.etag.as_deref() {
            extra.push(("X-NAI-Interop-ETag", etag.to_string()));
        }
    }
    write_json_with_extra(writer, status, reason, body, source, warning, &extra);
}

fn policy_body(remote_apps: bool) -> String {
    let (preview_url, origins): (Option<&str>, &[&str]) = if remote_apps {
        (Some(PREVIEW_ROUTE), APPROVED_APP_ORIGINS)
    } else {
        (None, &[])
    };
    let mut body = json!({
        "schema": POLICY_SCHEMA,
        "provider": "NAI Lattice Fabric Host",
        "providerVersion": env!("CARGO_PKG_VERSION"),
        "fdc3Version": "3.0.0",
        "directoryUrl": DIRECTORY_ROUTE,
        "previewUrl": preview_url,
        "approvedOrigins": origins,
        "frameOrigins": origins,
        "remoteApplicationsEnabled": remote_apps,
    });
    if let (Some(object), Some(capability)) = (
        body.as_object_mut(),
        crate::capability_policy::policy_fields().as_object(),
    ) {
        for (key, value) in capability {
            object.insert(key.clone(), value.clone());
        }
    }
    body.to_string()
}

fn serve_policy<W: Write>(writer: &mut W) {
    let body = policy_body(remote_apps_enabled());
    write_json(writer, 200, "OK", &body, Some("policy"), None);
}

fn serve_cached<W: Write>(writer: &mut W, entry: &CacheEntry, warning: Option<&str>) {
    write_directory_json(
        writer,
        200,
        "OK",
        &entry.body,
        Some("cached"),
        warning,
        Some(entry),
    );
}

enum DirectoryStatus {
    Body,
    NotModified,
    Rejected(String),
}

/// `ureq` returns a conditional 304 as a normal response, not an error. Treat
/// it as a cache hit before reading a body; otherwise the empty body would be
/// rejected as non-JSON.
fn classify_directory_status(status: u16) -> DirectoryStatus {
    if status == 304 {
        DirectoryStatus::NotModified
    } else if (200..300).contains(&status) {
        DirectoryStatus::Body
    } else if (300..400).contains(&status) {
        DirectoryStatus::Rejected(format!("upstream redirect rejected ({status})"))
    } else {
        DirectoryStatus::Rejected(format!("upstream HTTP {status}"))
    }
}

fn cached_after_not_modified(
    now: u64,
) -> Result<(String, Option<String>, Option<String>), String> {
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

fn fetch_directory(force: bool) -> Result<(String, Option<String>, Option<String>), String> {
    let _fetch_guard = FETCH_LOCK
        .lock()
        .map_err(|_| "interop directory fetch lock is poisoned".to_string())?;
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
        Ok(response) => match classify_directory_status(response.status()) {
            DirectoryStatus::NotModified => cached_after_not_modified(now),
            DirectoryStatus::Rejected(error) => Err(error),
            DirectoryStatus::Body => {
                let etag = response.header("ETag").map(str::to_string);
                let last_modified = response.header("Last-Modified").map(str::to_string);
                let mut reader = response.into_reader();
                let body = read_bounded(&mut reader, MAX_DIRECTORY_BYTES)?;
                let parsed: Value = match serde_json::from_str(&body) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        tracing::warn!(
                            bytes = body.len(),
                            body_prefix = ?&body[..body.len().min(200)],
                            "interop directory: upstream returned non-JSON"
                        );
                        return Err("upstream directory is not JSON".to_string());
                    }
                };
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
        },
        Err(ureq::Error::Status(status, _)) => match classify_directory_status(status) {
            DirectoryStatus::NotModified => cached_after_not_modified(now),
            DirectoryStatus::Rejected(error) => Err(error),
            DirectoryStatus::Body => Err(format!("upstream HTTP {status}")),
        },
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
            let entry = cache().lock().ok().and_then(|guard| guard.clone());
            write_directory_json(
                writer,
                200,
                "OK",
                &body,
                Some("live"),
                None,
                entry.as_ref(),
            );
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

const MAX_PREVIEW_APP_ID: usize = 200;

/// Display-only previews need no device, sensor, clipboard or sharing
/// permission. Keep the policy explicit even though WebView2 denies most of
/// these by default; a default is not an audited boundary.
const PREVIEW_PERMISSIONS_POLICY: &str = "accelerometer=(), ambient-light-sensor=(), autoplay=(), battery=(), camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), encrypted-media=(), fullscreen=(), geolocation=(), gyroscope=(), hid=(), idle-detection=(), local-fonts=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), usb=(), web-share=(), xr-spatial-tracking=()";

#[derive(Clone, Debug)]
struct PreviewApp {
    title: String,
    url: String,
    origin: String,
}

fn html_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(character),
        }
    }
    out
}

/// Directory app ids are identifiers, never URLs, paths or authority strings.
fn valid_preview_app_id(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_PREVIEW_APP_ID
        || value.contains("://")
        || value.contains("..")
        || value.starts_with('/')
    {
        return false;
    }
    let mut characters = value.chars();
    let Some(first) = characters.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && characters.all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(character, '.' | '_' | ':' | '@' | '/' | '-')
        })
}

/// Mirrors the dashboard remote-URL policy. The result origin is the exact
/// value used in `frame-src`; a redirect to another origin is blocked by CSP.
fn preview_origin(raw: &str) -> Option<(Url, String)> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".local") {
        return None;
    }
    if let Ok(address) = host.parse::<IpAddr>() {
        match address {
            IpAddr::V4(v4) => {
                if v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || v4.is_multicast()
                {
                    return None;
                }
            }
            IpAddr::V6(v6) => {
                if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                    return None;
                }
                if let Some(v4) = v6.to_ipv4_mapped() {
                    if v4.is_loopback()
                        || v4.is_private()
                        || v4.is_link_local()
                        || v4.is_unspecified()
                        || v4.is_broadcast()
                        || v4.is_multicast()
                    {
                        return None;
                    }
                }
            }
        }
    }
    let origin = url.origin().ascii_serialization();
    if !origin.starts_with("https://") || origin.chars().any(char::is_whitespace) {
        return None;
    }
    Some((url, origin))
}

/// Looks up an app in the last validated directory snapshot. The remote URL
/// comes from the directory record, never from the request.
fn preview_app(
    body: &str,
    app_id: &str,
    host_origins: &[String],
) -> Result<PreviewApp, String> {
    let parsed: Value = serde_json::from_str(body)
        .map_err(|_| "the directory snapshot is not JSON".to_string())?;
    let applications = parsed
        .get("applications")
        .and_then(Value::as_array)
        .ok_or_else(|| "the directory snapshot has no applications".to_string())?;
    let mut matches = applications
        .iter()
        .filter(|application| application.get("appId").and_then(Value::as_str) == Some(app_id));
    let Some(application) = matches.next() else {
        return Err("the application is not in the current FINOS directory".to_string());
    };
    if matches.next().is_some() {
        return Err("the directory contains duplicate application ids".to_string());
    }

    let app_type = application
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("web");
    if app_type != "web" {
        return Err("the directory record is not a web application".to_string());
    }
    let raw_url = application
        .get("details")
        .and_then(|details| details.get("url"))
        .and_then(Value::as_str)
        .ok_or_else(|| "the directory record has no web URL".to_string())?;
    let (url, origin) = preview_origin(raw_url)
        .ok_or_else(|| "the directory web URL failed the preview policy".to_string())?;
    if host_origins
        .iter()
        .any(|host| host.eq_ignore_ascii_case(&origin))
    {
        return Err("the directory web URL targets the privileged host origin".to_string());
    }
    let title = application
        .get("title")
        .and_then(Value::as_str)
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(app_id)
        .chars()
        .take(200)
        .collect::<String>();
    Ok(PreviewApp {
        title,
        url: url.to_string(),
        origin,
    })
}

fn preview_document(app: &PreviewApp) -> String {
    let title = html_escape(&app.title);
    let url = html_escape(&app.url);
    format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{title}</title>\n<style>html,body{{margin:0;height:100%;background:#05080a}}iframe{{display:block;width:100%;height:100%;border:0;background:#fff}}</style>\n</head>\n<body>\n<iframe src=\"{url}\" title=\"{title}\" sandbox=\"allow-scripts allow-same-origin allow-forms\" referrerpolicy=\"no-referrer\"></iframe>\n</body>\n</html>\n"
    )
}

fn write_preview_html<W: Write>(writer: &mut W, app: &PreviewApp) {
    let body = preview_document(app);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: SAMEORIGIN\r\nPermissions-Policy: {}\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-src {}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\nConnection: close\r\n\r\n",
        body.len(),
        PREVIEW_PERMISSIONS_POLICY,
        app.origin,
    );
    let _ = writer.write_all(head.as_bytes());
    let _ = writer.write_all(body.as_bytes());
}

fn write_preview_error<W: Write>(writer: &mut W, status: u16, reason: &str, message: &str) {
    let message = html_escape(message);
    let body = format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Remote preview unavailable</title>\n<style>body{{margin:0;padding:24px;background:#05080a;color:#c7d3d7;font:13px/1.5 system-ui,sans-serif}}code{{color:#ffb454}}</style>\n</head>\n<body>\n<p><strong>Remote preview unavailable.</strong></p>\n<p><code>{message}</code></p>\n</body>\n</html>\n"
    );
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: SAMEORIGIN\r\nPermissions-Policy: {}\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\nConnection: close\r\n\r\n",
        body.len(),
        PREVIEW_PERMISSIONS_POLICY,
    );
    let _ = writer.write_all(head.as_bytes());
    let _ = writer.write_all(body.as_bytes());
}

fn serve_preview<W: Write>(writer: &mut W, request_path: &str, host_origins: &[String]) {
    if !remote_apps_enabled() {
        write_preview_error(
            writer,
            403,
            "Forbidden",
            "remote application embedding is disabled by host policy",
        );
        return;
    }
    let Some(app_id) = crate::lattice_query::query_param(request_path, "appId") else {
        write_preview_error(writer, 400, "Bad Request", "appId is required");
        return;
    };
    if !valid_preview_app_id(&app_id) {
        write_preview_error(writer, 400, "Bad Request", "invalid appId");
        return;
    }
    let cached = cache().lock().ok().and_then(|guard| guard.clone());
    let body = match cached {
        Some(entry) => entry.body,
        None => match fetch_directory(false) {
            Ok((body, _, _)) => body,
            Err(_) => {
                write_preview_error(
                    writer,
                    503,
                    "Service Unavailable",
                    "the FINOS directory is not available yet",
                );
                return;
            }
        },
    };
    match preview_app(&body, &app_id, host_origins) {
        Ok(app) => write_preview_html(writer, &app),
        Err(error) => write_preview_error(writer, 404, "Not Found", &error),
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
    host_origins: &[String],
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
        PREVIEW_ROUTE => {
            if method != "GET" {
                write_preview_error(writer, 405, "Method Not Allowed", "preview requires GET");
                return true;
            }
            serve_preview(writer, request_path, host_origins);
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

    /// Legacy test helper: the runtime switch now lives in `capability_policy`.
    fn parse_remote_apps(value: Option<&str>) -> bool {
        matches!(
            value.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
            Some("1" | "true" | "on" | "enabled")
        )
    }

    #[test]
    fn restricted_activation_removes_preview_and_remote_csp_origins() {
        assert!(!parse_remote_apps(Some("0")));
        assert!(!parse_remote_apps(Some("false")));
        assert!(!parse_remote_apps(Some("local-only")));
        assert!(parse_remote_apps(Some("1")));
        assert!(!parse_remote_apps(None), "missing policy must fail closed");
        assert!(!parse_remote_apps(Some("garbage")), "invalid policy must fail closed");
        assert_eq!(frame_src_value_for(false), "'self'");
        assert!(!frame_src_value_for(false).contains("fdc3.finos.org"));
        let body = policy_body(false);
        assert!(body.contains("\"previewUrl\":null"), "{body}");
        assert!(body.contains("\"approvedOrigins\":[]"), "{body}");
        assert!(body.contains("\"frameOrigins\":[]"), "{body}");
        assert!(
            body.contains("\"remoteApplicationsEnabled\":false"),
            "{body}"
        );
        assert!(!body.contains("https://fdc3.finos.org"), "{body}");
    }

    #[cfg(feature = "restricted-remote-apps")]
    #[test]
    fn restricted_build_is_compile_time_closed() {
        assert!(
            !remote_apps_enabled(),
            "restricted feature must not be re-enabled by environment"
        );
        assert_eq!(frame_src_value(), "'self'");
        let body = policy_body(remote_apps_enabled());
        assert!(body.contains("\"remoteApplicationsEnabled\":false"), "{body}");
    }

    #[test]
    fn frame_policy_is_an_explicit_origin_allowlist() {
        let value = frame_src_value_for(true);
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

    const PREVIEW_FIXTURE: &str = r#"{
        "applications": [
            {
                "appId": "ticker-chart",
                "title": "Ticker <Chart>",
                "type": "web",
                "details": { "url": "https://apps.connectifi-interop.com/sail/tickerChart.html?a=1&b=2" }
            },
            {
                "appId": "native-only",
                "title": "Native Only",
                "type": "native",
                "details": { "url": "https://example.com/native" }
            },
            {
                "appId": "insecure",
                "title": "Insecure",
                "type": "web",
                "details": { "url": "http://example.com/app" }
            },
            {
                "appId": "credentialed",
                "title": "Credentialed",
                "type": "web",
                "details": { "url": "https://user:pass@example.com/app" }
            },
            {
                "appId": "private",
                "title": "Private",
                "type": "web",
                "details": { "url": "https://127.0.0.1/app" }
            }
        ]
    }"#;

    #[test]
    fn policy_advertises_the_sandboxed_preview_route() {
        // The served default is fail-closed; an enabled capability policy must
        // advertise the exact preview route and fixed origin allowlist.
        let out = policy_body(true);
        assert!(
            out.contains("\"previewUrl\":\"/lattice/api/interop/preview\""),
            "{out}"
        );
        assert!(
            out.contains("\"approvedOrigins\":[\"https://fdc3.finos.org\"]"),
            "{out}"
        );
    }

    #[test]
    fn directory_metadata_separates_content_time_from_revalidation_time() {
        let entry = CacheEntry {
            body: "{}".to_string(),
            fetched_at_ms: 1_700_000_000_000,
            etag: Some("\"abc\"".to_string()),
            last_modified: Some("Fri, 19 Sep 2025 10:33:08 GMT".to_string()),
        };
        let mut buffer: Vec<u8> = Vec::new();
        write_directory_json(
            &mut buffer,
            200,
            "OK",
            "{}",
            Some("cached"),
            None,
            Some(&entry),
        );
        let out = String::from_utf8(buffer).expect("directory response is UTF-8");
        assert!(
            out.contains("X-NAI-Interop-Fetched-At: 1700000000000"),
            "{out}"
        );
        assert!(
            out.contains(
                "X-NAI-Interop-Content-Last-Modified: Fri, 19 Sep 2025 10:33:08 GMT"
            ),
            "{out}"
        );
        assert!(out.contains("X-NAI-Interop-ETag: \"abc\""), "{out}");
    }

    #[test]
    fn preview_document_frames_exactly_the_directory_origin() {
        let app = preview_app(PREVIEW_FIXTURE, "ticker-chart", &[]).expect("valid preview app");
        assert_eq!(app.origin, "https://apps.connectifi-interop.com");
        assert!(app.url.ends_with("?a=1&b=2"));
        let document = preview_document(&app);
        assert!(document.contains("sandbox=\"allow-scripts allow-same-origin allow-forms\""));
        assert!(document.contains("https://apps.connectifi-interop.com/sail/tickerChart.html?a=1&amp;b=2"));
        assert!(document.contains("Ticker &lt;Chart&gt;"));
        assert!(!document.contains("frame-src"));
        assert!(
            !document.contains("allow=\"fullscreen\""),
            "the preview frame must not delegate fullscreen"
        );

        let mut buffer: Vec<u8> = Vec::new();
        write_preview_html(&mut buffer, &app);
        let out = String::from_utf8(buffer).expect("preview is UTF-8");
        assert!(
            out.contains("frame-src https://apps.connectifi-interop.com;"),
            "{out}"
        );
        assert!(out.contains("frame-ancestors 'self'"), "{out}");
        assert!(!out.contains("frame-src *"), "{out}");
        assert!(!out.contains("frame-src https:;"), "{out}");
        assert!(
            out.contains("Permissions-Policy: accelerometer=()")
                && out.contains("camera=()")
                && out.contains("microphone=()")
                && out.contains("geolocation=()")
                && out.contains("clipboard-read=()")
                && out.contains("usb=()"),
            "device and clipboard permissions must be denied explicitly: {out}"
        );
    }

    #[test]
    fn preview_rejects_records_the_host_must_not_frame() {
        assert!(preview_app(PREVIEW_FIXTURE, "missing", &[]).is_err());
        assert!(preview_app(PREVIEW_FIXTURE, "native-only", &[]).is_err());
        assert!(preview_app(PREVIEW_FIXTURE, "insecure", &[]).is_err());
        assert!(preview_app(PREVIEW_FIXTURE, "credentialed", &[]).is_err());
        assert!(preview_app(PREVIEW_FIXTURE, "private", &[]).is_err());
        assert!(preview_app("not json", "ticker-chart", &[]).is_err());
    }

    #[test]
    fn preview_rejects_a_directory_record_for_the_privileged_host_origin() {
        let fixture = r#"{
            "applications": [
                {
                    "appId": "host-origin",
                    "title": "Host Origin",
                    "type": "web",
                    "details": { "url": "https://lattice.example/lattice/" }
                }
            ]
        }"#;
        assert!(
            preview_app(
                fixture,
                "host-origin",
                &["https://lattice.example".to_string()],
            )
            .is_err(),
            "a directory record must never frame the privileged host origin"
        );
        assert!(
            preview_app(fixture, "host-origin", &[]).is_ok(),
            "the same public origin is acceptable when it is not this host"
        );
    }

    #[test]
    fn preview_eligibility_is_recomputed_from_the_current_snapshot() {
        let first = r#"{
            "applications": [
                {
                    "appId": "moving-app",
                    "title": "Moving App",
                    "type": "web",
                    "details": { "url": "https://first.example/app" }
                }
            ]
        }"#;
        let changed = r#"{
            "applications": [
                {
                    "appId": "moving-app",
                    "title": "Moving App",
                    "type": "web",
                    "details": { "url": "https://second.example/app" }
                }
            ]
        }"#;
        let removed = r#"{"applications":[]}"#;
        assert_eq!(
            preview_app(first, "moving-app", &[]).expect("first snapshot").origin,
            "https://first.example"
        );
        assert_eq!(
            preview_app(changed, "moving-app", &[]).expect("changed snapshot").origin,
            "https://second.example"
        );
        assert!(
            preview_app(removed, "moving-app", &[]).is_err(),
            "a removed record must invalidate preview eligibility"
        );
        assert!(
            preview_app(
                changed,
                "moving-app",
                &["https://second.example".to_string()],
            )
            .is_err(),
            "a changed origin must be re-evaluated against the host origin policy"
        );
    }

    #[test]
    fn preview_rejects_duplicate_application_ids() {
        let fixture = r#"{
            "applications": [
                {
                    "appId": "duplicate",
                    "title": "First",
                    "type": "web",
                    "details": { "url": "https://first.example/app" }
                },
                {
                    "appId": "duplicate",
                    "title": "Second",
                    "type": "web",
                    "details": { "url": "https://second.example/app" }
                }
            ]
        }"#;
        assert!(preview_app(fixture, "duplicate", &[]).is_err());
    }

    #[test]
    fn conditional_directory_status_is_classified_before_reading_a_body() {
        assert!(matches!(
            classify_directory_status(200),
            DirectoryStatus::Body
        ));
        assert!(matches!(
            classify_directory_status(304),
            DirectoryStatus::NotModified
        ));
        assert!(matches!(
            classify_directory_status(301),
            DirectoryStatus::Rejected(_)
        ));
        assert!(matches!(
            classify_directory_status(503),
            DirectoryStatus::Rejected(_)
        ));
    }

    #[test]
    fn preview_app_ids_cannot_smuggle_a_url_or_path() {
        assert!(valid_preview_app_id("ticker-chart"));
        assert!(valid_preview_app_id("fdc3.finos.org/app:1"));
        assert!(!valid_preview_app_id(""));
        assert!(!valid_preview_app_id("../etc/passwd"));
        assert!(!valid_preview_app_id("https://example.com"));
        assert!(!valid_preview_app_id("app id"));
        assert!(!valid_preview_app_id(&"a".repeat(MAX_PREVIEW_APP_ID + 1)));
    }
}
