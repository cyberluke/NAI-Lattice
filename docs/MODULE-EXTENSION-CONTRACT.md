# NAI Lattice analytical extension contract (`nai.module.v1`)

Status: **v1** (2026-11-25). Owner: NAI-Lattice.
Consumers: independently packaged NAI products (LUSI Engine, Beehive Runtime,
third-party vendors) and the NAI OS installer.

This is the public contract for an analytical module that appears in Lattice's
Dockview workspace **without being compiled into the Lattice frontend**. It is
deliberately separate from the built-in Vue modules: a vendor ships a versioned
directory, the host verifies and serves it, and the shell executes it inside a
capability-scoped sandbox.

The reference packages in `extensions/` exercise this contract:

| Package | Purpose |
|---|---|
| `nai.lusi.engine` | LUSI fabric inference, provider and runtime intelligence |
| `nai.beehive.runtime` | Beehive-attributed execution and optimization evidence |
| `nai.sample.runtime-pulse` | Minimal independent third-party sample |

## 1. What Lattice owns, and what the extension owns

Lattice owns:

- Dockview composition, workspace persistence, module catalog, installation
  discovery, the module host/sandbox, the local FDC3-shaped hub, the shared
  investigation window, bounded telemetry fan-out and the canonical theme.
- The host-verified package allowlist and the served asset CSP.

The extension owns:

- Its manifest, implementation, version, integrity digests, config schema and
  the metrics it chooses to expose.
- Its own FDC3 context/intent declarations.
- The semantics of its measurements and their provenance.

Lattice never imports extension source, never evaluates it in the shell realm
and never grants it native host privileges.

## 2. Package layout

```text
extensions/
  nai.lusi.engine/
    1.0.0/
      module.json
      index.html
      app.js
      app.css
      sdk.js
```

The **installed** root is per user and is not part of the Lattice bundle:

```text
%LOCALAPPDATA%\NAI\Lattice\extensions\<module-id>\<version>\
```

`NAI_LATTICE_EXTENSIONS_DIR` overrides the root for QA and packaged products.
The host scans only `<root>/<id>/<version>/module.json`; it never lists
directories over HTTP.

Installation is an installer/NAI OS responsibility (`scripts/extensions/install-extension.ps1`).
The dashboard reads state and never deletes or rewrites package files.

## 3. `module.json`

```json
{
  "schema": "nai.module.v1",
  "id": "nai.vendor.module",
  "name": "Vendor Module",
  "description": "What this module measures and from which evidence.",
  "version": "1.0.0",
  "vendor": { "id": "vendor", "name": "Vendor Name" },
  "publisher": {
    "vendorId": "vendor",
    "keyId": "vendor-release-2026-11",
    "algorithm": "ed25519"
  },
  "product": "product-id",
  "minLatticeVersion": "0.1.0",
  "entry": "index.html",
  "integrity": {
    "algorithm": "sha256",
    "files": {
      "index.html": "<64 lowercase hex>",
      "app.js": "<64 lowercase hex>"
    }
  },
  "themeContract": "nai.theme.v1",
  "minSize": { "width": 420, "height": 320 },
  "capabilities": [
    "telemetry.read",
    "telemetry.subscribe",
    "fdc3.broadcast",
    "fdc3.intent",
    "investigation.read",
    "ticker.read"
  ],
  "fdc3": {
    "contexts": {
      "publishes": ["nai.vendor.metric"],
      "subscribes": ["nai.lattice.time-range"]
    },
    "intents": {
      "raises": ["InspectExecutionChain"],
      "handles": ["InspectModel"]
    }
  },
  "dataSources": [
    { "id": "lattice.telemetry", "required": true, "detail": "observability records" }
  ],
  "lifecycle": { "activation": "lazy" },
  "config": {
    "schema": {
      "type": "object",
      "properties": {
        "window": {
          "type": "enum",
          "title": "Live lookback",
          "values": ["5m", "15m", "1h"],
          "default": "15m"
        }
      },
      "additionalProperties": false
    }
  }
}
```

### Rules

- `id` is dotted lowercase (`^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$`), stable
  and immutable across versions.
- `version` is semver; a version must never be reused for different bytes.
- `entry` and every `integrity.files` key are package-relative paths. Absolute
  paths, drive letters, `%`, backslashes and `..` segments are rejected.
- `entry` must be listed in `integrity.files`.
- `integrity.algorithm` is `sha256`; digests are lowercase hex.
- `publisher.vendorId` must match `vendor.id`; `publisher.keyId` identifies a
  trusted Ed25519 key in the host trust store; `publisher.algorithm` is
  `ed25519`.
