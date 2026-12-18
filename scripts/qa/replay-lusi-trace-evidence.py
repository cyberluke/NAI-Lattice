#!/usr/bin/env python
"""Replay real LUSI trace evidence into an isolated Lattice host.

The evidence file is the archived LUSI 0.7.2 ``lattice-trace`` read:
15 spans and 6 point events for one trace, with original trace/span/parent
identities. This script only re-appends those records through the public
NAF/1 ``event.append`` surface; it never writes a ledger file directly.

Usage:
  $env:PYTHONPATH = "D:\\_SATIN_AI\\NAI-Lattice\\packages\\naf-client-py\\src"
  python scripts/qa/replay-lusi-trace-evidence.py `
    --endpoint D:\\...\\.qa\\p0-ledger\\v1\\endpoint.json `
    --evidence D:\\_SATIN_AI\\LUSI-public-release\\docs\\internal\\archive\\docs\\evidence\\lattice-trace-0.7.2.json `
    --trace-id a7a667e343fb79357ecae748501e58a9
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from nai_lattice_client import NafClient

SCHEMA = "lusi.execution.telemetry/v1"
SCHEMA_VERSION = "1.0.0"
NAMESPACE = "nai.lattice.fabric"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--evidence", required=True)
    parser.add_argument("--trace-id", required=True)
    parser.add_argument("--new-trace-id", default="")
    parser.add_argument("--span-only", action="store_true")
    parser.add_argument("--base-ms", type=int, default=0)
    parser.add_argument("--operation-prefix", default="replay-lusi-0.7.2")
    args = parser.parse_args()

    evidence = json.loads(Path(args.evidence).read_text(encoding="utf-8"))
    records = evidence.get("spans") or []
    if not records:
        raise SystemExit("evidence has no spans")
    base_ms = args.base_ms or int((time.time() - 120) * 1000)

    client = NafClient(
        endpoint_path=args.endpoint,
        app_id="lusi-replay",
        producer_id="lusi.fabric",
    )
    client.connect()
    appended = []
    trace_id = args.new_trace_id or args.trace_id
    try:
        for index, record in enumerate(records):
            if record.get("traceId") != args.trace_id:
                continue
            if args.span_only and not (record.get("spanId") or ""):
                continue
            trace_id = args.new_trace_id or args.trace_id
            event_type = record.get("eventType") or "lusi.span"
            span_id = record.get("spanId") or ""
            parent_span_id = record.get("parentSpanId") or ""
            operation = record.get("operation") or event_type
            component = record.get("component") or "lusi.fabric"
            status = record.get("status") or "ok"
            duration_ms = record.get("durationMs")
            ts_ms = base_ms + index
            operation_id = f"{args.operation_prefix}:{trace_id}:{span_id or index}"
            extras = {
                "span_id": span_id,
                "parent_span_id": parent_span_id,
                "operation": operation,
                "span_kind": record.get("spanKind") or "",
                "duration_ms": duration_ms,
                "status": status,
                "component": component,
                "event_id": record.get("eventId"),
                "runtime_sequence": record.get("runtimeSequence"),
            }
            extras = {key: value for key, value in extras.items() if value not in (None, "")}
            event = {
                "schemaVersion": SCHEMA,
                "producer": "lusi-engine",
                "operationId": operation_id,
                "eventType": event_type,
                "traceId": trace_id,
                "spanId": span_id,
                "parentSpanId": parent_span_id,
                "spanKind": record.get("spanKind") or "",
                "operation": operation,
                "component": component,
                "status": status,
                "durationMs": duration_ms,
                "tsMs": ts_ms,
                "extras": extras,
            }
            payload = {
                "schema": SCHEMA,
                "schema_version": SCHEMA_VERSION,
                "producer": "lusi-engine",
                "message": event_type,
                "source": "lusi",
                "level": "error" if status in {"error", "failed"} else "info",
                "component": component,
                "trace_id": trace_id,
                "ts_ms": ts_ms,
                "extras": extras,
                "event": event,
            }
            result = client.event_append(
                NAMESPACE,
                event_type,
                entity_id=f"entity://lusi-operation/{operation_id}",
                payload=payload,
                correlation_id=trace_id,
                timestamp_utc_ms=ts_ms,
                durability="durable",
                idempotency_key=f"{args.operation_prefix}:{trace_id}:{span_id or index}:{event_type}",
            )
            appended.append(
                {
                    "index": index,
                    "eventType": event_type,
                    "spanId": span_id or None,
                    "parentSpanId": parent_span_id or None,
                    "result": result,
                }
            )
    finally:
        client.close()

    print(
        json.dumps(
            {
                "schema": "nai.lusi.traceReplay.v1",
                "traceId": trace_id,
                "sourceTraceId": args.trace_id,
                "spanOnly": args.span_only,
                "records": len(records),
                "appended": len(appended),
                "baseMs": base_ms,
                "results": appended,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

