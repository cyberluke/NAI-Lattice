//! Safe storage maintenance endpoint used by the Lattice Storage panel.
//!
//! This surface is deliberately narrow: it only calls the shared
//! `lattice_storage::apply_safe_prune` policy, which refuses ledger, CAS, hot,
//! search, vector, read-model and lease paths. It never deletes runtimes or
//! repair artifacts; those require the explicit maintenance CLI.
//!
//! The control plane's Host/Origin guard runs before this module. The route
//! additionally requires a POST with a browser Origin so the dashboard cannot
//! be driven by a foreign page and a non-browser caller uses the CLI instead.

use std::io::Write;

use serde_json::{json, Value};

use nai_lattice_storage::{apply_safe_prune, storage_status, Paths, StorageConfig};

pub(crate) fn serve<W: Write>(writer: &mut W, method: &str, body: &[u8]) {
    if method != "POST" {
        write_json(
            writer,
            405,
            &json!({"ok": false, "error": "method_not_allowed", "detail": "POST required"}),
        );
        return;
    }
    let request: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => json!({}),
    };
    let mode = request
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("preview");
    let dry_run = match mode {
        "preview" => true,
        "safe" => false,
        _ => {
            write_json(
                writer,
                400,
                &json!({
                    "ok": false,
                    "error": "invalid_mode",
                    "detail": "mode must be preview or safe"
                }),
            );
            return;
        }
    };

    let paths = Paths::from_env();
    let config = StorageConfig::default();
    match apply_safe_prune(&paths, &config, dry_run) {
        Ok(report) => {
            let status = match crate::gastown_orto::RUNTIME.get() {
                Some(rt) if rt.config.root == paths.root => rt.storage_status_snapshot(true),
                _ => storage_status(&paths, &config),
            };
            crate::lattice_dashboard::invalidate_summary_cache();
            write_json(
                writer,
                200,
                &json!({
                    "ok": true,
                    "mode": mode,
                    "dryRun": dry_run,
                    "report": {
                        "items": report.items,
                        "bytesFreed": report.bytes_freed,
                        "dryRun": report.dry_run,
                        "auditAppended": report.audit_appended,
                    },
                    "storage": status,
                }),
            );
        }
        Err(error) => write_json(
            writer,
            500,
            &json!({"ok": false, "error": "prune_failed", "detail": error}),
        ),
    }
}

fn write_json<W: Write>(writer: &mut W, status: u16, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        405 => "Method Not Allowed",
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

    fn request(method: &str, body: &[u8]) -> (u16, Value) {
        let mut out = Vec::new();
        serve(&mut out, method, body);
        let text = String::from_utf8_lossy(&out);
        let (head, body) = text.split_once("\r\n\r\n").expect("http response");
        let status = head
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse::<u16>().ok())
            .expect("status code");
        (status, serde_json::from_str(body).expect("json body"))
    }

    #[test]
    fn safe_prune_endpoint_requires_post() {
        let (status, body) = request("GET", b"");
        assert_eq!(status, 405);
        assert_eq!(body["error"], "method_not_allowed");
    }

    #[test]
    fn safe_prune_endpoint_preview_is_bounded_to_safe_classes() {
        let (status, body) = request("POST", br#"{"mode":"preview"}"#);
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["dryRun"], true);
        assert!(body["report"].is_object());
        assert!(body["storage"]["classes"].is_object());
        assert!(body["storage"]["classes"].get("ledger").is_some());
        assert!(body["storage"]["classes"].get("hot").is_some());
    }

    #[test]
    fn safe_prune_endpoint_rejects_unknown_mode() {
        let (status, body) = request("POST", br#"{"mode":"all"}"#);
        assert_eq!(status, 400);
        assert_eq!(body["error"], "invalid_mode");
    }
}
