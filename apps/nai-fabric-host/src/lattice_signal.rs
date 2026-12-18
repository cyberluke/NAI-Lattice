//! NAI SIGNAL remote intelligence adapter.
//!
//! NAI SIGNAL is a Linux-hosted intelligence service (`web.nanotrik.ai`). This
//! module is the Windows Lattice host half of that integration:
//!
//! * one capability-scoped HTTPS client for the documented SIGNAL endpoints;
//! * a strict endpoint + parameter allowlist (the dashboard/extension cannot
//!   use the host as an arbitrary fetch proxy);
//! * bounded JSON responses and bounded NDJSON streaming with natural
//!   backpressure, per-call timeouts and a small retry policy;
//! * a short-lived, bounded cache with explicit stale-on-error semantics;
//! * canonical `observability.log.v1` evidence for every call (latency, status,
//!   cache state, snapshot identity, remote generation time, local receipt
//!   time, and the active investigation when the client supplies one);
//! * explicit user-pinned evidence in a bounded local directory; the SIGNAL
//!   datalake is never replicated into SurrealKV;
//! * the released peer-mesh renderer (Three.js Mahjong) served byte-for-byte
//!   from a SHA-256 pin, so Lattice can preserve the real renderer without
//!   granting a sandboxed module network egress or copying/rewriting its code.
//!
//! Credentials are read by the host only (environment token or a token file)
//! and are never returned, logged or forwarded to a sandboxed extension.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use url::Url;

pub(crate) const STATUS_SCHEMA: &str = "nai.signal.status.v1";
pub(crate) const PIN_SCHEMA: &str = "nai.signal.pin.v1";
pub(crate) const RENDERER_PIN_SCHEMA: &str = "nai.signal.renderer-pin.v1";

const DEFAULT_BASE: &str = "https://web.nanotrik.ai";
const DEFAULT_ALLOWED_HOST: &str = "web.nanotrik.ai";
const MAX_QUERY_CHARS: usize = 600;
const MAX_ID_CHARS: usize = 200;
const MAX_CACHE_ENTRIES: usize = 128;
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_PIN_BYTES: usize = 1024 * 1024;
const MAX_PIN_PAYLOAD_BYTES: usize = 512 * 1024;
const MAX_PIN_FILES: usize = 200;
const MAX_STREAM_LINE_BYTES: usize = 256 * 1024;
const MAX_CONCURRENT_STREAMS: usize = 8;
const MAX_RENDERER_FILE_BYTES: u64 = 16 * 1024 * 1024;

static ACTIVE_STREAMS: AtomicUsize = AtomicUsize::new(0);
static CACHE: OnceLock<Mutex<ResponseCache>> = OnceLock::new();
static CONFIG: OnceLock<Result<SignalConfig, String>> = OnceLock::new();
static RENDERER_PIN: OnceLock<Result<RendererPin, String>> = OnceLock::new();
/// Newest newswire module observed on the real `search/stream` NDJSON. The
/// widget fabric reads this cache only; the toolbar never triggers a remote
/// SIGNAL call. `(fetched_at_ms, headlines)`.
static LAST_NEWSWIRE: OnceLock<Mutex<Option<(u64, Vec<String>)>>> = OnceLock::new();
static BACKGROUND_SYNC_STARTED: AtomicBool = AtomicBool::new(false);
static SYNC_TRIGGER: LazyLock<(Mutex<bool>, Condvar)> =
    LazyLock::new(|| (Mutex::new(false), Condvar::new()));
const NEWSWIRE_STALE_MS: u64 = 5 * 60 * 1000;
const MAX_NEWSWIRE_HEADLINES: usize = 24;

// ===========================================================================
// Configuration
// ===========================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SignalLanguage {
    Cs,
    En,
}

impl Default for SignalLanguage {
    fn default() -> Self {
        Self::En
    }
}

impl SignalLanguage {
    fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "cs" | "cz" | "czech" => Some(Self::Cs),
            "en" | "english" => Some(Self::En),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Cs => "cs",
            Self::En => "en",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cs => "Czech",
            Self::En => "English",
        }
    }
}

#[derive(Clone)]
pub(crate) struct SignalConfig {
    pub base: Url,
    pub language: SignalLanguage,
    pub timeout: Duration,
    pub stream_timeout: Duration,
    pub max_response_bytes: usize,
    pub max_stream_bytes: usize,
    pub cache_ttl: Duration,
    pub retry_attempts: u32,
    pub retry_base: Duration,
    pub token: Option<String>,
    allowed_hosts: Vec<String>,
}

impl std::fmt::Debug for SignalConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignalConfig")
            .field("base", &self.base)
            .field("language", &self.language)
            .field("timeout", &self.timeout)
            .field("stream_timeout", &self.stream_timeout)
            .field("max_response_bytes", &self.max_response_bytes)
            .field("max_stream_bytes", &self.max_stream_bytes)
            .field("cache_ttl", &self.cache_ttl)
            .field("retry_attempts", &self.retry_attempts)
            .field("retry_base", &self.retry_base)
            .field("token", &self.token.as_ref().map(|_| "<configured>"))
            .field("allowed_hosts", &self.allowed_hosts)
            .finish()
    }
}

impl SignalConfig {
    fn from_env_and_file() -> Result<Self, String> {
        let mut base = std::env::var("NAI_SIGNAL_BASE_URL").unwrap_or_else(|_| DEFAULT_BASE.into());
        let mut language = std::env::var("NAI_SIGNAL_LANG")
            .ok()
            .and_then(|value| SignalLanguage::parse(&value))
            .unwrap_or(SignalLanguage::En);
        let mut timeout_ms = 20_000u64;
        let mut stream_timeout_ms = 90_000u64;
        let mut max_response_bytes = 8 * 1024 * 1024usize;
        let mut cache_ttl_ms = 60_000u64;
        let mut retry_attempts = 2u32;
        let mut retry_base_ms = 250u64;
        let mut allowed_hosts = vec![DEFAULT_ALLOWED_HOST.to_string()];
        let mut token_file: Option<String> = None;

        if let Some(path) = signal_config_path() {
            if let Ok(bytes) = std::fs::read(&path) {
                if bytes.len() > 64 * 1024 {
                    return Err("signal.json exceeds 64 KiB".to_string());
                }
                let value: Value = serde_json::from_slice(&bytes)
                    .map_err(|error| format!("signal.json is malformed: {error}"))?;
                if value.get("schema").and_then(Value::as_str) != Some("nai.signal.config.v1") {
                    return Err("signal.json schema must be nai.signal.config.v1".to_string());
                }
                if let Some(value) = value.get("baseUrl").and_then(Value::as_str) {
                    base = value.to_string();
                }
                if let Some(value) = value.get("language").and_then(Value::as_str) {
                    language = SignalLanguage::parse(value)
                        .ok_or_else(|| "signal.json language must be cs or en".to_string())?;
                }
                if let Some(value) = value.get("timeoutMs").and_then(Value::as_u64) {
                    timeout_ms = value;
                }
                if let Some(value) = value.get("streamTimeoutMs").and_then(Value::as_u64) {
                    stream_timeout_ms = value;
                }
                if let Some(value) = value.get("maxResponseBytes").and_then(Value::as_u64) {
                    max_response_bytes = value as usize;
                }
                if let Some(value) = value.get("cacheTtlMs").and_then(Value::as_u64) {
                    cache_ttl_ms = value;
                }
                if let Some(value) = value.get("retryAttempts").and_then(Value::as_u64) {
                    retry_attempts = value.min(5) as u32;
                }
                if let Some(value) = value.get("retryBaseDelayMs").and_then(Value::as_u64) {
                    retry_base_ms = value;
                }
                if let Some(list) = value.get("allowedHosts").and_then(Value::as_array) {
                    allowed_hosts = list
                        .iter()
                        .filter_map(Value::as_str)
                        .map(|host| host.trim().to_ascii_lowercase())
                        .filter(|host| !host.is_empty())
                        .collect();
                }
                if let Some(value) = value.get("tokenFile").and_then(Value::as_str) {
                    token_file = Some(value.to_string());
                }
            }
        }

        if let Ok(value) = std::env::var("NAI_SIGNAL_TIMEOUT_MS") {
            if let Ok(parsed) = value.parse::<u64>() {
                timeout_ms = parsed;
            }
        }
        if let Ok(value) = std::env::var("NAI_SIGNAL_STREAM_TIMEOUT_MS") {
            if let Ok(parsed) = value.parse::<u64>() {
                stream_timeout_ms = parsed;
            }
        }
        if let Ok(value) = std::env::var("NAI_SIGNAL_CACHE_TTL_MS") {
            if let Ok(parsed) = value.parse::<u64>() {
                cache_ttl_ms = parsed;
            }
        }
        if let Ok(value) = std::env::var("NAI_SIGNAL_RETRY_ATTEMPTS") {
            if let Ok(parsed) = value.parse::<u32>() {
                retry_attempts = parsed.min(5);
            }
        }
        if let Ok(value) = std::env::var("NAI_SIGNAL_ALLOWED_HOSTS") {
            let parsed: Vec<String> = value
                .split(',')
                .map(|host| host.trim().to_ascii_lowercase())
                .filter(|host| !host.is_empty())
                .collect();
            if !parsed.is_empty() {
                allowed_hosts = parsed;
            }
        }
        if let Ok(value) = std::env::var("NAI_SIGNAL_TOKEN_FILE") {
            token_file = Some(value);
        }
        let token = match std::env::var("NAI_SIGNAL_TOKEN") {
            Ok(value) if !value.trim().is_empty() => Some(value.trim().to_string()),
            _ => match token_file {
                Some(path) if !path.trim().is_empty() => {
                    let bytes = std::fs::read(path.trim())
                        .map_err(|error| format!("signal token file is unreadable: {error}"))?;
                    if bytes.len() > 16 * 1024 {
                        return Err("signal token file exceeds 16 KiB".to_string());
                    }
                    let value = String::from_utf8(bytes)
                        .map_err(|_| "signal token file is not UTF-8".to_string())?;
                    let value = value.trim().to_string();
                    if value.is_empty() {
                        None
                    } else {
                        Some(value)
                    }
                }
                _ => None,
            },
        };

        timeout_ms = timeout_ms.clamp(1_000, 120_000);
        stream_timeout_ms = stream_timeout_ms.clamp(5_000, 300_000);
        max_response_bytes = max_response_bytes.clamp(64 * 1024, 32 * 1024 * 1024);
        cache_ttl_ms = cache_ttl_ms.clamp(0, 3_600_000);
        retry_base_ms = retry_base_ms.clamp(25, 5_000);

        let base = parse_base_url(&base, &allowed_hosts)?;
        Ok(Self {
            base,
            language,
            timeout: Duration::from_millis(timeout_ms),
            stream_timeout: Duration::from_millis(stream_timeout_ms),
            max_response_bytes,
            max_stream_bytes: max_response_bytes.saturating_mul(2),
            cache_ttl: Duration::from_millis(cache_ttl_ms),
            retry_attempts,
            retry_base: Duration::from_millis(retry_base_ms),
            token,
            allowed_hosts,
        })
    }

    fn host(&self) -> String {
        self.base
            .host_str()
            .map(str::to_string)
            .unwrap_or_else(|| DEFAULT_ALLOWED_HOST.to_string())
    }

    fn auth_fingerprint(&self) -> String {
        match self.token.as_deref() {
            Some(token) if !token.is_empty() => {
                let mut hasher = Sha256::new();
                hasher.update(b"nai.signal.auth.v1|");
                hasher.update(token.as_bytes());
                format!("token:{}", &hex(&hasher.finalize())[..12])
            }
            _ => "anon".to_string(),
        }
    }

    fn endpoint_timeout(&self, endpoint: Endpoint) -> Duration {
        match endpoint {
            Endpoint::Health => Duration::from_millis(5_000),
            Endpoint::MeshField => self.timeout.max(Duration::from_millis(45_000)),
            Endpoint::MeshRelation => self.timeout.max(Duration::from_millis(30_000)),
            Endpoint::SearchStream => self.stream_timeout,
            Endpoint::Mesh => self.timeout.max(Duration::from_millis(45_000)),
            _ => self.timeout,
        }
    }

    fn endpoint_cache_ttl(&self, endpoint: Endpoint) -> Duration {
        let multiplier = match endpoint {
            Endpoint::Health => return Duration::from_millis(5_000),
            Endpoint::Trends => 1,
            Endpoint::Discover => 2,
            Endpoint::Search => 1,
            Endpoint::Mesh => 5,
            Endpoint::MeshField => 10,
            Endpoint::MeshConnections => 2,
            Endpoint::MeshAnalytics => 2,
            Endpoint::MeshRelation => 3,
            Endpoint::MeshDocument => 10,
            Endpoint::MeshObservations => 5,
            Endpoint::FinanceNews => 2,
            Endpoint::FinanceMarketSnapshot => 1,
            Endpoint::FinanceMarketBars => 3,
            Endpoint::FinanceInstrumentsResolve => 10,
            Endpoint::FinanceProviders => 5,
            Endpoint::SearchStream => return Duration::ZERO,
        };
        self.cache_ttl.saturating_mul(multiplier)
    }

    fn cacheable(&self, endpoint: Endpoint) -> bool {
        endpoint != Endpoint::SearchStream && !self.endpoint_cache_ttl(endpoint).is_zero()
    }
}

fn signal_config_path() -> Option<std::path::PathBuf> {
    std::env::var_os("NAI_SIGNAL_CONFIG")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("LOCALAPPDATA").map(|local| {
                std::path::PathBuf::from(local)
                    .join("NAI")
                    .join("Lattice")
                    .join("signal.json")
            })
        })
}

