//! Durable host-side persistence for NAI Lattice dashboard workspace state.
//!
//! Stores user workspace layouts (Saigon / Markets), active preset, named layout
//! library, appearance settings, extension profile, and time context in
//! `%LOCALAPPDATA%\NAI\Lattice\dashboard-state.json` (outside NAI OS's MSIX
//! WebView2 `LocalCache` and independent of browser origin/port).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use nai_lattice_storage::Paths;
use serde_json::{json, Map, Value};

pub const STATE_FILE: &str = "dashboard-state.json";
pub const MAX_STATE_BYTES: usize = 8 * 1024 * 1024;

static STATE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock() -> &'static Mutex<()> {
    STATE_LOCK.get_or_init(|| Mutex::new(()))
}

fn default_state_path() -> PathBuf {
    Paths::from_env().base.join(STATE_FILE)
}

fn empty_state() -> Value {
    json!({
        "schema": 1,
        "updatedAt": Value::Null,
        "workspaces": {},
    })
}

fn read_state_at(path: &Path) -> Value {
    let Ok(bytes) = std::fs::read(path) else {
        return empty_state();
    };
    let Ok(mut val) = serde_json::from_slice::<Value>(&bytes) else {
        tracing::warn!(path = %path.display(), "dashboard-state.json was unreadable; starting fresh");
        return empty_state();
    };
    if !val.is_object() {
        return empty_state();
    }
    if let Some(obj) = val.as_object_mut() {
        obj.entry("schema").or_insert_with(|| json!(1));
        if !obj.get("workspaces").is_some_and(Value::is_object) {
            obj.insert("workspaces".to_string(), json!({}));
        }
    }
    val
}

fn write_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create dir: {e}"))?;
        }
    }
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| format!("encode json: {e}"))?;
    if bytes.len() > MAX_STATE_BYTES {
        return Err(format!("state exceeds {MAX_STATE_BYTES} byte limit"));
    }
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| format!("open temp: {e}"))?;
        f.write_all(&bytes).map_err(|e| format!("write temp: {e}"))?;
        let _ = f.sync_all();
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        // On Windows, rename can occasionally collide if an external reader holds
        // the file open; remove-and-rename fallback preserves atomicity best-effort.
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp, path).map_err(|e2| {
            let _ = std::fs::remove_file(&tmp);
            format!("replace {path:?}: {err}; fallback: {e2}")
        })?;
    }
    Ok(())
}

fn validate_and_merge(base: &mut Map<String, Value>, patch: &Map<String, Value>) -> Result<(), String> {
    if let Some(preset) = patch.get("preset") {
        match preset {
            Value::Null => {
                base.remove("preset");
            }
            Value::String(s) if s == "saigon" || s == "markets" => {
                base.insert("preset".to_string(), Value::String(s.clone()));
            }
            _ => return Err("preset must be 'saigon', 'markets', or null".to_string()),
        }
    }

    if let Some(workspaces) = patch.get("workspaces") {
        let Some(ws_patch) = workspaces.as_object() else {
            return Err("workspaces must be an object".to_string());
        };
        if !base.get("workspaces").is_some_and(Value::is_object) {
            base.insert("workspaces".to_string(), json!({}));
        }
        let target_ws = base
            .get_mut("workspaces")
            .and_then(Value::as_object_mut)
            .expect("workspaces object");
        for (key, val) in ws_patch {
            if key != "saigon" && key != "markets" {
                return Err(format!("unsupported workspace preset key '{key}'"));
            }
            match val {
                Value::Null => {
                    target_ws.remove(key);
                }
                Value::Object(_) => {
                    target_ws.insert(key.clone(), val.clone());
                }
                _ => return Err(format!("workspace '{key}' must be an object or null")),
            }
        }
    }

    for field in ["library", "appearance", "extensionProfile", "timeContext"] {
        if let Some(val) = patch.get(field) {
            match val {
                Value::Null => {
                    base.remove(field);
                }
                Value::Object(_) => {
                    base.insert(field.to_string(), val.clone());
                }
                _ => return Err(format!("{field} must be an object or null")),
            }
        }
    }

    Ok(())
}

pub(crate) fn serve<W: Write>(writer: &mut W, method: &str, body: &[u8]) {
    serve_at(writer, method, body, &default_state_path());
}

