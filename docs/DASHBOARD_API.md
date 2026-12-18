# Lattice dashboard API v1 (frozen contract)

Status: **frozen for the M1 batch** (2026-11-24). Owner: NAI-Lattice.
Consumers: `packages/lattice-dashboard` (Vue/Dockview shell), NAI OS WebView2 embed,
`mcp-nai-lattice` log methods.

This document is authoritative for endpoint shape. Both the Rust producer
(`apps/nai-fabric-host/src/lattice_query.rs`, `lattice_broker.rs`) and the Vue
consumer code against it. Changes require a schema version bump.

## 0. Invariants

- Loopback only. Same Host/Origin guard as the rest of the control plane.
- No tokens in URLs. No wildcard CORS. Responses are `application/json`,
  `Cache-Control: no-store`.
- Every count is measured from real records. An unknown value is `null`, never a
  synthesized zero.
- Bounded work per request: no endpoint may scan an unbounded ledger in one call.
  `scanned` and `hasMore` make the bound visible.

## 1. `GET /lattice/api/summary`

Stable compact payload for a NAI OS toolbar/status indicator and the shell header.
Cheap: bounded recent window only.

```json
{
  "schema": 1,
  "generatedAt": 1764000000000,
  "window": 2000,
  "levels": { "info": 1800, "error": 3 },
  "errors": 11,
  "components": { "nai-os.observability": 1200 },
  "distinctTraceIds": 42,
  "stream": {
    "activeSseClients": 2,
    "maxSseClients": 24,
    "pushTotal": 981,
    "subscribers": 2,
    "brokerScansTotal": 981,
    "lastScanUnixMs": 1764000000000,
    "droppedTotal": 0
  },
  "health": {
    "state": "healthy",
    "detail": null,
    "lastError": null,
    "sinceUnixMs": 1763999000000,
    "uptimeMs": 1000000
  },
  "version": {
    "host": "0.1.3",
    "dashboard": "0.1.0",
    "protocolMin": 1,
    "protocolMax": 1,
    "storageSchema": 1
  },
  "features": ["activation", "execution_chain_api", "extensions_api", "fabric_log_projection", "gpu_metrics", "host_metrics", "shutdown_if_idle", "maintenance_api", "search_api", "signal_api", "signal_stream", "signal_pins", "signal_renderer", "sse_resume", "storage_api", "topology_api"]
}
```

`storage` (present once `storage_api` is advertised; read-only):

```json
"storage": {
  "schema": 1,
  "root": "C:\\Users\\me\\AppData\\Local\\NAI\\Lattice\\v1",
  "base": "C:\\Users\\me\\AppData\\Local\\NAI\\Lattice",
  "budgetBytes": 536870912000,
  "usedBytes": 123456789,
  "freeBytes": 901234567890,
  "reserveBytes": 337000000000,
  "pressure": "normal",
  "classes": {
    "ledger": 100, "cas": 200, "hot": 300, "search": 400,
    "vector": 500, "readModels": 600, "logs": 700,
    "backups": 800, "audit": 900
  },
  "retention": { "logsDays": 30, "auditDays": 90, "backupDays": 14, "runtimeKeep": 2 },
  "lastPrune": { "runUnixMs": 1764000000000, "bytesFreed": 12345 }
}
```

`budgetBytes = max(512 MiB, freeBytes − reserveBytes)` with
`reserveBytes = max(20 GiB, 15% of the volume's free bytes)`;
`pressure` is `critical` when `usedBytes > budgetBytes`, `elevated` at
≥ 90% of the budget, otherwise `normal`. If the volume cannot be queried, the
three byte fields are `null` and `pressure` is `"unknown"`. Class sizes are real
directory sizes; a missing class is `0`, never omitted. `lastPrune` is `null`
when no audit record exists. An additive `pins` field may appear:
`{count, versions[, error]}` for runtime versions pinned against pruning. The
same payload is returned by `runtime.storage.status`.

`attention` (additive, present on hosts that compute the canonical findings
block; no schema bump):

```json
"attention": {
  "schema": 1,
  "level": "critical",
  "headline": "Storage over budget",
  "counts": { "critical": 1, "warning": 0, "notice": 0 },
  "generatedAt": 1795842720333,
  "findings": [
    {
      "id": "storage.pressure",
      "severity": "critical",
      "source": "storage",
      "title": "Storage over budget",
      "detail": "1.27 GiB used against the 512 MiB headroom budget (253%); the volume has 5.67 GiB free, below the 20.00 GiB reserve, so the budget is clamped to the 512 MiB floor; no prune audit record exists.",
      "panel": "storage",
      "sinceUnixMs": 1795842096119,
      "observedAtUnixMs": 1795842720333,
      "evidence": {
        "pressure": "critical",
        "usedBytes": 1360496307,
        "budgetBytes": 536870912,
        "freeBytes": 6092337152,
        "reserveBytes": 21474836480,
        "lastPruneRunUnixMs": null
      }
    }
  ]
}
```

`attention` is a **condition** surface, not a log-volume counter. Only measured
subsystem states become findings today: `storage.pressure`
(`critical` → critical, `elevated` → warning) and `health.state`
(`failed`/`unhealthy`/`error` → critical, `degraded`/`draining` → warning,
`starting` → notice). `level` is the worst finding; `ok` means no finding.
`sinceUnixMs` is the first time **this host process** observed the finding (it is
not a persisted incident start), and `observedAtUnixMs` is the current
measurement. `panel` names the dashboard module that owns the condition and is
the deep-link target. The raw warn/error record count stays in `errors` and must
not be labelled “issues”. A level edge appends exactly one `log.record` with
component `lattice.attention` so the shared ledger carries the transition.

