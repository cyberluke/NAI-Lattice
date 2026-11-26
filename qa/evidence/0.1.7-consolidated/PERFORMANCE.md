# 0.1.7 performance notes

Measured on the same workstation/data drive (`D:`) as the 0.1.6 baseline. These
are acceptance measurements, not universal claims.

## Persistent graph — 100,000 unrelated events

Prior 0.1.6 gate: ingest 1,755 ms; `trace_view` p50 26 µs / p99 76.9 µs;
forward/reverse adjacency p99 673/836 µs; reopen 16 ms.

0.1.7 consolidated gate (`graph-scale-100k.log`):

| Metric | 0.1.6 baseline | 0.1.7 | Change |
|---|---:|---:|---:|
| Ingest | 1,755 ms | 273 ms | −84.4% |
| `trace_view` p50 | 26 µs | 9.2 µs | −64.6% |
| `trace_view` p99 | 76.9 µs | 21.0 µs | −72.7% |
| Forward adjacency p99 | 673 µs | 347.8 µs | −48.3% |
| Reverse adjacency p99 | 836 µs | 316.7 µs | −62.1% |
| Reopen | 16 ms | 10 ms | −37.5% |

Graph invariants held: 100,003 events, 7 nodes, 4 edges, state `READY`; the
unrelated emitter-health stream advanced the cursor without creating graph
objects.

## Durable temporal — 10,000,000 events

The 0.1.6 baseline was 121.19 s ingest (82,517 events/s), 2.770 GB DB,
178.0 s recovery, 15-minute window p50 7.73 ms / p99 13.22 ms.

The 0.1.7 consolidated D: run (`scale-10m-d.log`) completed ingest in
**95.19 s = 105,056 events/s** (+27.3% throughput, −21.5% wall time) and
produced a **2.770 GB** database. Cold recovery was still running after
~15 minutes of observation and was stopped; the 0.1.6 178 s recovery is not
reproduced, so recovery completion and cold-query latency remain an open
performance/acceptance item, not a claimed improvement. Ingest-only comparison
is valid; do not infer recovery from it.

## Hardware telemetry

`/lattice/api/host-metrics` returned measured CPU, NVIDIA and Intel GPU values
on the acceptance host. Intel GPU exposes a 101 GiB unified memory budget
(108,521,603,072 bytes) and 102 GiB capacity (109,326,909,440 bytes). No NPU is
present on this workstation; NPU rendering is covered by the fixture-based
dashboard test, not by a live device.

## WebView2 docking

Compound group merge, float/redock and extension tab move kept the frame at
60 Hz p50 (16.7 ms), with no dropped-frame outliers in the action windows and
three extension iframes still mounted. The full audit JSON is
`qa/evidence/0.1.7-consolidated/dock-audit.json`.


## 1M calibration

`scale-1m.log` (same test, `NAI_SCALE_EVENTS=1000000`, D: NVMe): ingest
10.66 s = 93,772 events/s, DB 276.1 MB after ingest / 274.3 MB after recover,
recovery 4.84 s, warm window p50 817 µs / p99 2.25 ms, cold query 1.80 ms.
This confirms durable recovery and query paths work at 1M; the 10M cold
recovery remains the open scale item.
