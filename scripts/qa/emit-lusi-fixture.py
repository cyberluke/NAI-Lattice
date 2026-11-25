#!/usr/bin/env python
"""Emit a labelled QA fixture through LUSI's real LatticeTelemetry sink.

This is NOT a production inference and NOT acceptance evidence of a model run.
It exists so the isolated QA host contains events with the exact LUSI payload
shape, letting the LUSI Engine / Beehive Runtime extensions be exercised in a
real browser without inventing metric values in the extension code.

Usage:
  $env:PYTHONPATH = "D:\\_SATIN_AI\\LUSI-public-release\\src"
  python scripts/qa/emit-lusi-fixture.py --endpoint <qa endpoint.json>
"""

from __future__ import annotations

import argparse
import json
import time
import uuid

from nai_lattice_client import NafClient
from lusi.fabric.telemetry import LatticeTelemetry, TelemetryEvent


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--operations", type=int, default=12)
    args = parser.parse_args()

    client = NafClient(
        endpoint_path=args.endpoint,
        app_id="lusi",
        producer_id="lusi.fabric",
    )
    sink = LatticeTelemetry(endpoint_path=args.endpoint, client_factory=lambda: client)
    client.connect()

    emitted: list[str] = []
    now = time.time()
    try:
        for index in range(args.operations):
            operation_id = f"qa-fixture-{uuid.uuid4().hex[:12]}"
            beehive = index % 3 == 0
            provider = "beehive" if beehive else "local-openai"
            model = "qwen2.5-7b" if beehive else "llama-3.1-8b"
            extras = {
                "engineVersion": "beehive-0.7.2" if beehive else "openai-compatible-1.4",
                "engineCommit": "3f5c2a1b0d9e" if beehive else "8a1c4e2f7b3d",
                "nativeOperation": "temporal" if beehive and index % 2 == 0 else "",
                "cache": (
                    {"preprocessing": {"enabled": True, "hits": 7, "misses": 2}}
                    if beehive
                    else None
                ),
                "temporal": (
                    {
                        "totalMs": 1840 + index * 5,
                        "windowsTotal": 12,
                        "coverageFirstPass": 0.91,
                        "coverageWithRetry": 0.97,
                    }
                    if beehive and index % 2 == 0
                    else None
                ),
            }
            extras = {key: value for key, value in extras.items() if value is not None}
            started = TelemetryEvent(
                operation_id=operation_id,
                event_type="inference.started",
                provider_id=provider,
                model_id=model,
                capability="chat",
                request_id=f"qa-req-{index}",
                policy_version="lusi.fabric/v1",
                region="local",
                extras=extras,
            )
            sink.emit(started)
            if index == 5:
                failed = TelemetryEvent(
                    operation_id=operation_id,
                    event_type="inference.failed",
                    provider_id=provider,
                    model_id=model,
                    capability="chat",
                    request_id=f"qa-req-{index}",
                    policy_version="lusi.fabric/v1",
                    error_code="provider_timeout",
                    extras=extras,
                )
                sink.emit(failed)
            else:
                completed = TelemetryEvent(
                    operation_id=operation_id,
                    event_type="inference.completed",
                    provider_id=provider,
                    model_id=model,
                    capability="chat",
                    request_id=f"qa-req-{index}",
                    policy_version="lusi.fabric/v1",
                    region="local",
                    latency_ms=420.0 + index * 37.5,
                    ttft_ms=110.0 + index * 4.25,
                    usage_input_tokens=180 + index * 11,
                    usage_output_tokens=96 + index * 7,
                    extras=extras,
                )
                sink.emit(completed)
            emitted.append(operation_id)
    finally:
        sink.close()

    print(
        json.dumps(
            {
                "fixture": "qa-only",
                "operations": len(emitted),
                "lastEventId": sink.last_event_id,
                "elapsedSeconds": round(time.time() - now, 3),
                "telemetryStatus": sink.status,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