fn parse_base_url(raw: &str, allowed_hosts: &[String]) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|error| format!("invalid NAI SIGNAL base URL: {error}"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("NAI SIGNAL base URL must not contain credentials".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("NAI SIGNAL base URL must not contain a query or fragment".to_string());
    }
    if url.path() != "/" && !url.path().is_empty() {
        return Err("NAI SIGNAL base URL must be an origin, without a path prefix".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "NAI SIGNAL base URL has no host".to_string())?
        .to_ascii_lowercase();
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1");
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("NAI SIGNAL base URL must use https (http is allowed only on loopback)".to_string());
    }
    if !loopback && !allowed_hosts.iter().any(|allowed| allowed == &host) {
        return Err(format!(
            "NAI SIGNAL host {host} is not allowlisted; add it to allowedHosts explicitly"
        ));
    }
    Ok(url)
}

fn service() -> Result<&'static SignalConfig, String> {
    CONFIG
        .get_or_init(SignalConfig::from_env_and_file)
        .as_ref()
        .map_err(Clone::clone)
}

// ===========================================================================
// Endpoints and validated parameters
// ===========================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Endpoint {
    Health,
    Search,
    SearchStream,
    Discover,
    Trends,
    Mesh,
    MeshField,
    MeshConnections,
    MeshAnalytics,
    MeshRelation,
    MeshDocument,
    MeshObservations,
    FinanceNews,
    FinanceMarketSnapshot,
    FinanceMarketBars,
    FinanceInstrumentsResolve,
    FinanceProviders,
}

impl Endpoint {
    fn from_route(route: &str) -> Option<Self> {
        match route {
            "health" => Some(Self::Health),
            "search" => Some(Self::Search),
            "search/stream" => Some(Self::SearchStream),
            "discover" => Some(Self::Discover),
            "trends" => Some(Self::Trends),
            "mesh" => Some(Self::Mesh),
            "mesh/field" => Some(Self::MeshField),
            "mesh/connections" => Some(Self::MeshConnections),
            "mesh/analytics" => Some(Self::MeshAnalytics),
            "mesh/relation" => Some(Self::MeshRelation),
            "mesh/document" => Some(Self::MeshDocument),
            "mesh/observations" => Some(Self::MeshObservations),
            "finance/news" => Some(Self::FinanceNews),
            "finance/market/snapshot" => Some(Self::FinanceMarketSnapshot),
            "finance/market/bars" => Some(Self::FinanceMarketBars),
            "finance/instruments/resolve" => Some(Self::FinanceInstrumentsResolve),
            "finance/providers" => Some(Self::FinanceProviders),
            _ => None,
        }
    }

    fn route(self) -> &'static str {
        match self {
            Self::Health => "health",
            Self::Search => "search",
            Self::SearchStream => "search/stream",
            Self::Discover => "discover",
            Self::Trends => "trends",
            Self::Mesh => "mesh",
            Self::MeshField => "mesh/field",
            Self::MeshConnections => "mesh/connections",
            Self::MeshAnalytics => "mesh/analytics",
            Self::MeshRelation => "mesh/relation",
            Self::MeshDocument => "mesh/document",
            Self::MeshObservations => "mesh/observations",
            Self::FinanceNews => "finance/news",
            Self::FinanceMarketSnapshot => "finance/market/snapshot",
            Self::FinanceMarketBars => "finance/market/bars",
            Self::FinanceInstrumentsResolve => "finance/instruments/resolve",
            Self::FinanceProviders => "finance/providers",
        }
    }

    fn upstream_path(self) -> &'static str {
        match self {
            Self::Health => "/api/health",
            Self::Search => "/api/search",
            Self::SearchStream => "/api/search/stream",
            Self::Discover => "/api/discover",
            Self::Trends => "/api/trends",
            Self::Mesh => "/api/mesh",
            Self::MeshField => "/api/mesh/field",
            Self::MeshConnections => "/api/mesh/connections",
            Self::MeshAnalytics => "/api/mesh/analytics",
            Self::MeshRelation => "/api/mesh/relation",
            Self::MeshDocument => "/api/mesh/document",
            Self::MeshObservations => "/api/mesh/observations",
            Self::FinanceNews => "/api/finance/v1/news",
            Self::FinanceMarketSnapshot => "/api/finance/v1/market/snapshot",
            Self::FinanceMarketBars => "/api/finance/v1/market/bars",
            Self::FinanceInstrumentsResolve => "/api/finance/v1/instruments/resolve",
            Self::FinanceProviders => "/api/finance/v1/providers",
        }
    }

    fn requires_query(self) -> bool {
        matches!(
            self,
            Self::Search
                | Self::SearchStream
                | Self::Mesh
                | Self::MeshField
                | Self::MeshConnections
                | Self::MeshAnalytics
                | Self::MeshRelation
                | Self::MeshDocument
                | Self::MeshObservations
                | Self::FinanceInstrumentsResolve
        )
    }

    fn needs_snapshot(self) -> bool {
        matches!(
            self,
            Self::MeshRelation | Self::MeshDocument | Self::MeshObservations
        )
    }

    fn allows(self, key: &str) -> bool {
        match self {
            Self::Health | Self::Trends => false,
            Self::Discover => matches!(key, "lang"),
            Self::Search => matches!(key, "q" | "lang" | "page" | "lane" | "lanePage"),
            Self::SearchStream => matches!(key, "q" | "lang" | "page"),
            Self::Mesh => matches!(
                key,
                "q" | "lang" | "snapshot" | "mode" | "basis" | "lens" | "compare" | "operation" | "control"
            ),
            Self::MeshField => matches!(key, "q" | "lang" | "snapshot" | "algo" | "presentation"),
            Self::MeshConnections => matches!(
                key,
                "q" | "lang" | "snapshot" | "presentation" | "mode" | "basis" | "lens"
                    | "compare" | "operation" | "control"
            ),
            Self::MeshAnalytics => matches!(key, "q" | "lang" | "snapshot" | "algo"),
            Self::MeshRelation => matches!(
                key,
                "q" | "lang" | "snapshot" | "id" | "hops" | "mode" | "basis" | "lens"
                    | "compare" | "operation" | "control"
            ),
            Self::MeshDocument | Self::MeshObservations => {
                matches!(
                    key,
                    "q" | "lang" | "snapshot" | "id" | "mode" | "basis" | "lens"
                        | "compare" | "operation" | "control"
                )
            }
            Self::FinanceNews => matches!(
                key,
                "ticker"
                    | "q"
                    | "lang"
                    | "limit"
                    | "cursor"
                    | "sector"
                    | "macro"
                    | "since"
                    | "until"
                    | "refresh"
                    | "originLang"
            ),
            Self::FinanceMarketSnapshot => matches!(key, "symbols" | "feed"),
            Self::FinanceMarketBars => matches!(
                key,
                "symbols" | "timeframe" | "start" | "end" | "limit" | "feed" | "pageToken"
            ),
            Self::FinanceInstrumentsResolve => matches!(key, "q" | "exchange" | "isin" | "lei"),
            Self::FinanceProviders => false,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct SignalParams {
    query: Option<String>,
    language: SignalLanguage,
    snapshot: Option<String>,
    presentation: Option<String>,
    upstream: Vec<(String, String)>,
    investigation_id: Option<String>,
}

impl SignalParams {
    fn parse(
        endpoint: Endpoint,
        raw_query: &str,
        config: &SignalConfig,
        investigation_header: Option<&str>,
    ) -> Result<Self, String> {
        let mut seen: BTreeMap<String, String> = BTreeMap::new();
        let mut investigation_from_query: Option<String> = None;
        for (key, value) in url::form_urlencoded::parse(raw_query.as_bytes()) {
            let key = key.into_owned();
            let value = value.into_owned();
            // Investigation identity is local evidence metadata. It is
            // validated here and never forwarded upstream.
            if key == "investigation" {
                let Some(parsed) = validate_investigation_id(&value) else {
                    return Err("investigation is invalid".to_string());
                };
                if investigation_from_query.replace(parsed).is_some() {
                    return Err("parameter investigation must appear once".to_string());
                }
                continue;
            }
            if !endpoint.allows(&key) {
                return Err(format!("parameter {key} is not allowed for {}", endpoint.route()));
            }
            if seen.insert(key.clone(), value).is_some() {
                return Err(format!("parameter {key} must appear once"));
            }
        }
        let mut params = SignalParams {
            language: config.language,
            investigation_id: investigation_from_query
                .or_else(|| investigation_header.and_then(validate_investigation_id)),
            ..Default::default()
        };
        for (key, value) in &seen {
            match key.as_str() {
                "q" => {
                    let query = value.trim();
                    let chars = query.chars().count();
                    if chars == 0 || chars > MAX_QUERY_CHARS {
                        return Err(format!("q must have 1 to {MAX_QUERY_CHARS} characters"));
                    }
                    if query.chars().any(|ch| ch == '\0' || ch == '\r' || ch == '\n') {
                        return Err("q must not contain control characters".to_string());
                    }
                    params.query = Some(query.to_string());
                }
                "lang" => {
                    params.language = SignalLanguage::parse(value)
                        .ok_or_else(|| "lang must be cs or en".to_string())?;
                }
                "snapshot" => {
                    if !is_sha256_hex(value) {
                        return Err("snapshot must be 64 lowercase hex characters".to_string());
                    }
                    params.snapshot = Some(value.clone());
                }
                "presentation" => {
                    if !valid_presentation(value) {
                        return Err("presentation is invalid".to_string());
                    }
                    params.presentation = Some(value.clone());
                }
                "page" | "lanePage" => {
                    let parsed = value
                        .parse::<u32>()
                        .map_err(|_| format!("{key} must be an integer"))?;
                    if !(1..=20).contains(&parsed) {
                        return Err(format!("{key} must be between 1 and 20"));
                    }
                }
                "hops" => {
                    let parsed = value
                        .parse::<u32>()
                        .map_err(|_| "hops must be an integer".to_string())?;
                    if !(1..=3).contains(&parsed) {
                        return Err("hops must be between 1 and 3".to_string());
                    }
                }
                "lane" => {
                    if value.is_empty()
                        || value.len() > 32
                        || !value
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
                    {
                        return Err("lane is invalid".to_string());
                    }
                }
                "algo" => {
                    if value != "v1" && value != "v2" {
                        return Err("algo must be v1 or v2".to_string());
                    }
                }
                "id" => {
                    let chars = value.chars().count();
                    if chars == 0 || chars > MAX_ID_CHARS {
                        return Err(format!("id must have 1 to {MAX_ID_CHARS} characters"));
                    }
                    if !value.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'~' | b'_' | b'.' | b':' | b'-')
                    }) {
                        return Err("id contains unsupported characters".to_string());
                    }
                }
                "mode" | "basis" | "lens" | "compare" | "operation" | "control" => {
                    if value.is_empty()
                        || value.len() > 40
                        || !value
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
                    {
                        return Err(format!("{key} is invalid"));
                    }
                }
                "ticker" => {
                    let chars = value.chars().count();
                    if chars == 0 || chars > 32 {
                        return Err("ticker must have 1 to 32 characters".to_string());
                    }
                    if !value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
                    {
                        return Err("ticker contains unsupported characters".to_string());
                    }
                }
                "symbols" => {
                    let chars = value.chars().count();
                    if chars == 0 || chars > 512 {
                        return Err("symbols must have 1 to 512 characters".to_string());
                    }
                    if !value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b',' || b == b'.' || b == b'-' || b == b'_')
                    {
                        return Err("symbols contains unsupported characters".to_string());
                    }
                }
                "timeframe" => {
                    if value.is_empty()
                        || value.len() > 16
                        || !value.bytes().all(|b| b.is_ascii_alphanumeric())
                    {
                        return Err("timeframe is invalid".to_string());
                    }
                }
                "limit" => {
                    let parsed = value
                        .parse::<u32>()
                        .map_err(|_| "limit must be an integer".to_string())?;
                    if !(1..=100).contains(&parsed) {
                        return Err("limit must be between 1 and 100".to_string());
                    }
                }
                "feed" => {
                    if value != "iex" && value != "delayed_sip" && value != "sip" {
                        return Err("feed must be iex, delayed_sip, or sip".to_string());
                    }
                }
                "macro" => {
                    if value != "0" && value != "1" {
                        return Err("macro must be 0 or 1".to_string());
                    }
                }
                "cursor" | "pageToken" | "sector" | "start" | "end" | "since" | "until"
                | "exchange" | "isin" | "lei" | "originLang" | "refresh" => {
                    if value.is_empty()
                        || value.len() > 128
                        || value.chars().any(|ch| ch == '\0' || ch == '\r' || ch == '\n')
                    {
                        return Err(format!("{key} is invalid"));
                    }
                }
                _ => return Err(format!("parameter {key} is not allowed")),
            }
            params.upstream.push((key.clone(), value.clone()));
        }
        if endpoint.requires_query() && params.query.is_none() {
            return Err("q is required".to_string());
        }
        if endpoint.needs_snapshot() && params.snapshot.is_none() {
            return Err("snapshot is required for this endpoint".to_string());
        }
        if matches!(endpoint, Endpoint::MeshRelation | Endpoint::MeshDocument) && !seen.contains_key("id") {
            return Err("id is required for this endpoint".to_string());
        }
        // The service's language default is explicit; every request carries it.
        if endpoint.allows("lang") && !seen.contains_key("lang") {
            params
                .upstream
                .push(("lang".to_string(), params.language.as_str().to_string()));
        }
        params.upstream.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        Ok(params)
    }

    fn upstream_url(&self, config: &SignalConfig, endpoint: Endpoint) -> Result<Url, String> {
        let mut url = config.base.clone();
        url.set_path(endpoint.upstream_path());
        url.set_query(None);
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in &self.upstream {
                pairs.append_pair(key, value);
            }
        }
        Ok(url)
    }

    fn query_hash(&self) -> Option<String> {
        self.query.as_deref().map(|query| sha256_hex(query.as_bytes()))
    }
}

