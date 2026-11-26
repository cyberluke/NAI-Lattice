# Perspective Viewer — draft extension (`nai.perspective.viewer`)

Status: **draft source, not a package.** It has no `module.json` integrity map,
no `module.sig`, no approved version directory and no installation. Do not copy
it into `extensions/nai.perspective.viewer/<version>/`, seal it, sign it or
install it until the extension owner and CTO accept the host CSP delta below.

## Identity proposal

| Field | Proposed value |
|---|---|
| Module id | `nai.perspective.viewer` |
| Product | `perspective-viewer` |
| Vendor | `nanotrik` / `NANOTRIK.AI` (owner to confirm) |
| First release | `1.0.0` |
| SDK | `nai.module.sdk.v1`, min version 1 |
| Capabilities | `telemetry.read`, `investigation.read`, `workspace.config` |
| Entry | `index.html` |
| Minimum size | 640 × 420 |

## What it does

- Reads bounded pages through the existing `telemetry.query` extension bridge
  (`sinceMs`, `untilMs`, `component`, `q`, `limit`).
- Maps records to a read-only in-memory table: time, level, component, message,
  trace id, runtime sequence, caller. Payloads, extras and arbitrary values are
  not copied into the table.
- Renders with Perspective when the runtime is staged:
  1. `window.NaiPerspective.render(...)` adapter, or
  2. `window.perspective` + `<perspective-viewer>`;
  3. otherwise a bounded HTML fallback with an explicit "runtime not staged"
     notice.
- Initial bounded working set of 20,000 rows; the default query limit is 5,000.
  Rows are cleared on refresh/failure/dispose. Nothing is written to IndexedDB,
  OPFS, localStorage or a second ledger. Only window/component/query/limit
  preferences are saved through `workspace.config`.

The 20,000-row cap is an initial working-set bound, **not** a permanent engine
limit. Any later increase must come from a measured per-extension capability
profile and native memory acceptance, not from a silent code change. The cap is
also not a memory guarantee: Perspective's WASM heap and worker have their own
footprint. Native acceptance must measure total panel memory, confirm the worker
is terminated on panel close, and fail the package if it grows without bound. Do
not raise the row cap to hide a memory problem.

It is **not** a durable database and does not perform its own aggregation over
raw events. Aggregation remains a host/multi_dim concern. It applies Saigon host
tokens (`--nai-*`) and the `nai.theme.v1` contract.

## Arrow transport

`telemetry.query` currently returns JSON records, not Arrow IPC. The module
therefore builds a local table from records. The vendor adapter may expose an
optional `renderArrow({ container, ipc, themeTokens })` path when the host later
provides a bounded Arrow export; the draft checks for
`window.__NAI_PERSPECTIVE_ARROW_IPC__` only when an adapter is present. No Arrow
endpoint is invented by this extension.

## Host CSP blocker (must be resolved before packaging)

The extension serving CSP is:

```text
default-src 'none'; script-src <package>; style-src <package> 'unsafe-inline';
connect-src 'none'; ...; worker-src 'none'; ...
```

Perspective uses WebAssembly and a worker. Under this policy:

- `worker-src 'none'` blocks the Perspective worker;
- Chrome requires `'wasm-unsafe-eval'` in `script-src` for WebAssembly
  instantiation.

Proposed host delta, gated to a declared capability on the **specific signed
package identity/version** (not a host-global flag):

```text
script-src <package> 'wasm-unsafe-eval';
worker-src <package> blob:;
```

only when that package is signed by the enrolled publisher, its id/version is
accepted by the host, and its manifest declares the dedicated per-extension
capability (for example `analytics.perspective.v1`). No other extension and no
global host page inherits the relaxation. `connect-src 'none'` must remain and
the opaque-origin extension isolation must not be weakened.
This is a host security change and was **not** made by this draft.

Until that delta exists, the module is only a source and data-path draft. The
fallback table is not a substitute for the requested Perspective runtime.

## Staging and release (owner action)

1. Obtain `@perspective-dev` runtime assets (client + viewer + WASM/worker
   files) through the owner's normal dependency process.
2. Run the staging script from the repository root:

   ```powershell
   pwsh extensions/drafts/nai.perspective.viewer/scripts/stage-draft.ps1 `
     -PerspectiveDist <path-to-perspective-dist> `
     -OutDir extensions/nai.perspective.viewer/1.0.0
   ```

   The script copies the SDK and runtime, writes `module.json` with SHA-256
   integrity for every file, and prints the seal/sign/install commands. It does
   not run them.
3. Confirm the identity and capability delta with the host owner, then seal,
   sign with the enrolled publisher key, verify and install.
4. Run the native acceptance procedure; record row bounds, worker/WASM behavior,
   theme tokens and the absence of network/storage writes.

See `vendor/perspective/README.md` for the expected bundle/adapter contract.