- The publisher signature is a detached `module.sig` over the exact
  `module.json` bytes (see §4). `module.sig` is not listed in
  `integrity.files` and is never served as an asset.
- `capabilities` must be a subset of the v1 allowlist. An unknown capability
  makes the manifest invalid; it is never silently granted.
- `themeContract` must be `nai.theme.v1`.
- `minSize` is enforced as a Dockview panel constraint where available and is
  displayed by the catalog.
- `config.schema` is a small, intentional subset: `string`, `number`, `boolean`
  and `enum`. Unknown keys are dropped; invalid values are rejected. This is not
  a general JSON Schema engine.

## 4. Installation and integrity

### Seal

```powershell
node scripts/extensions/seal-extension.mjs --package extensions/nai.lusi.engine/1.0.0
node scripts/extensions/seal-extension.mjs --all
```

The seal step writes the SHA-256 of every package file except `module.json`
itself. The manifest is the install-time trust root; its digest is reported by
the host as `manifestSha256` so an installer can pin it.

### Install

```powershell
pwsh scripts/extensions/install-extension.ps1 -All
pwsh scripts/extensions/install-extension.ps1 -Package extensions/nai.lusi.engine/1.0.0 -Force
```

Installation is staging + digest verification + atomic directory move. A
running host sees either the previous complete package or the new complete
package. `-Force` is required to replace an existing version.

### Host verification

`GET /lattice/api/extensions` returns a catalog entry only after:

1. the manifest parses and the directory id/version match;
2. every declared file exists and matches its SHA-256;
3. the entry is declared;
4. the detached `module.sig` verifies as Ed25519 over the exact `module.json`
   bytes with a publisher key trusted by the host.

If verification fails, the package is still listed with `loadable: false`, with
separate `integrity` and `publisher` status and a plain reason. The shell never
loads it.

### Publisher authenticity (independent of file integrity)

`module.sig` is:

```json
{
  "schema": "nai.module.signature.v1",
  "algorithm": "ed25519",
  "keyId": "nai-lattice-release-2026-11",
  "vendorId": "nanotrik",
  "signatureHex": "<128 lowercase hex>"
}
```

The signature covers the **manifest bytes**, which include the file-hash map,
id, version, entry, capabilities and FDC3 names. File integrity and publisher
authenticity are deliberately independent gates:

- a valid publisher signature over a manifest whose file hashes no longer match
  reports `publisher.verified: true`, `integrity.verified: false`;
- a manifest with perfect file hashes but a missing/wrong publisher signature
  reports `integrity.verified: true`, `publisher.verified: false`.

The reference batch trust root is `nai-lattice-release-2026-11`
(Ed25519 public-key fingerprint
`6b6a5d54f0dcadb9df06968b00e6c3ea95cafa7788db4f27d2a7d0934a3c1bbc` — verify
against the host constant, not this prose). The private key is kept outside the
repository in `.cert/extensions/` and is never printed or committed. A new key
id is added for rotation; a key id is never reused for different bytes.

Third-party vendors must have their public key enrolled in the host trust store
(and the host/signing release pipeline must verify that enrollment). The
current trust store is a static host constant; a revocation/enrollment service
is a future, separate trust decision.

### Serving

`GET /lattice/extensions/<id>/<version>/<relative-path>` serves **only** files
declared by the manifest, after re-verifying the digest. The response carries:

- `Content-Security-Policy: default-src 'none'; script-src <host>; …; connect-src 'none'; …`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`

`connect-src 'none'` is a security boundary: a module cannot call a provider,
cloud API or arbitrary network endpoint. Telemetry and FDC3 requests go through
the sandbox bridge.

## 5. Sandbox and execution

The shell creates:

```html
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer"
        src="/lattice/extensions/<id>/<version>/index.html?naiModule=…&naiInstance=…">