fn validate_investigation_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 80
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn valid_presentation(value: &str) -> bool {
    let Some((name, version)) = value.split_once('/') else {
        return false;
    };
    !name.is_empty()
        && name.len() <= 48
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !version.is_empty()
        && version.len() <= 4
        && version.bytes().all(|b| b.is_ascii_digit())
}

// ===========================================================================
// HTTP client, response cache and evidence
// ===========================================================================

#[derive(Clone, Debug, Default)]
struct EvidenceRefs {
    articles: Vec<String>,
    relations: Vec<String>,
    documents: Vec<String>,
}

#[derive(Clone, Debug)]
struct FetchedResponse {
    status: u16,
    body: Vec<u8>,
    latency_ms: u64,
    attempts: u32,
    snapshot_id: Option<String>,
    remote_generated_at_ms: Option<u64>,
    remote_processing_ms: Option<u64>,
    source_published: Option<(String, Option<u64>)>,
    refs: EvidenceRefs,
}

#[derive(Clone, Debug)]
struct CacheEntry {
    body: std::sync::Arc<Vec<u8>>,
    status: u16,
    fetched_at_ms: u64,
    expires_at_ms: u64,
    snapshot_id: Option<String>,
    remote_generated_at_ms: Option<u64>,
    remote_processing_ms: Option<u64>,
    refs: EvidenceRefs,
}

#[derive(Default)]
struct ResponseCache {
    entries: HashMap<String, CacheEntry>,
    bytes: usize,
}

impl ResponseCache {
    fn get(&mut self, key: &str, now: u64) -> Option<(CacheEntry, bool)> {
        let entry = self.entries.get(key)?.clone();
        let stale = now >= entry.expires_at_ms;
        Some((entry, stale))
    }

    fn put(&mut self, key: String, entry: CacheEntry) {
        if let Some(previous) = self.entries.insert(key, entry.clone()) {
            self.bytes = self.bytes.saturating_sub(previous.body.len());
        }
        self.bytes = self.bytes.saturating_add(entry.body.len());
        self.evict();
    }

    fn evict(&mut self) {
        if self.entries.len() <= MAX_CACHE_ENTRIES && self.bytes <= MAX_CACHE_BYTES {
            return;
        }
        let mut order: Vec<(String, u64)> = self
            .entries
            .iter()
            .map(|(key, entry)| (key.clone(), entry.fetched_at_ms))
            .collect();
        order.sort_by_key(|(_, fetched)| *fetched);
        for (key, _) in order {
            if self.entries.len() <= MAX_CACHE_ENTRIES && self.bytes <= MAX_CACHE_BYTES {
                break;
            }
            if let Some(removed) = self.entries.remove(&key) {
                self.bytes = self.bytes.saturating_sub(removed.body.len());
            }
        }
    }
}

fn cache() -> &'static Mutex<ResponseCache> {
    CACHE.get_or_init(|| Mutex::new(ResponseCache::default()))
}

fn newswire_cache() -> &'static Mutex<Option<(u64, Vec<String>)>> {
    LAST_NEWSWIRE.get_or_init(|| Mutex::new(None))
}

/// Extracts bounded headline strings from a SIGNAL news module. The upstream
/// module is either an array or `{items:[...]}`; only string titles are used,
/// and duplicates are removed. This is display text, never evidence.
fn extract_news_titles(value: &Value, limit: usize) -> Vec<String> {
    let module = value
        .pointer("/modules/news")
        .or_else(|| value.get("module"))
        .unwrap_or(value);
    let items: Vec<&Value> = if let Some(array) = module.as_array() {
        array.iter().collect()
    } else if let Some(array) = module.get("items").and_then(Value::as_array) {
        array.iter().collect()
    } else {
        Vec::new()
    };
    let mut titles: Vec<String> = Vec::new();
    for item in items {
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| item.get("headline").and_then(Value::as_str))
            .or_else(|| item.get("name").and_then(Value::as_str))
            .map(str::trim)
            .filter(|text| !text.is_empty());
        let Some(title) = title else { continue };
        let bounded: String = title.chars().take(180).collect();
        if !titles.iter().any(|existing| existing == &bounded) {
            titles.push(bounded);
        }
        if titles.len() >= limit {
            break;
        }
    }
    titles
}

fn newswire_cache_path() -> Option<std::path::PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|local| {
        std::path::PathBuf::from(local)
            .join("NAI")
            .join("Lattice")
            .join("v1")
            .join("cache")
            .join("newswire.json")
    })
}

fn hydrate_newswire_cache_from_disk() {
    let Some(path) = newswire_cache_path() else { return };
    let Ok(bytes) = std::fs::read(&path) else { return };
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else { return };
    let fetched_at = val.get("fetchedAtUnixMs").and_then(Value::as_u64).unwrap_or(0);
    let Some(raw_items) = val.get("headlines").and_then(Value::as_array) else { return };
    let titles: Vec<String> = raw_items
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if !titles.is_empty() {
        if let Ok(mut cache) = newswire_cache().lock() {
            if cache.is_none() {
                *cache = Some((fetched_at, titles));
            }
        }
    }
}

fn persist_newswire_cache_to_disk(fetched_at: u64, headlines: &[String]) {
    let Some(path) = newswire_cache_path() else { return };
    let Some(parent) = path.parent() else { return };
    let _ = std::fs::create_dir_all(parent);
    let data = json!({
        "schema": "nai.signal.newswire.cache.v1",
        "fetchedAtUnixMs": fetched_at,
        "headlines": headlines,
    });
    let Ok(serialized) = serde_json::to_vec_pretty(&data) else { return };
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, &serialized).is_ok() {
        let _ = std::fs::rename(tmp, path);
    }
}

pub(crate) fn trigger_newswire_sync() {
    let (lock, cvar) = &*SYNC_TRIGGER;
    if let Ok(mut flag) = lock.try_lock() {
        if !*flag {
            *flag = true;
            cvar.notify_all();
        }
    }
}

pub(crate) fn start_background_newswire_sync() {
    if BACKGROUND_SYNC_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    hydrate_newswire_cache_from_disk();

    let _ = std::thread::Builder::new()
        .name("signal-newswire-sync".to_string())
        .spawn(move || {
            let (lock, cvar) = &*SYNC_TRIGGER;
            loop {
                let now = now_ms();
                let need_fetch = {
                    if let Ok(cache) = newswire_cache().lock() {
                        cache.as_ref().map_or(true, |(at, titles)| {
                            titles.is_empty() || now.saturating_sub(*at) > 10 * 60 * 1000
                        })
                    } else {
                        false
                    }
                };

                if need_fetch {
                    fetch_remote_newswire_sync();
                }

                if let Ok(mut guard) = lock.lock() {
                    if !*guard {
                        let (res, _) = cvar
                            .wait_timeout(guard, Duration::from_secs(600))
                            .unwrap_or_else(|e| e.into_inner());
                        guard = res;
                    }
                    *guard = false;
                }
            }
        });
}

fn fetch_remote_newswire_sync() {
    let Ok(config) = service() else { return };
    let agent = http_agent();
    let finance_url = format!(
        "{}/api/finance/v1/news?macro=1&limit=25",
        config.base.as_str().trim_end_matches('/')
    );
    if let Ok(url) = Url::parse(&finance_url) {
        let mut req = agent.get(url.as_str()).timeout(Duration::from_secs(4));
        if let Some(token) = config.token.as_deref() {
            req = req.set("Authorization", &format!("Bearer {token}"));
        }
        if let Ok(resp) = req.call() {
            if resp.status() == 200 {
                let mut reader = resp.into_reader();
                if let Ok(body) = read_bounded(&mut reader, 2 * 1024 * 1024) {
                    if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                        record_newswire_module(&val);
                        return;
                    }
                }
            }
        }
    }

    let search_url = format!(
        "{}/api/search?q=technology+financial+markets&lang=en",
        config.base.as_str().trim_end_matches('/')
    );
    if let Ok(url) = Url::parse(&search_url) {
        let mut req = agent.get(url.as_str()).timeout(Duration::from_secs(4));
        if let Some(token) = config.token.as_deref() {
            req = req.set("Authorization", &format!("Bearer {token}"));
        }
        if let Ok(resp) = req.call() {
            if resp.status() == 200 {
                let mut reader = resp.into_reader();
                if let Ok(body) = read_bounded(&mut reader, 2 * 1024 * 1024) {
                    if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                        record_newswire_module(&val);
                    }
                }
            }
        }
    }
}

pub(crate) fn record_newswire_module(module: &Value) {
    let fresh_titles = extract_news_titles(module, MAX_NEWSWIRE_HEADLINES);
    if fresh_titles.is_empty() {
        return;
    }
    if let Ok(mut cache) = newswire_cache().lock() {
        let mut merged = fresh_titles;
        if let Some((_, old_titles)) = cache.as_ref() {
            for old in old_titles {
                if !merged.iter().any(|t| t == old) {
                    merged.push(old.clone());
                }
                if merged.len() >= MAX_NEWSWIRE_HEADLINES {
                    break;
                }
            }
        }
        let now = now_ms();
        *cache = Some((now, merged.clone()));
        persist_newswire_cache_to_disk(now, &merged);
    }
}

/// Newest cached newswire headlines for the widget fabric. Never blocks:
/// it returns the latest memory/disk cached headlines and triggers an async
/// background sync if headlines are missing or stale (>5 min).
pub(crate) fn cached_newswire_headlines(limit: usize) -> Option<(Vec<String>, u64, bool)> {
    let limit = limit.clamp(1, MAX_NEWSWIRE_HEADLINES);
    let now = now_ms();

    let need_sync = {
        if let Ok(cache) = newswire_cache().lock() {
            cache
                .as_ref()
                .map_or(true, |(at, titles)| titles.is_empty() || now.saturating_sub(*at) > NEWSWIRE_STALE_MS)
        } else {
            false
        }
    };
    if need_sync {
        trigger_newswire_sync();
    }

    if let Ok(cache) = newswire_cache().lock() {
        if let Some((fetched_at, titles)) = cache.as_ref() {
            if !titles.is_empty() {
                let mut bounded = titles.clone();
                bounded.truncate(limit);
                return Some((bounded, *fetched_at, now.saturating_sub(*fetched_at) > NEWSWIRE_STALE_MS));
            }
        }
    }
    hydrate_newswire_cache_from_disk();
    if let Ok(cache) = newswire_cache().lock() {
        if let Some((fetched_at, titles)) = cache.as_ref() {
            if !titles.is_empty() {
                let mut bounded = titles.clone();
                bounded.truncate(limit);
                return Some((bounded, *fetched_at, now.saturating_sub(*fetched_at) > NEWSWIRE_STALE_MS));
            }
        }
    }
    let mut newest: Option<(u64, Vec<String>)> = None;
    if let Ok(cache) = cache().lock() {
        for (key, entry) in &cache.entries {
            if !key.contains("|search|") && !key.contains("|finance/news|") {
                continue;
            }
            if newest
                .as_ref()
                .is_some_and(|(fetched_at, _)| entry.fetched_at_ms <= *fetched_at)
            {
                continue;
            }
            let Ok(value) = serde_json::from_slice::<Value>(&entry.body) else {
                continue;
            };
            let titles = extract_news_titles(&value, limit);
            if !titles.is_empty() {
                newest = Some((entry.fetched_at_ms, titles));
            }
        }
    }
    newest.map(|(fetched_at, titles)| {
        (
            titles,
            fetched_at,
            now.saturating_sub(fetched_at) > NEWSWIRE_STALE_MS,
        )
    })
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .redirects(0)
        .user_agent(concat!("NAI-Lattice/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn fetch_json(
    config: &SignalConfig,
    endpoint: Endpoint,
    url: &Url,
) -> Result<FetchedResponse, String> {
    let agent = http_agent();
    let started = Instant::now();
    let mut last_error = String::from("signal request failed");
    let attempts = config.retry_attempts.saturating_add(1);
    for attempt in 1..=attempts {
        let mut request = agent
            .get(url.as_str())
            .timeout(config.endpoint_timeout(endpoint))
            .set("Accept", "application/json")
            .set("Cache-Control", "no-store");
        if let Some(token) = config.token.as_deref() {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
        match request.call() {
            Ok(response) => {
                let status = response.status();
                let retry_after = response
                    .header("retry-after")
                    .and_then(parse_retry_after)
                    .unwrap_or(Duration::ZERO);
                let mut reader = response.into_reader();
                let body = match read_bounded(&mut reader, config.max_response_bytes) {
                    Ok(body) => body,
                    Err(error) => {
                        last_error = error;
                        if attempt < attempts {
                            sleep_retry(config, attempt, retry_after);
                            continue;
                        }
                        break;
                    }
                };
                let latency_ms = started.elapsed().as_millis() as u64;
                if status >= 400 {
                    last_error = format!(
                        "upstream HTTP {status}: {}",
                        bounded_text(&body, 240)
                    );
                    if is_retryable_status(status) && attempt < attempts {
                        sleep_retry(config, attempt, retry_after);
                        continue;
                    }
                    return Err(last_error);
                }
                let value: Value = serde_json::from_slice(&body)
                    .map_err(|error| format!("upstream returned malformed JSON: {error}"))?;
                let snapshot_id = value
                    .get("snapshotId")
                    .and_then(Value::as_str)
                    .filter(|value| is_sha256_hex(value))
                    .map(str::to_string);
                let remote_generated_at_ms = first_u64(&value, &["generatedAt", "at", "fetchedAt"]);
                let remote_processing_ms = value
                    .get("timing")
                    .and_then(|timing| first_u64(timing, &["totalMs", "total", "elapsedMs"]));
                let source_published = first_source_published(&value);
                let refs = extract_evidence_refs(&value);
                return Ok(FetchedResponse {
                    status,
                    body,
                    latency_ms,
                    attempts: attempt,
                    snapshot_id,
                    remote_generated_at_ms,
                    remote_processing_ms,
                    source_published,
                    refs,
                });
            }
            Err(ureq::Error::Status(status, response)) => {
                let retry_after = response
                    .header("retry-after")
                    .and_then(parse_retry_after)
                    .unwrap_or(Duration::ZERO);
                let mut reader = response.into_reader();
                let body = read_bounded(&mut reader, 64 * 1024).unwrap_or_default();
                last_error = format!("upstream HTTP {status}: {}", bounded_text(&body, 240));
                if is_retryable_status(status) && attempt < attempts {
                    sleep_retry(config, attempt, retry_after);
                    continue;
                }
                break;
            }
            Err(ureq::Error::Transport(error)) => {
                last_error = format!("upstream transport error: {error}");
                if attempt < attempts {
                    sleep_retry(config, attempt, Duration::ZERO);
                    continue;
                }
                break;
            }
        }
    }
    Err(last_error)
}

fn read_bounded(reader: &mut impl Read, max: usize) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    let mut limited = reader.take(max.saturating_add(1) as u64);
    limited
        .read_to_end(&mut body)
        .map_err(|error| format!("upstream read failed: {error}"))?;
    if body.len() > max {
        return Err(format!("upstream response exceeds {max} bytes"));
    }
    Ok(body)
}

/// Reads one NDJSON line without ever allocating past `max`. A line that fills
/// the bound without a newline is returned at exactly `max` bytes; the stream
/// loop turns that into `line_too_large` instead of risking an unbounded read.
fn read_line_limited(reader: &mut impl BufRead, out: &mut Vec<u8>, max: usize) -> std::io::Result<usize> {
    out.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(out.len());
        }
        let end = available
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|index| index + 1)
            .unwrap_or(available.len());
        let remaining = max.saturating_sub(out.len());
        if end > remaining {
            out.extend_from_slice(&available[..remaining]);
            reader.consume(remaining);
            return Ok(out.len());
        }
        out.extend_from_slice(&available[..end]);
        reader.consume(end);
        if out.ends_with(b"\n") {
            return Ok(out.len());
        }
    }
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500 | 502 | 503 | 504)
}

