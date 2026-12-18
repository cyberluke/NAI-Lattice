# NAI SIGNAL integration contract (Windows Lattice ↔ Linux SIGNAL)

Status: implemented in the shared source tree, **not installed, packaged, restarted or
deployed**. Those steps require an explicit CTO order.

Owner: NAI-Lattice. Remote service owner: Linux NAI SIGNAL (`web.nanotrik.ai`). The
Linux deployment is never modified from this repository.

## 1. Boundary

NAI SIGNAL owns search, translation, financial/news retrieval, relationship analytics,
the Mahjong renderer and the datalake. Lattice owns only:

- the same-origin host adapter (`apps/nai-fabric-host/src/lattice_signal.rs`);
- capability-scoped module bridge calls;
- the canonical `observability.log.v1` evidence for every call;
- a bounded cache and explicit user pins;
- the signed module packages under `extensions/nai.signal.*`.

The dashboard and every sandboxed module have **no direct remote access**. The module
iframe keeps `connect-src 'none'`; it cannot receive a URL, token, Authorization header
or fetch primitive.

## 2. Host adapter

### Configuration

Default service: `https://web.nanotrik.ai`.

Optional per-user file: `%LOCALAPPDATA%\NAI\Lattice\signal.json`

```json
{
  "schema": "nai.signal.config.v1",
  "baseUrl": "https://web.nanotrik.ai",
  "language": "en",
  "timeoutMs": 20000,
  "streamTimeoutMs": 90000,
  "maxResponseBytes": 8388608,
  "cacheTtlMs": 60000,
  "retryAttempts": 2,
  "retryBaseDelayMs": 250,
  "allowedHosts": ["web.nanotrik.ai"],
  "tokenFile": "C:\\path\\to\\signal-token"
}
```

Environment overrides: `NAI_SIGNAL_BASE_URL`, `NAI_SIGNAL_LANG`,
`NAI_SIGNAL_TIMEOUT_MS`, `NAI_SIGNAL_STREAM_TIMEOUT_MS`, `NAI_SIGNAL_CACHE_TTL_MS`,
`NAI_SIGNAL_RETRY_ATTEMPTS`, `NAI_SIGNAL_ALLOWED_HOSTS`, `NAI_SIGNAL_TOKEN`,
`NAI_SIGNAL_TOKEN_FILE`.

- `https` is required. `http` is accepted only on loopback for QA.
- Credentials in the URL are rejected. The token is never returned, logged or sent to a
  module; the sanitized status exposes only `authConfigured`.
- The host must be explicitly allowlisted. The default allowlist is
  `web.nanotrik.ai`; a staging host must be added deliberately.
- Redirects are disabled. Query parameters are allowlisted per endpoint. Unknown
  parameters are rejected; the adapter is not an open proxy.

### Endpoints

All are `GET`, upstream root-relative:

| Lattice route | Upstream | Notes |
|---|---|---|
| `/lattice/api/signal/health` | `/api/health` | 5 s timeout, 5 s cache |
| `/lattice/api/signal/search` | `/api/search` | `q`, `lang`, `page`, `lane`, `lanePage` |
| `/lattice/api/signal/search/stream` | `/api/search/stream` | NDJSON passthrough |
| `/lattice/api/signal/discover` | `/api/discover` | `lang` |
| `/lattice/api/signal/trends` | `/api/trends` | no params |
| `/lattice/api/signal/mesh` | `/api/mesh` | relationship field; required by the released research renderer |
| `/lattice/api/signal/mesh/field` | `/api/mesh/field` | Mahjong field; `algo=v2` |
| `/lattice/api/signal/mesh/connections` | `/api/mesh/connections` | findings/questions |
| `/lattice/api/signal/mesh/analytics` | `/api/mesh/analytics` | optional signed sidecar |
| `/lattice/api/signal/mesh/relation` | `/api/mesh/relation` | dossier documents |
| `/lattice/api/signal/mesh/document` | `/api/mesh/document` | full document |
| `/lattice/api/signal/mesh/observations` | `/api/mesh/observations` | requires `snapshot` |

`/api/mesh` is additive to the original endpoint list. It was discovered from the
released `peer-mesh.js` renderer and is required to preserve the real research/dossier
surface (`peer-mesh-relationship-field/1`, ~2 MB). It is still subject to the same
allowlist, size and cache bounds.

### Bounds and failure semantics

- JSON body: bounded (`maxResponseBytes`, 64 KiB..32 MiB; default 8 MiB).
- NDJSON: bounded line (256 KiB), total bytes, event count, deadline and concurrent
  streams (8). Backpressure is natural: one line is read, written and flushed before the
  next read. Client abort stops the loop on the next write.
- Retry: only 408/425/429/5xx and transport errors; exponential backoff capped at 2 s;
  `Retry-After` is honored up to 5 s. 4xx (including 401/403) is not retried.
- Cache: in-memory, authenticated-identity-scoped, bounded to 128 entries / 64 MiB.
  TTL multipliers: search 1×, discover 2×, field 10×, connections/analytics 2×,
  relation 3×, document 10×, observations 5×, base mesh 5×.
