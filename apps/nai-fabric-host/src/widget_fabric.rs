//! NAI Widget Fabric — declarative toolbar widget descriptors and live values.
//!
//! The fabric host owns the DATA plane: descriptors (built-in + installed
//! `nai.module.v1` extensions) and typed current values. NAI OS owns the
//! desktop presentation and the user's composition profile. A widget is never
//! an arbitrary component: it is an id, typed channels, presentation modes,
//! sizing, actions and a value with explicit provenance.
//!
//! Endpoints:
//!   GET  /lattice/api/widgets            -> catalog
//!   GET  /lattice/api/widgets/snapshot   -> catalog + current values
//!   POST /lattice/api/widgets/publish    -> extension-owned values
//!
//! Every read is bounded. The telemetry window is a newest-first tail of the
//! canonical `observability.log.v1` ledger; extension values expire. An unknown
//! measurement is `null`/`unavailable`, never a synthesized zero.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

pub(crate) const WIDGET_SCHEMA: &str = "nai.widget.v1";
pub(crate) const CATALOG_SCHEMA: &str = "nai.widgets.catalog.v1";
pub(crate) const SNAPSHOT_SCHEMA: &str = "nai.widgets.snapshot.v1";

const MAX_WIDGETS: usize = 64;
const MAX_CHANNELS: usize = 16;
const MAX_ACTIONS: usize = 8;
const MAX_PRESENTATIONS: usize = 5;
const MAX_MESSAGES: usize = 24;
const MAX_MESSAGE_CHARS: usize = 320;
const MAX_LABEL_CHARS: usize = 80;
const MAX_DETAIL_CHARS: usize = 400;
const MAX_PUBLISH_BYTES: usize = 32 * 1024;
const PUBLISH_DEFAULT_TTL_MS: u64 = 15_000;
const PUBLISH_MAX_TTL_MS: u64 = 60_000;
const TELEMETRY_LIMIT: usize = 600;
const TELEMETRY_WINDOW_MS: u64 = 5 * 60 * 1000;
const ACTIVE_WINDOW_MS: u64 = 60 * 1000;

const PRESENTATIONS: &[&str] = &["metric", "status", "ticker", "sparkline", "counter"];
const CATEGORIES: &[&str] = &[
    "hardware",
    "inference",
    "market",
    "signal",
    "lattice",
    "extension",
];
const ACTION_KINDS: &[&str] = &["open-dashboard", "open-module"];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut out = String::with_capacity(text.len().min(max));
    for (index, ch) in text.chars().enumerate() {
        if index >= max {
            break;
        }
        out.push(ch);
    }
    out
}

fn bounded_text(value: &str, max: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        format!("{}…", truncate_chars(trimmed, max.saturating_sub(1)))
    }
}

fn text_value(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn number_value(value: &Value) -> Option<f64> {
    if let Some(number) = value.as_f64() {
        return number.is_finite().then_some(number);
    }
    if let Some(text) = value.as_str() {
        let parsed = text.trim().parse::<f64>().ok()?;
        return parsed.is_finite().then_some(parsed);
    }
    None
}

fn number_at(value: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(number) = value.get(*key).and_then(number_value) {
            return Some(number);
        }
    }
    None
}

