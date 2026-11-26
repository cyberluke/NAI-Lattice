# FDC3 Workbench native acceptance — WebView2

Status: **prepared procedure and instrumentation. Not executed.** Owner:
NAI-Lattice. This document is the native acceptance gate for the approved FDC3
web-application profile. It does not claim FDC3 3.0 conformance.

## Pinned inputs

- Upstream: FINOS `v3.0`, commit `ddb820e4ba52e0c078f59bac90ea980cf54303e2`.
- Deployed Workbench snapshot: `qa/finos-workbench/pin.json` (index plus 9
  assets, measured 2026-11-26).
- Harness identity and limits: `qa/fdc3/conformance-plan.md`.

The Workbench build is not committed upstream at v3.0; the pin records deployed
bytes from the approved origin `https://fdc3.finos.org`.

## Prerequisites (all are external gates)

1. A CTO-authorized host build/deploy containing the source delta in
   `lattice_interop.rs`, `gastown_orto.rs`, `main.rs` and `lattice_assets.rs`.
2. `GET /lattice/api/interop/directory` and `/policy` reachable same-origin.
3. CSP `frame-src 'self' https://fdc3.finos.org`; `connect-src 'self'`.
4. The host started with a DevTools endpoint for observation, for example:
   `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9241`.
5. A real workstation session; no synthetic data is used for the acceptance
   result.

No step in this document starts, builds, installs, restarts or deploys the host.

## Instrumentation

The approved panel exposes read-only attributes:

| Attribute | Meaning |
|---|---|
| `data-fdc3-surface="approved"` | the panel is the FDC3 gateway profile, not a plain preview |
| `data-fdc3-app-id` | approved directory app id (`fdc3-workbench`) |
| `data-fdc3-instance-id` | logical gateway instance (distinct per duplicate) |
| `data-fdc3-panel-id` | Dockview panel id (`fdc3:<instance>`) |
| `data-fdc3-state` | `pending`, `connected`, `rejected`, `disconnected`, `revoked` or `absent` |
| `data-fdc3-generation` | connection generation, incremented on each WCP handshake |
| `data-fdc3-channels` | joined user channels |
| `data-fdc3-connected-at` | connection timestamp |
| `data-fdc3-failure` | failure class when rejected |

The directory rows expose `data-fdc3-app-id` and
`data-fdc3-approved`; the launch action exposes `data-fdc3-action="open-fdc3"`
and the confirmation exposes `data-fdc3-action="confirm"`.

Probe:

```powershell
node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241
node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --open --assert-connected
# Adversarial same-origin framing guard: creates a hidden same-origin iframe
# to /lattice/ and fails when its document is readable.
node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --frame-guard
# If the dashboard target URL does not contain /lattice/, select it explicitly:
node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --match localhost
```

The probe only reads dashboard attributes and iframe `sandbox`/`allow`. It
never injects into the remote app and never grants a permission.

## A. Handshake procedure

1. Open the dashboard and the **Interop Directory** panel. Confirm the policy
   chip reads `HOST POLICY LIVE`, not `EMPTY`.
2. Find the `fdc3-workbench` row. Confirm `FDC3 APPROVED` and that `OPEN FDC3`
   is enabled.
3. Select `OPEN FDC3`, review the approved origin, confirm. The Workbench
   panel must show `WAITING` and then `CONNECTED`.
4. Record from the probe: `state=connected`, `generation>=1`, non-empty
   `connectedAt`, and the frame origin exactly `https://fdc3.finos.org`.
5. Confirm the Interop Inspector has `app.connect` with direction `inbound`,
   channel `fdc3.wcp`; no payload body, signature bytes or custom metadata
   values may appear.
6. Confirm the iframe has exactly
   `sandbox="allow-scripts allow-same-origin allow-forms"`,
   `referrerpolicy="no-referrer"`, and `allow="fullscreen"`. No NAI SDK, no
   native capability, no additional permission is present.

Failure classes are meaningful: `opaque_origin`, `origin_not_approved`,
`url_identity_mismatch`, `stale_instance`, `invalid_handshake` and
`duplicate_instance`. A rejected app must not receive a MessagePort.