fn parse_retry_after(raw: &str) -> Option<Duration> {
    raw.trim()
        .parse::<u64>()
        .ok()
        .map(|seconds| Duration::from_secs(seconds.min(5)))
}

fn sleep_retry(config: &SignalConfig, attempt: u32, retry_after: Duration) {
    let backoff = config
        .retry_base
        .saturating_mul(1u32 << attempt.saturating_sub(1).min(4));
    let delay = if retry_after.is_zero() {
        backoff
    } else {
        retry_after.max(backoff)
    };
    std::thread::sleep(delay.min(Duration::from_secs(2)));
}

fn bounded_text(bytes: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

fn first_u64(value: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(number) = value.get(*key).and_then(Value::as_u64) {
            return Some(number);
        }
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            if let Some(number) = text.parse::<u64>().ok() {
                return Some(number);
            }
        }
    }
    None
}

fn first_source_published(value: &Value) -> Option<(String, Option<u64>)> {
    let modules = value.get("modules")?.as_object()?;
    for module in modules.values() {
        let items = match module {
            Value::Array(items) => items.clone(),
            Value::Object(object) => object
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        for item in items {
            for key in ["published", "publishedAt"] {
                if let Some(text) = item.get(key).and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        return Some((text.to_string(), parse_iso8601_utc_ms(text)));
                    }
                }
            }
        }
    }
    None
}

/// Stable external references only: article URLs, relation ids and document
/// ids. These are public provenance references, not article bodies, and are
/// bounded per call. The full pin payload remains an explicit user action.
fn extract_evidence_refs(value: &Value) -> EvidenceRefs {
    fn push(out: &mut Vec<String>, value: &str) {
        if out.len() >= 8 {
            return;
        }
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed.len() > 2_048 || out.iter().any(|item| item == trimmed) {
            return;
        }
        out.push(trimmed.to_string());
    }
    let mut refs = EvidenceRefs::default();
    if let Some(items) = value.as_array() {
        for item in items {
            if let Some(url) = item.get("url").and_then(Value::as_str) {
                if url.starts_with("https://") || url.starts_with("http://") {
                    push(&mut refs.articles, url);
                }
            }
        }
    }
    if let Some(modules) = value.get("modules").and_then(Value::as_object) {
        for module in modules.values() {
            let items: Vec<&Value> = match module {
                Value::Array(items) => items.iter().collect(),
                Value::Object(object) => object
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().collect())
                    .unwrap_or_default(),
                _ => Vec::new(),
            };
            for item in items {
                if let Some(url) = item.get("url").and_then(Value::as_str) {
                    if url.starts_with("https://") || url.starts_with("http://") {
                        push(&mut refs.articles, url);
                    }
                }
            }
        }
    }
    if let Some(findings) = value.get("findings").and_then(Value::as_array) {
        for finding in findings {
            if let Some(relation) = finding
                .get("reference")
                .and_then(|reference| reference.get("relationId"))
                .and_then(Value::as_str)
            {
                push(&mut refs.relations, relation);
            }
        }
    }
    if let Some(relations) = value.get("relations").and_then(Value::as_array) {
        for relation in relations {
            for key in ["relationId", "id"] {
                if let Some(id) = relation.get(key).and_then(Value::as_str) {
                    push(&mut refs.relations, id);
                }
            }
        }
    }
    if let Some(documents) = value.get("documents").and_then(Value::as_array) {
        for document in documents {
            if let Some(id) = document.get("id").and_then(Value::as_str) {
                push(&mut refs.documents, id);
            }
        }
    }
    refs
}

fn merge_evidence_refs(target: &mut EvidenceRefs, source: EvidenceRefs) {
    fn merge(target: &mut Vec<String>, source: Vec<String>) {
        for value in source {
            if target.len() >= 8 {
                break;
            }
            if !target.iter().any(|existing| existing == &value) {
                target.push(value);
            }
        }
    }
    merge(&mut target.articles, source.articles);
    merge(&mut target.relations, source.relations);
    merge(&mut target.documents, source.documents);
}

/// Minimal ISO-8601 UTC parser for date-only and `…Z` timestamps. It is a
/// provenance label, not a general date library; an unrecognised value stays
/// a string with no derived instant.
fn parse_iso8601_utc_ms(raw: &str) -> Option<u64> {
    let text = raw.trim();
    let (date, time) = match text.split_once('T') {
        Some((date, time)) => (date, Some(time.trim_end_matches('Z'))),
        None => (text, None),
    };
    let mut parts = date.split('-');
    let year = parts.next()?.parse::<i32>().ok()?;
    let month = parts.next()?.parse::<u32>().ok()?;
    let day = parts.next()?.parse::<u32>().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hour, minute, second) = match time {
        Some(time) if !time.is_empty() => {
            let mut parts = time.split(':');
            let hour = parts.next()?.parse::<u32>().ok()?;
            let minute = parts.next()?.parse::<u32>().ok()?;
            let seconds = parts.next().unwrap_or("0");
            let second = seconds
                .split('.')
                .next()?
                .parse::<u32>()
                .ok()?;
            (hour, minute, second)
        }
        _ => (0, 0, 0),
    };
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let seconds = days
        .checked_mul(86_400)?
        .checked_add((hour * 3_600 + minute * 60 + second) as i64)?;
    u64::try_from(seconds).ok().map(|seconds| seconds * 1_000)
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month = month as i64;
    let day = day as i64;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era as i64 * 365 + year_of_era as i64 / 4
        - year_of_era as i64 / 100
        + day_of_year;
    era as i64 * 146_097 + day_of_era - 719_468
}

fn evidence_extras(
    config: &SignalConfig,
    endpoint: Endpoint,
    params: &SignalParams,
    status: u16,
    latency_ms: u64,
    attempts: u32,
    bytes: usize,
    cached: bool,
    stale: bool,
    snapshot_id: Option<&str>,
    remote_generated_at_ms: Option<u64>,
    remote_processing_ms: Option<u64>,
    source_published: Option<&(String, Option<u64>)>,
    refs: &EvidenceRefs,
) -> Value {
    let now = now_ms();
    let mut extras = Map::new();
    extras.insert("endpoint".into(), Value::from(endpoint.route()));
    extras.insert("method".into(), Value::from("GET"));
    extras.insert("status".into(), Value::from(status));
    extras.insert("latencyMs".into(), Value::from(latency_ms));
    extras.insert("attempts".into(), Value::from(attempts));
    extras.insert("bytes".into(), Value::from(bytes));
    extras.insert("cached".into(), Value::from(cached));
    extras.insert("stale".into(), Value::from(stale));
    extras.insert("language".into(), Value::from(params.language.as_str()));
    extras.insert("service".into(), Value::from(config.host()));
    extras.insert("localReceivedAtUnixMs".into(), Value::from(now));
    if let Some(query_hash) = params.query_hash() {
        extras.insert("queryHash".into(), Value::from(query_hash));
    }
    if let Some(query) = params.query.as_deref() {
        extras.insert("queryChars".into(), Value::from(query.chars().count() as u64));
    }
    if let Some(snapshot) = snapshot_id {
        extras.insert("snapshotId".into(), Value::from(snapshot));
    }
    if let Some(generated) = remote_generated_at_ms {
        extras.insert("remoteGeneratedAtUnixMs".into(), Value::from(generated));
        extras.insert(
            "providerAgeMs".into(),
            Value::from(now.saturating_sub(generated)),
        );
    }
    if let Some(processing) = remote_processing_ms {
        extras.insert("remoteProcessingMs".into(), Value::from(processing));
    }
    if let Some((published, published_ms)) = source_published {
        extras.insert("sourcePublishedAt".into(), Value::from(published.clone()));
        if let Some(ms) = published_ms {
            extras.insert("sourcePublishedAtUnixMs".into(), Value::from(*ms));
        }
    }
    if !refs.articles.is_empty() {
        extras.insert("articleRefs".into(), Value::from(refs.articles.clone()));
    }
    if !refs.relations.is_empty() {
        extras.insert("relationRefs".into(), Value::from(refs.relations.clone()));
    }
    if !refs.documents.is_empty() {
        extras.insert("documentRefs".into(), Value::from(refs.documents.clone()));
    }
    if let Some(investigation) = params.investigation_id.as_deref() {
        extras.insert("investigationId".into(), Value::from(investigation));
    }
    Value::Object(extras)
}

fn append_ledger(level: &str, message: &str, trace_id: &str, extras: Value) -> bool {
    let Some(runtime) = crate::gastown_orto::RUNTIME.get() else {
        return false;
    };
    let args = json!({
        "namespace": "observability.log.v1",
        "event_type": "log.record",
        "correlation_id": trace_id,
        "durability": "durable",
        "payload": {
            "ts_ms": now_ms(),
            "level": level,
            "component": "signal.remote",
            "trace_id": trace_id,
            "message": message,
            "extras": extras,
        }
    });
    runtime
        .dispatch(
            "event.append",
            &serde_json::to_vec(&args).unwrap_or_default(),
            "nai-lattice-signal",
            None,
        )
        .is_ok()
}

fn trace_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn cache_key(config: &SignalConfig, endpoint: Endpoint, url: &Url) -> String {
    format!(
        "{}|{}|{}|{}",
        config.auth_fingerprint(),
        endpoint.route(),
        url.path(),
        url.query().unwrap_or("")
    )
}

// ===========================================================================
// Public HTTP surface
// ===========================================================================

/// Serve `/lattice/api/signal/...`, the pinned renderer assets, and the two
/// exact vendor module paths the released Three.js renderer imports.
/// Returns `false` when the path is outside this module's namespace.
pub(crate) fn serve<W: Write>(
    w: &mut W,
    method: &str,
    request_path: &str,
    body: &[u8],
    renderer_origin: &str,
) -> bool {
    if let Some(vendor) = pinned_vendor_name(request_path) {
        serve_renderer_file(w, vendor, renderer_origin);
        return true;
    }
    let Some((path_only, raw_query)) = request_path.split_once('?') else {
        if request_path.starts_with("/lattice/api/signal") {
            serve_with_query(w, method, request_path, "", body, renderer_origin);
            return true;
        }
        return false;
    };
    if path_only.starts_with("/lattice/api/signal") {
        serve_with_query(w, method, path_only, raw_query, body, renderer_origin);
        return true;
    }
    false
}

