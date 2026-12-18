//! LUSI Engine `models/v1` + `lusi.orchestrator.overview/v1` consumer for Host & GPU.
//!
//! LUSI publishes `%LOCALAPPDATA%\LUSI\ModelsGateway\models.json` and binds a
//! loopback gateway. The file is not authoritative on its own: a hard kill can
//! leave it behind, so the host reads it fresh and probes `GET /v1/health`
//! (falling back to `GET /v1/models` only when `/v1/health` is absent) plus
//! `GET /v1/orchestrator/overview` with bounded timeouts. The bearer token is
//! informational for native loopback clients and is deliberately never read or
//! copied into host metrics.
//!
//! Lattice does not start, stop or reconfigure LUSI. This is observation only.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

const CACHE_TTL: Duration = Duration::from_secs(10);
const PROBE_TIMEOUT: Duration = Duration::from_millis(750);

static CACHE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

pub(crate) fn lusi_metrics() -> Value {
    let mut guard = match CACHE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some((at, value)) = guard.as_ref() {
        if at.elapsed() < CACHE_TTL {
            return value.clone();
        }
    }
    let value = probe();
    *guard = Some((Instant::now(), value.clone()));
    value
}

fn probe() -> Value {
    let path = discovery_path();
    let Some(path) = path else {
        return unavailable(
            "LUSI_HOME/LOCALAPPDATA is unavailable; no models/v1 discovery path",
            None,
        );
    };
    let discovery = match std::fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(value) => value,
            Err(error) => {
                return unavailable(
                    &format!("LUSI models.json is not valid JSON: {error}"),
                    Some(&path),
                )
            }
        },
        Err(error) => {
            let reason = if error.kind() == std::io::ErrorKind::NotFound {
                "LUSI gateway is not running: models.json was not found".to_string()
            } else {
                format!("LUSI models.json could not be read: {error}")
            };
            return unavailable(&reason, Some(&path));
        }
    };
    if discovery.get("protocol").and_then(Value::as_str) != Some("models/v1") {
        return unavailable(
            "LUSI models.json does not declare protocol models/v1",
            Some(&path),
        );
    }
    let port = discovery
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok());
    let Some(port) = port else {
        return unavailable(
            "LUSI models.json does not expose a valid loopback port",
            Some(&path),
        );
    };

    let health = probe_health_or_models(port);
    let discovery_capabilities = discovery
        .get("capabilities")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let (state, health_value, reason) = match health {
        Ok(value) => ("live", Some(value), None),
        Err(reason) => ("unreachable", None, Some(reason)),
    };
    let orchestrator = if state == "live" {
        probe_orchestrator_overview(port).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let capabilities = health_value
        .as_ref()
        .and_then(|value| value.get("capabilities"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or(discovery_capabilities);
    let sanitized = sanitize_capabilities(&capabilities);
    let npu_models = npu_models(&capabilities);
    let readiness = health_value
        .as_ref()
        .and_then(|value| value.get("readiness"))
        .map(sanitize_secrets)
        .unwrap_or(Value::Null);
    let lane_errors = health_value
        .as_ref()
        .and_then(|value| value.get("lane_errors").or_else(|| value.get("laneErrors")))
        .map(sanitize_secrets)
        .unwrap_or(Value::Null);
    let policy_mode = health_value
        .as_ref()
        .and_then(|v| v.get("policyMode").or_else(|| v.get("policy_mode")))
        .or_else(|| discovery.get("policyMode").or_else(|| discovery.get("policy_mode")))
        .and_then(Value::as_str)
        .map(str::to_string);
    let policy_version = health_value
        .as_ref()
        .and_then(|v| v.get("policyVersion").or_else(|| v.get("policy_version")))
        .or_else(|| discovery.get("policyVersion").or_else(|| discovery.get("policy_version")))
        .and_then(Value::as_str)
        .map(str::to_string);
    let version = health_value
        .as_ref()
        .and_then(|value| value.get("version"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            discovery
                .get("version")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let started_at = health_value
        .as_ref()
        .and_then(|value| value.get("startedAt"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            discovery
                .get("startedAt")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let base_url = format!("http://127.0.0.1:{port}");
    let models_url = format!("{base_url}/v1/models");
    let api_version = discovery
        .get("apiVersion")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 40)
        .map(str::to_string);
    let instance_id = discovery
        .get("instanceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 80)
        .map(str::to_string);
    let pid = discovery
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let contract_hash = discovery
        .get("contractHash")
        .and_then(Value::as_str)
        .filter(|value| value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit()))
        .map(str::to_string);
    let apis = lusi_apis(&discovery);
    let ollama_compat = ollama_compat(&discovery);

    json!({
        "state": state,
        "protocol": "models/v1",
        "product": discovery.get("product").and_then(Value::as_str).unwrap_or("lusi"),
        "version": version,
        "port": port,
        "apiVersion": api_version,
        "instanceId": instance_id,
        "pid": pid,
        "contractHash": contract_hash,
        "baseUrl": base_url,
        "modelsUrl": models_url,
        "apis": apis,
        "ollamaCompat": ollama_compat,
        "startedAt": started_at,
        "source": "lusi.models/v1",
        "discoveryPath": path.display().to_string(),
        "sampledAt": crate::now_unix_ms(),
        "reason": reason,
        "policyMode": policy_mode,
        "policyVersion": policy_version,
        "capabilities": sanitized,
        "npuModels": npu_models,
        "readiness": readiness,
        "laneErrors": lane_errors,
        "orchestrator": orchestrator,
        "availability": {
            "gateway": {
                "state": state,
                "source": "lusi.models/v1",
                "reason": reason,
            },
            "capabilities": {
                "state": if state == "live" { "measured" } else { "unavailable" },
                "source": "lusi.models/v1",
                "reason": if state == "live" { Value::Null } else { Value::String(reason.unwrap_or_default()) },
            },
            "npuModels": {
                "state": if state == "live" && !npu_models.is_empty() { "measured" } else { "unavailable" },
                "source": "lusi.models/v1",
                "reason": if state == "live" && !npu_models.is_empty() { Value::Null } else { Value::String("LUSI models/v1 did not expose a ready NPU lane".into()) },
            },
        },
    })
}

fn discovery_path() -> Option<PathBuf> {
    let home = std::env::var_os("LUSI_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("LUSI")));
    home.map(|root| root.join("ModelsGateway").join("models.json"))
}

fn probe_get_json(port: u16, path: &str) -> Result<Value, (Option<u16>, String)> {
    let agent = ureq::AgentBuilder::new()
        .timeout(PROBE_TIMEOUT)
        .build();
    let url = format!("http://127.0.0.1:{port}{path}");
    match agent.get(&url).call() {
        Ok(response) => response
            .into_json::<Value>()
            .map_err(|error| (None, format!("LUSI {path} returned invalid JSON: {error}"))),
        Err(ureq::Error::Status(status, _)) => Err((
            Some(status),
            format!("LUSI {path} returned HTTP {status} at loopback port {port}"),
        )),
        Err(ureq::Error::Transport(error)) => Err((
            None,
            format!("LUSI gateway discovery is stale or unreachable at loopback port {port}: {error}"),
        )),
    }
}

fn probe_health_or_models(port: u16) -> Result<Value, String> {
    match probe_get_json(port, "/v1/health") {
        Ok(value) => Ok(value),
        Err((Some(404 | 405 | 501), _)) => {
            probe_get_json(port, "/v1/models").map_err(|(_, msg)| msg)
        }
        Err((_, msg)) => Err(msg),
    }
}

fn probe_orchestrator_overview(port: u16) -> Option<Value> {
    let value = probe_get_json(port, "/v1/orchestrator/overview").ok()?;
    let obj = value.as_object()?;
    if obj.is_empty() {
        return None;
    }
    Some(sanitize_secrets(&value))
}

fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "token" | "bearer" | "secret" | "apikey" | "api_key" | "authorization" | "password" | "psk"
    )
}

fn sanitize_secrets(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut clean = Map::new();
            for (k, v) in map {
                if is_secret_key(k) {
                    continue;
                }
                clean.insert(k.clone(), sanitize_secrets(v));
            }
            Value::Object(clean)
        }
        Value::Array(items) => Value::Array(items.iter().map(sanitize_secrets).collect()),
        other => other.clone(),
    }
}

fn sanitize_capabilities(value: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    for (lane, capability) in value {
        let Some(capability) = capability.as_object() else {
            continue;
        };
        let mut clean = Map::new();
        for key in [
            "available",
            "provider",
            "backend",
            "model",
            "device",
            "status",
            "runtimeStatus",
            "detail",
            "policy",
            "policyAllowed",
            "policyReason",
        ] {
            if let Some(value) = capability.get(key) {
                clean.insert(key.to_string(), value.clone());
            }
        }
        out.insert(lane.clone(), Value::Object(clean));
    }
    Value::Object(out)
}

fn npu_models(value: &Map<String, Value>) -> Vec<Value> {
    let mut models = Vec::new();
    for (lane, capability) in value {
        let Some(capability) = capability.as_object() else {
            continue;
        };
        let device = capability
            .get("device")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !device.eq_ignore_ascii_case("npu") {
            continue;
        }
        models.push(json!({
            "lane": lane,
            "available": capability.get("available").and_then(Value::as_bool).unwrap_or(false),
            "model": capability.get("model").and_then(Value::as_str),
            "device": device,
            "backend": capability.get("backend").and_then(Value::as_str),
            "provider": capability.get("provider").and_then(Value::as_str),
            "detail": capability.get("detail").and_then(Value::as_str),
        }));
    }
    models.sort_by(|left, right| {
        left.get("lane")
            .and_then(Value::as_str)
            .cmp(&right.get("lane").and_then(Value::as_str))
    });
    models
}

fn valid_api_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 160
        && !path.contains("..")
        && !path
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
}

fn valid_api_method(method: &str) -> bool {
    matches!(method, "GET" | "POST" | "PUT" | "DELETE" | "PATCH")
}

/// Endpoint facts the gateway already publishes. `/v1/models` is the exact
/// loopback probe Lattice uses; speech discovery/gateway paths are copied from
/// `models.json`. Nothing is inferred beyond those declared paths.
fn lusi_apis(discovery: &Value) -> Vec<Value> {
    let mut apis = vec![json!({
        "method": "GET",
        "path": "/v1/models",
        "description": "Model catalog and liveness probe used by Lattice",
        "source": "lattice.host-metrics",
    })];
    let Some(capabilities) = discovery.get("capabilities").and_then(Value::as_object) else {
        return apis;
    };
    if let Some(path) = capabilities
        .get("speech")
        .and_then(|speech| speech.get("discovery"))
        .and_then(Value::as_str)
        .filter(|path| valid_api_path(path))
    {
        apis.push(json!({
            "method": "GET",
            "path": path,
            "description": "Speech model catalog",
            "source": "lusi.models.json",
        }));
    }
    if let Some(lanes) = capabilities
        .get("speech")
        .and_then(|speech| speech.get("lanes"))
        .and_then(Value::as_object)
    {
        for (lane, lane_value) in lanes {
            let Some(lane_value) = lane_value.as_object() else {
                continue;
            };
            let Some(gateway) = lane_value.get("gateway").and_then(Value::as_object) else {
                continue;
            };
            let Some(path) = gateway
                .get("path")
                .and_then(Value::as_str)
                .filter(|path| valid_api_path(path))
            else {
                continue;
            };
            let method = gateway
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("POST");
            if !valid_api_method(method) {
                continue;
            }
            let description = match lane.as_str() {
                "diarization" => "Speaker diarization",
                "translation" => "Text translation",
                "sfx" => "Sound effects",
                _ => "Speech lane gateway",
            };
            apis.push(json!({
                "method": method,
                "path": path,
                "description": description,
                "source": "lusi.models.json",
            }));
        }
    }
    apis.sort_by(|left, right| {
        left.get("path")
            .and_then(Value::as_str)
            .cmp(&right.get("path").and_then(Value::as_str))
    });
    apis.dedup_by(|left, right| {
        left.get("method") == right.get("method") && left.get("path") == right.get("path")
    });
    apis.truncate(16);
    apis
}

fn loopback_base_url(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.len() > 80
        || trimmed.contains('@')
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return None;
    }
    let rest = trimmed.strip_prefix("http://")?;
    let host = rest.split('/').next()?;
    let (name, port) = host.rsplit_once(':')?;
    if name != "127.0.0.1" && name != "localhost" {
        return None;
    }
    if port.parse::<u16>().ok().filter(|port| *port > 0).is_none() {
        return None;
    }
    Some(format!("http://{host}"))
}