fn parse_embedded_json(value: &Value) -> Option<Value> {
    match value {
        Value::Object(_) => Some(value.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok(),
        _ => None,
    }
}

// ===========================================================================
// Public descriptor/value shapes
// ===========================================================================

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WidgetSizing {
    pub min_width: u32,
    pub preferred_width: u32,
    /// Higher wins when the toolbar has to shed widgets to fit.
    pub priority: u32,
    pub collapsible: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WidgetAction {
    pub id: String,
    pub label: String,
    /// `open-dashboard` or `open-module`; the desktop decides how to execute it.
    pub kind: String,
    pub target: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WidgetDescriptor {
    pub schema: &'static str,
    pub id: String,
    pub provider: String,
    pub title: String,
    pub description: String,
    pub category: String,
    pub presentation: Vec<String>,
    pub channels: Vec<String>,
    pub primary_channel: String,
    pub sizing: WidgetSizing,
    pub actions: Vec<WidgetAction>,
    /// `builtin` or `extension`.
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module_id: Option<String>,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelValue {
    pub value: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WidgetValue {
    /// `measured`, `estimated`, `stale`, `unavailable` or `error`.
    pub state: String,
    pub sampled_at: u64,
    pub source: String,
    pub label: String,
    pub value: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub channels: BTreeMap<String, ChannelValue>,
    pub messages: Vec<String>,
}

fn channel(value: Value, unit: Option<&str>, state: &str) -> ChannelValue {
    ChannelValue {
        value,
        unit: unit.map(str::to_string),
        state: state.to_string(),
        detail: None,
    }
}

fn channel_with_detail(
    value: Value,
    unit: Option<&str>,
    state: &str,
    detail: Option<&str>,
) -> ChannelValue {
    ChannelValue {
        value,
        unit: unit.map(str::to_string),
        state: state.to_string(),
        detail: detail.map(|text| bounded_text(text, MAX_DETAIL_CHARS)),
    }
}

fn insert_channel(
    channels: &mut BTreeMap<String, ChannelValue>,
    id: &str,
    value: Value,
    unit: Option<&str>,
    state: &str,
) {
    channels.insert(id.to_string(), channel(value, unit, state));
}

fn unavailable_value(source: &str, detail: &str) -> WidgetValue {
    WidgetValue {
        state: "unavailable".to_string(),
        sampled_at: now_ms(),
        source: source.to_string(),
        label: "—".to_string(),
        value: Value::Null,
        unit: None,
        detail: Some(bounded_text(detail, MAX_DETAIL_CHARS)),
        channels: BTreeMap::new(),
        messages: Vec::new(),
    }
}

fn format_bytes_gib(bytes: f64) -> String {
    let gib = bytes / 1_073_741_824.0;
    if gib >= 100.0 {
        format!("{gib:.0}G")
    } else if gib >= 10.0 {
        format!("{gib:.1}G")
    } else {
        format!("{gib:.2}G")
    }
}

// ===========================================================================
// Built-in descriptors
// ===========================================================================

/// The dashboard panel a built-in widget navigates to. The dashboard's
/// `?panel=<module>` deeplink activates that module on load (and on the
/// existing-window navigation path), so a CTA is a real navigation instead of
/// always landing on the front page.
fn panel_target_for_widget(id: &str) -> &'static str {
    match id {
        "hardware.cpu"
        | "hardware.memory"
        | "hardware.gpu.dedicated"
        | "hardware.gpu.vram"
        | "hardware.gpu.integrated"
        | "hardware.npu" => "/lattice?panel=host",
        "inference.lusi" | "inference.cyberlukes-beehive" => "/lattice?panel=execution-chain",
        "signal.newswire" => "/lattice?panel=markets-news",
        "lattice.summary" => "/lattice?panel=health",
        "lattice.activity" => "/lattice?panel=log-tail",
        _ => "/lattice",
    }
}

fn builtin(
    id: &str,
    title: &str,
    description: &str,
    category: &str,
    presentation: &[&str],
    channels: &[&str],
    primary: &str,
    min_width: u32,
    preferred_width: u32,
    priority: u32,
) -> WidgetDescriptor {
    WidgetDescriptor {
        schema: WIDGET_SCHEMA,
        id: id.to_string(),
        provider: "nai.lattice".to_string(),
        title: title.to_string(),
        description: description.to_string(),
        category: category.to_string(),
        presentation: presentation.iter().map(|value| value.to_string()).collect(),
        channels: channels.iter().map(|value| value.to_string()).collect(),
        primary_channel: primary.to_string(),
        sizing: WidgetSizing {
            min_width,
            preferred_width,
            priority,
            collapsible: true,
        },
        actions: vec![WidgetAction {
            id: "open".to_string(),
            label: "Open NAI Lattice".to_string(),
            kind: "open-dashboard".to_string(),
            target: panel_target_for_widget(id).to_string(),
        }],
        source: "builtin".to_string(),
        module_id: None,
        available: true,
        unavailable_reason: None,
    }
}

fn builtin_descriptors() -> &'static Vec<WidgetDescriptor> {
    static DESCRIPTORS: OnceLock<Vec<WidgetDescriptor>> = OnceLock::new();
    DESCRIPTORS.get_or_init(|| {
        vec![
            builtin(
                "hardware.cpu",
                "CPU",
                "Mean logical-processor busy percentage from a GetSystemTimes delta.",
                "hardware",
                &["metric", "sparkline"],
                &[
                    "hardware.cpu.utilization",
                    "hardware.cpu.p_core",
                    "hardware.cpu.e_core",
                ],
                "hardware.cpu.utilization",
                46,
                64,
                90,
            ),
            builtin(
                "hardware.memory",
                "RAM",
                "Physical memory in use (total minus available), measured by GlobalMemoryStatusEx.",
                "hardware",
                &["metric", "sparkline"],
                &[
                    "hardware.memory.used_bytes",
                    "hardware.memory.total_bytes",
                    "hardware.memory.percent",
                ],
                "hardware.memory.percent",
                56,
                84,
                85,
            ),
            builtin(
                "hardware.gpu.dedicated",
                "dGPU",
                "Dedicated GPU utilization and device-wide memory.",
                "hardware",
                &["metric", "sparkline"],
                &[
                    "hardware.gpu.dedicated.utilization",
                    "hardware.gpu.dedicated.memory_used_bytes",
                    "hardware.gpu.dedicated.memory_total_bytes",
                    "hardware.gpu.dedicated.memory_percent",
                    "hardware.gpu.dedicated.temperature_c",
                ],
                "hardware.gpu.dedicated.utilization",
                64,
                104,
                80,
            ),
            builtin(
                "hardware.gpu.vram",
                "VRAM",
                "Dedicated GPU memory in use and its capacity.",
                "hardware",
                &["metric", "sparkline"],
                &[
                    "hardware.gpu.dedicated.memory_used_bytes",
                    "hardware.gpu.dedicated.memory_total_bytes",
                    "hardware.gpu.dedicated.memory_percent",
                ],
                "hardware.gpu.dedicated.memory_percent",
                72,
                112,
                78,
            ),
            builtin(
                "hardware.gpu.integrated",
                "iGPU",
                "Integrated GPU utilization and shared-memory pressure.",
                "hardware",
                &["metric", "sparkline"],
                &[
                    "hardware.gpu.integrated.utilization",
                    "hardware.gpu.integrated.memory_used_bytes",
                    "hardware.gpu.integrated.memory_total_bytes",
                    "hardware.gpu.integrated.memory_percent",
                ],
                "hardware.gpu.integrated.utilization",
                56,
                88,
                60,
            ),
            builtin(
                "hardware.npu",
                "NPU",
                "Intel AI Boost utilization and system-wide NPU memory.",
                "hardware",
                &["metric", "status"],
                &[
                    "hardware.npu.utilization",
                    "hardware.npu.memory_used_bytes",
                    "hardware.npu.status",
                ],
                "hardware.npu.utilization",
                52,
                72,
                70,
            ),
            builtin(
                "inference.lusi",
                "LUSI",
                "LUSI managed-worker and inference activity from real fabric telemetry.",
                "inference",
                &["status", "metric", "ticker"],
                &[
                    "inference.lusi.status",
                    "inference.lusi.throughput_tps",
                    "inference.lusi.last_event",
                    "inference.lusi.orchestrator_lanes",
                ],
                "inference.lusi.throughput_tps",
                64,
                96,
                65,
            ),
            builtin(
                "inference.cyberlukes-beehive",
                "CyberLuke's BEEHIVE",
                "CyberLuke's BEEHIVE native operations and engine evidence.",
                "inference",
                &["status", "metric"],
                &[
                    "inference.cyberlukes-beehive.status",
                    "inference.cyberlukes-beehive.throughput_tps",
                    "inference.cyberlukes-beehive.native_ops",
                ],
                "inference.cyberlukes-beehive.throughput_tps",
                64,
                100,
                55,
            ),
            builtin(
                "signal.newswire",
                "SIGNAL",
                "NAI SIGNAL service health and the newest cached newswire headlines.",
                "signal",
                &["ticker", "status"],
                &[
                    "signal.health",
                    "signal.latency_ms",
                    "signal.newswire.headlines",
                    "signal.newswire.fetched_at",
                ],
                "signal.newswire.headlines",
                120,
                260,
                50,
            ),
            builtin(
                "lattice.summary",
                "Lattice",
                "Canonical fabric attention: the worst measured condition, storage pressure and the raw warn/error record count.",
                "lattice",
                &["metric", "status"],
                &[
                    "lattice.attention.level",
                    "lattice.attention.count",
                    "lattice.attention.critical",
                    "lattice.attention.warning",
                    "lattice.attention.notice",
                    "lattice.attention.panel",
                    "lattice.storage.pressure",
                    "lattice.health",
                    "lattice.errors",
                    "lattice.active_sse",
                ],
                "lattice.attention.count",
                48,
                64,
                85,
            ),
            builtin(
                "lattice.activity",
                "Activity",
                "Newest warning and error records from the shared observability ledger.",
                "lattice",
                &["ticker"],
                &["lattice.activity.messages"],
                "lattice.activity.messages",
                140,
                280,
                40,
            ),
        ]
    })
}

// ===========================================================================
// Extension widget declarations
// ===========================================================================

fn valid_widget_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 120 {
        return false;
    }
    if !value
        .chars()
        .next()
        .is_some_and(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
    {
        return false;
    }
    value
        .chars()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '-')
}

fn valid_channel_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 120 {
        return false;
    }
    value.chars().all(|ch| {
        ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
    })
}

fn string_array(
    value: &Value,
    field: &str,
    max: usize,
    validator: impl Fn(&str) -> bool,
) -> Result<Vec<String>, String> {
    let array = value
        .as_array()
        .ok_or_else(|| format!("{field} must be an array"))?;
    if array.is_empty() || array.len() > max {
        return Err(format!("{field} must have 1..={max} entries"));
    }
    let mut out = Vec::with_capacity(array.len());
    let mut seen = HashSet::new();
    for entry in array {
        let text = entry
            .as_str()
            .ok_or_else(|| format!("{field} entries must be strings"))?;
        if !validator(text) {
            return Err(format!("{field} entry is invalid: {text}"));
        }
        if !seen.insert(text.to_string()) {
            return Err(format!("{field} entry is duplicated: {text}"));
        }
        out.push(text.to_string());
    }
    Ok(out)
}

/// Strictly validates the optional `widgets` array of a `nai.module.v1`
/// manifest. The widget id is namespaced under the module id so two packages
/// can never claim the same toolbar identity.
pub(crate) fn parse_declared_widgets(
    raw: &Value,
    module_id: &str,
    capabilities: &[String],
) -> Result<Vec<WidgetDescriptor>, String> {
    let array = raw.as_array().ok_or("manifest widgets must be an array")?;
    if array.len() > MAX_WIDGETS {
        return Err(format!("manifest widgets exceeds {MAX_WIDGETS} entries"));
    }
    if !array.is_empty() && !capabilities.iter().any(|value| value == "widgets.publish") {
        return Err("manifest widgets require the widgets.publish capability".to_string());
    }
    let mut out = Vec::with_capacity(array.len());
    let mut seen = HashSet::new();
    for entry in array {
        let object = entry
            .as_object()
            .ok_or("each manifest widget must be an object")?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .ok_or("widget.id is required")?;
        if !valid_widget_id(id) {
            return Err(format!("widget.id is invalid: {id}"));
        }
        if !id.starts_with(&format!("{module_id}.")) {
            return Err(format!(
                "widget.id {id} must be namespaced under {module_id}."
            ));
        }
        if !seen.insert(id.to_string()) {
            return Err(format!("widget.id is duplicated: {id}"));
        }
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("widget.title is required")?;
        if title.chars().count() > 60 {
            return Err(format!("widget.title is too long: {id}"));
        }
        let description = object
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if description.chars().count() > 240 {
            return Err(format!("widget.description is too long: {id}"));
        }
        let category = object
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or("extension");
        if !CATEGORIES.contains(&category) {
            return Err(format!("widget.category is invalid: {id}"));
        }
        let presentation = string_array(
            object
                .get("presentation")
                .ok_or("widget.presentation is required")?,
            "widget.presentation",
            MAX_PRESENTATIONS,
            |value| PRESENTATIONS.contains(&value),
        )?;
        let channels = string_array(
            object
                .get("channels")
                .ok_or("widget.channels is required")?,
            "widget.channels",
            MAX_CHANNELS,
            valid_channel_id,
        )?;
        let primary_channel = object
            .get("primaryChannel")
            .and_then(Value::as_str)
            .unwrap_or(&channels[0])
            .to_string();
        if !channels.contains(&primary_channel) {
            return Err(format!(
                "widget.primaryChannel must be one of the declared channels: {id}"
            ));
        }
        let sizing = object.get("sizing").and_then(Value::as_object);
        let min_width = sizing
            .and_then(|value| value.get("minWidth"))
            .and_then(Value::as_u64)
            .unwrap_or(48)
            .clamp(24, 320) as u32;
        let preferred_width = sizing
            .and_then(|value| value.get("preferredWidth"))
            .and_then(Value::as_u64)
            .unwrap_or((min_width as u64).max(96))
            .clamp(min_width as u64, 480) as u32;
        let priority = sizing
            .and_then(|value| value.get("priority"))
            .and_then(Value::as_u64)
            .unwrap_or(50)
            .min(100) as u32;
        let collapsible = sizing
            .and_then(|value| value.get("collapsible"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let mut actions = Vec::new();
        if let Some(raw_actions) = object.get("actions") {
            let list = raw_actions
                .as_array()
                .ok_or("widget.actions must be an array")?;
            if list.len() > MAX_ACTIONS {
                return Err(format!(
                    "widget.actions exceeds {MAX_ACTIONS} entries: {id}"
                ));
            }
            for action in list {
                let action = action
                    .as_object()
                    .ok_or("each widget action must be an object")?;
                let action_id = action
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or("widget action id is required")?;
                if !valid_widget_id(action_id) {
                    return Err(format!("widget action id is invalid: {id}"));
                }
                let label = action
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or("widget action label is required")?;
                if label.chars().count() > 60 {
                    return Err(format!("widget action label is too long: {id}"));
                }
                let kind = action
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("open-dashboard");
                if !ACTION_KINDS.contains(&kind) {
                    return Err(format!("widget action kind is invalid: {id}"));
                }
                let target = action
                    .get("target")
                    .and_then(Value::as_str)
                    .unwrap_or("/lattice");
                if target.chars().count() > 200 || target.contains(['\n', '\r']) {
                    return Err(format!("widget action target is invalid: {id}"));
                }
                actions.push(WidgetAction {
                    id: action_id.to_string(),
                    label: label.to_string(),
                    kind: kind.to_string(),
                    target: target.to_string(),
                });
            }
        }
        if actions.is_empty() {
            actions.push(WidgetAction {
                id: "open".to_string(),
                label: "Open NAI Lattice".to_string(),
                kind: "open-dashboard".to_string(),
                target: "/lattice".to_string(),
            });
        }
        out.push(WidgetDescriptor {
            schema: WIDGET_SCHEMA,
            id: id.to_string(),
            provider: object
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or(module_id)
                .to_string(),
            title: title.to_string(),
            description: description.to_string(),
            category: category.to_string(),
            presentation,
            channels,
            primary_channel,
            sizing: WidgetSizing {
                min_width,
                preferred_width,
                priority,
                collapsible,
            },
            actions,
            source: "extension".to_string(),
            module_id: Some(module_id.to_string()),
            available: true,
            unavailable_reason: None,
        });
    }
    Ok(out)
}

fn extension_descriptors() -> Vec<WidgetDescriptor> {
    let catalog = crate::lattice_extensions::catalog();
    let Some(modules) = catalog.get("modules").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for module in modules {
        if module.get("loadable").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let Some(manifest) = module.get("manifest") else {
            continue;
        };
        let Some(module_id) = manifest.get("id").and_then(Value::as_str) else {
            continue;
        };
        let capabilities = manifest
            .get("capabilities")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let Some(raw_widgets) = manifest.get("widgets") else {
            continue;
        };
        match parse_declared_widgets(raw_widgets, module_id, &capabilities) {
            Ok(widgets) => out.extend(widgets),
            Err(error) => {
                tracing::warn!(module = module_id, %error, "ignoring invalid widget declarations");
            }
        }
        if out.len() >= MAX_WIDGETS {
            out.truncate(MAX_WIDGETS);
            break;
        }
    }
    out.sort_by(|left, right| left.id.cmp(&right.id));
    out
}

/// Built-in module toolbar descriptors come from the same manifest the
/// dashboard owns. NAI OS never has to know a module's channels or CTA.
fn module_descriptors() -> Vec<WidgetDescriptor> {
    crate::module_manifest::module_widgets()
        .iter()
        .map(|widget| WidgetDescriptor {
            schema: WIDGET_SCHEMA,
            id: widget.id.clone(),
            provider: "nai.lattice.module".to_string(),
            title: widget.title.clone(),
            description: widget.description.clone(),
            category: widget.category.clone(),
            presentation: widget.presentation.clone(),
            channels: widget.channels.clone(),
            primary_channel: widget.primary_channel.clone(),
            sizing: WidgetSizing {
                min_width: widget.min_width,
                preferred_width: widget.preferred_width,
                priority: widget.priority,
                collapsible: widget.collapsible,
            },
            actions: widget
                .actions
                .iter()
                .map(|action| WidgetAction {
                    id: action.id.clone(),
                    label: action.label.clone(),
                    kind: action.kind.clone(),
                    target: action.target.clone(),
                })
                .collect(),
            source: "module".to_string(),
            module_id: Some(widget.module_id.clone()),
            available: crate::module_manifest::module_widget_available(widget),
            unavailable_reason: crate::module_manifest::module_widget_unavailable_reason(widget),
        })
        .collect()
}

fn all_descriptors() -> Vec<WidgetDescriptor> {
    let mut out = builtin_descriptors().clone();
    out.extend(module_descriptors());
    out.extend(extension_descriptors());
    out
}

// ===========================================================================
// Values
// ===========================================================================

fn recent_logs() -> Vec<Value> {
    match crate::gastown_orto::RUNTIME.get() {
        Some(runtime) => crate::lattice_dashboard::latest_logs_on(runtime, TELEMETRY_LIMIT),
        None => Vec::new(),
    }
}

fn record_ms(record: &Value) -> u64 {
    record
        .get("timestamp_utc_ms")
        .and_then(Value::as_u64)
        .or_else(|| record.get("ts_ms").and_then(Value::as_u64))
        .unwrap_or(0)
}

fn lusi_payload(record: &Value) -> Option<Value> {
    for key in ["payload", "extras"] {
        if let Some(candidate) = record.get(key) {
            if let Some(parsed) = parse_embedded_json(candidate) {
                if parsed.get("source").is_some() || parsed.get("event").is_some() {
                    return Some(parsed);
                }
            }
        }
    }
    if record.get("source").is_some() || record.get("event").is_some() {
        return Some(record.clone());
    }
    None
}

struct InferenceAggregate {
    events: usize,
    last_event_ms: u64,
    last_type: String,
    completed: usize,
    failed: usize,
    output_tokens: f64,
    latency_ms: f64,
    throughput_latency_ms: f64,
    providers: BTreeMap<String, usize>,
    models: BTreeMap<String, usize>,
    engine_version: Option<String>,
    native_ops: usize,
    messages: Vec<String>,
}

impl InferenceAggregate {
    fn new() -> Self {
        Self {
            events: 0,
            last_event_ms: 0,
            last_type: String::new(),
            completed: 0,
            failed: 0,
            output_tokens: 0.0,
            latency_ms: 0.0,
            throughput_latency_ms: 0.0,
            providers: BTreeMap::new(),
            models: BTreeMap::new(),
            engine_version: None,
            native_ops: 0,
            messages: Vec::new(),
        }
    }

    fn throughput(&self) -> Option<f64> {
        let denom_ms = if self.throughput_latency_ms > 0.0 {
            self.throughput_latency_ms
        } else {
            self.latency_ms
        };
        if denom_ms > 0.0 && self.output_tokens > 0.0 {
            let value = self.output_tokens / (denom_ms / 1000.0);
            value.is_finite().then_some(value)
        } else {
            None
        }
    }

    fn push_message(&mut self, message: String) {
        if self.messages.len() >= MAX_MESSAGES {
            return;
        }
        let message = bounded_text(&message, 180);
        if !message.is_empty() && !self.messages.iter().any(|item| item == &message) {
            self.messages.push(message);
        }
    }
}

fn is_hive(event: &Value, extras: &Value) -> bool {
    let provider = text_value(event, &["providerId", "provider_id"])
        .unwrap_or_default()
        .to_ascii_lowercase();
    if provider.contains("beehive") {
        return true;
    }
    extras.get("nativeOperation").is_some()
        || extras.get("native_operation").is_some()
        || extras.get("engine").is_some()
        || extras.get("cache").is_some()
        || extras.get("temporal").is_some()
}

fn aggregate_inference(logs: &[Value], now: u64, hive_only: bool) -> InferenceAggregate {
    let cutoff = now.saturating_sub(TELEMETRY_WINDOW_MS);
    let mut aggregate = InferenceAggregate::new();
    for record in logs {
        let ts = record_ms(record);
        if ts == 0 || ts < cutoff {
            continue;
        }
        let Some(payload) = lusi_payload(record) else {
            continue;
        };
        if payload.get("source").and_then(Value::as_str) != Some("lusi") {
            continue;
        }
        let Some(event) = payload.get("event").and_then(Value::as_object) else {
            continue;
        };
        let event = Value::Object(event.clone());
        let event_type = text_value(&event, &["eventType", "event_type"])
            .or_else(|| text_value(&payload, &["message"]))
            .unwrap_or_default();
        if !["inference.", "worker.", "speech.", "model.", "queue.", "lease."]
            .iter()
            .any(|prefix| event_type.starts_with(prefix))
        {
            continue;
        }
        let extras = event.get("extras").cloned().unwrap_or_else(|| json!({}));
        if hive_only && !is_hive(&event, &extras) {
            continue;
        }
        aggregate.events += 1;
        if ts > aggregate.last_event_ms {
            aggregate.last_event_ms = ts;
            aggregate.last_type = event_type.clone();
        }
        if event_type.ends_with("completed") {
            aggregate.completed += 1;
        }
        if event_type.ends_with("failed") {
            aggregate.failed += 1;
        }
        let event_tokens = number_at(
            &event,
            &[
                "usageOutputTokens",
                "usage_output_tokens",
                "outputTokens",
                "output_tokens",
            ],
        )
        .filter(|tokens| *tokens > 0.0);
        let decode_ms = number_at(&event, &["decodeMs", "decode_ms"])
            .or_else(|| number_at(&extras, &["decodeMs", "decode_ms"]))
            .filter(|ms| *ms > 0.0);
        let ttft_ms = number_at(&event, &["ttftMs", "ttft_ms"])
            .or_else(|| number_at(&extras, &["ttftMs", "ttft_ms"]))
            .filter(|ms| *ms >= 0.0);
        let latency = number_at(
            &event,
            &["latencyMs", "latency_ms", "durationMs", "duration_ms"],
        );
        if let Some(lat) = latency.filter(|l| *l > 0.0) {
            aggregate.latency_ms += lat;
        }
        // Only include multi-token generations (>1 token) when computing decode t/s so
        // 1-token warmup/probe ticks (~1 t/s) and prefill latency don't drag down throughput.
        if let Some(tokens) = event_tokens {
            let effective_ms = decode_ms.or_else(|| {
                latency.and_then(|lat| {
                    if let Some(ttft) = ttft_ms {
                        (lat > ttft).then_some((lat - ttft).max(1.0))
                    } else if lat > 0.0 {
                        Some(lat)
                    } else {
                        None
                    }
                })
            });
            if tokens > 1.0 {
                if let Some(ms) = effective_ms.filter(|ms| *ms > 0.0) {
                    aggregate.output_tokens += tokens;
                    aggregate.throughput_latency_ms += ms;
                }
            }
        }
        if let Some(provider) = text_value(&event, &["providerId", "provider_id"]) {
            *aggregate.providers.entry(provider).or_insert(0) += 1;
        }
        if let Some(model) = text_value(&event, &["modelId", "model_id"]) {
            *aggregate.models.entry(model).or_insert(0) += 1;
        }
        if aggregate.engine_version.is_none() {
            aggregate.engine_version = text_value(&extras, &["engineVersion", "engine_version"])
                .or_else(|| {
                    extras
                        .get("engine")
                        .and_then(|engine| text_value(engine, &["version"]))
                });
        }
        if is_hive(&event, &extras) {
            aggregate.native_ops += 1;
        }
        if event_type.starts_with("lease.") {
            let model = text_value(&event, &["modelId", "model_id"])
                .or_else(|| text_value(&extras, &["device", "deviceId", "device_id"]))
                .unwrap_or_else(|| "lease".into());
            let device = text_value(&extras, &["device", "deviceId", "device_id"]);
            let message = match device {
                Some(dev) if dev != model => format!("{model} · {event_type} ({dev})"),
                _ => format!("{model} · {event_type}"),
            };
            aggregate.push_message(message);
        }
        if event_type.ends_with("completed") || event_type.ends_with("failed") {
            let model =
                text_value(&event, &["modelId", "model_id"]).unwrap_or_else(|| "model".into());
            let provider = text_value(&event, &["providerId", "provider_id"]).unwrap_or_default();
            let latency = number_at(
                &event,
                &["latencyMs", "latency_ms", "durationMs", "duration_ms"],
            );
            let message = if event_type.ends_with("failed") {
                format!("{model} failed · {event_type}")
            } else if let Some(latency) = latency {
                format!("{model} completed · {latency:.0} ms")
            } else {
                format!("{model} completed · {provider}")
            };
            aggregate.push_message(message);
        }
    }
    aggregate
}

fn inference_value(
    aggregate: &InferenceAggregate,
    now: u64,
    title: &str,
    source: &str,
    channel_prefix: &str,
) -> WidgetValue {
    if aggregate.events == 0 {
        return unavailable_value(
            source,
            &format!("no {title} telemetry in the last 5 minutes"),
        );
    }
    let age = now.saturating_sub(aggregate.last_event_ms);
    let status = if age <= ACTIVE_WINDOW_MS {
        "active"
    } else {
        "recent"
    };
    let throughput = aggregate.throughput();
    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        &format!("{channel_prefix}.status"),
        json!(status),
        None,
        "measured",
    );
    if let Some(throughput) = throughput {
        insert_channel(
            &mut channels,
            &format!("{channel_prefix}.throughput_tps"),
            json!(throughput),
            Some("t/s"),
            "measured",
        );
    }
    insert_channel(
        &mut channels,
        &format!("{channel_prefix}.last_event"),
        json!(aggregate.last_type),
        None,
        "measured",
    );
    let providers = aggregate
        .providers
        .keys()
        .take(3)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let detail = format!(
        "{} events · {} completed · {} failed{}",
        aggregate.events,
        aggregate.completed,
        aggregate.failed,
        if providers.is_empty() {
            String::new()
        } else {
            format!(" · {providers}")
        }
    );
    WidgetValue {
        state: "measured".to_string(),
        sampled_at: aggregate.last_event_ms,
        source: source.to_string(),
        label: throughput
            .map(|value| {
                if value < 10.0 {
                    format!("{value:.1} t/s")
                } else {
                    format!("{value:.0} t/s")
                }
            })
            .unwrap_or_else(|| status.to_string()),
        value: throughput
            .map(|value| json!(value))
            .unwrap_or_else(|| json!(status)),
        unit: throughput.map(|_| "t/s".to_string()),
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: aggregate.messages.clone(),
    }
}

fn orchestrator_lane_summary(lusi_metrics: &Value) -> Option<(Vec<String>, String)> {
    let orch = lusi_metrics.get("orchestrator")?;
    if !orch.is_object() {
        return None;
    }
    let mut items = Vec::new();
    if let Some(lanes) = orch.get("priorityLanes").and_then(Value::as_array) {
        for lane in lanes {
            let workload = lane
                .get("label")
                .or_else(|| lane.get("workload"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let device = lane
                .get("activeDevice")
                .and_then(Value::as_str)
                .unwrap_or("");
            let provider = lane
                .get("activeProvider")
                .or_else(|| lane.get("activeBackend"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let model = lane
                .get("activeModel")
                .and_then(Value::as_str)
                .unwrap_or("");
            if workload.is_empty() && model.is_empty() {
                continue;
            }
            let target = match (device.is_empty(), provider.is_empty()) {
                (false, false) => format!("{device}/{provider}"),
                (false, true) => device.to_string(),
                (true, false) => provider.to_string(),
                (true, true) => "standby".to_string(),
            };
            let entry = if !workload.is_empty() && !model.is_empty() {
                format!("{workload}: {model}@{target}")
            } else if !workload.is_empty() {
                format!("{workload}@{target}")
            } else {
                format!("{model}@{target}")
            };
            items.push(entry);
            if items.len() >= 4 {
                break;
            }
        }
    }
    if items.is_empty() {
        if let Some(models) = orch.get("loadedModels").and_then(Value::as_array) {
            for model in models {
                let name = model
                    .get("name")
                    .or_else(|| model.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let device = model
                    .get("deviceClass")
                    .or_else(|| model.get("deviceId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let residency = model
                    .get("residency")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if name.is_empty() || residency == "ABSENT" {
                    continue;
                }
                items.push(if device.is_empty() {
                    name.to_string()
                } else {
                    format!("{name}@{device}")
                });
                if items.len() >= 4 {
                    break;
                }
            }
        }
    }
    if items.is_empty() {
        None
    } else {
        let joined = items.join(" · ");
        Some((items, joined))
    }
}

fn lusi_inference_value(
    aggregate: &InferenceAggregate,
    lusi_metrics: &Value,
    now: u64,
) -> WidgetValue {
    let orch_summary = orchestrator_lane_summary(lusi_metrics);
    if aggregate.events > 0 {
        let mut widget = inference_value(aggregate, now, "LUSI", "lusi.telemetry", "inference.lusi");
        if let Some((items, summary)) = orch_summary {
            insert_channel(
                &mut widget.channels,
                "inference.lusi.orchestrator_lanes",
                json!(items),
                None,
                "measured",
            );
            let next_detail = match widget.detail {
                Some(ref existing) if !existing.is_empty() => format!("{existing} · {summary}"),
                _ => summary.clone(),
            };
            widget.detail = Some(bounded_text(&next_detail, MAX_DETAIL_CHARS));
            if widget.messages.len() < MAX_MESSAGES {
                widget.messages.push(bounded_text(&summary, MAX_MESSAGE_CHARS));
            }
        }
        return widget;
    }
    let state = lusi_metrics
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(state.as_str(), "live" | "ready" | "running" | "online") {
        return unavailable_value("lusi.telemetry", "no LUSI telemetry in the last 5 minutes");
    }
    let version = lusi_metrics
        .get("version")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty());
    let port = lusi_metrics
        .get("port")
        .and_then(Value::as_u64)
        .unwrap_or(27130);
    let mut ready_lanes = 0usize;
    let mut total_lanes = 0usize;
    if let Some(caps) = lusi_metrics.get("capabilities").and_then(Value::as_object) {
        for (_name, cap) in caps {
            if let Some(avail) = cap.get("available").and_then(Value::as_bool) {
                total_lanes += 1;
                if avail {
                    ready_lanes += 1;
                }
            }
        }
    }
    let npu_model = lusi_metrics
        .get("npuModels")
        .and_then(Value::as_array)
        .and_then(|rows| rows.first())
        .and_then(|row| row.get("model"))
        .and_then(Value::as_str);

    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "inference.lusi.status",
        json!("online"),
        None,
        "measured",
    );
    if let Some((ref items, _)) = orch_summary {
        insert_channel(
            &mut channels,
            "inference.lusi.orchestrator_lanes",
            json!(items),
            None,
            "measured",
        );
    }
    let label = if total_lanes > 0 {
        format!("{ready_lanes}/{total_lanes} ready")
    } else if let Some(ver) = version {
        format!("v{ver}")
    } else {
        "online".to_string()
    };
    let mut detail_parts = vec![match version {
        Some(ver) => format!("LUSI v{ver} online on 127.0.0.1:{port}"),
        None => format!("LUSI online on 127.0.0.1:{port}"),
    }];
    if total_lanes > 0 {
        detail_parts.push(format!("{ready_lanes}/{total_lanes} lanes ready"));
    }
    if let Some((_, ref summary)) = orch_summary {
        detail_parts.push(summary.clone());
    } else if let Some(model) = npu_model {
        detail_parts.push(model.to_string());
    }
    let detail = detail_parts.join(" · ");
    WidgetValue {
        state: "measured".to_string(),
        sampled_at: lusi_metrics
            .get("sampledAt")
            .and_then(Value::as_u64)
            .unwrap_or(now),
        source: "host.lusi".to_string(),
        label,
        value: if total_lanes > 0 {
            json!(ready_lanes)
        } else {
            json!("online")
        },
        unit: None,
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: vec![bounded_text(&detail, MAX_MESSAGE_CHARS)],
    }
}

fn beehive_inference_value(
    aggregate: &InferenceAggregate,
    lusi_metrics: &Value,
    now: u64,
) -> WidgetValue {
    if aggregate.events > 0 {
        return inference_value(
            aggregate,
            now,
            "CyberLuke's BEEHIVE",
            "lusi.telemetry",
            "inference.cyberlukes-beehive",
        );
    }
    let beehive = lusi_metrics
        .get("capabilities")
        .and_then(|caps| caps.get("beehive"));
    let available = beehive
        .and_then(|item| item.get("available"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !available {
        return unavailable_value(
            "lusi.telemetry",
            "no CyberLuke's BEEHIVE telemetry in the last 5 minutes",
        );
    }
    let model = beehive
        .and_then(|item| item.get("model"))
        .and_then(Value::as_str)
        .unwrap_or("beehive-oss");
    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "inference.cyberlukes-beehive.status",
        json!("online"),
        None,
        "measured",
    );
    let detail = format!("Beehive OSS online · {model}");
    WidgetValue {
        state: "measured".to_string(),
        sampled_at: lusi_metrics
            .get("sampledAt")
            .and_then(Value::as_u64)
            .unwrap_or(now),
        source: "host.lusi".to_string(),
        label: "online".to_string(),
        value: json!("online"),
        unit: None,
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: vec![bounded_text(&detail, MAX_MESSAGE_CHARS)],
    }
}

fn cpu_value(metrics: &Value, now: u64) -> WidgetValue {
    let cpu = &metrics["cpu"];
    let utilization = number_at(cpu, &["utilizationPct"]);
    let sampled_at = cpu.get("sampledAt").and_then(Value::as_u64).unwrap_or(now);
    let mut channels = BTreeMap::new();
    if let Some(value) = utilization {
        insert_channel(
            &mut channels,
            "hardware.cpu.utilization",
            json!(value),
            Some("%"),
            "measured",
        );
    }
    let hybrid = cpu
        .pointer("/topology/hybrid")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if hybrid {
        if let Some(classes) = cpu.pointer("/topology/classes").and_then(Value::as_array) {
            for class in classes {
                let class_id = class.get("id").and_then(Value::as_str).unwrap_or("");
                let channel = match class_id {
                    "p" => Some("hardware.cpu.p_core"),
                    "e" => Some("hardware.cpu.e_core"),
                    _ => match class.get("efficiencyClass").and_then(Value::as_i64) {
                        Some(0) => Some("hardware.cpu.p_core"),
                        Some(1) => Some("hardware.cpu.e_core"),
                        _ => None,
                    },
                };
                let Some(channel) = channel else {
                    continue;
                };
                let Some(value) = number_at(class, &["utilizationPct"]) else {
                    continue;
                };
                insert_channel(&mut channels, channel, json!(value), Some("%"), "measured");
            }
        }
    }
    let state = if utilization.is_some() {
        "measured"
    } else {
        "unavailable"
    };
    let detail = cpu
        .pointer("/topology/physicalCores")
        .and_then(Value::as_u64)
        .map(|cores| {
            let logical = cpu
                .pointer("/topology/logicalProcessors")
                .and_then(Value::as_u64)
                .unwrap_or(cores);
            format!("{cores} cores · {logical} threads")
        });
    WidgetValue {
        state: state.to_string(),
        sampled_at,
        source: "GetSystemTimes/PDH".to_string(),
        label: utilization
            .map(|value| format!("{value:.0}%"))
            .unwrap_or_else(|| "—".to_string()),
        value: utilization.map(|value| json!(value)).unwrap_or(Value::Null),
        unit: Some("%".to_string()),
        detail,
        channels,
        messages: Vec::new(),
    }
}

fn memory_value(metrics: &Value, now: u64) -> WidgetValue {
    let memory = &metrics["memory"];
    let total = number_at(memory, &["totalBytes"]);
    let available = number_at(memory, &["availableBytes"]);
    let Some(total) = total else {
        return unavailable_value("GlobalMemoryStatusEx", "memory status is unavailable");
    };
    let Some(available) = available else {
        return unavailable_value("GlobalMemoryStatusEx", "available memory is unavailable");
    };
    let used = (total - available).max(0.0);
    let percent = if total > 0.0 {
        used / total * 100.0
    } else {
        0.0
    };
    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "hardware.memory.used_bytes",
        json!(used),
        Some("bytes"),
        "measured",
    );
    insert_channel(
        &mut channels,
        "hardware.memory.total_bytes",
        json!(total),
        Some("bytes"),
        "measured",
    );
    insert_channel(
        &mut channels,
        "hardware.memory.percent",
        json!(percent),
        Some("%"),
        "measured",
    );
    WidgetValue {
        state: "measured".to_string(),
        sampled_at: now,
        source: "GlobalMemoryStatusEx".to_string(),
        label: format!("{}/{}", format_bytes_gib(used), format_bytes_gib(total)),
        value: json!(percent),
        unit: Some("%".to_string()),
        detail: Some(bounded_text(
            &format!(
                "{} used of {} · {:.0}%",
                format_bytes_gib(used),
                format_bytes_gib(total),
                percent
            ),
            MAX_DETAIL_CHARS,
        )),
        channels,
        messages: Vec::new(),
    }
}

fn gpu_adapter(metrics: &Value, dedicated: bool) -> Option<&Value> {
    let gpus = metrics.get("gpus").and_then(Value::as_array)?;
    gpus.iter().find(|gpu| {
        let vendor = text_value(gpu, &["vendor"]).unwrap_or_default();
        let kind = text_value(gpu, &["memoryKind"]).unwrap_or_default();
        let dedicated_total = number_at(gpu, &["dedicatedMemoryTotalBytes"]).unwrap_or(0.0);
        if dedicated {
            vendor.eq_ignore_ascii_case("nvidia")
                || kind.eq_ignore_ascii_case("dedicated")
                || dedicated_total > 0.0
        } else {
            vendor.eq_ignore_ascii_case("intel")
                || vendor.eq_ignore_ascii_case("amd")
                || kind.eq_ignore_ascii_case("shared")
                || dedicated_total == 0.0
        }
    })
}

/// A dedicated adapter reports its local segment; an integrated adapter reports
/// the shared system-memory budget. Never mix the two segments.
fn gpu_memory(adapter: &Value, dedicated: bool) -> (Option<f64>, Option<f64>) {
    if dedicated {
        (
            number_at(adapter, &["memoryUsedBytes", "dedicatedMemoryUsedBytes"]),
            number_at(
                adapter,
                &[
                    "memoryCapacityBytes",
                    "memoryTotalBytes",
                    "dedicatedMemoryTotalBytes",
                ],
            ),
        )
    } else {
        (
            number_at(adapter, &["sharedMemoryUsedBytes", "memoryUsedBytes"]),
            number_at(
                adapter,
                &[
                    "sharedMemoryTotalBytes",
                    "memoryCapacityBytes",
                    "memoryTotalBytes",
                ],
            ),
        )
    }
}

fn gpu_value(metrics: &Value, now: u64, dedicated: bool) -> WidgetValue {
    if metrics.get("gpus").and_then(Value::as_array).is_none() {
        return unavailable_value("DXGI/nvidia-smi", "no GPU adapters were sampled");
    }
    let Some(adapter) = gpu_adapter(metrics, dedicated) else {
        return unavailable_value(
            "DXGI/nvidia-smi",
            if dedicated {
                "no dedicated GPU adapter was reported"
            } else {
                "no integrated GPU adapter was reported"
            },
        );
    };
    let name = text_value(adapter, &["name"]).unwrap_or_else(|| "GPU".to_string());
    let utilization = number_at(adapter, &["utilizationPct"]);
    let (used, total) = gpu_memory(adapter, dedicated);
    let memory_percent = match (used, total) {
        (Some(used), Some(total)) if total > 0.0 => Some(used / total * 100.0),
        _ => None,
    };
    let temperature = number_at(adapter, &["temperatureC"]);
    let prefix = if dedicated {
        "hardware.gpu.dedicated"
    } else {
        "hardware.gpu.integrated"
    };
    let mut channels = BTreeMap::new();
    if let Some(value) = utilization {
        insert_channel(
            &mut channels,
            &format!("{prefix}.utilization"),
            json!(value),
            Some("%"),
            "measured",
        );
    }
    if let Some(value) = used {
        insert_channel(
            &mut channels,
            &format!("{prefix}.memory_used_bytes"),
            json!(value),
            Some("bytes"),
            "measured",
        );
    }
    if let Some(value) = total {
        insert_channel(
            &mut channels,
            &format!("{prefix}.memory_total_bytes"),
            json!(value),
            Some("bytes"),
            "measured",
        );
    }
    if let Some(value) = memory_percent {
        insert_channel(
            &mut channels,
            &format!("{prefix}.memory_percent"),
            json!(value),
            Some("%"),
            "measured",
        );
    }
    if let Some(value) = temperature {
        insert_channel(
            &mut channels,
            &format!("{prefix}.temperature_c"),
            json!(value),
            Some("°C"),
            "measured",
        );
    }
    let state = if utilization.is_some() {
        "measured"
    } else if memory_percent.is_some() {
        // The shared WDDM budget is not a hard capacity; label the ratio as an
        // estimate instead of a measured utilization.
        "estimated"
    } else if used.is_some() {
        "measured"
    } else {
        "unavailable"
    };
    let label = utilization
        .map(|value| format!("{value:.0}%"))
        .or_else(|| used.map(format_bytes_gib))
        .unwrap_or_else(|| "—".to_string());
    let detail = match (used, total) {
        (Some(used), Some(total)) => format!(
            "{name} · {} / {} · {}",
            format_bytes_gib(used),
            format_bytes_gib(total),
            memory_percent
                .map(|value| format!("{value:.0}%"))
                .unwrap_or_else(|| "—".to_string())
        ),
        _ => name.clone(),
    };
    WidgetValue {
        state: state.to_string(),
        sampled_at: now,
        source: text_value(adapter, &["source"]).unwrap_or_else(|| "DXGI".to_string()),
        label,
        value: utilization.map(|value| json!(value)).unwrap_or(Value::Null),
        unit: Some("%".to_string()),
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: Vec::new(),
    }
}

/// Dedicated VRAM is its own instrument: the dGPU chip above shows utilization,
/// and a 24 GiB card at 10% utilization can still be out of memory. The value
/// reuses the dedicated adapter's memory channels so both widgets agree.
fn vram_value(metrics: &Value, now: u64) -> WidgetValue {
    if metrics.get("gpus").and_then(Value::as_array).is_none() {
        return unavailable_value("DXGI/nvidia-smi", "no GPU adapters were sampled");
    }
    let Some(adapter) = gpu_adapter(metrics, true) else {
        return unavailable_value("DXGI/nvidia-smi", "no dedicated GPU adapter was reported");
    };
    let name = text_value(adapter, &["name"]).unwrap_or_else(|| "GPU".to_string());
    let (used, total) = gpu_memory(adapter, true);
    let memory_percent = match (used, total) {
        (Some(used), Some(total)) if total > 0.0 => Some(used / total * 100.0),
        _ => None,
    };
    let mut channels = BTreeMap::new();
    if let Some(value) = used {
        insert_channel(
            &mut channels,
            "hardware.gpu.dedicated.memory_used_bytes",
            json!(value),
            Some("bytes"),
            "measured",
        );
    }
    if let Some(value) = total {
        insert_channel(
            &mut channels,
            "hardware.gpu.dedicated.memory_total_bytes",
            json!(value),
            Some("bytes"),
            "measured",
        );
    }
    if let Some(value) = memory_percent {
        insert_channel(
            &mut channels,
            "hardware.gpu.dedicated.memory_percent",
            json!(value),
            Some("%"),
            "measured",
        );
    }
    let label = match (used, total) {
        (Some(used), Some(total)) if total > 0.0 => {
            format!("{}/{}", format_bytes_gib(used), format_bytes_gib(total))
        }
        (Some(used), _) => format_bytes_gib(used),
        _ => "—".to_string(),
    };
    let detail = match (used, total) {
        (Some(used), Some(total)) => format!(
            "{name} · {} / {} · {}",
            format_bytes_gib(used),
            format_bytes_gib(total),
            memory_percent
                .map(|value| format!("{value:.0}%"))
                .unwrap_or_else(|| "—".to_string())
        ),
        _ => name.clone(),
    };
    WidgetValue {
        state: if used.is_some() || total.is_some() {
            "measured".to_string()
        } else {
            "unavailable".to_string()
        },
        sampled_at: now,
        source: text_value(adapter, &["source"]).unwrap_or_else(|| "DXGI".to_string()),
        label,
        value: memory_percent.map(|value| json!(value)).unwrap_or(Value::Null),
        unit: Some("%".to_string()),
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: Vec::new(),
    }
}

fn npu_value(metrics: &Value, now: u64) -> WidgetValue {
    let npu = &metrics["npu"];
    if npu.is_null() {
        return unavailable_value("Windows PnP/PDH", "no NPU adapter is exposed by this host");
    }
    let utilization = number_at(npu, &["utilizationPct"]);
    let memory = number_at(npu, &["memoryUsedBytes"]);
    let status = text_value(npu, &["status"]).unwrap_or_else(|| "present".to_string());
    let mut channels = BTreeMap::new();
    if let Some(value) = utilization {
        insert_channel(
            &mut channels,
            "hardware.npu.utilization",
            json!(value),
            Some("%"),
            "measured",
        );
    }
    if let Some(value) = memory {
        insert_channel(
            &mut channels,
            "hardware.npu.memory_used_bytes",
            json!(value),
            Some("bytes"),
            "measured",
        );
    }
    insert_channel(
        &mut channels,
        "hardware.npu.status",
        json!(status),
        None,
        "measured",
    );
    let name = text_value(npu, &["name"]).unwrap_or_else(|| "NPU".to_string());
    WidgetValue {
        state: if utilization.is_some() || memory.is_some() {
            "measured".to_string()
        } else {
            "unavailable".to_string()
        },
        sampled_at: now,
        source: "Windows PnP/PDH".to_string(),
        label: utilization
            .map(|value| format!("{value:.0}%"))
            .unwrap_or_else(|| status.clone()),
        value: utilization
            .map(|value| json!(value))
            .unwrap_or_else(|| json!(status)),
        unit: utilization.map(|_| "%".to_string()),
        detail: Some(bounded_text(
            &format!(
                "{name} · {status}{}",
                memory
                    .map(|value| format!(" · {} used", format_bytes_gib(value)))
                    .unwrap_or_default()
            ),
            MAX_DETAIL_CHARS,
        )),
        channels,
        messages: Vec::new(),
    }
}

fn signal_value(logs: &[Value], now: u64) -> WidgetValue {
    let mut newest: Option<(u64, String, Option<f64>, bool)> = None;
    for record in logs {
        if record.get("component").and_then(Value::as_str) != Some("signal.remote") {
            continue;
        }
        let message = record
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !message.starts_with("signal.health") {
            continue;
        }
        let ts = record_ms(record);
        if ts > newest.as_ref().map(|entry| entry.0).unwrap_or(0) {
            let latency = record.pointer("/extras/latencyMs").and_then(number_value);
            let stale = record
                .pointer("/extras/stale")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || message.contains("stale");
            newest = Some((ts, message.to_string(), latency, stale));
        }
    }
    let newswire = crate::lattice_signal::cached_newswire_headlines(6);
    let headlines = newswire
        .as_ref()
        .map(|(titles, _, _)| titles.clone())
        .unwrap_or_default();
    let fetched_at = newswire.as_ref().map(|(_, at, _)| *at).unwrap_or(0);
    let newswire_stale = newswire
        .as_ref()
        .map(|(_, _, stale)| *stale)
        .unwrap_or(false);
    let mut channels = BTreeMap::new();
    let mut messages = headlines.clone();
    let mut state = "unavailable";
    let mut label = "—".to_string();
    let mut detail = String::new();
    if let Some((_, message, latency, stale)) = newest.as_ref() {
        let status = if message.contains("failed") {
            "down"
        } else if *stale {
            "stale"
        } else {
            "ok"
        };
        state = match status {
            "ok" => "measured",
            "stale" => "stale",
            _ => "error",
        };
        label = match (status, latency) {
            (status, Some(latency)) => format!("{status} · {latency:.0} ms"),
            (status, None) => status.to_string(),
        };
        detail = format!("health {status} at {}", *message);
        insert_channel(&mut channels, "signal.health", json!(status), None, state);
        if let Some(latency) = latency {
            insert_channel(
                &mut channels,
                "signal.latency_ms",
                json!(latency),
                Some("ms"),
                "measured",
            );
        }
    }
    if !headlines.is_empty() {
        if state == "unavailable" {
            state = if newswire_stale { "stale" } else { "measured" };
            label = format!("{} headlines", headlines.len());
            detail = "cached SIGNAL newswire; health not observed".to_string();
        }
        insert_channel(
            &mut channels,
            "signal.newswire.headlines",
            json!(headlines.clone()),
            None,
            if newswire_stale { "stale" } else { "measured" },
        );
        insert_channel(
            &mut channels,
            "signal.newswire.fetched_at",
            json!(fetched_at),
            Some("ms"),
            "measured",
        );
    } else if state == "unavailable" {
        detail = "no SIGNAL health or cached newswire in reach".to_string();
    }
    if messages.is_empty() {
        messages = headlines.clone();
    }
    WidgetValue {
        state: state.to_string(),
        sampled_at: newest.map(|entry| entry.0).unwrap_or(now),
        source: "signal.remote".to_string(),
        label,
        value: json!(headlines),
        unit: None,
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages,
    }
}

fn lattice_summary_value_from(summary: &Value, now: u64) -> WidgetValue {
    let health = summary
        .pointer("/health/state")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let errors = summary.get("errors").and_then(Value::as_u64).unwrap_or(0);
    let active_sse = summary
        .pointer("/stream/activeSseClients")
        .and_then(Value::as_u64);
    let storage_pressure = summary
        .pointer("/storage/pressure")
        .and_then(Value::as_str);
    let attention = summary.get("attention");
    let level = attention
        .and_then(|value| value.get("level"))
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let headline = attention
        .and_then(|value| value.get("headline"))
        .and_then(Value::as_str)
        .unwrap_or(health);
    let findings = attention
        .and_then(|value| value.get("findings"))
        .and_then(Value::as_array);
    let first_finding = findings.and_then(|items| items.first());
    let panel = first_finding
        .and_then(|finding| finding.get("panel"))
        .and_then(Value::as_str)
        .unwrap_or(if errors > 0 { "errors" } else { "health" });
    let finding_detail = first_finding
        .and_then(|finding| finding.get("detail"))
        .and_then(Value::as_str);
    let count = findings.map(|items| items.len()).unwrap_or(0) as u64;
    let critical = attention
        .and_then(|value| value.pointer("/counts/critical"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let warning = attention
        .and_then(|value| value.pointer("/counts/warning"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let notice = attention
        .and_then(|value| value.pointer("/counts/notice"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "lattice.attention.level",
        json!(level),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.attention.count",
        json!(count),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.attention.critical",
        json!(critical),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.attention.warning",
        json!(warning),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.attention.notice",
        json!(notice),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.attention.panel",
        json!(panel),
        None,
        "measured",
    );
    if let Some(pressure) = storage_pressure {
        insert_channel(
            &mut channels,
            "lattice.storage.pressure",
            json!(pressure),
            None,
            "measured",
        );
    }
    insert_channel(
        &mut channels,
        "lattice.health",
        json!(health),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "lattice.errors",
        json!(errors),
        None,
        "measured",
    );
    if let Some(active) = active_sse {
        insert_channel(
            &mut channels,
            "lattice.active_sse",
            json!(active),
            None,
            "measured",
        );
    }

    // `state` stays a measurement-provenance value for non-critical findings;
    // a critical measured condition is a genuine subsystem error and must not
    // be painted with the healthy tone. Consumers that understand
    // `lattice.attention.level` can also colour warnings/notices precisely.
    let state = if level == "critical" {
        "error"
    } else {
        "measured"
    };
    let label = match level {
        "critical" | "warning" | "notice" => headline.to_string(),
        _ if errors > 0 => format!("{errors} warn/error records"),
        _ => health.to_string(),
    };
    let detail = format!(
        "{}attention {level} · {errors} warn/error records{}",
        finding_detail
            .map(|detail| format!("{detail} "))
            .unwrap_or_default(),
        active_sse
            .map(|active| format!(" · {active} SSE"))
            .unwrap_or_default()
    );
    WidgetValue {
        state: state.to_string(),
        sampled_at: now,
        source: "lattice.summary".to_string(),
        label,
        value: json!(count),
        unit: None,
        detail: Some(bounded_text(&detail, MAX_DETAIL_CHARS)),
        channels,
        messages: Vec::new(),
    }
}

fn activity_value(logs: &[Value], now: u64) -> WidgetValue {
    let mut messages = Vec::new();
    for record in logs {
        let level = record
            .get("level")
            .and_then(Value::as_str)
            .unwrap_or("info");
        if level != "warn" && level != "error" {
            continue;
        }
        let message = record
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if message.is_empty() {
            continue;
        }
        let text = bounded_text(message, 180);
        if !messages.iter().any(|item| item == &text) {
            messages.push(text);
        }
        if messages.len() >= 10 {
            break;
        }
    }
    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "lattice.activity.messages",
        json!(messages),
        None,
        "measured",
    );
    WidgetValue {
        state: "measured".to_string(),
        sampled_at: now,
        source: "observability.log.v1".to_string(),
        label: if messages.is_empty() {
            "quiet".to_string()
        } else if messages.len() == 1 {
            "1 alert".to_string()
        } else {
            format!("{} alerts", messages.len())
        },
        value: json!(messages.len()),
        unit: None,
        detail: Some(if messages.is_empty() {
            "no warning or error records in the recent ledger window".to_string()
        } else {
            "newest warning/error records from the shared ledger".to_string()
        }),
        channels,
        messages,
    }
}

// ===========================================================================
// Module ticker orchestrator
//
// One read-only path for every module ticker declared in the Lattice manifest.
// Per-widget refresh floors coalesce slow sources; a failed refresh reuses the
// last measured value as `stale` until staleAfterMs, then reports unavailable.
// No source is a mutation and no template is evaluated as code.
// ===========================================================================

#[derive(Clone)]
struct ModuleTickerCacheEntry {
    computed_at_ms: u64,
    value: WidgetValue,
}

fn module_ticker_cache() -> &'static Mutex<BTreeMap<String, ModuleTickerCacheEntry>> {
    static CACHE: OnceLock<Mutex<BTreeMap<String, ModuleTickerCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn ticker_source_floor(source: &str) -> u64 {
    match source {
        "summary" | "host-metrics" => 1_000,
        "logs" => 2_000,
        "storage" | "traces" | "aiops" | "markets" => 5_000,
        "signal" => 10_000,
        "extension" => 1_000,
        _ => 5_000,
    }
}

fn aiops_lanes(metrics: &Value) -> Value {
    let mut lanes = Vec::new();
    if let Some(capabilities) = metrics
        .pointer("/lusi/capabilities")
        .and_then(Value::as_object)
    {
        for (lane, capability) in capabilities {
            if !capability.is_object() {
                continue;
            }
            let available = capability.get("available").and_then(Value::as_bool);
            let state = match available {
                Some(true) => "ready",
                Some(false) => "unavailable",
                None => "unknown",
            };
            lanes.push(json!({
                "lane": lane,
                "state": state,
                "model": capability.get("model").cloned().unwrap_or(Value::Null),
                "device": capability.get("device").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    json!({ "lanes": lanes })
}

fn ticker_source_payload(
    widget: &crate::module_manifest::ModuleWidgetSpec,
    summary: &Value,
    logs: &[Value],
    metrics: &Value,
    signal: &WidgetValue,
    now: u64,
) -> Result<Value, String> {
    let ticker = widget
        .ticker
        .as_ref()
        .ok_or_else(|| "widget has no ticker definition".to_string())?;
    match ticker.source.as_str() {
        "summary" => Ok(summary.clone()),
        "storage" => summary
            .get("storage")
            .cloned()
            .map(|storage| json!({ "storage": storage }))
            .ok_or_else(|| "storage is not measured by this runtime".to_string()),
        "logs" => Ok(json!({ "hits": logs })),
        "traces" => Ok(crate::lattice_query::traces(
            &crate::lattice_query::TraceOpts::default(),
            None,
        )),
        "host-metrics" => Ok(metrics.clone()),
        "signal" => Ok(json!({
            "headlines": signal
                .messages
                .iter()
                .map(|headline| json!({ "headline": headline }))
                .collect::<Vec<_>>()
        })),
        "aiops" => Ok(aiops_lanes(metrics)),
        "markets" => published_module_items(&widget.id, now)
            .map(|items| {
                let mut payload = serde_json::Map::new();
                payload.insert(ticker.select.clone(), Value::Array(items));
                Value::Object(payload)
            })
            .ok_or_else(|| {
                "market ticker has no published snapshot; the dashboard publisher is not attached"
                    .to_string()
            }),
        "extension" => Err("extension ticker source requires a published value".to_string()),
        other => Err(format!("unknown ticker source {other}")),
    }
}

fn field_at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = value;
    for part in path.split('.') {
        current = current.get(part)?;
    }
    Some(current)
}

fn select_ticker_items<'a>(payload: &'a Value, path: &str) -> Vec<&'a Value> {
    match field_at(payload, path) {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(Value::Null) | None => Vec::new(),
        Some(item) => vec![item],
    }
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(value) => {
            if *value {
                "yes".to_string()
            } else {
                "no".to_string()
            }
        }
        Value::Number(number) => {
            if let Some(value) = number.as_i64() {
                value.to_string()
            } else if let Some(value) = number.as_u64() {
                value.to_string()
            } else if let Some(value) = number.as_f64() {
                let text = format!("{value:.2}");
                text.trim_end_matches('0').trim_end_matches('.').to_string()
            } else {
                "—".to_string()
            }
        }
        _ => "—".to_string(),
    }
}

fn ticker_field_text(field: &str, value: Option<&Value>) -> String {
    let Some(value) = value else {
        return "—".to_string();
    };
    if field.to_ascii_lowercase().ends_with("bytes") {
        return value
            .as_f64()
            .map(format_bytes_gib)
            .unwrap_or_else(|| "—".to_string());
    }
    scalar_text(value)
}

fn render_ticker(
    ticker: &crate::module_manifest::ModuleTickerSpec,
    payload: &Value,
) -> Vec<String> {
    let mut messages = Vec::new();
    for item in select_ticker_items(payload, &ticker.select)
        .into_iter()
        .take(ticker.max_items)
    {
        let mut line = ticker.template.clone();
        for field in &ticker.fields {
            let value = ticker_field_text(field, field_at(item, field));
            line = line.replace(&format!("{{{field}}}"), &value);
        }
        let line = bounded_text(line.trim(), ticker.max_chars);
        if !line.is_empty() {
            messages.push(line);
        }
    }
    messages
}

fn module_ticker_widget(
    spec: &crate::module_manifest::ModuleWidgetSpec,
    ticker: &crate::module_manifest::ModuleTickerSpec,
    payload: &Value,
    now: u64,
    state: &str,
) -> WidgetValue {
    let messages = render_ticker(ticker, payload);
    let state = if messages.is_empty() { "unavailable" } else { state };
    let mut channels = BTreeMap::new();
    for channel_id in &spec.channels {
        insert_channel(
            &mut channels,
            channel_id,
            json!(messages),
            None,
            state,
        );
    }
    let label = if messages.len() == 1 {
        messages[0].clone()
    } else {
        spec.title.clone()
    };
    WidgetValue {
        state: state.to_string(),
        sampled_at: now,
        source: format!("module.ticker.{}", ticker.source),
        label,
        value: json!(messages.len()),
        unit: None,
        detail: Some(bounded_text(
            &format!(
                "{} · {} · {} items · refresh {}ms",
                spec.module_type,
                ticker.source,
                messages.len(),
                ticker.refresh_ms
            ),
            MAX_DETAIL_CHARS,
        )),
        channels,
        messages,
    }
}

fn module_unavailable_widget(
    spec: &crate::module_manifest::ModuleWidgetSpec,
    now: u64,
    reason: &str,
) -> WidgetValue {
    let mut channels = BTreeMap::new();
    for channel_id in &spec.channels {
        insert_channel(
            &mut channels,
            channel_id,
            Value::Null,
            None,
            "unavailable",
        );
    }
    WidgetValue {
        state: "unavailable".to_string(),
        sampled_at: now,
        source: "module".to_string(),
        label: spec.title.clone(),
        value: Value::Null,
        unit: None,
        detail: Some(bounded_text(reason, MAX_DETAIL_CHARS)),
        channels,
        messages: Vec::new(),
    }
}

#[derive(Clone)]
struct ModulePublishedEntry {
    items: Vec<Value>,
    expires_at_ms: u64,
}

fn module_published_registry() -> &'static Mutex<BTreeMap<String, ModulePublishedEntry>> {
    static REGISTRY: OnceLock<Mutex<BTreeMap<String, ModulePublishedEntry>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn published_module_items(widget_id: &str, now: u64) -> Option<Vec<Value>> {
    let mut registry = module_published_registry().lock().ok()?;
    registry.retain(|_, entry| entry.expires_at_ms > now);
    registry.get(widget_id).map(|entry| entry.items.clone())
}

fn scalar_publish_value(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::String(text) => text.chars().count() <= MAX_MESSAGE_CHARS,
        _ => false,
    }
}

/// Accept a bounded, dashboard-owned ticker snapshot. Only sources that the
/// dashboard owns (`markets`) may use this channel; host-owned sources never
/// accept external values. This is a read-only data handoff, not a command.
fn accept_module_publish(body: &[u8]) -> Result<Value, (u16, String)> {
    const SCHEMA: &str = "nai.lattice.module.publish.v1";
    if body.len() > 16 * 1024 {
        return Err((413, "module publish exceeds 16 KiB".to_string()));
    }
    let value: Value = serde_json::from_slice(body)
        .map_err(|_| (400, "module publish body is not valid JSON".to_string()))?;
    if value.get("schema").and_then(Value::as_str) != Some(SCHEMA) {
        return Err((400, format!("schema must be {SCHEMA}")));
    }
    let widget_id = value
        .get("widgetId")
        .and_then(Value::as_str)
        .ok_or_else(|| (400, "widgetId is required".to_string()))?;
    let widget = crate::module_manifest::module_widgets()
        .iter()
        .find(|widget| widget.id == widget_id)
        .ok_or_else(|| (404, "unknown module widget".to_string()))?;
    let ticker = widget
        .ticker
        .as_ref()
        .ok_or_else(|| (400, "widget has no ticker source".to_string()))?;
    if ticker.source != "markets" {
        return Err((
            400,
            "only dashboard-owned market tickers accept publishes".to_string(),
        ));
    }
    let items = value
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| (400, "items must be an array".to_string()))?;
    if items.len() > 24 {
        return Err((413, "items exceeds 24 entries".to_string()));
    }
    let mut clean = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .ok_or_else(|| (400, format!("items[{index}] must be an object")))?;
        if object.len() > 8 {
            return Err((400, format!("items[{index}] exceeds 8 fields")));
        }
        for (key, field) in object {
            if key.is_empty()
                || key.len() > 40
                || !key
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
            {
                return Err((400, format!("items[{index}] has an invalid field name")));
            }
            if !scalar_publish_value(field) {
                return Err((
                    400,
                    format!("items[{index}].{key} must be a scalar value"),
                ));
            }
        }
        clean.push(item.clone());
    }
    let ttl_ms = value
        .get("ttlMs")
        .and_then(Value::as_u64)
        .unwrap_or(15_000)
        .clamp(1_000, 60_000);
    let now = now_ms();
    if let Ok(mut registry) = module_published_registry().lock() {
        registry.insert(
            widget_id.to_string(),
            ModulePublishedEntry {
                items: clean,
                expires_at_ms: now + ttl_ms,
            },
        );
    }
    Ok(json!({
        "ok": true,
        "widgetId": widget_id,
        "expiresAtUnixMs": now + ttl_ms
    }))
}

pub(crate) fn serve_module_publish<W: Write>(writer: &mut W, body: &[u8]) -> bool {
    match accept_module_publish(body) {
        Ok(value) => write_json(writer, 200, &value),
        Err((status, error)) => {
            write_json(writer, status, &json!({ "ok": false, "error": error }))
        }
    }
    true
}

fn module_status_widget(
    spec: &crate::module_manifest::ModuleWidgetSpec,
    summary: &Value,
    metrics: &Value,
    now: u64,
) -> WidgetValue {
    if spec.id == "nai.lattice.health.status" {
        let health = summary
            .pointer("/health/state")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let active = summary
            .pointer("/stream/activeSseClients")
            .and_then(Value::as_u64);
        let state = match health.to_ascii_lowercase().as_str() {
            "healthy" | "ok" => "measured",
            "failed" | "unhealthy" | "error" => "error",
            _ => "measured",
        };
        let mut channels = BTreeMap::new();
        insert_channel(
            &mut channels,
            "nai.lattice.health.state",
            json!(health),
            None,
            "measured",
        );
        if let Some(active) = active {
            insert_channel(
                &mut channels,
                "nai.lattice.health.active_sse",
                json!(active),
                None,
                "measured",
            );
        }
        return WidgetValue {
            state: state.to_string(),
            sampled_at: now,
            source: "lattice.summary".to_string(),
            label: health.to_string(),
            value: json!(health),
            unit: None,
            detail: Some(format!(
                "health {health}{}",
                active
                    .map(|active| format!(" · {active} SSE"))
                    .unwrap_or_default()
            )),
            channels,
            messages: vec![format!("health {health}")],
        };
    }

    let lusi = metrics.get("lusi").cloned().unwrap_or(Value::Null);
    let lusi_state = lusi
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let lanes = aiops_lanes(metrics);
    let messages = lanes
        .get("lanes")
        .and_then(Value::as_array)
        .map(|lanes| {
            lanes
                .iter()
                .filter_map(|lane| {
                    let name = lane.get("lane").and_then(Value::as_str)?;
                    let state = lane.get("state").and_then(Value::as_str)?;
                    Some(format!("{name} {state}"))
                })
                .take(7)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut channels = BTreeMap::new();
    insert_channel(
        &mut channels,
        "nai.lattice.lusi-aiops.level",
        json!(lusi_state),
        None,
        "measured",
    );
    insert_channel(
        &mut channels,
        "nai.lattice.lusi-aiops.messages",
        json!(messages),
        None,
        "measured",
    );
    WidgetValue {
        state: if lusi.is_null() { "unavailable" } else { "measured" }.to_string(),
        sampled_at: now,
        source: "host.lusi".to_string(),
        label: lusi_state.to_string(),
        value: json!(lusi_state),
        unit: None,
        detail: Some(format!(
            "LUSI {lusi_state} · {} lanes{}",
            messages.len(),
            lusi.get("version")
                .and_then(Value::as_str)
                .map(|version| format!(" · v{version}"))
                .unwrap_or_default()
        )),
        channels,
        messages,
    }
}

fn module_widget_values(
    summary: &Value,
    logs: &[Value],
    metrics: &Value,
    signal: &WidgetValue,
    now: u64,
) -> BTreeMap<String, WidgetValue> {
    let mut out = BTreeMap::new();
    for spec in crate::module_manifest::module_widgets() {
        if spec.id == "nai.lattice.health.status" || spec.id == "nai.lattice.lusi-aiops.status" {
            out.insert(spec.id.clone(), module_status_widget(spec, summary, metrics, now));
            continue;
        }
        let Some(ticker) = spec.ticker.as_ref() else {
            out.insert(
                spec.id.clone(),
                module_unavailable_widget(spec, now, "module widget has no host producer attached"),
            );
            continue;
        };
        let refresh = ticker.refresh_ms.max(ticker_source_floor(&ticker.source));
        let stale_after = ticker.stale_after_ms.max(refresh);
        let cached = module_ticker_cache()
            .lock()
            .ok()
            .and_then(|cache| cache.get(&spec.id).cloned());
        if let Some(entry) = cached.as_ref() {
            if now.saturating_sub(entry.computed_at_ms) < refresh {
                out.insert(spec.id.clone(), entry.value.clone());
                continue;
            }
        }
        match ticker_source_payload(spec, summary, logs, metrics, signal, now) {
            Ok(payload) => {
                let value = module_ticker_widget(spec, ticker, &payload, now, "measured");
                if let Ok(mut cache) = module_ticker_cache().lock() {
                    cache.insert(
                        spec.id.clone(),
                        ModuleTickerCacheEntry {
                            computed_at_ms: now,
                            value: value.clone(),
                        },
                    );
                }
                out.insert(spec.id.clone(), value);
            }
            Err(error) => {
                if let Some(entry) = cached {
                    let age = now.saturating_sub(entry.computed_at_ms);
                    if age <= stale_after {
                        let mut value = entry.value.clone();
                        value.state = "stale".to_string();
                        value.detail = Some(bounded_text(
                            &format!("{error} · last measured {}s ago", age / 1_000),
                            MAX_DETAIL_CHARS,
                        ));
                        out.insert(spec.id.clone(), value);
                        continue;
                    }
                }
                out.insert(spec.id.clone(), module_unavailable_widget(spec, now, &error));
            }
        }
    }
    out
}

fn values_all() -> BTreeMap<String, WidgetValue> {
    static CACHE: OnceLock<Mutex<Option<(Instant, BTreeMap<String, WidgetValue>)>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let ttl = crate::power::adaptive_interval(3_000, 10_000, 15_000);
    if let Ok(guard) = cache.lock() {
        if let Some((at, values)) = guard.as_ref() {
            if at.elapsed() < ttl {
                return values.clone();
            }
        }
    }
    let now = now_ms();
    let metrics = crate::host_metrics::host_metrics();
    let logs = recent_logs();
    let summary = crate::lattice_dashboard::summary();
    let signal = signal_value(&logs, now);
    let lusi = aggregate_inference(&logs, now, false);
    let hive = aggregate_inference(&logs, now, true);
    let mut values = BTreeMap::new();
    values.insert("hardware.cpu".to_string(), cpu_value(&metrics, now));
    values.insert("hardware.memory".to_string(), memory_value(&metrics, now));
    values.insert(
        "hardware.gpu.dedicated".to_string(),
        gpu_value(&metrics, now, true),
    );
    values.insert("hardware.gpu.vram".to_string(), vram_value(&metrics, now));
    values.insert(
        "hardware.gpu.integrated".to_string(),
        gpu_value(&metrics, now, false),
    );
    values.insert("hardware.npu".to_string(), npu_value(&metrics, now));
    values.insert(
        "inference.lusi".to_string(),
        lusi_inference_value(&lusi, &metrics["lusi"], now),
    );
    values.insert(
        "inference.cyberlukes-beehive".to_string(),
        beehive_inference_value(&hive, &metrics["lusi"], now),
    );
    values.insert("signal.newswire".to_string(), signal.clone());
    values.insert(
        "lattice.summary".to_string(),
        lattice_summary_value_from(&summary, now),
    );
    values.insert("lattice.activity".to_string(), activity_value(&logs, now));
    for (id, value) in module_widget_values(&summary, &logs, &metrics, &signal, now) {
        values.insert(id, value);
    }
    for (id, published) in published_values(now) {
        values.insert(id, published);
    }
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), values.clone()));
    }
    values
}

// ===========================================================================
// Extension-owned values
// ===========================================================================

#[derive(Clone)]
struct PublishedValue {
    /// Retained for diagnostics; the widget id is already namespaced by module.
    _module_id: String,
    value: WidgetValue,
    expires_at_ms: u64,
}

fn published_registry() -> &'static Mutex<HashMap<String, PublishedValue>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, PublishedValue>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn published_values(now: u64) -> BTreeMap<String, WidgetValue> {
    let Ok(mut registry) = published_registry().lock() else {
        return BTreeMap::new();
    };
    registry.retain(|_, published| published.expires_at_ms > now);
    registry
        .iter()
        .map(|(id, published)| (id.clone(), published.value.clone()))
        .collect()
}

fn find_extension_descriptor(module_id: &str, widget_id: &str) -> Option<WidgetDescriptor> {
    extension_descriptors()
        .into_iter()
        .find(|widget| widget.id == widget_id && widget.module_id.as_deref() == Some(module_id))
}

fn parse_published_value(
    module_id: &str,
    descriptor: &WidgetDescriptor,
    raw: &Value,
    now: u64,
) -> Result<WidgetValue, String> {
    let object = raw
        .as_object()
        .ok_or("published values must be an object")?;
    let state = object
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("measured");
    if !["measured", "estimated", "stale", "unavailable", "error"].contains(&state) {
        return Err("published state is invalid".to_string());
    }
    let label = object
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if label.chars().count() > MAX_LABEL_CHARS {
        return Err("published label is too long".to_string());
    }
    let detail = object.get("detail").and_then(Value::as_str);
    if detail.is_some_and(|text| text.chars().count() > MAX_DETAIL_CHARS) {
        return Err("published detail is too long".to_string());
    }
    let mut channels = BTreeMap::new();
    if let Some(channel_map) = object.get("channels").and_then(Value::as_object) {
        for (channel_id, channel_value) in channel_map {
            if !descriptor.channels.iter().any(|value| value == channel_id) {
                return Err(format!(
                    "published channel is not declared by the widget: {channel_id}"
                ));
            }
            if let Some(parsed) = parse_channel_value(channel_value)? {
                channels.insert(channel_id.clone(), parsed);
            }
        }
    } else {
        for (channel_id, channel_value) in object {
            if channel_id == "label"
                || channel_id == "detail"
                || channel_id == "state"
                || channel_id == "messages"
                || channel_id == "sampledAt"
                || channel_id == "source"
            {
                continue;
            }
            if !descriptor.channels.iter().any(|value| value == channel_id) {
                continue;
            }
            if let Some(parsed) = parse_channel_value(channel_value)? {
                channels.insert(channel_id.clone(), parsed);
            }
        }
    }
    let mut messages = Vec::new();
    if let Some(raw_messages) = object.get("messages") {
        let list = raw_messages
            .as_array()
            .ok_or("published messages must be an array")?;
        if list.len() > MAX_MESSAGES {
            return Err(format!("published messages exceeds {MAX_MESSAGES} entries"));
        }
        for message in list {
            let text = message
                .as_str()
                .ok_or("published messages entries must be strings")?;
            if text.chars().count() > MAX_MESSAGE_CHARS {
                return Err("published message is too long".to_string());
            }
            let text = text.trim();
            if !text.is_empty() && !messages.iter().any(|item| item == text) {
                messages.push(text.to_string());
            }
        }
    }
    let primary = channels.get(&descriptor.primary_channel);
    let value = primary
        .map(|channel| channel.value.clone())
        .unwrap_or(Value::Null);
    let unit = primary.and_then(|channel| channel.unit.clone());
    Ok(WidgetValue {
        state: state.to_string(),
        sampled_at: now,
        source: object
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or(module_id)
            .to_string(),
        label: if label.is_empty() {
            primary
                .and_then(|channel| match &channel.value {
                    Value::String(text) => Some(text.clone()),
                    Value::Number(number) => Some(number.to_string()),
                    _ => None,
                })
                .unwrap_or_else(|| "—".to_string())
        } else {
            label.to_string()
        },
        value,
        unit,
        detail: detail.map(|text| bounded_text(text, MAX_DETAIL_CHARS)),
        channels,
        messages,
    })
}

fn parse_channel_value(raw: &Value) -> Result<Option<ChannelValue>, String> {
    match raw {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            Ok(Some(channel(raw.clone(), None, "measured")))
        }
        Value::Array(items) => {
            if items.len() > MAX_MESSAGES {
                return Err("published channel array is too large".to_string());
            }
            if items.iter().all(Value::is_string) {
                Ok(Some(channel(raw.clone(), None, "measured")))
            } else {
                Err("published channel arrays must contain strings only".to_string())
            }
        }
        Value::Object(object) => {
            let value = object.get("value").cloned().unwrap_or(Value::Null);
            if !matches!(
                value,
                Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_)
            ) {
                return Err("published channel value must be a scalar".to_string());
            }
            let unit = object.get("unit").and_then(Value::as_str);
            let state = object
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("measured");
            let detail = object.get("detail").and_then(Value::as_str);
            Ok(Some(channel_with_detail(value, unit, state, detail)))
        }
    }
}

fn publish(body: &[u8]) -> Result<Value, (u16, String)> {
    if body.len() > MAX_PUBLISH_BYTES {
        return Err((413, "published payload exceeds 32 KiB".to_string()));
    }
    let value: Value = serde_json::from_slice(body)
        .map_err(|error| (400, format!("published payload is invalid JSON: {error}")))?;
    let object = value
        .as_object()
        .ok_or_else(|| (400, "published payload must be an object".to_string()))?;
    let module_id = object
        .get("moduleId")
        .and_then(Value::as_str)
        .ok_or_else(|| (400, "moduleId is required".to_string()))?;
    let widget_id = object
        .get("widgetId")
        .and_then(Value::as_str)
        .ok_or_else(|| (400, "widgetId is required".to_string()))?;
    let descriptor = find_extension_descriptor(module_id, widget_id).ok_or_else(|| {
        (
            404,
            "widget is not declared by a loadable extension".to_string(),
        )
    })?;
    let ttl = object
        .get("ttlMs")
        .and_then(Value::as_u64)
        .unwrap_or(PUBLISH_DEFAULT_TTL_MS)
        .clamp(1_000, PUBLISH_MAX_TTL_MS);
    let now = now_ms();
    let published =
        parse_published_value(module_id, &descriptor, &value, now).map_err(|error| (400, error))?;
    let expires_at = now.saturating_add(ttl);
    published_registry()
        .lock()
        .map_err(|_| (500, "published registry is unavailable".to_string()))?
        .insert(
            widget_id.to_string(),
            PublishedValue {
                _module_id: module_id.to_string(),
                value: published,
                expires_at_ms: expires_at,
            },
        );
    Ok(json!({
        "schema": WIDGET_SCHEMA,
        "published": true,
        "moduleId": module_id,
        "widgetId": widget_id,
        "expiresAtUnixMs": expires_at,
    }))
}

// ===========================================================================
// Catalog + snapshot
// ===========================================================================

fn host_json() -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "schema": WIDGET_SCHEMA,
        "features": ["widgets_api", "widget_publish"],
    })
}

pub(crate) fn catalog_json() -> Value {
    let widgets = all_descriptors();
    json!({
        "schema": CATALOG_SCHEMA,
        "generatedAt": now_ms(),
        "host": host_json(),
        "widgets": widgets,
    })
}

fn parse_ids(path: &str) -> Option<Vec<String>> {
    let query = path.split_once('?')?.1;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key != "ids" {
            continue;
        }
        let decoded = crate::lattice_dashboard::percent_decode(value)?;
        let mut ids = Vec::new();
        for id in decoded.split(',') {
            let id = id.trim();
            if !id.is_empty() && !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_string());
            }
            if ids.len() >= MAX_WIDGETS {
                break;
            }
        }
        return Some(ids);
    }
    None
}