fn serve_with_query<W: Write>(
    w: &mut W,
    method: &str,
    path: &str,
    raw_query: &str,
    body: &[u8],
    renderer_origin: &str,
) {
    let Some(rest) = path.strip_prefix("/lattice/api/signal/") else {
        not_found(w, 404, "signal namespace requires a route");
        return;
    };
    if rest.is_empty() {
        write_json(w, 404, &json!({"error":"missing signal route"}));
        return;
    }
    // Pin endpoints are the only mutating surface and accept POST only.
    if rest == "pin" {
        if method != "POST" {
            write_json(w, 405, &json!({"error":"signal pin requires POST"}));
            return;
        }
        handle_pin(w, body);
        return;
    }
    if rest == "pins" {
        if method != "GET" {
            write_json(w, 405, &json!({"error":"signal pins requires GET"}));
            return;
        }
        handle_pin_list(w);
        return;
    }
    if let Some(id) = rest.strip_prefix("pins/") {
        if method != "GET" {
            write_json(w, 405, &json!({"error":"signal pin read requires GET"}));
            return;
        }
        handle_pin_get(w, id);
        return;
    }
    if method != "GET" {
        write_json(w, 405, &json!({"error":"signal endpoint requires GET"}));
        return;
    }
    if rest == "status" {
        handle_status(w, raw_query, None);
        return;
    }
    if rest == "renderer/manifest" {
        write_json(w, 200, &renderer_manifest());
        return;
    }
    if let Some(name) = rest.strip_prefix("renderer/") {
        serve_renderer_file(w, name, renderer_origin);
        return;
    }
    if rest == "pins/summary" {
        handle_pin_list(w);
        return;
    }
    let Some(endpoint) = Endpoint::from_route(rest) else {
        write_json(
            w,
            404,
            &json!({"error":"unknown signal endpoint","route": truncate(rest, 80)}),
        );
        return;
    };
    if endpoint == Endpoint::SearchStream {
        handle_stream(w, endpoint, raw_query, None);
        return;
    }
    handle_json(w, endpoint, raw_query, None);
}

fn handle_status<W: Write>(w: &mut W, raw_query: &str, investigation: Option<&str>) {
    let config = match service() {
        Ok(config) => config,
        Err(error) => {
            write_json(
                w,
                503,
                &json!({
                    "schema": STATUS_SCHEMA,
                    "available": false,
                    "service": "nai.signal",
                    "reason": error,
                }),
            );
            return;
        }
    };
    if !raw_query.is_empty() {
        write_json(w, 400, &json!({"error":"status takes no parameters"}));
        return;
    }
    let health = {
        // Status must answer promptly even when the service is unreachable;
        // the normal JSON endpoints keep their configured retry policy.
        let mut health_config = config.clone();
        health_config.retry_attempts = 0;
        let mut url = config.base.clone();
        url.set_path(Endpoint::Health.upstream_path());
        fetch_json(&health_config, Endpoint::Health, &url)
    };
    let renderer = renderer_manifest();
    let pin_count = pin_summaries().len();
    let trace = trace_id();
    let health_params = SignalParams {
        language: config.language,
        ..Default::default()
    };
    let health_key = {
        let mut url = config.base.clone();
        url.set_path(Endpoint::Health.upstream_path());
        cache_key(config, Endpoint::Health, &url)
    };
    let (available, health_value, health_meta) = match health {
        Ok(fetched) => {
            let value: Value = serde_json::from_slice(&fetched.body).unwrap_or(Value::Null);
            let fetched_at = now_ms();
            if let Ok(mut cache) = cache().lock() {
                cache.put(
                    health_key.clone(),
                    CacheEntry {
                        body: std::sync::Arc::new(fetched.body.clone()),
                        status: fetched.status,
                        fetched_at_ms: fetched_at,
                        expires_at_ms: fetched_at.saturating_add(5_000),
                        snapshot_id: fetched.snapshot_id.clone(),
                        remote_generated_at_ms: fetched.remote_generated_at_ms,
                        remote_processing_ms: fetched.remote_processing_ms,
                        refs: fetched.refs.clone(),
                    },
                );
            }
            let _ = append_ledger(
                "info",
                "signal.health ok",
                &trace,
                evidence_extras(
                    config,
                    Endpoint::Health,
                    &health_params,
                    fetched.status,
                    fetched.latency_ms,
                    fetched.attempts,
                    fetched.body.len(),
                    false,
                    false,
                    fetched.snapshot_id.as_deref(),
                    fetched.remote_generated_at_ms,
                    fetched.remote_processing_ms,
                    fetched.source_published.as_ref(),
                    &fetched.refs,
                ),
            );
            (
                true,
                value,
                json!({
                    "status": fetched.status,
                    "latencyMs": fetched.latency_ms,
                    "attempts": fetched.attempts,
                    "fetchedAtUnixMs": now_ms(),
                    "cached": false,
                    "stale": false,
                }),
            )
        }
        Err(error) => {
            // Reuse the bounded cache even when expired; it is the honest
            // offline picture and is labelled stale.
            let key = &health_key;
            let cached = cache().lock().ok().and_then(|mut cache| cache.get(key, now_ms()));
            match cached {
                Some((entry, _)) => {
                    let value: Value = serde_json::from_slice(&entry.body).unwrap_or(Value::Null);
                    let _ = append_ledger(
                        "warn",
                        "signal.health stale",
                        &trace,
                        evidence_extras(
                            config,
                            Endpoint::Health,
                            &health_params,
                            entry.status,
                            0,
                            0,
                            entry.body.len(),
                            true,
                            true,
                            entry.snapshot_id.as_deref(),
                            entry.remote_generated_at_ms,
                            entry.remote_processing_ms,
                            None,
                            &entry.refs,
                        ),
                    );
                    (
                        true,
                        value,
                        json!({
                            "status": entry.status,
                            "cached": true,
                            "stale": true,
                            "fetchedAtUnixMs": entry.fetched_at_ms,
                            "reason": error,
                        }),
                    )
                }
                None => {
                    let mut extras = evidence_extras(
                        config,
                        Endpoint::Health,
                        &health_params,
                        0,
                        0,
                        0,
                        0,
                        false,
                        false,
                        None,
                        None,
                        None,
                        None,
                        &EvidenceRefs::default(),
                    );
                    if let Some(object) = extras.as_object_mut() {
                        object.insert("error".into(), Value::from(error.clone()));
                    }
                    let _ = append_ledger("error", "signal.health failed", &trace, extras);
                    (
                        false,
                        Value::Null,
                        json!({"error": error, "cached": false, "stale": false}),
                    )
                }
            }
        }
    };
    let _ = investigation;
    write_json(
        w,
        if available { 200 } else { 503 },
        &json!({
            "schema": STATUS_SCHEMA,
            "service": "nai.signal",
            "baseUrl": config.base.as_str(),
            "host": config.host(),
            "available": available,
            "language": config.language.as_str(),
            "languageLabel": config.language.label(),
            "authConfigured": config.token.is_some(),
            "timeoutMs": config.timeout.as_millis() as u64,
            "streamTimeoutMs": config.stream_timeout.as_millis() as u64,
            "cacheTtlMs": config.cache_ttl.as_millis() as u64,
            "endpoints": [
                "health","search","search/stream","discover","trends","mesh",
                "mesh/field","mesh/connections","mesh/analytics",
                "mesh/relation","mesh/document","mesh/observations",
                "finance/news","finance/market/snapshot","finance/market/bars",
                "finance/instruments/resolve","finance/providers"
            ],
            "pinnedEvidence": {
                "directoryConfigured": pins_root().is_some(),
                "count": pin_count,
            },
            "renderer": renderer,
            "traceId": trace,
            "health": health_value,
            "meta": health_meta,
        }),
    );
}