fn serve_at<W: Write>(writer: &mut W, method: &str, body: &[u8], path: &Path) {
    match method {
        "GET" => {
            let _guard = lock().lock().unwrap_or_else(|p| p.into_inner());
            let state = read_state_at(path);
            write_json(writer, 200, &state);
        }
        "POST" => {
            if body.len() > MAX_STATE_BYTES {
                write_json(
                    writer,
                    413,
                    &json!({"ok": false, "error": "payload_too_large", "detail": "workspace state exceeds 8 MiB limit"}),
                );
                return;
            }
            let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
                write_json(
                    writer,
                    400,
                    &json!({"ok": false, "error": "invalid_json", "detail": "expected JSON object"}),
                );
                return;
            };
            let Some(patch) = parsed.as_object() else {
                write_json(
                    writer,
                    400,
                    &json!({"ok": false, "error": "invalid_shape", "detail": "expected JSON object"}),
                );
                return;
            };

            let _guard = lock().lock().unwrap_or_else(|p| p.into_inner());
            let mut state = read_state_at(path);
            let obj = state.as_object_mut().expect("state object");
            if let Err(detail) = validate_and_merge(obj, patch) {
                write_json(
                    writer,
                    400,
                    &json!({"ok": false, "error": "invalid_state", "detail": detail}),
                );
                return;
            }
            let updated_at = now_iso_utc();
            obj.insert("schema".to_string(), json!(1));
            obj.insert("updatedAt".to_string(), Value::String(updated_at.clone()));

            if let Err(err) = write_atomic(path, &state) {
                write_json(
                    writer,
                    500,
                    &json!({"ok": false, "error": "persist_failed", "detail": err}),
                );
                return;
            }
            write_json(
                writer,
                200,
                &json!({
                    "ok": true,
                    "updatedAt": updated_at,
                    "state": state,
                }),
            );
        }
        _ => {
            write_json(
                writer,
                405,
                &json!({"ok": false, "error": "method_not_allowed", "detail": "GET or POST required"}),
            );
        }
    }
}

fn now_iso_utc() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format!("{ms}")
}

fn write_json<W: Write>(writer: &mut W, status: u16, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = writer.write_all(head.as_bytes());
    let _ = writer.write_all(&body);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(path: &Path, method: &str, body: &[u8]) -> (u16, Value) {
        let mut out = Vec::new();
        serve_at(&mut out, method, body, path);
        let text = String::from_utf8_lossy(&out);
        let (head, json_body) = text.split_once("\r\n\r\n").expect("http response");
        let status = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .expect("status");
        (status, serde_json::from_str(json_body).expect("json"))
    }

    #[test]
    fn get_missing_returns_empty_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dashboard-state.json");
        let (status, body) = call(&path, "GET", b"");
        assert_eq!(status, 200);
        assert_eq!(body["schema"], 1);
        assert_eq!(body["workspaces"], json!({}));
    }

    #[test]
    fn post_merges_partial_updates_and_persists_across_reads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dashboard-state.json");

        let (s1, b1) = call(
            &path,
            "POST",
            br#"{"preset":"saigon","workspaces":{"saigon":{"version":4,"layout":{"panels":{"a":{"id":"a"}}}}}}"#,
        );
        assert_eq!(s1, 200);
        assert_eq!(b1["ok"], true);

        let (s2, b2) = call(
            &path,
            "POST",
            br#"{"appearance":{"version":1,"active":{"preset":"saigon"}}}"#,
        );
        assert_eq!(s2, 200);
        assert_eq!(b2["state"]["preset"], "saigon");
        assert_eq!(
            b2["state"]["workspaces"]["saigon"]["layout"]["panels"]["a"]["id"],
            "a"
        );
        assert_eq!(b2["state"]["appearance"]["version"], 1);

        // Explicit null clears one workspace without wiping appearance or other presets.
        let (s3, b3) = call(&path, "POST", br#"{"workspaces":{"saigon":null}}"#);
        assert_eq!(s3, 200);
        assert!(b3["state"]["workspaces"].get("saigon").is_none());
        assert_eq!(b3["state"]["appearance"]["version"], 1);

        let (s4, b4) = call(&path, "GET", b"");
        assert_eq!(s4, 200);
        assert_eq!(b4["preset"], "saigon");
        assert_eq!(b4["appearance"]["version"], 1);
    }

    #[test]
    fn rejects_invalid_preset_or_non_object() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dashboard-state.json");
        let (s1, _) = call(&path, "POST", br#"{"preset":"unknown"}"#);
        assert_eq!(s1, 400);
        let (s2, _) = call(&path, "POST", br#"[1,2,3]"#);
        assert_eq!(s2, 400);
    }
}