- On upstream failure, the last verified cache entry is served with
  `X-NAI-Signal-Stale: 1` and `meta.stale=true`. If there is no cache entry, the host
  returns 503 with `available:false`. It never invents a fresh result.
- The UI must show the stale/offline badge. A stale response is not a live result.

### Evidence

Each call appends a durable `observability.log.v1` record with component
`signal.remote` and extras:

`endpoint, method, status, latencyMs, attempts, bytes, cached, stale, language,
snapshotId, remoteGeneratedAtUnixMs, providerAgeMs, remoteProcessingMs,
sourcePublishedAt(+UnixMs), articleRefs, relationRefs, documentRefs,
localReceivedAtUnixMs, queryHash, queryChars, investigationId, service, error`.

Ordinary queries store a SHA-256 query hash, not the raw query. A user-authorized pin
stores the full query and stable references because that is the explicit evidence
request. External publication time, remote processing time and local receipt time are
separate fields.

### Pins

`POST /lattice/api/signal/pin` (max 1 MiB body, 512 KiB payload) writes a content-
addressed record to `%LOCALAPPDATA%\NAI\Lattice\signal-pins\<sha256>.json` and appends a
`signal.pin` ledger record. Kinds: `article`, `dossier`, `relation`, `research`,
`snapshot`, `media`. A pin must carry at least one stable reference
(`snapshotId`, `relationId`, `documentId` or `query`).

`GET /lattice/api/signal/pins` returns metadata only; `GET /lattice/api/signal/pins/<id>`
returns the explicit pin. The SIGNAL datalake is never replicated into SurrealKV. Status
reports only whether the pin directory is configured and the pin count, never the local
path.

## 3. Released renderer (Mahjong / research / dossier)

`apps/nai-fabric-host/signal-renderer-pin.json` pins:

- release `0f3aa7fe220d9ea1f3b0345ce1a729cce722bed3c085bb1b121fcfe204f9dd7c`;
- renderer `C@peer-field/9`, contract `peer-mesh-renderer/1`;
- all 18 assets (including `peer-mesh.js`, `peer-field-c3.js` and vendor
  `three.module.js`, `three.core.js`, `RoundedBoxGeometry.js`) by size and SHA-256.

Regenerate only intentionally:

```powershell
node scripts/signal/pin-renderer.mjs
```

The host serves assets under `/lattice/api/signal/renderer/<name>` and the exact vendor
paths `/vendor/three.module.js`, `/vendor/three.core.js`, and
`/vendor/RoundedBoxGeometry.js`. Each fetch is verified against the pin before
serving/caching. A mismatch returns 409 and logs an error; unverified bytes are never
served. A previously verified local renderer cache is used during a remote outage. The
renderer source is **not** vendored; the host rewrites only the two root-relative vendor
import specifiers to the trusted loopback origin because an opaque extension frame has
an `about:blank` base URL. The original pinned bytes remain the integrity source.

A module gets this namespace only when its signed manifest declares
`signal.render` + `signal.renderer`. The CSP still has `connect-src 'none'`; the
renderer receives a bridge-backed `services.data` client instead of fetch.

## 4. Modules

Generated from `scripts/signal/build-extensions.mjs`, sealed and signed with the
existing `nai-lattice-release-2026-11` Ed25519 key:

| Module | View | Renderer |
|---|---|---|
| `nai.signal.newswire` | news + translation + original toggle | native |
| `nai.signal.research` | peer-mesh research | released `peer-mesh.js` |
| `nai.signal.peer-mesh` | Mahjong field | released `peer-field-c3.js` |
| `nai.signal.connections` | findings/cautions | native |
| `nai.signal.momentum` | trends + optional analytics | native |
| `nai.signal.dossier` | dossier evidence + pins | released `peer-mesh.js` |
| `nai.signal.media` | video/image references | native |

Every 1.0.1 package also ships `branding/tab-artwork.png` and declares
`branding.tabArtwork.default` in its signed manifest. The 1.0.0 packages remain
the frozen pre-wordmark release. The shared NAI SIGNAL wordmark replaces the
tab text; because the product ships seven modules, each tab keeps a compact
module identifier (`NEWSWIRE`, `RESEARCH`, …) beside it. The artwork is
integrity- and signature-verified before the shell renders it.

Capabilities: `signal.read`, optional `signal.stream`, `signal.pin`, `signal.render`,
`external.open` (validated https source link), plus the existing FDC3/config/catalog
capabilities. Bridge methods:
`signal.request`, `signal.search`, `signal.pin`, `signal.status`, `signal.cancel`,
`external.open`.

Cancellation keys are scoped by module + Dockview instance. A context change or a
newer search with the same key aborts the previous request. The module keeps a
generation guard so a late response cannot overwrite the active instrument.

FDC3:

- standard `fdc3.instrument` / `fdc3.organization` are the linking contexts;
- `nai.signal.research`, `nai.signal.relationship`, `nai.signal.document`,
  `nai.signal.dossier`, `nai.signal.media` are versioned (`schemaVersion: 1`) reference
  contexts, never article-body copies;