## 2. `GET /lattice/api/query`

Server-side typed historical query. This is the **source of truth** for search;
the UI table is a view over these pages. Deterministic ordering by
`runtime_sequence`.

Query parameters:

| Param | Type | Default | Meaning |
|---|---|---|---|
| `level` | enum | – | minimum level: `trace|debug|info|warn|error` |
| `component` | string | – | exact component |
| `trace` | string | – | exact `trace_id` |
| `q` | string | – | case-insensitive substring over `message` |
| `since_ms` | u64 | – | inclusive `timestamp_utc_ms` lower bound |
| `until_ms` | u64 | – | inclusive `timestamp_utc_ms` upper bound |
| `after` | u64 | 0 | exclusive `runtime_sequence` cursor |
| `limit` | int | 200 | 1..=1000 |
| `scan_budget` | int | 200000 | max ledger events examined this call (1..=500000) |

Response:

```json
{
  "schema": 1,
  "hits": [ { "runtime_sequence": 123, "timestamp_utc_ms": 1764000000000,
              "level": "info", "component": "x", "trace_id": "t",
              "message": "...", "extras": {} } ],
  "count": 200,
  "nextAfter": 4567,
  "hasMore": true,
  "exhausted": false,
  "scanned": 200000,
  "budgetHit": true,
  "order": "asc",
  "generatedAt": 1764000000000
}
```

- `hits` are ordered oldest → newest (ascending `runtime_sequence`) so a client can
  append pages without re-sorting.
- `nextAfter` is the last delivered `runtime_sequence` (null when none).
  When the scan stops on `scan_budget` before any matching record, it is the
  last examined `runtime_sequence` instead, so a filtered page can still make
  progress; it is null only when nothing was delivered and nothing remains.
- `hasMore` is true when the budget was hit before the ledger end; continue with
  `after=nextAfter`.
- `exhausted` is true when the scan reached the current ledger end.
- Filtering happens before pagination: a page contains up to `limit` matching
  records, and `scanned` counts examined records.

### 2.1 `GET /lattice/api/aggregate`

Exact bucketed aggregation over the materialized multi-dimensional index. The
host picks the temporal resolution from the requested window and display
density; raw events are never transported for chart aggregation.

| Param | Type | Default | Meaning |
|---|---|---|---|
| `since_ms` | i64 | `until_ms - 15m` | inclusive source-time lower bound |
| `until_ms` | i64 | now | inclusive source-time upper bound |
| `bucket_ms` | i64 | auto | 1s..=1d; auto keeps at most 240 buckets |
| `component`, `namespace`, `event_type`, `operation` | string | – | exact filters |
| `level` / `level_min` | enum | – | minimum severity |
| `group_by` | enum | – | `component`, `level`, `event_type`, `operation`, … |

Response schema `nai.lattice.aggregate.v1`:

```json
{
  "schema": "nai.lattice.aggregate.v1",
  "source": "multi_dim_index",
  "window": { "since_ms": 0, "until_ms": 600000, "bucket_ms": 60000 },
  "projection": { "applied_sequence": 123, "ledger_high_water": 123, "state": "READY" },
  "exact": true,
  "truncated": false,
  "total": 42,
  "error_count": 3,
  "warn_count": 5,
  "error_rate": 0.0714,
  "late_events": 1,
  "latency": null,
  "latency_unavailable_reason": "canonical events do not index a duration field yet",
  "buckets": [
    { "bucket_start_ms": 0, "bucket_end_ms": 60000, "count": 40,
      "error_count": 3, "warn_count": 5, "late_count": 0,
      "first_ts_ms": 1, "last_ts_ms": 59999, "observed": true },
    { "bucket_start_ms": 60000, "bucket_end_ms": 120000, "count": 0,
      "error_count": 0, "warn_count": 0, "late_count": 0,
      "first_ts_ms": null, "last_ts_ms": null, "observed": false }
  ],
  "groups": [ { "key": "comp-a", "count": 40, "error_count": 3 } ]
}
```

Semantics:

- Every bucket in `[since_ms, until_ms]` is present, including explicit zero
  buckets (`observed: false`). A partial first/last bucket is represented at its
  aligned start.
- `total` / `error_count` / `warn_count` are exact materialized-index counts,
  not samples. `error_rate = error_count / total` (0 when total is 0).
- A late event (ingested after its source bucket closed) is counted in its
  source-time bucket and surfaced in `late_count` / `late_events`.
- `projection.state` is `READY` only when the index cursor reached the ledger
  high-water at request time; otherwise `CATCHING_UP`. The response is never
  labelled current while the projection is behind.
- `truncated: true` means the requested bucket count exceeded the 2000-bucket
  bound (choose a coarser `bucket_ms`) or the 32-group cap. Totals remain exact.
- `latency` is null until canonical events index a duration field; no sampled or
  guessed percentile is returned in its place.

## 3. `GET /lattice/api/traces`

Real request→response grouping from correlation fields, not client-side guessing.

```json
{
  "schema": 1,
  "window": 4000,
  "traces": [{
    "traceId": "abc",
    "firstTs": 1764000000000,
    "lastTs": 1764000001200,
    "durationMs": 1200,
    "state": "closed",
    "terminal": "completed",
    "ok": true,
    "spans": [{ "ts": 1764000000000, "kind": "request|tool|terminal|log",
                "label": "...", "runtime_sequence": 12,
                "durationMs": null }]
  }],
  "generatedAt": 1764000000000
}
```