## B. Interoperability coverage

Operate the Workbench UI; record the result of each:

| Check | Expected evidence |
|---|---|
| Workbench joins the user channel | `data-fdc3-channels` contains `fdc3.channel.nai-lattice`; Inspector `channel.join` |
| Workbench publishes `fdc3.instrument` | Markets chart/company updates; Inspector `context.received`; metadata `source.appId = fdc3-workbench` |
| Markets publishes `fdc3.instrument` | Workbench receives it; Inspector `context.broadcast` direction outbound; same FDC3 trace id preserved |
| Intent discovery | Workbench sees `ViewChart`, `ViewInstrument`, `ViewNews`, `ViewQuote`, `ViewResearch`, `InspectExecutionChain` where the local directory declares them |
| Intent result | Workbench raises `ViewChart`; response identifies the local app and returns the bounded result context; no fabricated provider data |
| Source metadata | `ContextMetadata.source` and `traceId` are preserved; FDC3 trace id and Lattice trace id remain distinct fields |
| `InspectExecutionChain` | opens the Execution Chain panel, sets the trace, returns `ready`/`catching_up`/`incomplete`/`absent`; the panel shows the same trace |

## C. Workspace docking matrix

Run each operation while the Workbench is connected. Read the probe before and
after.

| Operation | Expected |
|---|---|
| Reorder tabs | same `data-fdc3-instance-id`, same `generation`, state still `connected`; no new permission |
| Move to another group | same instance/generation/connection; channels preserved |
| Split horizontally / vertically | same instance/generation/connection; frame size changes only |
| Float and redock | same instance if the iframe survives; if the frame is recreated, old generation is invalidated and a new authenticated connection appears with a higher generation |
| Resize | same instance/generation/connection |
| Duplicate | **new** `data-fdc3-instance-id` and panel id; independent connection/generation/channel membership; no shared MessagePort |
| Close duplicate | its instance disappears; original remains connected; Inspector records `app.disconnect` / `app.revoked` |
| Close original | no orphan instance; probe returns no panel for that instance; official handler registration removed |
| Save/restore workspace | persisted approved descriptors restore; instance ids are stable across restore; if the frame reloads, a fresh handshake occurs |
| Switch workspace preset and back | no stale instance from the previous preset; panels restore per preset |

If an operation recreates the frame, the old MessagePort must be closed and the
old connection generation must not be reusable. The new connection must pass
WCP1/WCP3/WCP4 again; it must not be silently inherited.

## D. Native permission check

Before and after each move/duplicate:

- iframe `sandbox` is unchanged;
- `allow` is unchanged (`fullscreen` only);
- no `window.naiLattice*` API exists inside the remote frame;
- no new host capability is granted in Inspector or extension telemetry;
- layout operations touch only Dockview and gateway state, never the extension
  capability registry.

Record one negative control: an unapproved origin or a mismatched identity must
still be rejected after the movement sequence.

## E. InspectExecutionChain acceptance

The intent must open the persistent Execution Chain panel and return the real
investigation result. In addition to `ready`, `catching_up`, `incomplete` and
`absent`, acceptance includes **conflicting trace-ID rejection**:

1. build a context with two different **Lattice** trace IDs, for example
   top-level `trace_id = A` and `id.trace_id = B`, or `trace_id = A` and
   `traceId = B`;
2. raise `InspectExecutionChain`;
3. expect a malformed/conflicting-context rejection, not a first-match result;
   `InvestigationStore.trace` must not change, no `execution-chain` panel request
   may be issued for the rejected context, and no graph result is returned.

`metadata.traceId` is the separate FDC3 namespace and is not a Lattice
candidate. A context with one FDC3 trace ID and one Lattice `trace_id` is valid;
a context with only FDC3 metadata is missing, not conflicting.

**Source status: corrected under the CTO exception.** `resolveLatticeTraceId`
collects all supported Lattice candidates, rejects malformed candidates, and
rejects conflicting distinct IDs before any `setTrace`, panel request or graph
fetch. `metadata.traceId` is ignored as the separate FDC3 namespace. Regression
tests are prepared; execution is still gated.