- intents: `ViewSignalResearch`, `ViewSignalRelationship`, `ViewSignalDossier`,
  `ViewSignalMedia`; standard `ViewNews` is handled by Newswire.

A pinned investigation is stored as a compact reference in module config **and** as a
host pin. It remains visible when the live instrument changes until the user chooses
RETURN TO LIVE.

## 5. Markets workspace

The existing optional Markets preset uses the real `markets-*` modules. Changes in this
work:

- `markets-news` now calls **SIGNAL Newswire** instead of the demo provider's news, with
  CZ/EN selection and original-title disclosure. No demo headlines are used.
- `markets-company` broadcasts `fdc3.organization` and offers SIGNAL Dossier.
- `markets-research` is the existing N-Pilot context surface (no second agent runtime).
- Market-price data remains an independently authorized provider concern. The existing
  provider boundary and its explicit `DEMO` label remain; no trading/brokerage surface
  was added.

Install the SIGNAL modules with the existing installer when ordered, then drag them into
the Markets workspace or keep them as independent dockable panels. When the Markets
preset is active and installed SIGNAL modules are loadable, the workspace adds Peer Mesh,
Connections and Dossier as tabs in the news group once; installation itself is still
manual and not automatic.

## 6. Verification

Run in the shared tree:

```powershell
cargo test -p nai-fabric-host lattice_signal
cargo test -p nai-fabric-host shipped_signal_extensions_are_signed_and_loadable
cargo test -p nai-fabric-host signal_renderer_csp_is_scoped_and_connect_src_stays_none
cargo test -p nai-fabric-host live_signal_health_search_mesh_and_stream -- --ignored
node scripts/signal/verify-packages.mjs
cd packages/lattice-dashboard
npm run typecheck
npm test
```

Observed on 2026-11-26 (verified against redeployed Linux service at 18:30Z):

- 12 host unit tests passed; 2 extension/CSP tests passed; the live test passed against
  `web.nanotrik.ai` (health, search, `/api/mesh`, NDJSON with module/translate/done).
- Dashboard: typecheck clean; all 14 SIGNAL client/manifest tests pass; full dashboard suite
  clean with 64 test files / 415 tests passing.
- Seven packages sealed and signed; `node scripts/signal/verify-packages.mjs` reports all
  seven ok (version 1.0.1); the host catalog reports both frozen 1.0.0 and branded 1.0.1
  loadable and compatible, with renderer provenance for the three renderer-backed modules.

Not verified here: install into `%LOCALAPPDATA%`, product packaging, host restart, a live
WebView2 workstation run, and coordination of a future renderer release with the Linux
agent. Those are CTO-gated.

## 7. Linux NAI SIGNAL coordination request

This Windows work did not modify the Linux deployment. The public repository URL supplied
with the task returned 404 (private or renamed), so the coordination surface is recorded
as a release contract instead of guessed source:

The service was redeployed on 2026-11-26 during this work (latest deployment ~18:30Z).
The adapter was re-verified against the new deployment: renderer release is now
`0f3aa7fe220d9ea1f3b0345ce1a729cce722bed3c085bb1b121fcfe204f9dd7c` with the same
`C@peer-field/9` / `peer-mesh-renderer/1` identity, the search stream still emits
`module/translate/layout/done`, and `/api/mesh` still returns
`peer-mesh-relationship-field/1`. `/api/discover` still exposes
news/social/videos/bilibili/science/trending and no new financial endpoint was discovered
from the public surface; financial evidence continues to come through search/lanes and
the news module.

- keep renderer release `0f3aa7fe220d9ea1f3b0345ce1a729cce722bed3c085bb1b121fcfe204f9dd7c`
  assets immutable; a new release needs a new Lattice pin and a new module version;
- keep `/api/mesh` at `peer-mesh-relationship-field/1` and `/api/mesh/connections` at
  `peer-mesh-connections/1` while the current renderer is pinned; if either changes,
  publish the new renderer release and contract together;
- keep the `/api/search/stream` NDJSON shapes `module`, `translate`, `layout`, `done` and
  the `translate.items[url].title/content` mapping; Lattice merges these events and
  labels them as remote translation;
- any new financial endpoint must be added to
  `apps/nai-fabric-host/src/lattice_signal.rs` (endpoint + parameter allowlist), the
  bridge allowlist, the docs and a host test in the same change;
- no Linux restart, activation or deployment is initiated from Windows.

## 8. Known constraints / follow-ups

- The Linux `v271-search` repository returned 404 from GitHub during this work; the
  released renderer pin is the compatibility contract, not a vendored source tree.
- `/api/mesh` is a 2 MB response; it is cached for 5× the base TTL. A release that
  removes/changes it will fail closed in the research/dossier module.
- Remote images/video are not fetched or embedded by Lattice. Modules show text and
  external links only; `img-src`/`media-src` remain package/data-only.
- Renderer analytics/model ports are disabled: no local model routing or remote
  telemetry is created by these modules.