/// Dashboard deep link owned by the widget's attention channel. A malformed
/// panel id is ignored so a published value can never produce an arbitrary URL.
fn attention_action_target(value: &WidgetValue) -> Option<String> {
    value
        .channels
        .get("lattice.attention.panel")
        .and_then(|channel| channel.value.as_str())
        .filter(|panel| {
            !panel.is_empty()
                && panel.len() <= 32
                && panel
                    .chars()
                    .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
        })
        .map(|panel| format!("/lattice?panel={panel}"))
}

pub(crate) fn snapshot_json(ids: Option<&[String]>) -> Value {
    let descriptors = all_descriptors();
    let requested: Option<HashSet<&str>> = ids.map(|ids| ids.iter().map(String::as_str).collect());
    let mut missing = Vec::new();
    if let Some(requested) = requested.as_ref() {
        for id in requested {
            if !descriptors.iter().any(|widget| widget.id == *id) {
                missing.push((*id).to_string());
            }
        }
    }
    let selected: Vec<WidgetDescriptor> = descriptors
        .into_iter()
        .filter(|descriptor| {
            requested
                .as_ref()
                .is_none_or(|requested| requested.contains(descriptor.id.as_str()))
        })
        .collect();
    // A request for only unknown ids must not pay for a full hardware/telemetry
    // sample. Values are computed only for a non-empty selection.
    let values = if selected.is_empty() {
        BTreeMap::new()
    } else {
        values_all()
    };
    let mut widgets = Vec::new();
    for descriptor in selected {
        let value = values.get(&descriptor.id).cloned().unwrap_or_else(|| {
            unavailable_value("widget-fabric", "the provider has not produced a value yet")
        });
        // Attention-aware widgets deep-link to the panel that owns the worst
        // measured finding; the descriptor's static target stays the fallback.
        let attention_target = attention_action_target(&value);
        let mut widget = serde_json::to_value(&descriptor).unwrap_or_else(|_| json!({}));
        if let Some(object) = widget.as_object_mut() {
            object.insert(
                "value".to_string(),
                serde_json::to_value(value).unwrap_or(Value::Null),
            );
        }
        if let Some(target) = attention_target {
            if let Some(first) = widget
                .get_mut("actions")
                .and_then(Value::as_array_mut)
                .and_then(|actions| actions.first_mut())
            {
                first["target"] = json!(target);
            }
        }
        widgets.push(widget);
    }
    json!({
        "schema": SNAPSHOT_SCHEMA,
        "generatedAt": now_ms(),
        "source": "lattice",
        "host": host_json(),
        "widgets": widgets,
        "missing": missing,
    })
}