**Execution status: not run.** The source correction and tests remain unbuilt
and unexecuted pending consolidated verification.

## F. Frame navigation isolation

Requirement: an approved FDC3 frame must not be able to navigate into privileged
same-origin host content while retaining
`sandbox="allow-scripts allow-same-origin allow-forms"`. The approved app needs
`allow-same-origin` to keep its own origin and storage; the host must prevent the
frame from becoming a same-origin viewer of the dashboard.

Verification steps:

1. in the Workbench frame console, attempt `location.href = <dashboard-origin>/`
   (and a privileged host path);
2. expect the frame navigation to be blocked or the host response to refuse
   framing; no host dashboard UI renders inside the approved frame;
3. confirm the parent DOM is not reachable from the frame, no WCP4 succeeds
   after the navigation, and the gateway records the navigation/disconnect;
4. retain the sandbox string unchanged.

**Source status: corrected under the CTO exception.** 
`apps/nai-fabric-host/src/lattice_assets.rs` now emits
`frame-ancestors 'none'` for the embedded shell and its aliases, and
`gastown_orto.rs::write_html` emits `frame-ancestors 'none'` for the privileged
admin and legacy HTML. The extension CSP remains unchanged, so signed
extensions stay embeddable in the dashboard, and the approved FDC3 frame keeps
`allow-same-origin`. The fix is source-only and unbuilt.

Route audit:

| Route | HTML source | Protection |
|---|---|---|
| `/`, `/ui`, `/index.html` | `write_html` (admin UI) | `frame-ancestors 'none'` |
| `/lattice`, `/lattice/` | embedded shell, or legacy fallback | `frame-ancestors 'none'` |
| `/lattice/legacy`, `/lattice/legacy/` | `write_html` legacy | `frame-ancestors 'none'` |
| `/lattice/next`, `/lattice/next/`, `/lattice/next/*` | `lattice_assets::serve` alias | `frame-ancestors 'none'` |
| `/lattice/assets/*` | embedded static assets | `frame-ancestors 'none'` |
| missing bundle | 302 to `/lattice` | final legacy HTML is protected |
| `/dashboard` | JSON, not HTML | not a framing surface |
| `/lattice/icon` | PNG | not a privileged HTML surface |
| `/lattice/extensions/*` | extension HTML | **unchanged**; must remain frameable by the shell |

The existing case-insensitive `Host` parsing, duplicate-`Host` rejection,
loopback `Host`/`Origin` authority checks and trusted extension-origin
configuration in `gastown_orto.rs` are preserved; no trusted authority is read
from the incoming `Host` header. Those corrections are already present in the
shared tree and remain owned by the Rust host lane.

Operational consequence: the Lattice dashboard and admin UI must be hosted
top-level (or in a signed extension's own frame policy surface), not embedded in
another same-origin HTML page. This is the intended anti-framing behavior, not a
regression.

**Native acceptance status: pending.** The adversarial case is:

1. with the approved Workbench connected, run in its frame console:
   `location.href = '<dashboard-origin>/lattice/'` (and `/`, `/ui`,
   `/index.html`, `/lattice/legacy`, `/lattice/next/`);
2. expect the navigation to be blocked by `frame-ancestors 'none'`; no host
   dashboard renders inside the approved frame and the parent DOM is not
   reachable;
3. confirm no WCP4 succeeds after the navigation and the gateway records the
   navigation/disconnect;
4. confirm a signed extension still renders in its own iframe (the legitimate
   embedding policy is preserved).

The probe can exercise the same guard with `--frame-guard`; it creates a hidden
same-origin iframe to `/lattice/` and exits non-zero if `contentDocument` is
readable. This is a same-origin framing equivalent of the approved app
navigation attempt; the manual Workbench case remains the primary evidence.

No native run or host build was performed under this exception.

## G. Formal conformance boundary

The upstream automated pack at v3.0 implements 2.0/2.2 tests and drives the
FINOS reference Desktop Agent. A green run there is not a Lattice result. Do
not describe this procedure or any subset as "FDC3 3.0 conformant"; the exact
claim is "native acceptance of the implemented WCP/DACP subset", with the
evidence attached.