fn handle_json<W: Write>(
    w: &mut W,
    endpoint: Endpoint,
    raw_query: &str,
    investigation: Option<&str>,
) {
    let config = match service() {
        Ok(config) => config,
        Err(error) => {
            write_json(w, 503, &json!({"error": error, "available": false}));
            return;
        }
    };
    let params = match SignalParams::parse(endpoint, raw_query, config, investigation) {
        Ok(params) => params,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let url = match params.upstream_url(config, endpoint) {
        Ok(url) => url,
        Err(error) => {
            write_json(w, 500, &json!({"error": error}));
            return;
        }
    };
    let trace = trace_id();
    let key = cache_key(config, endpoint, &url);
    let now = now_ms();

    if config.cacheable(endpoint) {
        if let Ok(mut cache) = cache().lock() {
            if let Some((entry, stale)) = cache.get(&key, now) {
                if !stale {
                    let extras = evidence_extras(
                        config,
                        endpoint,
                        &params,
                        entry.status,
                        0,
                        0,
                        entry.body.len(),
                        true,
                        false,
                        entry.snapshot_id.as_deref(),
                        entry.remote_generated_at_ms,
                        entry.remote_processing_ms,
                        None,
                        &entry.refs,
                    );
                    append_ledger(
                        "info",
                        &format!("signal.{} cache-hit", endpoint.route()),
                        &trace,
                        extras,
                    );
                    write_signal_json(
                        w,
                        entry.status,
                        &entry.body,
                        &json!({
                            "cached": true,
                            "stale": false,
                            "fetchedAtUnixMs": entry.fetched_at_ms,
                            "expiresAtUnixMs": entry.expires_at_ms,
                            "ageMs": now.saturating_sub(entry.fetched_at_ms),
                            "snapshotId": entry.snapshot_id,
                            "remoteGeneratedAtUnixMs": entry.remote_generated_at_ms,
                            "remoteProcessingMs": entry.remote_processing_ms,
                            "language": params.language.as_str(),
                            "endpoint": endpoint.route(),
                            "traceId": trace,
                        }),
                    );
                    return;
                }
            }
        }
    }

    match fetch_json(config, endpoint, &url) {
        Ok(fetched) => {
            let fetched_at = now_ms();
            let ttl = config.endpoint_cache_ttl(endpoint);
            if endpoint == Endpoint::FinanceNews {
                if let Ok(value) = serde_json::from_slice::<Value>(&fetched.body) {
                    record_newswire_module(&value);
                }
            }
            if config.cacheable(endpoint) && !ttl.is_zero() {
                if let Ok(mut cache) = cache().lock() {
                    cache.put(
                        key,
                        CacheEntry {
                            body: std::sync::Arc::new(fetched.body.clone()),
                            status: fetched.status,
                            fetched_at_ms: fetched_at,
                            expires_at_ms: fetched_at.saturating_add(ttl.as_millis() as u64),
                            snapshot_id: fetched.snapshot_id.clone(),
                            remote_generated_at_ms: fetched.remote_generated_at_ms,
                            remote_processing_ms: fetched.remote_processing_ms,
                            refs: fetched.refs.clone(),
                        },
                    );
                }
            }
            let extras = evidence_extras(
                config,
                endpoint,
                &params,
                fetched.status,
                fetched.latency_ms,
                fetched.attempts,
                fetched.body.len(),
                false,
                false,
                fetched.snapshot_id.as_deref(),
                fetched.remote_generated_at_ms,
                fetched.remote_processing_ms,
                fetched.source_published.as_ref(),
                &fetched.refs,
            );
            append_ledger(
                "info",
                &format!("signal.{} ok", endpoint.route()),
                &trace,
                extras,
            );
            write_signal_json(
                w,
                fetched.status,
                &fetched.body,
                &json!({
                    "cached": false,
                    "stale": false,
                    "fetchedAtUnixMs": fetched_at,
                    "expiresAtUnixMs": fetched_at.saturating_add(ttl.as_millis() as u64),
                    "latencyMs": fetched.latency_ms,
                    "attempts": fetched.attempts,
                    "bytes": fetched.body.len(),
                    "snapshotId": fetched.snapshot_id,
                    "remoteGeneratedAtUnixMs": fetched.remote_generated_at_ms,
                    "remoteProcessingMs": fetched.remote_processing_ms,
                    "language": params.language.as_str(),
                    "endpoint": endpoint.route(),
                    "traceId": trace,
                }),
            );
        }
        Err(error) => {
            // Stale-on-error is an explicit evidence policy: serve the last
            // verified response, label it stale, and never synthesize a fresh
            // result. The UI must show the stale badge.
            if config.cacheable(endpoint) {
                if let Ok(mut cache) = cache().lock() {
                    if let Some((entry, _)) = cache.get(&key, now) {
                        let extras = evidence_extras(
                            config,
                            endpoint,
                            &params,
                            entry.status,
                            0,
                            0,
                            entry.body.len(),
                            true,
                            true,
                            entry.snapshot_id.as_deref(),
                            entry.remote_generated_at_ms,
                            entry.remote_processing_ms,
                            None,
                            &entry.refs,
                        );
                        let mut extras = extras;
                        if let Some(object) = extras.as_object_mut() {
                            object.insert("error".into(), Value::from(error.clone()));
                        }
                        append_ledger(
                            "warn",
                            &format!("signal.{} stale", endpoint.route()),
                            &trace,
                            extras,
                        );
                        write_signal_json(
                            w,
                            entry.status,
                            &entry.body,
                            &json!({
                                "cached": true,
                                "stale": true,
                                "error": error,
                                "fetchedAtUnixMs": entry.fetched_at_ms,
                                "expiresAtUnixMs": entry.expires_at_ms,
                                "ageMs": now.saturating_sub(entry.fetched_at_ms),
                                "snapshotId": entry.snapshot_id,
                                "remoteGeneratedAtUnixMs": entry.remote_generated_at_ms,
                                "remoteProcessingMs": entry.remote_processing_ms,
                                "language": params.language.as_str(),
                                "endpoint": endpoint.route(),
                                "traceId": trace,
                            }),
                        );
                        return;
                    }
                }
            }
            let extras = evidence_extras(
                config,
                endpoint,
                &params,
                0,
                0,
                0,
                0,
                false,
                false,
                None,
                None,
                None,
                None,
                &EvidenceRefs::default(),
            );
            let mut extras = extras;
            if let Some(object) = extras.as_object_mut() {
                object.insert("error".into(), Value::from(error.clone()));
            }
            append_ledger(
                "error",
                &format!("signal.{} failed", endpoint.route()),
                &trace,
                extras,
            );
            write_json(
                w,
                503,
                &json!({
                    "error": error,
                    "available": false,
                    "endpoint": endpoint.route(),
                    "stale": false,
                    "traceId": trace,
                }),
            );
        }
    }
}

fn handle_stream<W: Write>(
    w: &mut W,
    endpoint: Endpoint,
    raw_query: &str,
    investigation: Option<&str>,
) {
    let config = match service() {
        Ok(config) => config,
        Err(error) => {
            write_json(w, 503, &json!({"error": error, "available": false}));
            return;
        }
    };
    let params = match SignalParams::parse(endpoint, raw_query, config, investigation) {
        Ok(params) => params,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let url = match params.upstream_url(config, endpoint) {
        Ok(url) => url,
        Err(error) => {
            write_json(w, 500, &json!({"error": error}));
            return;
        }
    };
    let lease = match StreamLease::acquire() {
        Some(lease) => lease,
        None => {
            write_json(w, 503, &json!({"error":"too many concurrent SIGNAL streams"}));
            return;
        }
    };
    let trace = trace_id();
    let started = Instant::now();
    let mut request = http_agent()
        .get(url.as_str())
        .timeout(config.stream_timeout)
        .set("Accept", "application/x-ndjson")
        .set("Cache-Control", "no-store");
    if let Some(token) = config.token.as_deref() {
        request = request.set("Authorization", &format!("Bearer {token}"));
    }
    let response = match request.call() {
        Ok(response) if response.status() < 400 => response,
        Ok(response) => {
            let status = response.status();
            let mut reader = response.into_reader();
            let body = read_bounded(&mut reader, 64 * 1024).unwrap_or_default();
            write_json(
                w,
                503,
                &json!({
                    "error": format!("upstream HTTP {status}: {}", bounded_text(&body, 240)),
                    "available": false,
                    "endpoint": endpoint.route(),
                }),
            );
            return;
        }
        Err(ureq::Error::Status(status, response)) => {
            let mut reader = response.into_reader();
            let body = read_bounded(&mut reader, 64 * 1024).unwrap_or_default();
            write_json(
                w,
                503,
                &json!({
                    "error": format!("upstream HTTP {status}: {}", bounded_text(&body, 240)),
                    "available": false,
                    "endpoint": endpoint.route(),
                }),
            );
            return;
        }
        Err(ureq::Error::Transport(error)) => {
            append_ledger(
                "error",
                "signal.search/stream failed to open",
                &trace,
                json!({
                    "endpoint": endpoint.route(),
                    "error": error.to_string(),
                    "language": params.language.as_str(),
                    "service": config.host(),
                    "localReceivedAtUnixMs": now_ms(),
                }),
            );
            write_json(
                w,
                503,
                &json!({"error": format!("upstream transport error: {error}"), "available": false}),
            );
            return;
        }
    };

    let head = format!(
        "HTTP/1.1 200 OK
Content-Type: application/x-ndjson; charset=utf-8
Cache-Control: no-store
X-Content-Type-Options: nosniff
X-NAI-Signal-Endpoint: {}
X-NAI-Signal-Language: {}
X-NAI-Signal-Trace: {}
Connection: close

",
        endpoint.route(),
        params.language.as_str(),
        trace
    );
    if w.write_all(head.as_bytes()).is_err() {
        return;
    }
    let _ = w.flush();

    let mut reader = BufReader::new(response.into_reader());
    let mut line = Vec::new();
    let mut total = 0usize;
    let mut events = 0u64;
    let mut translations = 0u64;
    let mut modules = 0u64;
    let mut stream_refs = EvidenceRefs::default();
    let mut remote_processing_ms: Option<u64> = None;
    let mut done = false;
    let mut outcome = "completed";
    let deadline = Instant::now() + config.stream_timeout;
    loop {
        if Instant::now() >= deadline {
            outcome = "timeout";
            break;
        }
        line.clear();
        let read = match read_line_limited(&mut reader, &mut line, MAX_STREAM_LINE_BYTES) {
            Ok(0) => {
                outcome = if done { "completed" } else { "ended_early" };
                break;
            }
            Ok(read) => read,
            Err(_) => {
                outcome = "upstream_error";
                break;
            }
        };
        total = total.saturating_add(read);
        if total > config.max_stream_bytes {
            outcome = "response_too_large";
            break;
        }
        if line.len() >= MAX_STREAM_LINE_BYTES && !line.ends_with(b"\n") {
            outcome = "line_too_large";
            break;
        }
        let trimmed = line.strip_suffix(b"\n").unwrap_or(&line);
        let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
        if trimmed.is_empty() {
            continue;
        }
        let event: Value = match serde_json::from_slice(trimmed) {
            Ok(value) => value,
            Err(_) => {
                outcome = "invalid_ndjson";
                let error_line = br#"{"type":"error","error":"invalid_upstream_ndjson"}"#;
                let _ = w.write_all(error_line);
                let _ = w.write_all(b"\n");
                break;
            }
        };
        events += 1;
        match event.get("type").and_then(Value::as_str) {
            Some("translate") => translations += 1,
            Some("module") => {
                modules += 1;
                if let Some(module) = event.get("module") {
                    merge_evidence_refs(&mut stream_refs, extract_evidence_refs(module));
                    let key = event
                        .get("key")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if key.contains("news") {
                        record_newswire_module(module);
                    }
                }
            }
            Some("done") => {
                done = true;
                remote_processing_ms = event
                    .get("timing")
                    .and_then(|timing| first_u64(timing, &["totalMs", "total", "elapsedMs"]));
            }
            _ => {}
        }
        if w.write_all(trimmed).is_err() || w.write_all(b"\n").is_err() {
            outcome = "client_aborted";
            break;
        }
        let _ = w.flush();
        if done {
            break;
        }
    }
    let elapsed = started.elapsed().as_millis() as u64;
    append_ledger(
        if outcome == "completed" { "info" } else { "warn" },
        &format!("signal.search/stream {outcome}"),
        &trace,
        json!({
            "endpoint": endpoint.route(),
            "status": 200,
            "latencyMs": elapsed,
            "bytes": total,
            "events": events,
            "modules": modules,
            "translations": translations,
            "articleRefs": stream_refs.articles,
            "relationRefs": stream_refs.relations,
            "documentRefs": stream_refs.documents,
            "remoteProcessingMs": remote_processing_ms,
            "done": done,
            "outcome": outcome,
            "language": params.language.as_str(),
            "service": config.host(),
            "queryHash": params.query_hash(),
            "queryChars": params.query.as_deref().map(|query| query.chars().count() as u64),
            "investigationId": params.investigation_id,
            "localReceivedAtUnixMs": now_ms(),
        }),
    );
    drop(lease);
}

struct StreamLease;

impl StreamLease {
    fn acquire() -> Option<Self> {
        ACTIVE_STREAMS
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
                (active < MAX_CONCURRENT_STREAMS).then_some(active + 1)
            })
            .ok()
            .map(|_| Self)
    }
}

impl Drop for StreamLease {
    fn drop(&mut self) {
        ACTIVE_STREAMS.fetch_sub(1, Ordering::AcqRel);
    }
}

// ===========================================================================
// Pinned evidence
// ===========================================================================

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PinRecord {
    schema: String,
    id: String,
    pinned_at_unix_ms: u64,
    kind: String,
    title: Option<String>,
    query: Option<String>,
    snapshot_id: Option<String>,
    relation_id: Option<String>,
    document_id: Option<String>,
    url: Option<String>,
    source: String,
    payload: Value,
}

fn pins_root() -> Option<std::path::PathBuf> {
    if let Some(value) = std::env::var_os("NAI_SIGNAL_PINS_DIR") {
        return Some(std::path::PathBuf::from(value));
    }
    std::env::var_os("LOCALAPPDATA").map(|local| {
        std::path::PathBuf::from(local)
            .join("NAI")
            .join("Lattice")
            .join("signal-pins")
    })
}