```

`allow-scripts` **without** `allow-same-origin` gives the module an opaque
origin. It cannot read the parent DOM, storage or cookies, and its network is
blocked by CSP. The parent accepts messages only from the exact iframe window.

The entry URL carries:

- `naiModule` — module id;
- `naiInstance` — Dockview instance id (e.g. `nai.lusi.engine@1`);
- `naiModuleVersion`;
- `naiSdkVersion=1`.

The host ignores these query parameters when serving the file.

## 6. Module host protocol v1

All messages are JSON, versioned with `"v": 1`.

### Module → host

```json
{ "v": 1, "kind": "hello", "moduleId": "nai.vendor.module", "instanceId": "nai.vendor.module@1" }
{ "v": 1, "kind": "request", "id": "r1", "method": "telemetry.recent", "params": { "limit": 200 } }
{ "v": 1, "kind": "context", "context": { "type": "nai.vendor.metric", "value": 42 } }
{ "v": 1, "kind": "ready", "status": "ok", "detail": "…" }
```

### Host → module

- `init` — instance identity, granted capabilities, theme tokens, config,
  investigation window, connection state, declared FDC3 directory entry, current
  contexts and — with `ticker.read` — the current public ticker state.
- `response` — `{ id, ok, result | error: { code, message } }`.
- `event` — `telemetry.batch`, `telemetry.gap`, `theme`, `context`, `intent`,
  `investigation`, `config`, `connection`, `ticker`, `dispose`.

The sample SDK is `packages/lattice-extension-sdk/nai-module-sdk.v1.js`. It
implements the handshake (retried until `init`), request/response, live
subscriptions, theme token application, and the callback surface. A vendor may
implement the protocol directly; the wire format is the contract.

### Request methods

| Method | Capability | Meaning |
|---|---|---|
| `telemetry.recent` | `telemetry.read` | Bounded recent records from the live ring |
| `telemetry.query` | `telemetry.read` | Server-side historical query, bounded pages (≤ 5,000 rows, 200k scan budget) |
| `telemetry.subscribe` | `telemetry.subscribe` | Live subscription id; host fans out one shared feed |
| `telemetry.unsubscribe` | `telemetry.subscribe` | Stop a subscription |
| `fdc3.getDirectory` | — | App directory and intent → app ids |
| `fdc3.broadcast` | `fdc3.broadcast` | Publish a declared context type |
| `fdc3.raiseIntent` | `fdc3.intent` | Resolve a declared intent |
| `investigation.get` | `investigation.read` | Shared window and current contexts |
| `investigation.setTimeRange` | `investigation.control` | Change the shared window (bounded to 30 days) |
| `investigation.focusTrace` | `investigation.control` | Ask the shell to focus a trace |
| `config.save` | `workspace.config` | Validate and persist instance config |
| `catalog.open` | `catalog.open` | Open another directory app/module |
| `host.status` | — | Feed connection and cursor |
| `ticker.state` | `ticker.read` | Current ticker config, global pause and phase reference |
| `ticker.setPaused` | `ticker.control` | Pause/resume every Lattice ticker globally |

Every method is capability-gated. `context.type` must be declared in
`fdc3.contexts.publishes`; an intent must be declared in
`fdc3.intents.raises`. A request without its capability is rejected with
`capability_denied`; an undeclared context/intent with `context_denied` /
`intent_denied`.

### Ticker configuration, pause and phase reference

`ticker.read` grants a JSON-safe snapshot of the user's presentation settings,
the global pause and a shared phase reference. `ticker.control` grants the
global pause request; it does **not** grant config writes. Configuration is
owned by the Lattice user.

```json
{
  "schema": 1,
  "config": {
    "enabled": true,
    "velocityPxPerSecond": 24,
    "initialPauseMs": 2000,
    "endPauseMs": 2000,
    "resetIntervalMs": 500,
    "minOverflowPx": 8,
    "mode": "continuous",
    "reducedMotion": "system",
    "categories": { "path": true, "component": true }
  },
  "paused": false,
  "reducedMotion": false,
  "phase": {
    "schema": 1,
    "epochWallMs": 1764100000000,
    "sharedNowMs": 4123,
    "quantumMs": 250,
    "velocityPxPerSecond": 24
  }
}
```

The host runs one monotonic ticker clock, but an iframe has a different
`performance.now()` origin. `phase.epochWallMs` is the host's epoch mapped to
UTC wall time; use `Date.now() - epochWallMs` (or the SDK helper) to compute the
shared age. Phase origins are snapped to a 250 ms grid, so sibling tickers in
different frames stay visually aligned. The module can use the same config and
phase to animate its own indicators without touching the parent DOM.

```js
const nai = NaiModule.create({ onInit, onTicker: renderTicker });
const state = await nai.ticker.refresh();
const phase = nai.ticker.phaseReference(); // null until state exists
requestAnimationFrame(function frame() {
  const sharedAge = phase.now();
  // drive a module-local indicator from sharedAge and state.config
  requestAnimationFrame(frame);
});
await nai.ticker.setPaused(true); // requires ticker.control
```

The bridge stays a capability-scoped `postMessage` channel over the existing
`sandbox="allow-scripts"` opaque-origin frame. No same-origin permission, direct
engine access, parent DOM access or network egress is added for ticker
synchronization.

## 7. Telemetry

Lattice has one bounded telemetry plane:

- `/lattice/events` — one SSE lease per document, fan-out inside the shell.
- `/lattice/api/query` — bounded server-side history.
- `nai.lattice.fabric` — product-neutral fabric events. The host projects them
  into the bounded log record shape (`component`, `level`, `message`,
  `trace_id`, `extras`, and the original `payload`), so LUSI/Beehive/other
  producers are visible without a second consumer stack.

Adding ten LUSI instances does **not** create ten upstream subscriptions. The
shell's `ExtensionTelemetryBus` subscribes to the single feed once and fans out
filtered batches to every module bridge. Per-module queues are bounded; overflow
is reported as `dropped` and a `telemetry.gap` event.

### Measurement honesty

An extension must not invent a value. If a runtime/telemetry version does not
expose a metric:

- show “not instrumented” / “not reported by this runtime”, or
- omit the metric with an explicit availability note.

The reference LUSI module labels device assignment, queue pressure, prefill,
decode and context utilisation as not instrumented in fabric telemetry v1; it
does not derive them from latency. The Beehive module shows verbatim engine
preprocessing fields and refuses to convert them into “savings”.

## 8. FDC3 subset and local hub

Lattice provides a local desktop-agent hub: typed contexts, a bounded
last-value-per-type channel, an app directory (built-ins + installed
extensions), intent resolution, open-on-demand and bounded pending delivery
while a Dockview panel boots. It is **not** a general FDC3 Desktop Agent and
does not claim FDC3 conformance; the external boundary and the relationship to
FINOS FDC3 Sail/OpenFin are documented in `docs/INTEROP-FDC3.md`.

It is **not** a claim of full FDC3 DesktopAgent conformance, and it is
independent of an optional external OpenFin/FDC3 agent. The shell reports both:

- `FDC3: no desktop agent` when no external agent is present;
- `FDC3 LOCAL: n apps` for the internal directory.

High-volume telemetry never travels over FDC3.

### Reference vocabulary

Contexts:

- `nai.lattice.trace`
- `nai.lattice.component`
- `nai.lattice.time-range`
- `nai.lattice.logSelection`
- `nai.lusi.model`
- `nai.lusi.inference`
- `nai.lusi.provider`
- `nai.beehive.execution`
- `nai.beehive.cache`

Intents:

- `InspectTrace`
- `InspectInference`
- `InspectModel`
- `InspectProvider`
- `InspectExecutionChain`
- `InspectCache`
- `ShowResourceUtilization`

Contexts are application messages: ≤ 64 KiB, an object with a valid `type`.
They are not a record transport.

## 9. Theme and visual contract

The host sends its computed `--nai-*` tokens at init and after a theme change.
The module applies them to its own document root (the sample SDK does this).
Use the canonical palette, square geometry, hairline borders, rectangular thin
scrollbars and real measured states. Do not embed a second design system.

## 10. Catalog, enable/disable, configuration

The catalog merges:

- built-in analytical modules;
- installed extension packages from the host, with integrity/version/
  compatibility status;
- per-module profile state (enabled/disabled, default config).

Actions:

- **Add to workspace / Duplicate** — opens a real Dockview panel with the
  extension params; no Lattice source import.
- **Configure** — edits the profile default via the declared config schema.
- **Enable/Disable** — persisted local profile state; disabling unloads every
  mounted instance and shows the actual reason.
- **Remove/Update** — installer-managed. The dashboard never deletes package
  files.

A profile is local to the browser profile, not a server-side installation
mutation.

## 11. One-click product provisioning (NAI OS)

The combined LUSI + Lattice + Beehive installation remains owned by NAI OS:

1. install/stage each product artifact;
2. install the analytical packages with `install-extension.ps1` (or the
   product's native installer invoking the same contract);
3. keep `%LOCALAPPDATA%\NAI\Lattice\active.json` and the host runtime untouched
   except through the shared runtime manager;
4. start the host and open the dashboard.

No manual source edit or frontend rebuild is required to discover an installed
extension. The product installation and the extension installation are
separate observable states.

## 12. Known limits (v1)

- Full FDC3 DesktopAgent API conformance and external app-directory federation
  are not claimed. The external OpenFin/FDC3 agent is optional.
- The local hub does not implement private channels or a full intent result
  protocol (`getResult()` returns `undefined`).
- The host does not sign packages; `manifestSha256` is the pin an installer can
  record. A package is trusted because the installer placed it and its declared
  files match.
- LUSI currently emits `nai.lattice.fabric` events. The host projects them into
  the log plane; real span instrumentation for the Execution Chain remains a
  LUSI-side requirement.
- The reference packages were exercised with QA fixture telemetry in an
  isolated host; a production LUSI inference workload and a signed release
  batch remain separate acceptance steps.
