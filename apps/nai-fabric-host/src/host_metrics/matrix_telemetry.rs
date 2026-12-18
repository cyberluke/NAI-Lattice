//! Bounded, file-fed matrix-kernel telemetry projection.
//!
//! This is a projection, not an authoritative telemetry database. A cooperating
//! A cooperating runtime (CyberLuke's BEEHIVE, LUSI, MNN and OpenVINO) writes bounded
//! `nai.matrix.telemetry.v1` JSONL records to
//! `%LOCALAPPDATA%\NAI\Lattice\telemetry\matrix-kernels.jsonl` (or the path in
//! `NAI_LATTICE_MATRIX_TELEMETRY`). Lattice reads a bounded tail, aggregates up
//! to [`MAX_BUCKETS`] buckets, and surfaces provenance plus explicit gaps.
//!
//! This avoids per-operation events in the dashboard and never fabricates a
//! bucket when the producer is absent.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::time::Instant;

use serde_json::{json, Value};

const CONTRACT: &str = "nai.matrix.telemetry.v1";
const MAX_BYTES: u64 = 512 * 1024;
const MAX_LINES: usize = 4096;
const MAX_BUCKETS: usize = 96;

#[derive(Debug, Clone, Default)]
struct Bucket {
    key: String,
    runtime: Option<String>,
    build: Option<String>,
    backend: Option<String>,
    device: Option<String>,
    model: Option<String>,
    operator: Option<String>,
    m: Option<u64>,
    n: Option<u64>,
    k: Option<u64>,
    batch: Option<u64>,
    sequence: Option<u64>,
    quantization: Option<String>,
    activation: Option<String>,
    layout: Option<String>,
    kernel: Option<String>,
    isa: Option<String>,
    phase: Option<String>,
    invocations: u64,
    duration_ms: f64,
    fallback_reason: Option<String>,
    packing_ms: f64,
    estimated_flops: Option<f64>,
    estimated_bytes: Option<f64>,
}

#[derive(Debug, Default)]
struct Report {
    state: &'static str,
    reason: Option<String>,
    source: String,
    buckets: Vec<Bucket>,
    total_invocations: u64,
    total_duration_ms: f64,
    produced_at: Option<u64>,
    invalid_lines: usize,
    truncated: bool,
    sample_duration_ms: f64,
}

/// The JSON block for `cpu.matrix` and the evidence-backed matrix
/// opportunities derived from the same bounded aggregation.
pub(crate) struct MatrixReport {
    pub(crate) json: Value,
    pub(crate) opportunities: Vec<Value>,
}

pub(crate) fn report() -> MatrixReport {
    let started = Instant::now();
    let path = telemetry_path();
    let mut report = read_report(path.as_deref());
    report.sample_duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    let total = report.total_duration_ms;
    let mut opportunities = matrix_opportunities(&report.buckets, total);
    opportunities.sort_by(|left, right| {
        let left_share = left
            .get("sharePct")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let right_share = right
            .get("sharePct")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        right_share.total_cmp(&left_share)
    });
    opportunities.truncate(3);

    let buckets: Vec<Value> = report
        .buckets
        .iter()
        .map(|bucket| {
            let share = if total > 0.0 {
                bucket.duration_ms / total * 100.0
            } else {
                0.0
            };
            json!({
                "key": bucket.key,
                "runtime": bucket.runtime,
                "build": bucket.build,
                "backend": bucket.backend,
                "device": bucket.device,
                "model": bucket.model,
                "operator": bucket.operator,
                "m": bucket.m,
                "n": bucket.n,
                "k": bucket.k,
                "batch": bucket.batch,
                "sequence": bucket.sequence,
                "quantization": bucket.quantization,
                "activation": bucket.activation,
                "layout": bucket.layout,
                "kernel": bucket.kernel,
                "isa": bucket.isa,
                "phase": bucket.phase,
                "invocations": bucket.invocations,
                "durationMs": bucket.duration_ms,
                "fallbackReason": bucket.fallback_reason,
                "packingMs": bucket.packing_ms,
                "estimatedFlops": bucket.estimated_flops,
                "estimatedBytes": bucket.estimated_bytes,
                "sharePct": share,
            })
        })
        .collect();

    let state = if report.truncated || report.invalid_lines > 0 {
        "partial"
    } else {
        report.state
    };
    let json = json!({
        "state": state,
        "contract": CONTRACT,
        "source": report.source,
        "reason": report.reason,
        "sampledAt": crate::now_unix_ms(),
        "sampleDurationMs": report.sample_duration_ms,
        "producedAt": report.produced_at,
        "invalidLines": report.invalid_lines,
        "truncated": report.truncated,
        "buckets": buckets,
        "totals": {
            "invocations": report.total_invocations,
            "durationMs": report.total_duration_ms,
            "generatedAt": report.produced_at,
        },
    });

    MatrixReport {
        json,
        opportunities,
    }
}