fn handle_pin<W: Write>(w: &mut W, body: &[u8]) {
    if body.len() > MAX_PIN_BYTES {
        write_json(w, 413, &json!({"error": format!("pin exceeds {MAX_PIN_BYTES} bytes")}));
        return;
    }
    let config = match service() {
        Ok(config) => config,
        Err(error) => {
            write_json(w, 503, &json!({"error": error}));
            return;
        }
    };
    let raw: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(error) => {
            write_json(w, 400, &json!({"error": format!("pin body is not JSON: {error}")}));
            return;
        }
    };
    let object = match raw.as_object() {
        Some(object) => object,
        None => {
            write_json(w, 400, &json!({"error":"pin body must be an object"}));
            return;
        }
    };
    let kind = object.get("kind").and_then(Value::as_str).unwrap_or("").trim();
    if !matches!(
        kind,
        "article" | "dossier" | "relation" | "research" | "snapshot" | "media"
    ) {
        write_json(
            w,
            400,
            &json!({"error":"kind must be article, dossier, relation, research, snapshot or media"}),
        );
        return;
    }
    let text_field = |key: &str, max: usize| -> Result<Option<String>, String> {
        match object.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(value)) => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else if trimmed.chars().count() > max {
                    Err(format!("{key} exceeds {max} characters"))
                } else {
                    Ok(Some(trimmed.to_string()))
                }
            }
            Some(_) => Err(format!("{key} must be a string")),
        }
    };
    let title = match text_field("title", 500) {
        Ok(value) => value,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let query = match text_field("query", MAX_QUERY_CHARS) {
        Ok(value) => value,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let snapshot_id = match text_field("snapshotId", 64) {
        Ok(Some(value)) if is_sha256_hex(&value) => Some(value),
        Ok(Some(_)) => {
            write_json(w, 400, &json!({"error":"snapshotId must be 64 lowercase hex characters"}));
            return;
        }
        Ok(None) => None,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let relation_id = match text_field("relationId", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let document_id = match text_field("documentId", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let url = match text_field("url", 2048) {
        Ok(Some(value)) if value.starts_with("https://") || value.starts_with("http://") => {
            Some(value)
        }
        Ok(Some(_)) => {
            write_json(w, 400, &json!({"error":"url must be http(s)"}));
            return;
        }
        Ok(None) => None,
        Err(error) => {
            write_json(w, 400, &json!({"error": error}));
            return;
        }
    };
    let payload = object.get("payload").cloned().unwrap_or(Value::Null);
    if !payload.is_null() {
        if !payload.is_object() && !payload.is_array() {
            write_json(w, 400, &json!({"error":"payload must be an object or array"}));
            return;
        }
        if serde_json::to_vec(&payload).map(|bytes| bytes.len()).unwrap_or(usize::MAX)
            > MAX_PIN_PAYLOAD_BYTES
        {
            write_json(
                w,
                413,
                &json!({"error": format!("payload exceeds {MAX_PIN_PAYLOAD_BYTES} bytes")}),
            );
            return;
        }
    }
    if snapshot_id.is_none() && relation_id.is_none() && document_id.is_none() && query.is_none() {
        write_json(
            w,
            400,
            &json!({"error":"a pin needs a stable reference: snapshotId, relationId, documentId or query"}),
        );
        return;
    }
    let Some(root) = pins_root() else {
        write_json(w, 503, &json!({"error":"signal pin directory is unavailable"}));
        return;
    };
    if let Err(error) = std::fs::create_dir_all(&root) {
        write_json(w, 500, &json!({"error": format!("cannot create pin directory: {error}")}));
        return;
    }
    let draft = json!({
        "schema": PIN_SCHEMA,
        "kind": kind,
        "title": title,
        "query": query,
        "snapshotId": snapshot_id,
        "relationId": relation_id,
        "documentId": document_id,
        "url": url,
        "source": config.base.as_str(),
        "payload": payload,
    });
    let canonical = serde_json::to_vec(&draft).unwrap_or_default();
    let id = sha256_hex(&canonical);
    let record = PinRecord {
        schema: PIN_SCHEMA.to_string(),
        id: id.clone(),
        pinned_at_unix_ms: now_ms(),
        kind: kind.to_string(),
        title,
        query: query.clone(),
        snapshot_id,
        relation_id,
        document_id,
        url,
        source: config.base.as_str().to_string(),
        payload,
    };
    let path = root.join(format!("{id}.json"));
    let bytes = match serde_json::to_vec_pretty(&record) {
        Ok(bytes) => bytes,
        Err(error) => {
            write_json(w, 500, &json!({"error": format!("cannot encode pin: {error}")}));
            return;
        }
    };
    if let Err(error) = write_private_file(&path, &bytes) {
        write_json(w, 500, &json!({"error": format!("cannot write pin: {error}")}));
        return;
    }
    let trace = trace_id();
    let ledger_recorded = append_ledger(
        "info",
        "signal.pin",
        &trace,
        json!({
            "pinId": record.id,
            "kind": record.kind,
            "title": record.title,
            "query": record.query,
            "snapshotId": record.snapshot_id,
            "relationId": record.relation_id,
            "documentId": record.document_id,
            "url": record.url,
            "source": record.source,
            "bytes": bytes.len(),
            "pinnedAtUnixMs": record.pinned_at_unix_ms,
            "service": config.host(),
            "localReceivedAtUnixMs": now_ms(),
        }),
    );
    write_json(
        w,
        201,
        &json!({
            "ok": true,
            "id": record.id,
            "pin": pin_summary(&record),
            "ledgerRecorded": ledger_recorded,
            "traceId": trace,
        }),
    );
}

fn handle_pin_list<W: Write>(w: &mut W) {
    let summaries = pin_summaries();
    write_json(
        w,
        200,
        &json!({
            "schema": "nai.signal.pins.v1",
            "count": summaries.len(),
            "pins": summaries,
        }),
    );
}

fn handle_pin_get<W: Write>(w: &mut W, id: &str) {
    if !is_sha256_hex(id) {
        write_json(w, 400, &json!({"error":"pin id must be 64 lowercase hex characters"}));
        return;
    }
    let Some(root) = pins_root() else {
        write_json(w, 503, &json!({"error":"signal pin directory is unavailable"}));
        return;
    };
    let path = root.join(format!("{id}.json"));
    let bytes = match std::fs::read(&path) {
        Ok(bytes) if bytes.len() <= MAX_PIN_BYTES => bytes,
        Ok(_) => {
            write_json(w, 413, &json!({"error":"stored pin exceeds the read bound"}));
            return;
        }
        Err(_) => {
            write_json(w, 404, &json!({"error":"pin not found"}));
            return;
        }
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => write_json(w, 200, &value),
        Err(_) => write_json(w, 500, &json!({"error":"stored pin is malformed"})),
    }
}

fn pin_summary(record: &PinRecord) -> Value {
    json!({
        "id": record.id,
        "kind": record.kind,
        "title": record.title,
        "query": record.query,
        "snapshotId": record.snapshot_id,
        "relationId": record.relation_id,
        "documentId": record.document_id,
        "url": record.url,
        "source": record.source,
        "pinnedAtUnixMs": record.pinned_at_unix_ms,
    })
}

fn pin_summaries() -> Vec<Value> {
    let Some(root) = pins_root() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut records = Vec::new();
    for entry in entries.flatten().take(MAX_PIN_FILES) {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.len() > MAX_PIN_BYTES {
            continue;
        }
        if let Ok(record) = serde_json::from_slice::<PinRecord>(&bytes) {
            if record.schema == PIN_SCHEMA {
                records.push(pin_summary(&record));
            }
        }
    }
    records.sort_by(|a, b| {
        let a_at = a
            .get("pinnedAtUnixMs")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let b_at = b
            .get("pinnedAtUnixMs")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        b_at.cmp(&a_at)
    });
    records
}

fn write_private_file(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let temporary = path.with_extension("tmp");
    {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    // Windows does not replace an existing file with `rename`; the target is
    // content-addressed (pins) or an integrity-verified cache entry, so a
    // deliberate replace is safe.
    let _ = std::fs::remove_file(path);
    std::fs::rename(&temporary, path)
}

// ===========================================================================
// Released renderer pin and asset serving
// ===========================================================================

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RendererPin {
    schema: String,
    service: String,
    release_id: String,
    semantic_hash: Option<String>,
    renderer: RendererIdentity,
    files: BTreeMap<String, RendererFile>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RendererIdentity {
    id: String,
    version: String,
    contract: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RendererFile {
    url: String,
    sha256: String,
    bytes: u64,
    role: String,
    #[serde(default)]
    sri: Option<String>,
}

const RENDERER_PIN_JSON: &str = include_str!("../signal-renderer-pin.json");

fn renderer_pin() -> Result<&'static RendererPin, String> {
    RENDERER_PIN
        .get_or_init(|| {
            let pin: RendererPin = serde_json::from_str(RENDERER_PIN_JSON)
                .map_err(|error| format!("renderer pin is malformed: {error}"))?;
            if pin.schema != RENDERER_PIN_SCHEMA {
                return Err(format!("renderer pin schema must be {RENDERER_PIN_SCHEMA}"));
            }
            if !pin.service.starts_with("https://") {
                return Err("renderer pin service must be https".to_string());
            }
            if !is_sha256_hex(&pin.release_id) {
                return Err("renderer pin releaseId must be a sha256".to_string());
            }
            for (name, file) in &pin.files {
                if name.is_empty()
                    || name.contains("..")
                    || name.starts_with('/')
                    || name.contains('\\')
                {
                    return Err(format!("renderer pin file name is unsafe: {name}"));
                }
                if !is_sha256_hex(&file.sha256) {
                    return Err(format!("renderer pin {name} has an invalid digest"));
                }
                if file.bytes == 0 || file.bytes > MAX_RENDERER_FILE_BYTES {
                    return Err(format!("renderer pin {name} has an invalid size"));
                }
                if !file.url.starts_with('/') || file.url.contains("..") {
                    return Err(format!("renderer pin {name} has an unsafe URL"));
                }
            }
            Ok(pin)
        })
        .as_ref()
        .map_err(Clone::clone)
}

pub(crate) fn renderer_version() -> Option<&'static str> {
    renderer_pin()
        .ok()
        .map(|pin| pin.renderer.version.as_str())
}

fn renderer_manifest() -> Value {
    match renderer_pin() {
        Ok(pin) => json!({
            "schema": "nai.signal.renderer.v1",
            "service": pin.service,
            "releaseId": pin.release_id,
            "semanticHash": pin.semantic_hash,
            "renderer": {
                "id": pin.renderer.id,
                "version": pin.renderer.version,
                "contract": pin.renderer.contract,
            },
            "files": pin.files.iter().map(|(name, file)| {
                json!({
                    "name": name,
                    "bytes": file.bytes,
                    "sha256": file.sha256,
                    "role": file.role,
                    "url": format!("/lattice/api/signal/renderer/{name}"),
                })
            }).collect::<Vec<_>>(),
        }),
        Err(error) => json!({"schema":"nai.signal.renderer.v1","available":false,"error":error}),
    }
}

fn pinned_vendor_name(request_path: &str) -> Option<&'static str> {
    let path = request_path.split('?').next().unwrap_or(request_path);
    match path {
        "/vendor/three.module.js" => Some("vendor/three.module.js"),
        "/vendor/three.core.js" => Some("vendor/three.core.js"),
        "/vendor/RoundedBoxGeometry.js" => Some("vendor/RoundedBoxGeometry.js"),
        _ => None,
    }
}

fn renderer_cache_root() -> Option<std::path::PathBuf> {
    if let Some(value) = std::env::var_os("NAI_SIGNAL_RENDERER_CACHE_DIR") {
        return Some(std::path::PathBuf::from(value));
    }
    std::env::var_os("LOCALAPPDATA").map(|local| {
        std::path::PathBuf::from(local)
            .join("NAI")
            .join("Lattice")
            .join("signal-renderer-cache")
    })
}

fn renderer_cache_path(pin: &RendererPin, name: &str) -> Option<std::path::PathBuf> {
    let root = renderer_cache_root()?;
    Some(
        root.join(&pin.release_id)
            .join(name.replace('/', std::path::MAIN_SEPARATOR_STR)),
    )
}

fn serve_renderer_file<W: Write>(w: &mut W, name: &str, renderer_origin: &str) {
    let pin = match renderer_pin() {
        Ok(pin) => pin,
        Err(error) => {
            write_json(w, 503, &json!({"error": error}));
            return;
        }
    };
    let Some(file) = pin.files.get(name) else {
        write_json(w, 404, &json!({"error":"renderer file is not in the pinned release"}));
        return;
    };
    // Local verified cache first: the renderer remains available through a
    // remote outage if its exact released bytes were already seen.
    if let Some(cache_path) = renderer_cache_path(pin, name) {
        if let Ok(bytes) = std::fs::read(&cache_path) {
            if bytes.len() as u64 == file.bytes && sha256_hex(&bytes) == file.sha256 {
                write_renderer_asset(w, name, &bytes, true, renderer_origin);
                return;
            }
        }
    }
    let url = match Url::parse(&format!("{}{}", pin.service.trim_end_matches('/'), file.url)) {
        Ok(url) => url,
        Err(error) => {
            write_json(w, 500, &json!({"error": format!("renderer URL is invalid: {error}")}));
            return;
        }
    };
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .redirects(0)
        .user_agent(concat!("NAI-Lattice/", env!("CARGO_PKG_VERSION")))
        .build();
    let response = match agent
        .get(url.as_str())
        .timeout(Duration::from_secs(45))
        .set("Accept", "*/*")
        .call()
    {
        Ok(response) if response.status() < 400 => response,
        Ok(response) => {
            write_json(
                w,
                503,
                &json!({"error": format!("renderer upstream HTTP {}", response.status())}),
            );
            return;
        }
        Err(error) => {
            write_json(
                w,
                503,
                &json!({"error": format!("renderer upstream unavailable: {error}")}),
            );
            return;
        }
    };
    let mut reader = response.into_reader();
    let bytes = match read_bounded(&mut reader, file.bytes as usize) {
        Ok(bytes) => bytes,
        Err(error) => {
            write_json(w, 502, &json!({"error": error}));
            return;
        }
    };
    if bytes.len() as u64 != file.bytes || sha256_hex(&bytes) != file.sha256 {
        append_ledger(
            "error",
            "signal.renderer integrity mismatch",
            &trace_id(),
            json!({
                "file": name,
                "releaseId": pin.release_id,
                "expectedSha256": file.sha256,
                "actualSha256": sha256_hex(&bytes),
                "bytes": bytes.len(),
                "localReceivedAtUnixMs": now_ms(),
            }),
        );
        write_json(
            w,
            409,
            &json!({
                "error":"renderer asset does not match the pinned SHA-256",
                "file": name,
                "releaseId": pin.release_id,
            }),
        );
        return;
    }
    if let Some(cache_path) = renderer_cache_path(pin, name) {
        if let Some(parent) = cache_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = write_private_file(&cache_path, &bytes);
    }
    write_renderer_asset(w, name, &bytes, false, renderer_origin);
}

/// The released peer-field bundle is a classic script loaded into an opaque
/// sandboxed extension frame. A root-relative dynamic import cannot resolve
/// against an opaque document base, so the host rewrites only the two pinned
/// vendor specifiers to the trusted loopback origin. The original pinned bytes
/// remain the integrity source; this is a transport adaptation, never a
/// re-signed or re-vendored renderer.
fn renderer_response_body(name: &str, bytes: &[u8], renderer_origin: &str) -> Vec<u8> {
    if !name.ends_with(".js") || renderer_origin.is_empty() {
        return bytes.to_vec();
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return bytes.to_vec();
    };
    let origin = renderer_origin.trim_end_matches('/');
    let mut body = text.to_string();
    for path in ["/vendor/three.module.js", "/vendor/RoundedBoxGeometry.js"] {
        let absolute = format!("{origin}{path}");
        body = body.replace(&format!("'{path}'"), &format!("'{absolute}'"));
        body = body.replace(&format!("\"{path}\""), &format!("\"{absolute}\""));
    }
    body.into_bytes()
}

fn write_renderer_asset<W: Write>(
    w: &mut W,
    name: &str,
    bytes: &[u8],
    cached: bool,
    renderer_origin: &str,
) {
    let content_type = if name.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if name.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else {
        "application/octet-stream"
    };
    let body = renderer_response_body(name, bytes, renderer_origin);
    let cache_control = if name.ends_with(".js") {
        // A renderer repair must not be hidden by a previously cached
        // cross-origin script. Revalidate on every extension frame launch.
        "private, no-cache"
    } else {
        "private, max-age=86400"
    };
    let head = format!(
        "HTTP/1.1 200 OK
Content-Type: {content_type}
Content-Length: {}
Cache-Control: {cache_control}
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: cross-origin
Access-Control-Allow-Origin: *
X-NAI-Signal-Cache: {}
Connection: close

",
        body.len(),
        if cached { "hit" } else { "miss" }
    );
    let _ = w.write_all(head.as_bytes());
    let _ = w.write_all(&body);
}

// ===========================================================================
// Small helpers and HTTP writers
// ===========================================================================

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex(&hasher.finalize())
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn write_signal_json<W: Write>(w: &mut W, status: u16, body: &[u8], meta: &Value) {
    let reason = if status < 400 { "OK" } else { "Error" };
    let cached = meta.get("cached").and_then(Value::as_bool).unwrap_or(false);
    let stale = meta.get("stale").and_then(Value::as_bool).unwrap_or(false);
    let trace = meta
        .get("traceId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let endpoint = meta
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let meta_header = meta
        .to_string()
        .replace(['\r', '\n'], " ")
        .chars()
        .take(8 * 1024)
        .collect::<String>();
    let head = format!(
        "HTTP/1.1 {status} {reason}
Content-Type: application/json; charset=utf-8
Content-Length: {}
Cache-Control: no-store
X-Content-Type-Options: nosniff
X-NAI-Signal-Service: signal
X-NAI-Signal-Endpoint: {}
X-NAI-Signal-Cache: {}
X-NAI-Signal-Stale: {}
X-NAI-Signal-Trace: {}
X-NAI-Signal-Meta: {}
Connection: close

",
        body.len(),
        endpoint,
        if cached { "hit" } else { "miss" },
        if stale { "1" } else { "0" },
        trace,
        meta_header
    );
    let _ = w.write_all(head.as_bytes());
    let _ = w.write_all(body);
}

fn write_json<W: Write>(w: &mut W, status: u16, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{\"error\":\"encode failed\"}".to_vec());
    let reason = match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}
Content-Type: application/json; charset=utf-8
Content-Length: {}
Cache-Control: no-store
X-Content-Type-Options: nosniff
Connection: close

",
        body.len()
    );
    let _ = w.write_all(head.as_bytes());
    let _ = w.write_all(&body);
}

fn not_found<W: Write>(w: &mut W, status: u16, error: &str) {
    write_json(w, status, &json!({"error": error}));
}

// ===========================================================================
// Tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn test_config() -> SignalConfig {
        SignalConfig {
            base: Url::parse("https://web.nanotrik.ai").unwrap(),
            language: SignalLanguage::En,
            timeout: Duration::from_secs(5),
            stream_timeout: Duration::from_secs(10),
            max_response_bytes: 1024 * 1024,
            max_stream_bytes: 2 * 1024 * 1024,
            cache_ttl: Duration::from_secs(60),
            retry_attempts: 0,
            retry_base: Duration::from_millis(10),
            token: None,
            allowed_hosts: vec!["web.nanotrik.ai".into()],
        }
    }

    #[test]
    fn endpoint_allowlist_is_exact() {
        assert_eq!(Endpoint::from_route("mesh/field"), Some(Endpoint::MeshField));
        assert_eq!(
            Endpoint::from_route("finance/market/snapshot"),
            Some(Endpoint::FinanceMarketSnapshot)
        );
        assert_eq!(
            Endpoint::from_route("finance/news"),
            Some(Endpoint::FinanceNews)
        );
        assert_eq!(
            Endpoint::from_route("finance/instruments/resolve"),
            Some(Endpoint::FinanceInstrumentsResolve)
        );
        assert_eq!(Endpoint::from_route("../../etc/passwd"), None);
        assert_eq!(Endpoint::from_route("search/stream/extra"), None);
        assert!(!Endpoint::Health.allows("q"));
        assert!(Endpoint::MeshDocument.allows("id"));
        assert!(!Endpoint::MeshDocument.allows("url"));
        assert!(Endpoint::FinanceMarketSnapshot.allows("symbols"));
        assert!(!Endpoint::FinanceMarketSnapshot.allows("id"));
    }

    #[test]
    fn params_require_query_snapshot_and_id() {
        let config = test_config();
        assert!(SignalParams::parse(Endpoint::Search, "", &config, None).is_err());
        assert!(SignalParams::parse(Endpoint::Search, "q=apple&lang=en", &config, None).is_ok());
        assert!(SignalParams::parse(
            Endpoint::FinanceMarketSnapshot,
            "symbols=NVDA,AAPL",
            &config,
            None
        )
        .is_ok());
        assert!(SignalParams::parse(
            Endpoint::FinanceNews,
            "ticker=NVDA&limit=10",
            &config,
            None
        )
        .is_ok());
        assert!(SignalParams::parse(
            Endpoint::MeshField,
            "q=apple&snapshot=nothex",
            &config,
            None
        )
        .is_err());
        assert!(SignalParams::parse(
            Endpoint::MeshRelation,
            "q=apple&snapshot=c5b77bd3799af4ee7a9501e14d18e87a07cd991586a2fb55253439422cb8dd13",
            &config,
            None
        )
        .is_err());
        let parsed = SignalParams::parse(
            Endpoint::MeshRelation,
            "q=apple&lang=cs&snapshot=c5b77bd3799af4ee7a9501e14d18e87a07cd991586a2fb55253439422cb8dd13&id=data~energy&hops=2",
            &config,
            Some("inv-42"),
        )
        .unwrap();
        assert_eq!(parsed.language, SignalLanguage::Cs);
        assert_eq!(parsed.investigation_id.as_deref(), Some("inv-42"));
        assert!(parsed
            .upstream
            .iter()
            .any(|(key, value)| key == "id" && value == "data~energy"));
    }

    #[test]
    fn upstream_url_is_deterministic_and_encoded() {
        let config = test_config();
        let params = SignalParams::parse(
            Endpoint::Search,
            "q=apple%20pie&lang=en&page=2",
            &config,
            None,
        )
        .unwrap();
        let url = params.upstream_url(&config, Endpoint::Search).unwrap();
        assert_eq!(url.path(), "/api/search");
        let query = url.query().unwrap();
        assert!(query.contains("q=apple+pie"));
        assert!(query.contains("lang=en"));
        assert!(query.contains("page=2"));
    }

    #[test]
    fn bounded_reader_rejects_oversize() {
        let mut cursor = Cursor::new(vec![b'a'; 32]);
        assert!(read_bounded(&mut cursor, 16).is_err());
        let mut cursor = Cursor::new(vec![b'a'; 16]);
        assert_eq!(read_bounded(&mut cursor, 16).unwrap().len(), 16);
    }

    #[test]
    fn iso_publication_time_is_derived_only_when_valid() {
        assert_eq!(parse_iso8601_utc_ms("2026-11-26"), Some(1_795_651_200_000));
        assert_eq!(
            parse_iso8601_utc_ms("2026-11-26T00:00:00Z"),
            Some(1_795_651_200_000)
        );
        assert_eq!(parse_iso8601_utc_ms("not-a-date"), None);
    }

    #[test]
    fn renderer_pin_is_loaded_and_complete() {
        let pin = renderer_pin().expect("renderer pin");
        assert_eq!(pin.renderer.id, "C");
        assert_eq!(pin.renderer.version, "peer-field/9");
        assert_eq!(pin.renderer.contract, "peer-mesh-renderer/1");
        assert!(pin.files.contains_key("peer-field-c3.js"));
        assert!(pin.files.contains_key("peer-mesh.js"));
        assert!(pin.files.contains_key("vendor/three.module.js"));
        assert!(pin.files.contains_key("vendor/three.core.js"));
        assert!(pin.files.contains_key("vendor/RoundedBoxGeometry.js"));
        for (name, file) in &pin.files {
            assert!(is_sha256_hex(&file.sha256), "{name}");
            assert!(file.url.starts_with('/'), "{name}");
        }
    }

    #[test]
    fn renderer_namespace_serves_only_pinned_vendor_paths() {
        assert_eq!(
            pinned_vendor_name("/vendor/three.module.js"),
            Some("vendor/three.module.js")
        );
        assert_eq!(
            pinned_vendor_name("/vendor/three.core.js?x=1"),
            Some("vendor/three.core.js")
        );
        assert_eq!(
            pinned_vendor_name("/vendor/RoundedBoxGeometry.js?x=1"),
            Some("vendor/RoundedBoxGeometry.js")
        );
        assert_eq!(pinned_vendor_name("/vendor/other.js"), None);
        assert_eq!(pinned_vendor_name("/api/experiments/assets/x"), None);
    }

    #[test]
    fn signal_json_response_carries_truthful_headers() {
        let mut body = Vec::new();
        write_signal_json(
            &mut body,
            200,
            br#"{"ok":true}"#,
            &json!({
                "cached": true,
                "stale": true,
                "endpoint": "health",
                "traceId": "trace-1",
            }),
        );
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("X-NAI-Signal-Cache: hit"));
        assert!(text.contains("X-NAI-Signal-Stale: 1"));
        assert!(text.contains("X-NAI-Signal-Endpoint: health"));
        assert!(text.contains("

{\"ok\":true}"));
    }

    #[test]
    fn pin_round_trip_is_hash_addressed() {
        let dir = std::env::temp_dir().join(format!("nai-signal-pin-test-{}", uuid::Uuid::new_v4()));
        std::env::set_var("NAI_SIGNAL_PINS_DIR", &dir);
        let mut body = Vec::new();
        let request = br#"{"kind":"dossier","title":"Inflation","query":"inflation","snapshotId":"c5b77bd3799af4ee7a9501e14d18e87a07cd991586a2fb55253439422cb8dd13","relationId":"data~energy","payload":{"documents":[]}}"#;
        handle_pin(&mut body, request);
        let text = String::from_utf8(body).unwrap();
        assert!(text.starts_with("HTTP/1.1 201"), "{text}");
        assert!(text.contains("\"ok\":true"), "{text}");
        let files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
        assert_eq!(files.len(), 1);
        let bytes = std::fs::read(files[0].path()).unwrap();
        let record: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(record["kind"], "dossier");
        assert_eq!(record["relationId"], "data~energy");
        let _ = std::fs::remove_dir_all(&dir);
        std::env::remove_var("NAI_SIGNAL_PINS_DIR");
    }

    #[test]
    fn evidence_refs_are_stable_and_bounded() {
        let value = json!({
            "modules": {
                "news": [
                    {"url": "https://example.test/a"},
                    {"url": "https://example.test/a"},
                    {"url": "https://example.test/b"}
                ]
            },
            "findings": [
                {"reference": {"relationId": "data~energy"}},
                {"reference": {"relationId": "data~energy"}}
            ],
            "relations": [{"id": "data~food"}],
            "documents": [{"id": "doc-1"}]
        });
        let refs = extract_evidence_refs(&value);
        assert_eq!(refs.articles, vec!["https://example.test/a", "https://example.test/b"]);
        assert_eq!(refs.relations, vec!["data~energy", "data~food"]);
        assert_eq!(refs.documents, vec!["doc-1"]);
    }

    #[test]
    fn research_renderer_state_params_are_allowed_on_document_and_observations() {
        let config = test_config();
        let query = "q=inflation&lang=en&snapshot=c5b77bd3799af4ee7a9501e14d18e87a07cd991586a2fb55253439422cb8dd13&id=doc-1&mode=assoc&basis=corpus&lens=structural&compare=none&operation=intersection&control=auto";
        assert!(SignalParams::parse(Endpoint::MeshDocument, query, &config, None).is_ok());
        assert!(SignalParams::parse(Endpoint::MeshObservations, query, &config, None).is_ok());
        let mesh_query =
            "q=inflation&lang=en&mode=assoc&basis=corpus&lens=structural&compare=none&operation=intersection&control=auto";
        assert!(SignalParams::parse(Endpoint::Mesh, mesh_query, &config, None).is_ok());
    }

    #[test]
    fn renderer_asset_headers_allow_opaque_origin_module_imports() {
        let mut response = Vec::new();
        write_renderer_asset(
            &mut response,
            "peer-field-c3.js",
            b"export {};",
            false,
            "http://127.0.0.1:8787",
        );
        let text = String::from_utf8(response).unwrap();
        assert!(text.contains("Access-Control-Allow-Origin: *"), "{text}");
        assert!(text.contains("Cross-Origin-Resource-Policy: cross-origin"), "{text}");
        assert!(text.contains("Content-Type: text/javascript; charset=utf-8"), "{text}");
        assert!(text.contains("Cache-Control: private, no-cache"), "{text}");
        assert!(text.contains("X-NAI-Signal-Cache: miss"), "{text}");
    }

    #[test]
    fn opaque_renderer_imports_are_rewritten_to_the_trusted_origin() {
        let source = b"const THREE = await import('/vendor/three.module.js');\nconst geo = await import(\"/vendor/RoundedBoxGeometry.js\");";
        let body = renderer_response_body(
            "peer-field-c3.js",
            source,
            "http://127.0.0.1:8787",
        );
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains("await import('http://127.0.0.1:8787/vendor/three.module.js')"), "{text}");
        assert!(
            text.contains("await import(\"http://127.0.0.1:8787/vendor/RoundedBoxGeometry.js\")"),
            "{text}"
        );
        assert!(!text.contains("import('/vendor/"), "{text}");
        assert!(!text.contains("import(\"/vendor/"), "{text}");
    }

    #[test]
    #[ignore = "requires the live Linux NAI SIGNAL service at web.nanotrik.ai"]
    fn live_signal_health_search_mesh_and_stream() {
        let mut config = test_config();
        config.timeout = Duration::from_secs(60);
        config.max_response_bytes = 8 * 1024 * 1024;
        config.max_stream_bytes = 16 * 1024 * 1024;

        let health_url = {
            let mut url = config.base.clone();
            url.set_path(Endpoint::Health.upstream_path());
            url
        };
        let health = fetch_json(&config, Endpoint::Health, &health_url).expect("live health");
        let health_json: Value = serde_json::from_slice(&health.body).unwrap();
        assert_eq!(health_json["ok"], true);

        let search_params = SignalParams::parse(
            Endpoint::Search,
            "q=inflace&lang=en&page=1",
            &config,
            Some("live-test"),
        )
        .unwrap();
        let search_url = search_params
            .upstream_url(&config, Endpoint::Search)
            .unwrap();
        let search = fetch_json(&config, Endpoint::Search, &search_url).expect("live search");
        let search_json: Value = serde_json::from_slice(&search.body).unwrap();
        assert!(search_json["modules"]["news"]
            .as_array()
            .map(|items| !items.is_empty())
            .unwrap_or(false));
        assert!(search.body.len() > 1_000);

        let mesh_params =
            SignalParams::parse(Endpoint::Mesh, "q=inflation&lang=en", &config, None).unwrap();
        let mesh_url = mesh_params.upstream_url(&config, Endpoint::Mesh).unwrap();
        let mesh = fetch_json(&config, Endpoint::Mesh, &mesh_url).expect("live mesh");
        let mesh_json: Value = serde_json::from_slice(&mesh.body).unwrap();
        assert_eq!(mesh_json["schemaVersion"], "peer-mesh-relationship-field/1");
        assert!(is_sha256_hex(mesh_json["snapshotId"].as_str().unwrap()));

        // `handle_stream` resolves the default service config once per process;
        // run this ignored test in its own process, as `cargo test` does.
        let mut stream = Vec::new();
        handle_stream(
            &mut stream,
            Endpoint::SearchStream,
            "q=inflace&lang=en&page=1",
            None,
        );
        let stream_text = String::from_utf8_lossy(&stream);
        assert!(stream_text.starts_with("HTTP/1.1 200 OK"), "{stream_text}");
        assert!(stream_text.contains("\"type\":\"module\""));
        assert!(stream_text.contains("\"type\":\"translate\""));
        assert!(stream_text.contains("\"type\":\"done\""));
        let translation = stream_text
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|event| event["type"] == "translate")
            .expect("translate event");
        assert!(
            translation["items"]
                .as_object()
                .map(|items| items.values().any(|item| {
                    item["title"]
                        .as_str()
                        .is_some_and(|title| !title.trim().is_empty())
                }))
                .unwrap_or(false),
            "translation carries a non-empty title: {translation}"
        );
    }
}
