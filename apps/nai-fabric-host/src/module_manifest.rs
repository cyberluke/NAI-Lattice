//! Built-in module manifests (`nai.lattice.module.v1`).
//!
//! The dashboard package owns the single canonical `manifests.json` (module
//! identity, description, toolbar widgets and ticker specs). The host embeds
//! the same file so a desktop shell can read the Lattice-owned spec from the
//! host instead of redeclaring it. Read-only: the spec has no mutation path.

use std::sync::OnceLock;

use serde_json::{json, Value};

/// Compile-time embed of the dashboard-owned manifest. If the dashboard build
/// ever moves the file, this fails the host build instead of drifting silently.
const MANIFESTS_JSON: &str = include_str!(
    "../../../packages/lattice-dashboard/src/modules/manifests.json"
);

const MODULE_MANIFEST_SCHEMA: &str = "nai.lattice.module.v1";

#[derive(Clone, Debug)]
pub(crate) struct ModuleAction {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub target: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ModuleTickerSpec {
    pub source: String,
    pub select: String,
    pub fields: Vec<String>,
    pub template: String,
    pub max_items: usize,
    pub max_chars: usize,
    pub refresh_ms: u64,
    pub stale_after_ms: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct ModuleWidgetSpec {
    pub id: String,
    pub module_id: String,
    pub module_type: String,
    pub title: String,
    pub description: String,
    pub category: String,
    pub presentation: Vec<String>,
    pub channels: Vec<String>,
    pub primary_channel: String,
    pub min_width: u32,
    pub preferred_width: u32,
    pub priority: u32,
    pub collapsible: bool,
    pub actions: Vec<ModuleAction>,
    pub ticker: Option<ModuleTickerSpec>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn u64(value: &Value, key: &str, fallback: u64) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(fallback)
}

fn parse_ticker(value: &Value) -> Option<ModuleTickerSpec> {
    let source = text(value, "source")?;
    let select = text(value, "select")?;
    let template = text(value, "template")?;
    let fields = value
        .get("fields")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect::<Vec<_>>();
    if fields.is_empty() {
        return None;
    }
    Some(ModuleTickerSpec {
        source,
        select,
        fields,
        template,
        max_items: u64(value, "maxItems", 8).clamp(1, 24) as usize,
        max_chars: u64(value, "maxChars", 320).clamp(40, 320) as usize,
        refresh_ms: u64(value, "refreshMs", 5_000).clamp(1_000, 60_000),
        stale_after_ms: u64(value, "staleAfterMs", 20_000).clamp(1_000, 300_000),
    })
}

/// Flatten the manifest toolbar into host-owned widget specs. The dashboard
/// validates the JSON; the host still bounds and skips malformed entries so a
/// bad manifest cannot panic the toolbar.
pub(crate) fn module_widgets() -> &'static [ModuleWidgetSpec] {
    static WIDGETS: OnceLock<Vec<ModuleWidgetSpec>> = OnceLock::new();
    WIDGETS.get_or_init(|| {
        let catalog = catalog();
        let Some(modules) = catalog.get("modules").and_then(Value::as_array) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for module in modules {
            let Some(module_id) = text(module, "id") else {
                continue;
            };
            let Some(module_type) = text(module, "moduleType") else {
                continue;
            };
            let Some(widgets) = module
                .pointer("/toolbar/widgets")
                .and_then(Value::as_array)
            else {
                continue;
            };
            for widget in widgets {
                let Some(id) = text(widget, "id") else {
                    continue;
                };
                let Some(title) = text(widget, "title") else {
                    continue;
                };
                let Some(primary_channel) = text(widget, "primaryChannel") else {
                    continue;
                };
                let channels = widget
                    .get("channels")
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                if channels.is_empty() || !channels.iter().any(|c| c == &primary_channel) {
                    continue;
                }
                let presentation = widget
                    .get("presentation")
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let sizing = widget.get("sizing").cloned().unwrap_or(Value::Null);
                let actions = widget
                    .get("actions")
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(|action| {
                                Some(ModuleAction {
                                    id: text(action, "id")?,
                                    label: text(action, "label")?,
                                    kind: text(action, "kind")
                                        .unwrap_or_else(|| "open-module".to_string()),
                                    target: text(action, "target")?,
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let ticker = widget.get("ticker").and_then(parse_ticker);
                out.push(ModuleWidgetSpec {
                    id,
                    module_id: module_id.clone(),
                    module_type: module_type.clone(),
                    title,
                    description: text(widget, "description").unwrap_or_default(),
                    category: text(widget, "category").unwrap_or_else(|| "extension".to_string()),
                    presentation,
                    channels,
                    primary_channel,
                    min_width: u64(&sizing, "minWidth", 48) as u32,
                    preferred_width: u64(&sizing, "preferredWidth", 96) as u32,
                    priority: u64(&sizing, "priority", 50) as u32,
                    collapsible: sizing
                        .get("collapsible")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    actions,
                    ticker,
                });
            }
        }
        out
    })
}

/// A widget is available only when the host can produce a real value (or a
/// declared source is attached). Unknown producers are honest, not fabricated.
pub(crate) fn module_widget_available(widget: &ModuleWidgetSpec) -> bool {
    if widget.id == "nai.lattice.health.status"
        || widget.id == "nai.lattice.lusi-aiops.status"
    {
        return true;
    }
    match widget.ticker.as_ref().map(|ticker| ticker.source.as_str()) {
        Some(source) => matches!(
            source,
            "summary"
                | "storage"
                | "logs"
                | "traces"
                | "host-metrics"
                | "signal"
                | "aiops"
                | "markets"
        ),
        None => false,
    }
}

pub(crate) fn module_widget_unavailable_reason(widget: &ModuleWidgetSpec) -> Option<String> {
    if module_widget_available(widget) {
        return None;
    }
    if widget.ticker.as_ref().map(|ticker| ticker.source.as_str()) == Some("markets") {
        return Some(
            "market ticker source is dashboard-owned; no host market feed is attached"
                .to_string(),
        );
    }
    Some("module widget has no host producer attached".to_string())
}

pub(crate) fn catalog() -> Value {
    match serde_json::from_str::<Value>(MANIFESTS_JSON) {
        Ok(value) if value.get("schema").and_then(Value::as_str) == Some(MODULE_MANIFEST_SCHEMA) => {
            value
        }
        Ok(_) => json!({
            "schema": MODULE_MANIFEST_SCHEMA,
            "modules": [],
            "error": "embedded module manifests have an unexpected schema",
        }),
        Err(error) => json!({
            "schema": MODULE_MANIFEST_SCHEMA,
            "modules": [],
            "error": format!("embedded module manifests are invalid JSON: {error}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_module_manifest_is_valid_and_complete() {
        let value = catalog();
        assert_eq!(value["schema"], MODULE_MANIFEST_SCHEMA);
        let modules = value["modules"].as_array().expect("modules array");
        assert_eq!(modules.len(), 23, "one manifest per built-in module type");
        let aiops = modules
            .iter()
            .find(|module| module["moduleType"] == "lusi-aiops")
            .expect("LUSI AIOps manifest");
        assert_eq!(aiops["id"], "nai.lattice.lusi-aiops");
        let ticker = &aiops["toolbar"]["widgets"][0]["ticker"];
        assert_eq!(ticker["source"], "aiops");
        assert_eq!(ticker["refreshMs"], 5000);
        assert!(ticker["staleAfterMs"].as_u64().unwrap_or(0) >= 5000);

        let markets = modules
            .iter()
            .find(|module| module["moduleType"] == "markets-watchlist")
            .expect("markets manifest");
        assert_eq!(
            markets["toolbar"]["widgets"][0]["ticker"]["template"],
            "{symbol} {price} {changePct}%"
        );
    }
}
