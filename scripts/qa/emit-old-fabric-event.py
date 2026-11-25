#!/usr/bin/env python
"""Append one labelled, backdated LUSI-shaped QA event to an isolated host.

This is deliberately a QA fixture, not a production inference. It exists to
prove that the extension historical query reads the durable ledger beyond the
recent SSE/ring window.

Usage:
  $env:PYTHONPATH = "D:\\_SATIN_AI\\NAI-Lattice\\packages\\naf-client-py\\src"
  python scripts/qa/emit-old-fabric-event.py --endpoint <qa endpoint.json> --age-hours 2
"""

from __future__ import annotations

import argparse
import json
import time

from nai_lattice_client import NafClient


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--age-hours", type=float, default=2.0)
    args = parser.parse_args()

    client = NafClient(
        endpoint_path=args.endpoint,
        app_id="lusi-qa-old",
        producer_id="lusi.fabric",
    )
    client.connect()
    timestamp_ms = int((time.time() - args.age_hours * 3600) * 1000)
    operation_id = f"qa-historical-{int(time.time())}"
    payload = {
        "message": "inference.completed",
        "source": "lusi",
        "event": {
            "eventType": "inference.completed",
            "operationId": operation_id,
            "providerId": "beehive",
            "modelId": "qwen2.5-7b",
            "capability": "chat",
            "policyVersion": "lusi.fabric/v1",
            "region": "local",
            "latencyMs": 321.0,
            "ttftMs": 88.0,
            "usageInputTokens": 100,
            "usageOutputTokens": 50,
            "extras": {
                "engineVersion": "beehive-qa",
                "engineCommit": "qa-historical",
                "nativeOperation": "temporal",
                "temporal": {
                    "totalMs": 1400,
                    "windowsTotal": 4,
                    "coverageFirstPass": 0.9,
                    "coverageWithRetry": 0.98,
                },
            },
        },
    }
    result = client.event_append(
        "nai.lattice.fabric",
        "inference.completed",
        entity_id=operation_id,
        payload=payload,
        durability="durable",
        timestamp_utc_ms=timestamp_ms,
    )
    client.close()
    print(
        json.dumps(
            {
                "fixture": "qa-historical-only",
                "operationId": operation_id,
                "timestampUtcMs": timestamp_ms,
                "result": result,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