fn telemetry_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("NAI_LATTICE_MATRIX_TELEMETRY") {
        let path = PathBuf::from(path);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|root| root.join("NAI").join("Lattice").join("telemetry").join("matrix-kernels.jsonl"))
}

fn read_report(path: Option<&std::path::Path>) -> Report {
    let mut report = Report {
        state: "unavailable",
        source: "producer-file".to_string(),
        ..Report::default()
    };
    let Some(path) = path else {
        report.reason = Some("LOCALAPPDATA is unavailable; no matrix telemetry path".to_string());
        return report;
    };
    report.source = format!("producer-file:{}", path.display());
    if !path.exists() {
        report.reason = Some(format!(
            "No matrix telemetry producer file at {}; no buckets are synthesized",
            path.display()
        ));
        return report;
    }
    let tail = match read_tail(path) {
        Ok(tail) => tail,
        Err(error) => {
            report.reason = Some(format!("Matrix telemetry file could not be read: {error}"));
            return report;
        }
    };

    let mut buckets: BTreeMap<String, Bucket> = BTreeMap::new();
    let mut lines = 0usize;
    for line in tail.lines() {
        if lines >= MAX_LINES {
            report.truncated = true;
            break;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        lines += 1;
        let record: Value = match serde_json::from_str(line) {
            Ok(record) => record,
            Err(_) => {
                report.invalid_lines += 1;
                continue;
            }
        };
        if record.get("schema").and_then(Value::as_str) != Some(CONTRACT) {
            report.invalid_lines += 1;
            continue;
        }
        let Some(bucket) = parse_bucket(&record) else {
            report.invalid_lines += 1;
            continue;
        };
        if let Some(produced_at) = record.get("producedAt").and_then(Value::as_u64) {
            report.produced_at = Some(report.produced_at.map_or(produced_at, |old| old.max(produced_at)));
        }
        let key = bucket.key.clone();
        if let Some(existing) = buckets.get_mut(&key) {
            existing.invocations = existing.invocations.saturating_add(bucket.invocations);
            existing.duration_ms += bucket.duration_ms;
            existing.packing_ms += bucket.packing_ms;
            if bucket.fallback_reason.is_some() {
                existing.fallback_reason = bucket.fallback_reason;
            }
            if bucket.kernel.is_some() {
                existing.kernel = bucket.kernel;
            }
            if bucket.isa.is_some() {
                existing.isa = bucket.isa;
            }
        } else if buckets.len() < MAX_BUCKETS {
            buckets.insert(key, bucket);
        } else {
            report.truncated = true;
        }
    }

    if buckets.is_empty() {
        report.state = "unavailable";
        report.reason = Some(format!(
            "Producer file {} contains no valid {CONTRACT} records",
            path.display()
        ));
        return report;
    }

    report.state = "measured";
    report.buckets = buckets.into_values().collect();
    report.total_invocations = report.buckets.iter().map(|bucket| bucket.invocations).sum();
    report.total_duration_ms = report.buckets.iter().map(|bucket| bucket.duration_ms).sum();
    if report.total_duration_ms <= 0.0 {
        report.state = "partial";
        report.reason = Some("Producer records expose zero measured duration".to_string());
    }
    report
}

fn read_tail(path: &std::path::Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    let start = length.saturating_sub(MAX_BYTES);
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let mut bytes = Vec::with_capacity((length - start).min(MAX_BYTES) as usize);
    file.read_to_end(&mut bytes)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if start > 0 {
        if let Some(first_newline) = text.find('\n') {
            text.drain(..=first_newline);
        }
    }
    Ok(text)
}

fn parse_bucket(record: &Value) -> Option<Bucket> {
    let runtime = record.get("runtime").and_then(Value::as_object);
    let model = record.get("model").and_then(Value::as_object);
    let quantization = record.get("quantization").and_then(Value::as_object);
    let layout = record.get("layout").and_then(Value::as_object);
    let kernel = record.get("kernel").and_then(Value::as_object);
    let shape = record.get("shape").and_then(Value::as_object);

    let runtime_id = runtime
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .map(clean);
    let build = runtime
        .and_then(|value| value.get("build"))
        .and_then(Value::as_str)
        .map(clean);
    let backend = record.get("backend").and_then(Value::as_str).map(clean);
    let device = record.get("device").and_then(Value::as_str).map(clean);
    let model_id = model
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .map(clean);
    let operator = record.get("operator").and_then(Value::as_str).map(clean);
    let m = shape.and_then(|value| value.get("m")).and_then(Value::as_u64);
    let n = shape.and_then(|value| value.get("n")).and_then(Value::as_u64);
    let k = shape.and_then(|value| value.get("k")).and_then(Value::as_u64);
    let batch = record.get("batch").and_then(Value::as_u64);
    let sequence = record.get("sequence").and_then(Value::as_u64);
    let weight_quant = quantization
        .and_then(|value| value.get("weights"))
        .and_then(Value::as_str)
        .map(clean);
    let activation = quantization
        .and_then(|value| value.get("activation"))
        .and_then(Value::as_str)
        .map(clean);
    let weight_layout = layout
        .and_then(|value| value.get("weights"))
        .and_then(Value::as_str)
        .map(clean);
    let kernel_id = kernel
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .map(clean);
    let isa = kernel
        .and_then(|value| value.get("isa"))
        .and_then(Value::as_str)
        .map(clean);
    let phase = kernel
        .and_then(|value| value.get("phase"))
        .and_then(Value::as_str)
        .or_else(|| record.get("phase").and_then(Value::as_str))
        .map(clean);
    let invocations = record.get("invocations").and_then(Value::as_u64)?;
    let duration_ms = record.get("durationMs").and_then(Value::as_f64)?;
    if !duration_ms.is_finite() || duration_ms < 0.0 {
        return None;
    }
    let fallback_reason = record
        .get("fallbackReason")
        .and_then(Value::as_str)
        .map(clean);
    let packing_ms = record
        .get("packingMs")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .unwrap_or(0.0);
    let estimated_flops = record
        .get("estimatedFlops")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0);
    let estimated_bytes = record
        .get("estimatedBytes")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0);

    let key = [
        runtime_id.as_deref().unwrap_or("unknown-runtime"),
        build.as_deref().unwrap_or("unknown-build"),
        backend.as_deref().unwrap_or("unknown-backend"),
        device.as_deref().unwrap_or("unknown-device"),
        model_id.as_deref().unwrap_or("unknown-model"),
        operator.as_deref().unwrap_or("unknown-operator"),
        &m.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
        &n.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
        &k.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
        &batch.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
        weight_quant.as_deref().unwrap_or("-"),
        activation.as_deref().unwrap_or("-"),
        weight_layout.as_deref().unwrap_or("-"),
        kernel_id.as_deref().unwrap_or("-"),
        phase.as_deref().unwrap_or("-"),
    ]
    .join("|");

    Some(Bucket {
        key: key.chars().take(240).collect(),
        runtime: runtime_id,
        build,
        backend,
        device,
        model: model_id,
        operator,
        m,
        n,
        k,
        batch,
        sequence,
        quantization: weight_quant,
        activation,
        layout: weight_layout,
        kernel: kernel_id,
        isa,
        phase,
        invocations,
        duration_ms,
        fallback_reason,
        packing_ms,
        estimated_flops,
        estimated_bytes,
    })
}