// ===========================================================================
// HTTP surface
// ===========================================================================

fn write_json<W: Write>(writer: &mut W, status: u16, value: &Value) {
    let body =
        serde_json::to_vec(value).unwrap_or_else(|_| b"{\"error\":\"serialization\"}".to_vec());
    let head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        match status {
            200 => "OK",
            400 => "Bad Request",
            404 => "Not Found",
            405 => "Method Not Allowed",
            413 => "Payload Too Large",
            _ => "Error",
        },
        body.len()
    );
    let _ = writer.write_all(head.as_bytes());
    let _ = writer.write_all(&body);
    let _ = writer.flush();
}

/// Serves `/lattice/api/widgets...`. Returns `false` outside this namespace so
/// the caller can keep dispatching.
pub(crate) fn serve<W: Write>(writer: &mut W, method: &str, path: &str, body: &[u8]) -> bool {
    let path_only = path.split('?').next().unwrap_or(path);
    if path_only == "/lattice/api/widgets" {
        if method != "GET" {
            write_json(
                writer,
                405,
                &json!({"error":"widgets catalog requires GET"}),
            );
            return true;
        }
        write_json(writer, 200, &catalog_json());
        return true;
    }
    if path_only == "/lattice/api/widgets/snapshot" {
        if method != "GET" {
            write_json(
                writer,
                405,
                &json!({"error":"widgets snapshot requires GET"}),
            );
            return true;
        }
        let ids = parse_ids(path);
        write_json(writer, 200, &snapshot_json(ids.as_deref()));
        return true;
    }
    if path_only == "/lattice/api/widgets/publish" {
        if method != "POST" {
            write_json(
                writer,
                405,
                &json!({"error":"widget publish requires POST"}),
            );
            return true;
        }
        match publish(body) {
            Ok(value) => write_json(writer, 200, &value),
            Err((status, error)) => write_json(writer, status, &json!({"error": error})),
        }
        return true;
    }
    if path_only.starts_with("/lattice/api/widgets/") {
        write_json(writer, 404, &json!({"error":"unknown widget route"}));
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest_widget(id: &str, channels: &[&str]) -> Value {
        json!({
            "id": id,
            "title": "Runtime",
            "description": "Runtime status",
            "category": "inference",
            "presentation": ["status", "metric"],
            "channels": channels,
            "primaryChannel": channels[0],
            "sizing": { "minWidth": 48, "preferredWidth": 96, "priority": 60 },
            "actions": [{ "id": "open", "label": "Open", "kind": "open-dashboard", "target": "/lattice" }]
        })
    }

    #[test]
    fn builtin_catalog_is_stable_and_bounded() {
        let descriptors = builtin_descriptors();
        assert!(descriptors.len() >= 8);
        assert!(
            descriptors
                .iter()
                .all(|widget| widget.schema == WIDGET_SCHEMA)
        );
        assert!(descriptors.iter().all(|widget| !widget.channels.is_empty()));
        assert!(
            descriptors
                .iter()
                .all(|widget| widget.channels.contains(&widget.primary_channel))
        );
        let ids: HashSet<&str> = descriptors
            .iter()
            .map(|widget| widget.id.as_str())
            .collect();
        assert_eq!(ids.len(), descriptors.len());
    }

    #[test]
    fn module_catalog_exposes_the_lattice_owned_toolbar_specs() {
        let descriptors = module_descriptors();
        let ids: Vec<&str> = descriptors.iter().map(|widget| widget.id.as_str()).collect();
        for expected in [
            "nai.lattice.log-tail.ticker",
            "nai.lattice.traces.ticker",
            "nai.lattice.health.status",
            "nai.lattice.storage.ticker",
            "nai.lattice.lusi-aiops.status",
            "nai.lattice.markets-watchlist.ticker",
            "nai.lattice.markets-news.ticker",
        ] {
            assert!(ids.contains(&expected), "missing module widget {expected}");
        }
        let storage = descriptors
            .iter()
            .find(|widget| widget.id == "nai.lattice.storage.ticker")
            .expect("storage ticker");
        assert!(storage.available);
        assert_eq!(storage.source, "module");
        let markets = descriptors
            .iter()
            .find(|widget| widget.id == "nai.lattice.markets-watchlist.ticker")
            .expect("markets ticker");
        assert!(markets.available, "the dashboard publisher is a declared producer");
    }

    #[test]
    fn module_ticker_renders_declared_fields_and_humanizes_bytes() {
        let spec = crate::module_manifest::module_widgets()
            .iter()
            .find(|widget| widget.id == "nai.lattice.storage.ticker")
            .expect("storage widget");
        let ticker = spec.ticker.as_ref().expect("storage ticker");
        let payload = json!({
            "storage": {
                "pressure": "critical",
                "usedBytes": 1_360_496_307.0,
                "budgetBytes": 536_870_912.0,
                "freeBytes": 6_092_337_152.0,
                "reserveBytes": 21_474_836_480.0,
            }
        });
        let messages = render_ticker(ticker, &payload);
        assert_eq!(messages.len(), 1);
        assert!(messages[0].contains("critical"), "{}", messages[0]);
        assert!(messages[0].contains("1.27G"), "{}", messages[0]);
        assert!(messages[0].contains("0.50G"), "{}", messages[0]);

        let log_spec = crate::module_manifest::module_widgets()
            .iter()
            .find(|widget| widget.id == "nai.lattice.log-tail.ticker")
            .expect("log widget");
        let log_ticker = log_spec.ticker.as_ref().expect("log ticker");
        let log_payload = json!({
            "hits": [
                { "level": "warn", "component": "store", "message": "corpus exceeds MAX_ITEMS" },
            ]
        });
        assert_eq!(
            render_ticker(log_ticker, &log_payload),
            vec!["warn store: corpus exceeds MAX_ITEMS"]
        );
    }

    #[test]
    fn module_market_publish_is_bounded_and_renders_through_the_manifest_template() {
        if let Ok(mut registry) = module_published_registry().lock() {
            registry.clear();
        }
        let signal = unavailable_value("test", "none");
        let widget = crate::module_manifest::module_widgets()
            .iter()
            .find(|widget| widget.id == "nai.lattice.markets-watchlist.ticker")
            .expect("markets widget");
        let result = ticker_source_payload(
            widget,
            &json!({}),
            &[],
            &json!({}),
            &signal,
            now_ms(),
        );
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("dashboard publisher"));

        let body = serde_json::to_vec(&json!({
            "schema": "nai.lattice.module.publish.v1",
            "widgetId": widget.id,
            "items": [
                { "symbol": "AAPL", "price": 123.45, "changePct": 1.2 },
                { "symbol": "MSFT", "price": 456.7, "changePct": -0.4 }
            ],
            "ttlMs": 15000
        }))
        .expect("publish json");
        let accepted = accept_module_publish(&body).expect("publish accepted");
        assert_eq!(accepted["ok"], true);
        let payload = ticker_source_payload(
            widget,
            &json!({}),
            &[],
            &json!({}),
            &signal,
            now_ms(),
        )
        .expect("published market payload");
        let messages = render_ticker(widget.ticker.as_ref().expect("ticker"), &payload);
        assert_eq!(
            messages,
            vec!["AAPL 123.45 1.2%", "MSFT 456.7 -0.4%"]
        );

        let invalid = serde_json::to_vec(&json!({
            "schema": "nai.lattice.module.publish.v1",
            "widgetId": widget.id,
            "items": [{ "symbol": "AAPL", "nested": { "no": true } }],
        }))
        .expect("invalid json");
        assert!(accept_module_publish(&invalid).is_err());
        if let Ok(mut registry) = module_published_registry().lock() {
            registry.clear();
        }
    }

    #[test]
    fn module_status_values_are_measured_from_summary_and_host_metrics() {
        let health_spec = crate::module_manifest::module_widgets()
            .iter()
            .find(|widget| widget.id == "nai.lattice.health.status")
            .expect("health widget");
        let health = module_status_widget(
            health_spec,
            &json!({
                "health": { "state": "healthy" },
                "stream": { "activeSseClients": 2 },
            }),
            &json!({}),
            7,
        );
        assert_eq!(health.state, "measured");
        assert_eq!(health.label, "healthy");
        assert_eq!(health.messages, vec!["health healthy"]);
        assert!(health.channels.contains_key("nai.lattice.health.active_sse"));

        let aiops_spec = crate::module_manifest::module_widgets()
            .iter()
            .find(|widget| widget.id == "nai.lattice.lusi-aiops.status")
            .expect("aiops widget");
        let aiops = module_status_widget(
            aiops_spec,
            &json!({}),
            &json!({
                "lusi": {
                    "state": "live",
                    "version": "0.8.0",
                    "capabilities": {
                        "chat": { "available": true, "model": "AION", "device": "NPU" },
                        "tts": { "available": false, "model": "supertonic", "device": "CPU" },
                    }
                }
            }),
            8,
        );
        assert_eq!(aiops.state, "measured");
        assert_eq!(aiops.label, "live");
        assert!(aiops.messages.contains(&"chat ready".to_string()));
        assert!(aiops.messages.contains(&"tts unavailable".to_string()));
    }

    #[test]
    fn vram_widget_reports_dedicated_memory_separately_from_utilization() {
        let metrics = json!({
            "gpus": [{
                "vendor": "nvidia",
                "name": "RTX 4090",
                "memoryKind": "dedicated",
                "utilizationPct": 7.0,
                "memoryUsedBytes": 8_589_934_592.0,
                "memoryCapacityBytes": 25_769_803_776.0,
            }],
        });
        let value = vram_value(&metrics, 42);
        assert_eq!(value.state, "measured");
        assert_eq!(value.label, "8.00G/24.0G");
        let percent = value
            .channels
            .get("hardware.gpu.dedicated.memory_percent")
            .and_then(|channel| channel.value.as_f64())
            .expect("memory percent");
        assert!((percent - 100.0 / 3.0).abs() < 0.001);
        assert!(value.detail.as_deref().unwrap_or("").contains("RTX 4090"));
        assert!(value.detail.as_deref().unwrap_or("").contains("8.00G / 24.0G"));

        let absent = vram_value(&json!({ "gpus": [] }), 43);
        assert_eq!(absent.state, "unavailable");
        assert!(absent.channels.is_empty());
    }

    #[test]
    fn vram_widget_is_in_the_builtin_catalog_and_targets_the_host_panel() {
        assert!(builtin_descriptors()
            .iter()
            .any(|widget| widget.id == "hardware.gpu.vram"));
        assert_eq!(
            panel_target_for_widget("hardware.gpu.vram"),
            "/lattice?panel=host"
        );
    }

    #[test]
    fn attention_panel_rewrites_the_action_target_without_accepting_arbitrary_urls() {
        let mut value = unavailable_value("test", "none");
        value.channels.insert(
            "lattice.attention.panel".to_string(),
            channel(json!("storage"), None, "measured"),
        );
        assert_eq!(
            attention_action_target(&value).as_deref(),
            Some("/lattice?panel=storage")
        );

        for panel in ["../evil", "Storage", "", "a/b"] {
            value.channels.insert(
                "lattice.attention.panel".to_string(),
                channel(json!(panel), None, "measured"),
            );
            assert_eq!(
                attention_action_target(&value),
                None,
                "panel {panel:?} must not become an action target"
            );
        }
        value.channels.insert(
            "lattice.attention.panel".to_string(),
            channel(json!("x".repeat(33)), None, "measured"),
        );
        assert_eq!(attention_action_target(&value), None);
    }

    #[test]
    fn extension_widgets_must_be_namespaced_and_capability_gated() {
        let raw = json!([manifest_widget("nai.test.runtime", &["nai.test.status"])]);
        let error = parse_declared_widgets(&raw, "nai.test", &[]).unwrap_err();
        assert!(error.contains("widgets.publish"));
        let error =
            parse_declared_widgets(&raw, "nai.other", &["widgets.publish".into()]).unwrap_err();
        assert!(error.contains("namespaced"));
        let widgets = parse_declared_widgets(&raw, "nai.test", &["widgets.publish".to_string()])
            .expect("valid widget");
        assert_eq!(widgets.len(), 1);
        assert_eq!(widgets[0].id, "nai.test.runtime");
        assert_eq!(widgets[0].module_id.as_deref(), Some("nai.test"));
        assert_eq!(widgets[0].primary_channel, "nai.test.status");
    }

    #[test]
    fn extension_widget_rejects_unknown_presentation_and_channel() {
        let mut widget = manifest_widget("nai.test.runtime", &["nai.test.status"]);
        widget["presentation"] = json!(["hologram"]);
        let error = parse_declared_widgets(
            &json!([widget]),
            "nai.test",
            &["widgets.publish".to_string()],
        )
        .unwrap_err();
        assert!(error.contains("presentation"));

        let mut widget = manifest_widget("nai.test.runtime", &["NOT A CHANNEL"]);
        widget["primaryChannel"] = json!("NOT A CHANNEL");
        let error = parse_declared_widgets(
            &json!([widget]),
            "nai.test",
            &["widgets.publish".to_string()],
        )
        .unwrap_err();
        assert!(error.contains("channels"));
    }

    #[test]
    fn published_value_is_scoped_to_declared_channels() {
        let widget = parse_declared_widgets(
            &json!([manifest_widget(
                "nai.test.runtime",
                &["nai.test.status", "nai.test.load"]
            )]),
            "nai.test",
            &["widgets.publish".to_string()],
        )
        .expect("valid widget")
        .remove(0);
        let value = json!({
            "moduleId": "nai.test",
            "widgetId": "nai.test.runtime",
            "state": "measured",
            "label": "ready",
            "channels": { "nai.test.status": "ready", "nai.test.load": 12.5 },
            "messages": ["runtime ready"]
        });
        let parsed = parse_published_value("nai.test", &widget, &value, 1_000).expect("value");
        assert_eq!(parsed.label, "ready");
        assert_eq!(parsed.value, json!("ready"));
        assert_eq!(parsed.channels.len(), 2);
        assert_eq!(parsed.messages, vec!["runtime ready"]);

        let bad = json!({
            "moduleId": "nai.test",
            "widgetId": "nai.test.runtime",
            "channels": { "nai.test.other": 1 }
        });
        assert!(parse_published_value("nai.test", &widget, &bad, 1_000).is_err());
    }

    #[test]
    fn snapshot_is_typed_and_never_fabricates_a_missing_value() {
        let snapshot = snapshot_json(Some(&["hardware.unknown".to_string()]));
        assert_eq!(snapshot["schema"], SNAPSHOT_SCHEMA);
        assert_eq!(snapshot["source"], "lattice");
        assert!(snapshot["widgets"].as_array().unwrap().is_empty());
        assert_eq!(snapshot["missing"][0], "hardware.unknown");
    }

    #[test]
    fn http_surface_is_namespaced_and_reports_its_schema() {
        let mut catalog = Vec::new();
        assert!(serve(&mut catalog, "GET", "/lattice/api/widgets", b""));
        let catalog = String::from_utf8(catalog).expect("utf8");
        assert!(catalog.starts_with("HTTP/1.1 200 OK"));
        assert!(catalog.contains("nai.widgets.catalog.v1"));

        let mut snapshot = Vec::new();
        assert!(serve(
            &mut snapshot,
            "GET",
            "/lattice/api/widgets/snapshot?ids=hardware.cpu",
            b""
        ));
        let snapshot = String::from_utf8(snapshot).expect("utf8");
        assert!(snapshot.starts_with("HTTP/1.1 200 OK"));
        assert!(snapshot.contains("nai.widgets.snapshot.v1"));

        let mut outside = Vec::new();
        assert!(!serve(&mut outside, "GET", "/lattice/api/other", b""));
        assert!(outside.is_empty());
    }

    #[test]
    fn inference_aggregation_uses_completed_events_and_derives_throughput() {
        let now = 1_700_000_000_000u64;
        let logs = vec![json!({
            "timestamp_utc_ms": now - 1_000,
            "payload": {
                "source": "lusi",
                "event": {
                    "eventType": "inference.completed",
                    "providerId": "lusi-qwen",
                    "modelId": "qwen3",
                    "usageOutputTokens": 100,
                    "latencyMs": 2_000,
                    "extras": { "engine": { "version": "1.2.3" } }
                }
            }
        })];
        let aggregate = aggregate_inference(&logs, now, false);
        assert_eq!(aggregate.events, 1);
        assert_eq!(aggregate.completed, 1);
        assert!((aggregate.throughput().unwrap_or_default() - 50.0).abs() < 0.001);
        let value = inference_value(&aggregate, now, "LUSI", "test", "inference.lusi");
        assert_eq!(value.state, "measured");
        assert_eq!(value.label, "50 t/s");
        assert_eq!(value.value, json!(50.0));
    }

    #[test]
    fn empty_inference_is_unavailable_not_a_fabricated_zero() {
        let now = 1_700_000_000_000u64;
        let aggregate = aggregate_inference(&[], now, false);
        assert_eq!(aggregate.events, 0);
        assert_eq!(aggregate.throughput(), None);
        let value = inference_value(&aggregate, now, "LUSI", "test", "inference.lusi");
        assert_eq!(value.state, "unavailable");
        assert_eq!(value.value, Value::Null);
        assert!(
            value
                .detail
                .unwrap_or_default()
                .contains("no LUSI telemetry")
        );
    }

    #[test]
    fn live_lusi_metrics_keep_inference_widget_online_when_idle() {
        let now = 1_700_000_000_000u64;
        let aggregate = aggregate_inference(&[], now, false);
        let lusi_metrics = json!({
            "state": "live",
            "version": "0.8.4",
            "port": 27130,
            "sampledAt": now,
            "npuModels": [{ "model": "AION Instruct", "device": "NPU" }],
            "capabilities": {
                "chat": { "available": true },
                "vision": { "available": true },
                "ocr": { "available": true },
                "beehive": { "available": true, "model": "aion-1.0-instruct" }
            }
        });
        let value = lusi_inference_value(&aggregate, &lusi_metrics, now);
        assert_eq!(value.state, "measured");
        assert_eq!(value.label, "4/4 ready");
        assert!(value.detail.unwrap_or_default().contains("LUSI v0.8.4 online"));

        let hive = beehive_inference_value(&aggregate, &lusi_metrics, now);
        assert_eq!(hive.state, "measured");
        assert_eq!(hive.label, "online");
    }

    #[test]
    fn slow_cold_npu_throughput_formats_fractional_tps_and_ignores_non_token_spans() {
        let now = 1_700_000_000_000u64;
        let logs = vec![
            json!({
                "timestamp_utc_ms": now - 2_000,
                "payload": {
                    "source": "lusi",
                    "event": {
                        "eventType": "model.load",
                        "providerId": "aion-instruct-preview",
                        "modelId": "AION Instruct",
                        "latencyMs": 25_000
                    }
                }
            }),
            json!({
                "timestamp_utc_ms": now - 1_000,
                "payload": {
                    "source": "lusi",
                    "event": {
                        "eventType": "inference.completed",
                        "providerId": "aion-instruct-preview",
                        "modelId": "AION Instruct",
                        "usageOutputTokens": 20,
                        "latencyMs": 60_000
                    }
                }
            }),
        ];
        let aggregate = aggregate_inference(&logs, now, false);
        let value = inference_value(&aggregate, now, "LUSI", "lusi.telemetry", "inference.lusi");
        assert_eq!(value.label, "0.3 t/s");
    }

    #[test]
    fn decode_ms_measures_real_token_generation_and_skips_1_token_probes() {
        let now = 1_700_000_000_000u64;
        let logs = vec![
            json!({
                "timestamp_utc_ms": now - 2_000,
                "payload": {
                    "source": "lusi",
                    "event": {
                        "eventType": "inference.completed",
                        "providerId": "aion-instruct-preview",
                        "modelId": "AION Instruct",
                        "usageOutputTokens": 1,
                        "latencyMs": 1_000,
                        "decodeMs": 1_000
                    }
                }
            }),
            json!({
                "timestamp_utc_ms": now - 1_000,
                "payload": {
                    "source": "lusi",
                    "event": {
                        "eventType": "inference.completed",
                        "providerId": "aion-instruct-preview",
                        "modelId": "AION Instruct",
                        "usageOutputTokens": 30,
                        "latencyMs": 15_000,
                        "extras": { "decodeMs": 1_500 }
                    }
                }
            }),
        ];
        let aggregate = aggregate_inference(&logs, now, false);
        let value = inference_value(&aggregate, now, "LUSI", "lusi.telemetry", "inference.lusi");
        assert_eq!(value.label, "20 t/s");
    }

    #[test]
    fn ingests_lease_events_and_orchestrator_lane_summary() {
        let now = 1_700_000_000_000u64;
        let logs = vec![json!({
            "timestamp_utc_ms": now - 500,
            "payload": {
                "source": "lusi",
                "event": {
                    "eventType": "lease.acquire",
                    "modelId": "tts/supertonic/supertonic-3",
                    "extras": { "device": "cpu:host" }
                }
            }
        })];
        let aggregate = aggregate_inference(&logs, now, false);
        assert_eq!(aggregate.events, 1);
        assert_eq!(aggregate.last_type, "lease.acquire");

        let lusi_metrics = json!({
            "state": "live",
            "version": "0.8.40",
            "port": 27130,
            "sampledAt": now,
            "capabilities": { "tts": { "available": true } },
            "orchestrator": {
                "schema": "lusi.orchestrator.overview/v1",
                "priorityLanes": [{
                    "workload": "tts.synthesis",
                    "label": "TTS Synthesis",
                    "activeModel": "tts/supertonic/supertonic-3",
                    "activeDevice": "cpu:host",
                    "activeProvider": "CPUExecutionProvider"
                }]
            }
        });
        let value = lusi_inference_value(&aggregate, &lusi_metrics, now);
        assert_eq!(value.state, "measured");
        assert!(value.channels.contains_key("inference.lusi.orchestrator_lanes"));
        assert!(value.detail.unwrap_or_default().contains("TTS Synthesis"));
    }
}