`state` is `open` when no terminal span was observed. Absent duration is `null`.
`ok` is `true`/`false` only for a closed trace whose terminal span was observed;
it is `null` for an open trace, because an outcome was never recorded.

Each span also carries `component` (the log record's component, or `null`). The
topology endpoint is derived from those real components.

`?window=` (1..=8000, default 4000) bounds how many recent records are examined.
`?trace=<id>` returns exactly that trace even when it is older than the window
(bounded scan: at most 50 000 examined records / 2 000 hits; `truncated` is then
true). Without matches, `traces` is empty — the UI must say “not found”, never
invent a span. The response echoes `trace` when the filter was applied.

## 4. `GET /lattice/events` (SSE)

- Events: `search` (initial page), `log` (delta), `stats`, `state`
  (lifecycle transition), `status` (connection truth), plus `: heartbeat` comments.
- `id:` on every data event = `runtime_sequence` cursor (monotonic).
- `retry: 3000` is emitted once at stream open.
- Resume: client reconnects with `Last-Event-ID`; the server replays from that
  cursor and never resets to zero. `?after=<seq>` is also accepted, both for a
  first connect and for a client that re-creates its `EventSource` after a
  controlled backoff (the bundled shell does the latter; cursor semantics are
  identical).
- All connected clients are served by **one shared scan broker** (one ledger read
  per tick for the whole set), not one scanner thread per connection.
- Backpressure is bounded per subscriber. Dropped events are reported in the next
  `status`/`stats` event (`droppedTotal`); the client renders `gap` truthfully
  and resumes from its last cursor.
- `state` payload: `{ "state": "draining", "detail": "...", "etaMs": 5000,
  "sinceUnixMs": 1764000000000 }`.
- Refusal: when the global subscriber cap is reached, respond `503` with
  `Retry-After: 3` (never a silently dead stream).

## 5. `GET /lattice/api` (legacy, kept)

Existing tail + search + stats shape used by `mcp-nai-lattice` and the legacy
dashboard. Kept byte-compatible: `schema`, `hits` (newest-first), `count`,
`stats`. New consumers use §1–§3.

## 6. `GET /lattice` (Vue shell)

- `/lattice` and `/lattice/` serve the embedded Vite bundle index (`Cache-Control: no-cache, must-revalidate`).
- `/lattice/assets/...` serves only verified manifest entries (`public, max-age=31536000, immutable`); `/lattice/popout.html` is the Dockview popout.
- `/lattice/legacy` is the explicit legacy-dashboard rollback; `/lattice/next` remains a compatibility alias.
- Missing bundle: `/lattice` serves the legacy dashboard; `/lattice/next` 302s to `/lattice` (no loop).
- `?embed=1` → chrome-free shell that fills the WebView2 viewport.
- Deep links: `panel=log-tail|traces|components`, `trace=<id>`, `component=<name>`,
  `time=<epoch_ms>`.
- CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'`.
  No external origins; the bundle is fully self-hosted.

The canonical dashboard URL is `/lattice`; the legacy page is `/lattice/legacy`.

### 6.1 QA instances (isolated preview)

Setting `NAI_LATTICE_INSTANCE=<name>` (plus a scratch `NAI_LATTICE_ROOT` and a
distinct `HELLDESK_CTRL_PORT`) runs a fully isolated host for QA: the singleton
mutex and canonical pipe get the same `<name>` suffix, the legacy username alias
is disabled, and `endpoint.json` records `"instance": "<name>"`. Production
behavior is unchanged when the variable is unset. Nothing in an isolated
instance is discoverable by normal clients or product spawns.

```powershell
$env:NAI_LATTICE_ROOT      = "$env:TEMP\nai-lattice-qa\v1"
$env:NAI_LATTICE_INSTANCE  = 'qa-dashboard'
$env:HELLDESK_CTRL_PORT    = '8790'
target\release\nai-fabric-host.exe
# then open http://127.0.0.1:8790/lattice
```

## 7. Bundle manifest

`packages/lattice-dashboard/dist/bundle-manifest.json`, produced by the Vite build:

```json
{ "schema": 1, "name": "lattice-dashboard", "version": "0.1.0",
  "builtAt": "2026-11-24T20:00:00Z", "entry": "index.html",
  "files": [{ "path": "assets/index-abc.js", "bytes": 12345, "blake3": "..." }] }
```

The host embeds the manifest and files at compile time; a missing or malformed
manifest means "no bundle" and the route falls back to legacy. The host refuses
paths outside the manifest.

## 8. Host telemetry — `GET /lattice/api/host-metrics`

```json
{
  "schema": 1,
  "generatedAt": 1764000000000,
  "source": "nvidia-smi",
  "cpu": { "utilizationPct": 12.5 },
  "memory": { "totalBytes": 68559708160, "availableBytes": 41234567890 },
  "gpu": {
    "name": "NVIDIA GeForce RTX 4090",
    "utilizationPct": 5,
    "memoryUsedBytes": 2807037952,
    "memoryTotalBytes": 24142446592,
    "temperatureC": 54
  }
}
```

`gpu` is `null` when no NVIDIA sampler is available; `source` is then
`"none"`. `cpu.utilizationPct` is `null` until a previous sample exists;
`memory` is `null` if the OS query fails; GPU `utilizationPct`/`temperatureC`
may be `null` and the temperature may be fractional. Values are measured at most
every 2 s (cached). Nothing is synthesized. The host registers `host_metrics`
when the endpoint is served and `gpu_metrics` only after a real GPU sample
succeeds.

The payload also carries the full device inventory: `gpus` is an array of every
real adapter, and `npu` is the Windows ComputeAccelerator (for example Intel AI
Boost) or `null`. `source` is `nvidia-smi+windows` when both sources are present.
`gpu` remains the primary NVIDIA sample for older readers; when no NVIDIA GPU
exists it is the first measured Windows adapter.

### 8.1 First-class GPU/NPU extension (additive, schema 1)

The host exposes Intel GPUs (Arc and integrated) and Intel NPUs as measured
devices; they are no longer generic Windows rows with a blanket "not exposed"
message. All fields below are additive within schema `1`; older readers ignore
them.

Every device entry now carries:

| Field | Meaning |
|---|---|
| `backend` | Real collector chain, e.g. `windows-pdh+dxgi+level-zero` or `windows-pdh+openvino-process` |
| `utilizationPct` | PDH `GPU Engine` busiest-engine percentage (`engtype_neural` for an NPU) |
| `memoryUsedBytes` | `GPU Adapter Memory` usage; scope is `memoryUsedScope` (`system-wide` for PDH, `device-wide` for nvidia-smi) |
| `memoryCapacityBytes` / `memoryTotalBytes` | Hardware capacity from the adapter description (`memoryTotalBytes` is the legacy alias); `memoryCapacityScope` = `adapter` |
| `memoryBudgetBytes` | Dynamic WDDM budget from `IDXGIAdapter3::QueryVideoMemoryInfo`; scope is `memoryBudgetScope` = `calling-process`, never capacity |
| `memoryBudgetUsageBytes` | Calling-process usage for that WDDM segment; never system-wide usage |
| `memoryBudgetSegment` | `local`, `non-local`, or `local-unified` (Intel iGPU unified memory) |
| `memoryBudgetProcessId` / `memoryBudgetProcessName` | Calling process that owns the budget/usage sample |
| `memoryBudgetSource` | `dxgi-query-video-memory-info:calling-process` |
| `memoryKind` | `dedicated` or `shared` |
| `dedicatedMemory*` / `sharedMemory*` | Both pools when the counters expose them |
| `temperatureC` | Intel GPU: Level Zero Sysman; NVIDIA: `nvidia-smi` |
| `driverVersion` | Windows display inventory / PNP driver version, only when the adapter-to-PNP mapping is unique |
| `status` | Windows device status when the inventory reports one |
| `pnpDeviceId` / `persistentId` | Persistent Windows PNP instance id only for a unique mapping; LUID is only a per-boot/session id |
| `identityMapping` / `identityMappingReason` | `unique`, `ambiguous`, or `unmatched`; ambiguity is preserved rather than resolved by enumeration order |
| `architectureFamily` | OS name is preserved in `name`; family is separate and filled only when the active Intel display-driver INF names the device section (e.g. `ARLS_IG` -> Arrow Lake-S) |
| `architectureCode` / `architectureSource` | Raw INF section code and exact provenance |
| `sampledAt` | Unix ms of this device reading |
| `availability` | Per-metric `{state, source, reason}` map |

`availability` uses `state` = `measured`, `partial`, or `unavailable`, with a
non-null `reason` whenever the value is missing. A missing metric is therefore
specific: for example, an Intel GPU with real utilization and memory but no
temperature reports a temperature reason naming Level Zero Sysman's zero
sensors, while utilization and memory stay measured. The dashboard must render
the reason per metric, not replace the whole device with "not exposed".

### Memory capacity versus dynamic budget

`memoryCapacityBytes` is the adapter-reported capacity (DXGI adapter
description). `memoryBudgetBytes` is the current WDDM budget for the calling
process (DXGI `QueryVideoMemoryInfo`), not system-wide occupancy and not a hard
total. For GPU entries with a DXGI segment, `memoryBudgetScope` is
`calling-process`, and `memoryBudgetProcessId`/`memoryBudgetProcessName`
identify that process; NPU/unavailable entries keep these fields `null`.
`memoryBudgetUsageBytes` is that process's segment usage; it is not
`memoryUsedBytes`, which is the system-wide/device-wide usage source named by
`memoryUsedScope`. On an integrated Intel GPU the **LOCAL** segment is the
unified-memory budget (the large shared pool) and `NON_LOCAL` is zero; on a
discrete GPU LOCAL is dedicated VRAM and NON_LOCAL is the shared system-memory
budget. The host reports the segment explicitly. An NPU has no DXGI segment, so
capacity, budget, process id and scope remain `null` with explicit reasons;
shared usage is still measured via PDH.

### Persistent identity versus LUID

DXGI LUIDs are per boot/driver session and are not proof of a distinct physical
adapter. `pnpDeviceId`/`persistentId` carry the Windows PNP instance id only
when the mapping is exact and unique. The host matches DXGI vendor/device/
subsystem/revision against the PNP PCI identity; it does **not** assign PNP
identities by DXGI enumeration order and does not use a physical-device count as
an identity proof. If multiple DXGI adapters or multiple PNP devices share the
same PCI identity (identical cards, or virtual/indirect clones), the mapping is
`ambiguous`; if no PNP candidate matches, it is `unmatched`. In both cases the
adapter keeps its measured metrics but `pnpDeviceId`, `persistentId`,
`driverVersion`, and `architectureFamily` stay `null` with an availability
reason. This preserves the ambiguity instead of silently attributing a physical
card to the wrong row.

The NPU block adds the identity of the **actual NPU execution path**, with the
three compiler states kept separate:

| Field | Meaning |
|---|---|
| `runtimeVersion` | OpenVINO `openvino.dll` version loaded by the active NPU process |
| `runtimePluginVersion` | OpenVINO Intel NPU plugin version |
| `runtimeSource` | Process id + module path that proved the runtime |
| `installedCompilerVersion` | Compiler present in the active NPU DriverStore package |
| `installedCompilerLoaderVersion` | Compiler loader present in that package |
| `installedCompilerSource` | Installed package provenance |
| `loadedCompilerVersion` | Compiler module actually loaded in the observed NPU process; never back-filled from installed |
| `loadedCompilerLoaderVersion` / `loadedCompilerSource` | Loaded loader and its process/module provenance |
| `modelCompilerProvenanceOwner` | Always `lusi-execution-telemetry`; the host does not instrument inference |
| `modelCompilerType` / `modelCompilerVersion` / `modelCompilerDriverVersion` | Per-model compilation identity owned by LUSI execution telemetry; host value is `null` |
| `modelCompilerSource` | LUSI-owned provenance; host value is `null` |
| `compilerVersion`, `compilerLoaderVersion`, `compilerSource` | Deprecated aliases for the installed compiler only |
| `firmwareVersion` | `null` when Windows PNP does not publish one; `firmwareImages` lists the active driver package images |
| `luid` | Adapter LUID whose `engtype_neural` PDH counters supplied utilization/memory |

Per-model compiler provenance is owned by **LUSI execution telemetry**
(`NPU_COMPILER_TYPE` / `NPU_COMPILER_VERSION` from the compiled model), not by
a loaded DLL, not by the installed DriverStore package, and not by this host.
The host does not read another process's compiled-model properties and does not
introduce a second inference instrumentation mechanism; it reports
`modelCompiler*` as unavailable with that ownership reason. It must not relabel
installed or loaded identity as model-compilation identity.

PDH aggregation follows the verified Files/NAI semantics: process instances on
the same engine are summed, then the adapter's busiest engine is used; engine
types are not summed. The sample cache is 2 s, Level Zero temperature is cached
for 5 s, NPU process-module identity for 10 s, and the PNP/INF inventory runs
once in the background.

Host features are conditional: `gpu_metrics` requires a real GPU sample,
`intel_gpu_metrics` requires a DXGI Intel adapter, and `npu_metrics` requires a
real Windows neural-engine counter.

### 8.2 CPU and SIMD observability (additive, schema 1)

`cpu` is no longer only `utilizationPct`. The additive block carries real
Windows topology, ISA capability, per-core PDH samples, bounded matrix telemetry
and evidence-backed opportunities:

```json
"cpu": {
  "utilizationPct": 12.5,
  "identity": { "vendor": "GenuineIntel", "name": "Intel(R) Core(TM) Ultra 9 285K",
                "family": 6, "model": 198, "stepping": 2,
                "microcodeRevision": "0x121", "baseFrequencyMhz": 3686,
                "source": "windows-registry+cpuid" },
  "topology": { "physicalCores": 24, "logicalProcessors": 24,
                "processorGroups": 1, "numaNodes": 1, "hybrid": true,
                "classes": [{ "id": "p", "label": "Performance", "physicalCores": 8 },
                            { "id": "e", "label": "Efficiency", "physicalCores": 16 }],
                "cores": [{ "index": 0, "class": "p", "logicalProcessor": 0,
                            "utilizationPct": 92, "utilityPct": 143,
                            "frequencyMhz": 5313, "maxFrequencyPct": 100,
                            "parked": false }],
                "caches": [{ "level": 3, "type": "unified", "sizeBytes": 37748736 }],
                "source": "windows:GetLogicalProcessorInformationEx+cpuid+pdh" },
  "isa": { "summary": { "avx2": true, "avxVnni": true, "avx512": false },
           "entries": [{ "id": "avx2", "hardware": true, "osEnabled": true,
                         "runtimeSelected": null, "runtimeExecuted": null }],
           "source": "cpuid+xgetbv" },
  "counters": { "state": "partial", "sampleDurationMs": 182.2,
                "measurements": { "processorTime": { "state": "measured" } },
                "pmu": { "state": "unavailable", "reason": "..." },
                "scheduler": { "contextSwitchesPerSec": 116210, "processorQueueLength": 0 } },
  "matrix": { "state": "unavailable", "contract": "nai.matrix.telemetry.v1", "buckets": [] },
  "opportunities": { "state": "measured", "items": [] },
  "availability": { "pmu": { "state": "unavailable", "reason": "..." } }
}
```

Rules:

- P/E classes use CPUID leaf `0x1A` (`EAX[31:24]`: `0x40` performance,
  `0x20` efficiency) plus `GetLogicalProcessorInformationEx`. The probe pins the
  host sampler thread for one CPUID instruction and restores it; it never
  changes an inference process's affinity.
- `utilizationPct` per core is `% Processor Time` (0–100). `utilityPct` is
  `% Processor Utility`, which may exceed 100 on turbo bins. Both are measured;
  they are not interchangeable.
- Frequency comes from `Actual Frequency`; parking from `Parking Status`;
  performance-limit flags are raw PDH values. Cache sizes and sharing come from
  cache relationships.
- ISA `hardware` is CPUID support; `osEnabled` includes OSXSAVE/XCR0 state.
  `runtimeSelected` and `runtimeExecuted` remain `null` until a cooperating
  runtime publishes matrix/kernel telemetry. A supported instruction is not
  evidence that it executed.
- PMU: PDH on this Windows build exposes no instructions-retired/IPC counter.
  The host reports that explicitly and does not disable VBS/Hyper-V. No
  synthetic zero is emitted.
- Matrix telemetry is read from a bounded producer file. Missing/empty/invalid
  producer data is `unavailable` or `partial`, never invented buckets.
- Process/thread P/E residency requires an opt-in ETW scheduler session and is
  currently reported unavailable. Lattice remains observational.
- `counters.sampleDurationMs` measures the bounded sampler cost. The host metrics
  cache remains 2 s.


### 8.3 LUSI Engine `models/v1` consumer (additive)

Host & GPU reads the LUSI gateway discovery fresh and probes the cheap
`GET /v1/models` endpoint before calling it live. A stale discovery file from a
hard kill is reported as `unreachable`, never as live capability data. The
bearer token in `models.json` is never copied into host metrics.

```json
"lusi": {
  "state": "live",
  "protocol": "models/v1",
  "product": "lusi",
  "version": "0.4.0",
  "port": 27130,
  "startedAt": "2026-11-26T23:39:16Z",
  "source": "lusi.models/v1",
  "reason": null,
  "capabilities": {
    "chat": { "available": true, "provider": "aion-instruct-preview",
              "model": "muffinformer_large", "device": "NPU" },
    "stt": { "available": true, "backend": "openvino",
             "model": "large-v3-turbo", "device": "NPU" }
  },
  "npuModels": [
    { "lane": "chat", "available": true, "model": "muffinformer_large",
      "device": "NPU", "provider": "aion-instruct-preview" }
  ]
}
```

- Discovery path: `%LUSI_HOME%\ModelsGateway\models.json`, or
  `%LOCALAPPDATA%\LUSI\ModelsGateway\models.json`.
- Lattice never starts, stops, reconfigures or installs LUSI; it only observes.
- `state` is `live` only after `/v1/models` answers on loopback. A missing file
  is `not_running`; a transport/HTTP failure is `unreachable` and capability
  rows are explicitly stale.
- LUSI capability/model/device values are not NPU compiler provenance. The
  `npu.modelCompiler*` fields remain owned by LUSI execution telemetry and stay
  `null` until that producer reports them.
- The host metrics cache is 5 s for this probe so the 2 s metrics cadence never
  turns into a hot loop against LUSI.

## 9. Topology — `GET /lattice/api/topology?window=4000`

```json
{
  "schema": 1,
  "generatedAt": 1764000000000,
  "window": 4000,
  "truncated": false,
  "nodes": [{ "id": "nai-os.agent", "label": "nai-os.agent", "count": 65, "errors": 11 }],
  "edges": [{ "source": "nai-os.agent", "target": "nai-os.terminal", "count": 22 }]
}
```

Derived from real trace spans: each span carries `component`; an edge is a
consecutive component change inside one trace. `window` is the bounded record
window actually examined; `truncated` reports the cap. Empty arrays (not fake
nodes) when the window has no component-bearing traces. Component-less spans do
not break the edge chain (the next component-bearing span connects to the last
known component). Feature: `topology_api`.

## 10. Popouts, FDC3 channels and the module SDK

- **Popouts (U04, opt-in):** the workspace exposes a `POP` action that detaches
  the active panel into a Dockview popout window (same origin, normal browser
  window). NAI OS remains the desktop window manager; no OS-level integration is
  assumed. A failed/blocked popout shows a visible notice and leaves the panel in
  place.
- **FDC3 channel isolation (I02):** the adapter joins or creates the app channel
  `nai.lattice` and raises `nai.lattice.logSelection` / `nai.lattice.trace`
  there. Private contexts stay on the default channel; the shell status shows the
  active channel. No agent → the honest “no desktop agent” state.
- **Module SDK (I03):** `window.naiLattice` v1 exposes
  `{ version, channel, focusTrace(id), raiseSelection(context) }` for a
  same-origin module; it never fabricates a desktop agent.

## 11. Execution-chain graph — `GET /lattice/api/v2/traces/{trace_id}/graph`

Schema 2. Reads explicit span/call records only; no edge is inferred from
component co-occurrence, sequence or timestamps.

```json
{
  "schema": 2, "traceId": "...", "generatedAt": 0, "window": 4000,
  "truncated": false, "coverage": "spans|mixed|legacy",
  "nodes": [{ "id": "trace:<id>|span:<span_id>|unresolved:<parent_id>",
              "kind": "trace|span|unresolved", "label": "...",
              "component": null, "operation": null, "status": "ok|error|unset",
              "durationMs": null, "startOffsetMs": null,
              "parentSpanId": null, "instanceId": null,
              "evidenceSequences": [] }],
  "edges": [{ "id": "...", "source": "...", "target": "...",
              "kind": "parent|call|async|response", "operation": null,
              "transport": null, "durationMs": null,
              "evidenceSequences": [], "inferred": false }],
  "events": [{ "sequence": 0, "ts": 0, "level": "info",
               "component": null, "message": "...", "spanId": null }],
  "diagnostics": [{ "code": "legacy_correlation_only|unresolved_parent|no_spans|truncated",
                    "message": "...", "spanId": null }]
}
```

- A **span** is a record with a non-empty `extras.span_id`; every record is also
  an event. A **call** edge requires an explicit `extras.call` or a real
  `parent_span_id`. A missing parent becomes an `unresolved` node plus a
  diagnostic — never an invented component.
- `coverage: legacy` means zero spans: no nodes/edges, events preserved, and
  the UI must show `CAUSAL CHAIN UNAVAILABLE — legacy correlation only`.
- Bounds: 500 nodes, 1 000 edges, 2 000 events, ≤50 000 examined / 2 000 hits;
  `truncated` reports any cap.

## 12. `GET /lattice/api/extensions`

Read-only catalog of installed `nai.module.v1` packages. Additive in v1; the
host scans `<extensions-root>/<id>/<version>/module.json` and verifies every
declared SHA-256 before returning `loadable: true`.

```json
{
  "schema": "nai.extensions.catalog.v1",
  "state": "ready|missing|unreadable|unavailable",
  "generatedAtUnixMs": 0,
  "modules": [{
    "id": "nai.lusi.engine",
    "version": "1.0.0",
    "name": "LUSI Engine",
    "vendor": "NANOTRIK.AI",
    "product": "lusi-engine",
    "entryUrl": "/lattice/extensions/nai.lusi.engine/1.0.0/index.html",
    "manifestSha256": "<64 hex>",
    "installedAtUnixMs": 0,
    "loadable": true,
    "error": null,
    "integrity": { "algorithm": "sha256", "verified": true, "filesChecked": 4, "filesDeclared": 4 },
    "publisher": { "verified": true, "keyId": "nai-lattice-release-2026-11", "vendorId": "nanotrik", "error": null },
    "manifest": { "schema": "nai.module.v1", "...": "…" }
  }]
}
```

- The last known good catalog is cached for 3 s per host process; a package
  modified between polls is re-verified before serving.
- The dashboard merges built-ins itself; this endpoint lists only installed
  extensions.
- The response never contains an absolute path.

## 12a. `GET /lattice/api/modules` — built-in module manifest

Read-only, canonical built-in module specification. The host embeds
`packages/lattice-dashboard/src/modules/manifests.json`, so the dashboard, the
host and every desktop shell consume one NAI-Lattice-owned manifest rather than
redeclaring module identities or toolbar widgets.

```json
{
  "schema": "nai.lattice.module.v1",
  "modules": [
    {
      "moduleType": "markets-watchlist",
      "id": "nai.lattice.markets-watchlist",
      "name": "Markets Watchlist",
      "description": "Linked instrument watchlist with explicit data provenance.",
      "vendor": { "id": "nanotrik", "name": "NANOTRIK.AI" },
      "toolbar": {
        "widgets": [
          {
            "id": "nai.lattice.markets-watchlist.ticker",
            "title": "Markets",
            "description": "Watchlist quotes with explicit live/delayed/demo provenance.",
            "category": "market",
            "presentation": ["ticker"],
            "channels": ["nai.lattice.markets-watchlist.messages"],
            "primaryChannel": "nai.lattice.markets-watchlist.messages",
            "sizing": { "minWidth": 160, "preferredWidth": 320, "priority": 58, "collapsible": true },
            "actions": [
              { "id": "open", "label": "Open Watchlist", "kind": "open-module", "target": "markets-watchlist" }
            ],
            "ticker": {
              "source": "markets",
              "select": "quotes",
              "fields": ["symbol", "price", "changePct"],
              "template": "{symbol} {price} {changePct}%",
              "maxItems": 12,
              "maxChars": 320,
              "refreshMs": 5000,
              "staleAfterMs": 15000
            }
          }
        ]
      }
    }
  ]
}
```

- `toolbar` is optional; a module without it has no chip.
- `ticker.source` is a closed read-only source id (`summary`, `storage`, `logs`,
  `traces`, `host-metrics`, `signal`, `markets`, `aiops`, `extension`);
  `select` is a bounded path, `template` only substitutes declared `{fields}`.
- `refreshMs` is clamped to 1–60 s and `staleAfterMs` must be at least
  `refreshMs`. A source older than `staleAfterMs` is `stale`, never fabricated.
- `actions` are the only CTA path (`open-module` targets a module type,
  `open-dashboard` targets a `/lattice?...` route).
- The manifest is data, not code: it carries no URL, token, shell command or
  mutation. Installation and implementation remain Lattice-owned.

### 12b. `POST /lattice/api/modules/publish` — dashboard-owned ticker snapshot

Host-owned sources (summary, storage, logs, traces, host metrics, SIGNAL,
AIOps) never accept external values. The dashboard owns the Markets provider, so
one singleton publisher posts a bounded snapshot while the dashboard is open:

```json
{
  "schema": "nai.lattice.module.publish.v1",
  "widgetId": "nai.lattice.markets-watchlist.ticker",
  "items": [
    { "symbol": "AAPL", "price": 123.45, "changePct": 1.2 }
  ],
  "ttlMs": 15000
}
```

- Only a manifest widget whose ticker `source` is `markets` is accepted.
- Body ≤ 16 KiB, ≤ 24 items, ≤ 8 scalar fields per item, each string ≤ 320 chars.
- `ttlMs` is clamped to 1–60 s. The host reuses the last snapshot as `stale`
  until the TTL, then reports `unavailable`; it never fabricates a fresh quote.
- The publisher is one shell-wide timer over the shared `MarketsStore`, not a
  per-module poll. When the dashboard closes, the host expiry is the honest
  boundary; an always-on market ticker requires a host-owned market feed.

## 13. `GET /lattice/extensions/<id>/<version>/<file>`

Serves an extension asset only if the path is declared in
`module.json.integrity.files`. It re-hashes the file per request and returns
`409` on mismatch, `404` for undeclared/traversal paths, and
`415/413` for disallowed types/sizes. The response sets
`Content-Security-Policy: default-src 'none'; script-src <host>; style-src <host> 'unsafe-inline'; connect-src 'none'; …`,
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

The extension iframe uses `sandbox="allow-scripts"` (opaque origin). Query
parameters (`naiModule`, `naiInstance`, `naiModuleVersion`, `naiSdkVersion`) are
ignored by the static route and consumed by the module SDK.

## 14. `nai.lattice.fabric` projection

The bounded log plane reads three namespaces:

- `observability.log.v1` (canonical),
- `default` (legacy),
- `nai.lattice.fabric` (product fabric events).

A fabric event is projected into the dashboard record shape:

```json
{
  "runtime_sequence": 42,
  "timestamp_utc_ms": 0,
  "level": "info|debug|error",
  "component": "lusi",
  "trace_id": null,
  "message": "inference.completed",
  "caller": "lusi.fabric",
  "extras": { "…": "…" },
  "payload": { "source": "lusi", "event": { "…": "…" } }
}
```

`failed` events (or a non-empty `errorCode`) project to `error`; `*.started`
projects to `debug`; everything else to `info`. The original fabric payload is
preserved, so domain extensions read the producer contract rather than a
lossy copy. The same projection feeds `/lattice/api/query`, `/lattice/events`
and the compact summary.

## 15. NAI SIGNAL remote adapter

Features: `signal_api`, `signal_stream`, `signal_pins`, `signal_renderer`.
Authoritative detail: `docs/NAI-SIGNAL-INTEGRATION.md`.

Routes (loopback, same Host/Origin guard):

| Route | Shape |
|---|---|
| `GET /lattice/api/signal/status` | sanitized service status + renderer pin + pin count |
| `GET /lattice/api/signal/health` | remote `/api/health` |
| `GET /lattice/api/signal/search` | remote `/api/search` |
| `GET /lattice/api/signal/search/stream` | remote NDJSON (`application/x-ndjson`) |
| `GET /lattice/api/signal/discover` | remote `/api/discover` |
| `GET /lattice/api/signal/trends` | remote `/api/trends` |
| `GET /lattice/api/signal/mesh` | remote `/api/mesh` (research relationship field) |
| `GET /lattice/api/signal/mesh/field` | remote `/api/mesh/field` |
| `GET /lattice/api/signal/mesh/connections` | remote `/api/mesh/connections` |
| `GET /lattice/api/signal/mesh/analytics` | remote `/api/mesh/analytics` |
| `GET /lattice/api/signal/mesh/relation` | remote `/api/mesh/relation` |
| `GET /lattice/api/signal/mesh/document` | remote `/api/mesh/document` |
| `GET /lattice/api/signal/mesh/observations` | remote `/api/mesh/observations` |
| `POST /lattice/api/signal/pin` | explicit user-pinned evidence |
| `GET /lattice/api/signal/pins` | pin metadata only |
| `GET /lattice/api/signal/pins/<sha256>` | one explicit pin |
| `GET /lattice/api/signal/renderer/manifest` | pinned renderer release metadata |
| `GET /lattice/api/signal/renderer/<file>` | SHA-256-verified renderer asset |
| `GET /vendor/three.module.js` | exact pinned vendor module |
| `GET /vendor/three.core.js` | exact pinned Three.js core module imported by `three.module.js` |
| `GET /vendor/RoundedBoxGeometry.js` | exact pinned vendor module |

JSON responses carry the remote body unchanged plus:

- `X-NAI-Signal-Endpoint`, `X-NAI-Signal-Cache: hit|miss`,
  `X-NAI-Signal-Stale: 0|1`, `X-NAI-Signal-Trace`;
- `X-NAI-Signal-Meta`: a bounded JSON object with `cached`, `stale`,
  `fetchedAtUnixMs`, `expiresAtUnixMs`, `latencyMs`, `attempts`, `bytes`,
  `snapshotId`, `remoteGeneratedAtUnixMs`, `remoteProcessingMs`, `language`,
  `endpoint`, `traceId` and `error` when relevant.

A stale response is a verified cached body served during an upstream outage;
it is never a synthesized fresh result. With no cache entry the route returns
503 and `available:false`. The dashboard `SignalClient` parses these headers;
sandboxed modules receive the same data through the capability-gated bridge.

The extension bridge also exposes `host.metrics` (`host.metrics.read`), returning
the same sanitised `/lattice/api/host-metrics` sample without granting the
sandbox network access, plus `aiops.status` and `aiops.request`
(`aiops.request`). The latter re-validates a bounded
`nai.npilot.aiops.v1` request (2,000-character prompt, 12 KiB context) before
forwarding it to the host-injected `window.naiNpilot.aiops()` bridge. Acceptance
is a queued handoff, not repair evidence. See
`docs/MODULE-EXTENSION-CONTRACT.md` §6.

## 16. Toolbar widget fabric (additive, schema 1)

Features: `widgets_api`, `widget_publish`. Contract: `docs/WIDGET-FABRIC.md`.

| Route | Shape |
|---|---|
| `GET /lattice/api/widgets` | `nai.widgets.catalog.v1` — built-in + installed extension descriptors |
| `GET /lattice/api/widgets/snapshot?ids=a,b` | `nai.widgets.snapshot.v1` — descriptors + typed values for the requested ids |
| `POST /lattice/api/widgets/publish` | capability-gated extension values (`widgets.publish`), TTL 1–60 s |

A snapshot value is `measured`, `estimated`, `stale`, `unavailable` or `error`.
Unknown measurements are `null` with a reason; the host never synthesizes zero.
The toolbar consumer (`NAI OS`) owns composition and rendering; the dashboard
`widgets` module only previews the catalog and values.