fn clean(value: &str) -> String {
    value.trim().chars().take(120).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_and_aggregates_bounded_buckets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("matrix.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "schema": CONTRACT,
                "producedAt": 1234,
                "runtime": {"id": "cyberlukes-beehive", "build": "test-build"},
                "backend": "cpu",
                "device": "Intel Core Ultra 9 285K",
                "model": {"id": "test-model"},
                "operator": "gemv",
                "shape": {"m": 1, "n": 4096, "k": 4096},
                "batch": 1,
                "quantization": {"weights": "Q8_0", "activation": "scalar"},
                "layout": {"weights": "native"},
                "kernel": {"id": "generic_q8_0", "isa": "avx2", "phase": "decode"},
                "invocations": 10,
                "durationMs": 80.0,
                "packingMs": 12.0,
                "estimatedFlops": 1000.0,
                "estimatedBytes": 2000.0
            })
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            json!({
                "schema": CONTRACT,
                "producedAt": 1240,
                "runtime": {"id": "cyberlukes-beehive", "build": "test-build"},
                "backend": "cpu",
                "device": "Intel Core Ultra 9 285K",
                "model": {"id": "test-model"},
                "operator": "gemv",
                "shape": {"m": 1, "n": 4096, "k": 4096},
                "batch": 1,
                "quantization": {"weights": "Q8_0", "activation": "f32"},
                "layout": {"weights": "repack4x8"},
                "kernel": {"id": "wukong_q8_0_avx2_4x8", "isa": "avx2", "phase": "decode"},
                "invocations": 10,
                "durationMs": 20.0
            })
        )
        .unwrap();
        drop(file);

        let report = read_report(Some(&path));
        assert_eq!(report.state, "measured");
        assert_eq!(report.buckets.len(), 2);
        assert_eq!(report.total_invocations, 20);
        assert!((report.total_duration_ms - 100.0).abs() < f64::EPSILON);
        assert_eq!(report.produced_at, Some(1240));
        let opportunities = matrix_opportunities(&report.buckets, report.total_duration_ms);
        assert!(opportunities.iter().any(|entry| {
            entry.get("kind").and_then(Value::as_str) == Some("matrix-kernel")
        }));
    }

    #[test]
    fn missing_producer_is_an_explicit_gap() {
        let dir = tempfile::tempdir().unwrap();
        let report = read_report(Some(&dir.path().join("missing.jsonl")));
        assert_eq!(report.state, "unavailable");
        assert!(report.buckets.is_empty());
        assert!(report.reason.unwrap_or_default().contains("No matrix telemetry"));
    }
}