fn ollama_compat(discovery: &Value) -> Value {
    let Some(value) = discovery
        .get("capabilities")
        .and_then(|capabilities| capabilities.get("ollamaCompat"))
        .and_then(Value::as_object)
    else {
        return Value::Null;
    };
    json!({
        "available": value.get("available").and_then(Value::as_bool),
        "baseUrl": value
            .get("baseUrl")
            .and_then(Value::as_str)
            .and_then(loopback_base_url),
        "model": value
            .get("model")
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty() && model.len() <= 120),
    })
}

fn unavailable(reason: &str, path: Option<&std::path::Path>) -> Value {
    json!({
        "state": "not_running",
        "protocol": "models/v1",
        "product": "lusi",
        "version": Value::Null,
        "port": Value::Null,
        "apiVersion": Value::Null,
        "instanceId": Value::Null,
        "pid": Value::Null,
        "contractHash": Value::Null,
        "baseUrl": Value::Null,
        "modelsUrl": Value::Null,
        "apis": [],
        "ollamaCompat": Value::Null,
        "startedAt": Value::Null,
        "source": "lusi.models/v1",
        "discoveryPath": path.map(|value| value.display().to_string()),
        "sampledAt": crate::now_unix_ms(),
        "reason": reason,
        "policyMode": Value::Null,
        "policyVersion": Value::Null,
        "capabilities": {},
        "npuModels": [],
        "readiness": Value::Null,
        "laneErrors": Value::Null,
        "orchestrator": Value::Null,
        "availability": {
            "gateway": {
                "state": "unavailable",
                "source": "lusi.models/v1",
                "reason": reason,
            },
            "capabilities": {
                "state": "unavailable",
                "source": "lusi.models/v1",
                "reason": reason,
            },
            "npuModels": {
                "state": "unavailable",
                "source": "lusi.models/v1",
                "reason": reason,
            },
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npu_lanes_are_selected_without_inventing_models() {
        let mut caps = Map::new();
        caps.insert(
            "chat".into(),
            json!({"available": true, "model": "muffinformer_large", "device": "NPU", "backend": "aion"}),
        );
        caps.insert(
            "vision".into(),
            json!({"available": true, "model": "florence", "device": "CPU"}),
        );
        caps.insert(
            "tts".into(),
            json!({"available": false, "model": "supertonic", "device": "CPU", "detail": "missing"}),
        );
        let models = npu_models(&caps);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["lane"], "chat");
        assert_eq!(models[0]["model"], "muffinformer_large");
    }

    #[test]
    fn capabilities_never_include_the_discovery_token() {
        let mut caps = Map::new();
        caps.insert("chat".into(), json!({"available": true, "token": "secret"}));
        let clean = sanitize_capabilities(&caps);
        assert!(clean["chat"].get("token").is_none());
    }

    #[test]
    fn apis_include_the_probe_and_declared_speech_gateways() {
        let discovery = json!({
            "capabilities": {
                "speech": {
                    "discovery": "/v1/speech/models",
                    "lanes": {
                        "diarization": {"gateway": {"method": "POST", "path": "/v1/audio/diarizations"}},
                        "translation": {"gateway": {"method": "POST", "path": "/v1/text/translations"}},
                        "sfx": {"gateway": {"method": "POST", "path": "/v1/audio/sound-effects"}}
                    }
                },
                "ollamaCompat": {
                    "available": true,
                    "baseUrl": "http://127.0.0.1:11434",
                    "model": "lusi-aion:latest"
                }
            }
        });
        let apis = lusi_apis(&discovery);
        assert!(apis
            .iter()
            .any(|api| api["method"] == "GET" && api["path"] == "/v1/models"));
        assert!(apis
            .iter()
            .any(|api| api["method"] == "GET" && api["path"] == "/v1/speech/models"));
        assert!(apis.iter().any(|api| {
            api["method"] == "POST" && api["path"] == "/v1/audio/diarizations"
        }));
        assert!(apis.iter().any(|api| api["path"] == "/v1/text/translations"));
        assert!(apis
            .iter()
            .any(|api| api["path"] == "/v1/audio/sound-effects"));

        let ollama = ollama_compat(&discovery);
        assert_eq!(ollama["available"], true);
        assert_eq!(ollama["baseUrl"], "http://127.0.0.1:11434");
        assert_eq!(ollama["model"], "lusi-aion:latest");
    }

    #[test]
    fn endpoint_urls_stay_loopback_only() {
        assert_eq!(
            loopback_base_url("http://127.0.0.1:27130/v1/models"),
            Some("http://127.0.0.1:27130".into())
        );
        assert_eq!(loopback_base_url("http://localhost:11434"), Some("http://localhost:11434".into()));
        assert_eq!(loopback_base_url("http://192.168.1.5:11434"), None);
        assert_eq!(loopback_base_url("https://127.0.0.1:11434"), None);
        assert_eq!(loopback_base_url("http://user:pass@127.0.0.1:11434"), None);
    }

    #[test]
    fn probes_health_and_orchestrator_overview_without_exposing_tokens() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake LUSI");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("GET /v1/health ") {
                    json!({
                        "ok": true,
                        "version": "0.8.40",
                        "capabilities": {
                            "tts": {
                                "available": true,
                                "model": "tts/supertonic/supertonic-3",
                                "device": "CPU",
                                "backend": "onnxruntime",
                                "provider": "CPUExecutionProvider",
                                "policyMode": "local"
                            }
                        },
                        "readiness": {
                            "overall": { "ok": true, "state": "ready" },
                            "lanes": { "tts": { "ok": true, "state": "ready" } }
                        },
                        "lane_errors": { "vision": "LUSI_LANE_UNBUNDLED" },
                        "token": "secret-health-token"
                    })
                } else {
                    json!({
                        "schema": "lusi.orchestrator.overview/v1",
                        "version": "0.8.40",
                        "authority": "lusi.host.kelvin",
                        "physicalDevices": [
                            { "id": "cpu:host", "name": "Host CPU", "class": "CPU", "status": "READY" }
                        ],
                        "priorityLanes": [
                            {
                                "workload": "tts.synthesis",
                                "label": "TTS Synthesis",
                                "qos": "Interactive",
                                "activeStep": 0,
                                "activeModel": "tts/supertonic/supertonic-3",
                                "activeDevice": "cpu:host",
                                "activeBackend": "onnxruntime",
                                "activeProvider": "CPUExecutionProvider",
                                "steps": []
                            }
                        ],
                        "loadedModels": [],
                        "browserEndpoints": [],
                        "token": "secret-orch-token"
                    })
                };
                let body_str = body.to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let health = probe_health_or_models(port).expect("health probe");
        assert_eq!(health["version"], "0.8.40");
        assert_eq!(health["readiness"]["overall"]["ok"], true);
        assert_eq!(health["lane_errors"]["vision"], "LUSI_LANE_UNBUNDLED");

        let orch = probe_orchestrator_overview(port).expect("orchestrator probe");
        assert_eq!(orch["schema"], "lusi.orchestrator.overview/v1");
        assert_eq!(orch["priorityLanes"][0]["workload"], "tts.synthesis");
        assert!(orch.get("token").is_none());

        handle.join().unwrap();
    }
}