fn matrix_opportunities(buckets: &[Bucket], total_duration_ms: f64) -> Vec<Value> {
    if total_duration_ms <= 0.0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for bucket in buckets {
        let share = bucket.duration_ms / total_duration_ms * 100.0;
        if share < 5.0 {
            continue;
        }
        let operator = bucket.operator.as_deref().unwrap_or("matrix").to_lowercase();
        let kernel = bucket.kernel.as_deref().unwrap_or("").to_lowercase();
        let activation = bucket.activation.as_deref().unwrap_or("").to_lowercase();
        let title = format!(
            "{} {}×{}×{} · {}",
            bucket.operator.as_deref().unwrap_or("matrix"),
            bucket.m.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
            bucket.n.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
            bucket.k.map(|v| v.to_string()).unwrap_or_else(|| "-".into()),
            bucket.kernel.as_deref().unwrap_or("kernel not reported")
        );
        if let Some(reason) = bucket.fallback_reason.as_deref() {
            out.push(json!({
                "id": format!("matrix.fallback.{}", bucket.key.chars().take(60).collect::<String>()),
                "title": format!("Kernel fallback: {title}"),
                "classification": "observed",
                "kind": "matrix-fallback",
                "evidence": format!("{share:.1}% of measured matrix time; fallback: {reason}"),
                "impact": "Fallback execution may be avoidable for this shape; compare an eligible specialized kernel.",
                "source": "nai.matrix.telemetry.v1 producer",
                "sharePct": share,
            }));
            continue;
        }
        if (kernel.contains("generic") || kernel.contains("native") || kernel.contains("scalar"))
            && share >= 10.0
        {
            out.push(json!({
                "id": format!("matrix.generic.{}", bucket.key.chars().take(60).collect::<String>()),
                "title": format!("Generic kernel selected: {title}"),
                "classification": "suspected",
                "kind": "matrix-kernel",
                "evidence": format!("{share:.1}% of measured matrix time uses {kernel}"),
                "impact": "Compare against an eligible AVX2/VNNI or specialized kernel for this exact shape.",
                "source": "nai.matrix.telemetry.v1 producer",
                "sharePct": share,
            }));
        } else if (activation.contains("scalar") || activation.contains("fallback"))
            && matches!(operator.as_str(), "gemv" | "gemm" | "matmul")
            && share >= 10.0
        {
            out.push(json!({
                "id": format!("matrix.quant.{}", bucket.key.chars().take(60).collect::<String>()),
                "title": format!("Scalar activation quantization: {title}"),
                "classification": "suspected",
                "kind": "matrix-quantization",
                "evidence": format!("{share:.1}% of measured matrix time reports activation={activation}"),
                "impact": "Vectorized activation conversion or a fused quantization path may reduce this bucket.",
                "source": "nai.matrix.telemetry.v1 producer",
                "sharePct": share,
            }));
        } else if operator == "gemm"
            && bucket.m.unwrap_or(u64::MAX) <= 4
            && share >= 10.0
        {
            out.push(json!({
                "id": format!("matrix.small-batch.{}", bucket.key.chars().take(60).collect::<String>()),
                "title": format!("Small-batch GEMM: {title}"),
                "classification": "suspected",
                "kind": "matrix-shape",
                "evidence": format!("{share:.1}% of measured matrix time at M={}", bucket.m.unwrap_or(0)),
                "impact": "A GEMV or packed small-batch kernel may fit this decode shape better.",
                "source": "nai.matrix.telemetry.v1 producer",
                "sharePct": share,
            }));
        } else if bucket.packing_ms / bucket.duration_ms.max(0.001) >= 0.2 && share >= 5.0 {
            out.push(json!({
                "id": format!("matrix.packing.{}", bucket.key.chars().take(60).collect::<String>()),
                "title": format!("Packing overhead: {title}"),
                "classification": "suspected",
                "kind": "matrix-packing",
                "evidence": format!("{:.1} ms packing across {share:.1}% of matrix time", bucket.packing_ms),
                "impact": "Repeated layout conversion or weight repacking may be avoidable with a resident packed layout.",
                "source": "nai.matrix.telemetry.v1 producer",
                "sharePct": share,
            }));
        }
    }
    out
}
