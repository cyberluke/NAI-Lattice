# Lattice interop: local hub, FDC3 web gateway, Sail, App Directory, Markets and N-Pilot

Status: **v3 source integration** (2026-11-26). Owner: NAI-Lattice.

> **Operational gate.** This document records source and verification work in the
> shared tree. No production build, package, install, restart or deployment was
> performed. Those actions require an explicit CTO order. The production host
> remains untouched.

Lattice has four distinct interop layers. They are not competing
implementations of the same thing:

| Layer | Owner | Scope |
|---|---|---|
| `LatticeInteropHub` | NAI-Lattice | Typed contexts, app directory, intent routing and FDC3 3.0 metadata **inside one Lattice dashboard**, including sandboxed extension instances |
| FDC3 web gateway (`fdc3-web/`) | NAI-Lattice | Official FINOS `fdc3-web-impl` WCP/DACP server for **approved remote apps only**, hosted in an isolated frame |
| `Fdc3Adapter` + external Desktop Agent | Optional host/vendor | Cross-application FDC3 interoperability across desktop apps, channels and app directories |
| Sandboxed remote web app | NAI-Lattice shell | Explicitly authorized third-party FINOS directory content with **no** Lattice API injection |

The local hub is not advertised as an FDC3 Desktop Agent. The web gateway speaks
WCP/DACP to approved frames but has **not** been run against the official
conformance suite, so FDC3 conformance is not claimed. The adapter is the only
path to a real external agent. A remote web app is never a signed
`nai.module.v1` extension.

## 1. Verified dependency identities

Verified on 2026-11-26 from the authoritative package registry / GitHub / FINOS
endpoints:

| Component | Verified identity | Notes |
|---|---|---|
| FDC3 Standard 3.0 | GitHub release `v3.0`, published `2026-10-26T14:50:47Z`; `https://github.com/finos/FDC3/releases/tag/v3.0` | Metadata, source identity, trace propagation, `Channel.clearContext`, security/identity experiments, conformance suites |
| FDC3 Standard 2.2 | GitHub release `v2.2`, published `2025-04-08T15:23:51Z` | WCP, DACP and Agent Bridging; the maintenance line still used by some third-party apps |
| `@finos/fdc3` | `3.0.0`, Apache-2.0, npm published `2026-10-26T14:56:44Z`; shasum `a266be65cce3e0a005599face2749aa4e71d8eaa`; integrity `sha512-fEF4ONWQ7JrTd9xczX6CynT2BW7tpGkTEjTzBItumAmgCZLM62jMXl0bYmn8HR4tI8jjZi3WhpwflG1OGDJJBw==` | Already installed in the dashboard workspace |
| `@finos/fdc3` 2.2 line | `2.2.3`, npm published `2026-05-14T15:39:53Z` | Used by several directory demos and by current Sail |
| `@finos/fdc3-web-impl` | `3.0.0`, Apache-2.0, exact dependency in `packages/lattice-dashboard`; integrity `sha512-xBWpd7PkY8zC3y4AgZdLfLBfLPJ/1MFJs5Exsw2wzY7dnhzex1i0bHHHpSAAL0Gr5M5UZjYh4CEbCKvnf+05qg==` | Official `DefaultFDC3Server`, `BroadcastHandler`, `IntentHandler` and `BasicDirectory` used by the web gateway; not a second agent implementation |
| FDC3 conformance suite | `toolbox/fdc3-conformance` `3.0.0` at commit `ddb820e4ba52e0c078f59bac90ea980cf54303e2` (`refs/tags/v3.0`) | Node `>=22`, Playwright `^1.64.1`; at this commit the automated pack implements 2.0/2.2 tests, not a 3.0 pack. See `qa/fdc3/conformance-plan.md` |
| FDC3 Sail repository | `finos/FDC3-Sail`, Apache-2.0, 53 stars, 67 open issues, pushed `2026-11-23T06:33:01Z`, not archived | FINOS incubating; README says active development / not production ready |
| `@finos/sail-browser-agent` | `3.0.0-beta.1`, Apache-2.0; gitHead `bc80f0968292e681f3cd49194ba83cdbe17c0675`; shasum `ed2e2000d6bf1c37765d515dc65ad7282eee2241`; integrity `sha512-uoIgbcYvmS7rQtVDqB25oZYmEYnq/Rx3VqFyRO3sQEI4j8eNPHDo60D93ldwcKWmuwG1Hc1Z7xRaRCswk6q1yg==` | Depends on `@finos/fdc3 ^2.2.3`, `@finos/fdc3-schema ^2.2.1-beta.3`, `@finos/sail-headless-agent 3.0.0-beta.1` |
| FINOS App Directory | `https://directory.fdc3.finos.org/v2/apps` HTTP 200, `Access-Control-Allow-Origin: *`, `Cache-Control: max-age=600`, last modified `2025-09-19T10:33:08Z`, 10 records | CORS allows a browser fetch, but the production dashboard CSP currently blocks it (`connect-src 'self'`); see §11 |
| FDC3 Workbench asset | `https://fdc3.finos.org/toolbox/fdc3-workbench/`; entry `assets/index-DEAVts1C.js`, 162,389 bytes, SHA-256 `7c7f7fb6118303834d1c9b89ffcdd9afb028e0b75f387d49230b314d7389d9a5` | Deployed snapshot measured 2026-11-26; full index and 9-asset pin in `qa/finos-workbench/pin.json`. Bundle inspection: `getAgent` 1, `window.fdc3` 16 (inside the preload fallback), `getCurrentContextWithMetadata` 3, `addIntentListener` 34, `joinUserChannel` 24. The build is not committed at v3.0, so the pin records deployed bytes, not a repo build |
| Perspective client | `@perspective-dev/client@5.10.0`, Apache-2.0; shasum `e641f62c6196d6d3baa18c0daeb0bb95b1c68792`; integrity `sha512-SUolZZth24L5LJnfxNraq54xoe4SACSS7jF/BVeHjMgkx0wFtyEaCAl1qlic5GtdIoZZXVvkJmrrqe70oA48EA==`; 2,516,734 bytes unpacked, 83 files | Evaluation only; not installed or bundled |
| Perspective viewer | `@perspective-dev/viewer@5.10.0`, Apache-2.0; shasum `321dc6f92072969bfa633483afcaeb0e84890232`; integrity `sha512-KrOySbOzVJR8Gx87k2Nx842uggTAYQWizLELB8aSDPBvUJF1uGzHqeGRupZG9q+ksph1W6hqam003m8Qa2eRXw==`; 6,394,625 bytes unpacked, 150 files | Evaluation only; ~9 MB combined before WASM/runtime assets |

`apps.connectifi-interop.com` (the host for four of the five requested demos)
did **not resolve** on 2026-11-26 (`DNS name does not exist`). That is an
availability fact, not a judgement about the apps.

## 2. FDC3 2.2 / 3.0 evaluation and the implemented subset

The 3.0 release adds first-class `ContextMetadata` and clarifies security:

- delivered metadata carries `source` (`AppIdentifier`), `timestamp` and a
  `traceId`;
- an app may provide `traceId`, `signature`, `antiReplay` and `custom`;
- `getCurrentContextWithMetadata` retrieves context plus metadata;
- `IntentResolution.getResultMetadata` returns result metadata;
- `Channel.clearContext` / `contextCleared` exist for channel lifecycle;
- source application identity and metadata are first-class rather than an
  ad-hoc envelope;
- security/identity verification and new conformance suites are part of the
  3.0 track.

Lattice implements this **bounded subset** in
`packages/lattice-dashboard/src/interop/`:

| Feature | Implemented? | Notes |
|---|---|---|
| `ContextMetadata` source/timestamp/traceId | Yes | `createContextMetadata`; app-provided `traceId` forwarded unchanged |
| `signature` / `antiReplay` / `custom` preservation | Yes (opaque, bounded) | Signature and antiReplay must be paired; no cryptographic verification |
| `getCurrentContextWithMetadata` | Yes | Returns `null` when an older external agent supplies no metadata; never fabricates a source |
| `IntentResolution.getResultMetadata` | Yes | Result source is the resolved app; traceId preserves the workflow |
| `Channel.clearContext` / `contextCleared` | Local app channel only | `nai.lattice` channel; external channels remain the agent's responsibility |
| WCP / DACP (approved web apps) | Implemented subset | Official `fdc3-web-impl` server: `WCP1Hello`, `WCP3Handshake`, `WCP4ValidateAppIdentity`, `WCP6Goodbye`, DACP intents and user channels; see §2a |
| Agent Bridging | No | Out of scope; the external Desktop Agent owns it |
| Private channels, `close`, `newInstance` | No | Not implemented in this subset |
| Intent result payloads | Remote -> local only | The gateway collects a bounded result context from an approved app; local hub intents stay one-way |
| Security/identity verification | Policy + identity validation, no signature trust | Exact origin, URL, window, instance and generation checks plus revocation; metadata is preserved but not cryptographically verified |
| FDC3 conformance | **Not claimed** | Gateway regression tests pass; the official suite has not been run |

The extension protocol remains v1 and additive: `fdc3.broadcast` and
`fdc3.raiseIntent` accept optional `metadata`; context/intent events carry
metadata; `fdc3.clearContext` is capability-gated by `fdc3.broadcast`; the
module SDK exposes the same fields. Older modules that ignore metadata still
work.

## 2a. FDC3 web Desktop Agent gateway (WCP/DACP)

The gateway is a **separate profile for approved remote applications**, not a
new capability for signed modules. Signed `nai.module.v1` extensions keep the
hub protocol and never receive WCP, DACP or a frame transport.

`packages/lattice-dashboard/src/interop/fdc3-web/`:

- `gateway.ts` wraps the official `DefaultFDC3Server` with
  `BroadcastHandler`, `IntentHandler` and a `MutableDirectory`; it owns the
  frame message listener, the `MessagePort` transfer on `WCP3Handshake`, the
  `WCP4ValidateAppIdentity` check, `WCP6Goodbye` and DACP dispatch.
- `server-context.ts` implements `ServerContext<AppRegistration>` for the
  official handlers. Local app ids are opened by the Lattice shell; the
  synthetic `lattice.invalid` URL in their directory record is never fetched.
- `identity.ts` validates the app id, exact frame URL, exact origin, window
  identity, instance id and generation. Opaque (`null`) origins and URL/origin
  mismatches are rejected; a stale instance is revoked rather than reused.
- `directory.ts` projects the local app catalog and the host-approved remote
  set into the official `BasicDirectory`. Local records declare
  `fdc3Version: '3.0'` because the upstream validator rejects the
  three-component `3.0.0` in app records.
- `policy.ts` reads the host policy and refuses to frame or connect an origin
  that the host has not explicitly approved. There is no client-side
  "allow everything" fallback.

Context and intent flow:

- an approved app joins `fdc3.channel.nai-lattice` through DACP; broadcasts are
  forwarded both ways with FDC3 3.0 metadata preserved;
- a remote `raiseIntent` resolves through the official intent handler and the
  Lattice directory; the gateway delivers a bounded result context and keeps
  the FDC3 trace id distinct from the Lattice trace id;
- `InspectExecutionChain` resolves to a real investigation result that
  distinguishes `ready`, `catching_up`, `incomplete` and `absent` (see §9);
- every lifecycle and message outcome is recorded in the bounded journal, never
  with payload bodies, signatures or custom metadata values.

Host boundary. `apps/nai-fabric-host/src/lattice_interop.rs` (source only,
unbuilt) adds the same-origin endpoints the gateway needs:

| Endpoint | Purpose |
|---|---|
| `GET /lattice/api/interop/directory` | server-side fetch, validation and bounded cache of the FINOS App Directory; the dashboard keeps `connect-src 'self'` |
| `GET /lattice/api/interop/policy` | approved origins, the same-origin preview route, provider identity and version |
| `GET /lattice/api/interop/preview?appId=...` | script-free same-origin preview document for exactly one validated directory record; its own CSP frames only that record's exact origin |
| `POST /lattice/api/interop/evidence` | bounded interop evidence into `observability.log.v1` |

`lattice_assets.rs` emits `frame-src 'self'` by default. Only when the runtime
capability policy authorizes remote applications does it add exactly
`https://fdc3.finos.org`; never blanket `https:`. Display-only records do not
widen this directive: the dashboard frames the same-origin preview document, and
that document's own CSP frames exactly one directory origin. The policy endpoint
is the authority for the effective origins.

### Capability policy (0.1.13)

The ordinary host compiles FINOS remote support in but keeps it disabled by an
explicit, fail-closed policy:

- default profile `restricted` (no policy) → `remoteApplicationsEnabled=false`,
  `frame-src 'self'`, preview 403;
- `standalone` and `nai-os` profiles are independent and must match the policy
  `profile`;
- remote enablement requires `securityBoundary.qualified=true`, a boundary
  reference, and a non-empty, unexpired operator/CTO authorization;
- `NAI_LATTICE_REMOTE_APPS` is veto-only; `1` cannot enable by itself;
- policy path: `NAI_LATTICE_CAPABILITY_POLICY` or
  `%LOCALAPPDATA%\NAI\Lattice\capability-policy.json`;
- schema: `nai.lattice.capability-policy.v1` (see
  `dist/0.1.13/policy/`).

The `nai-os` profile stays unqualified until NAI OS completes its native
security-boundary acceptance.

Verification: `tests/fdc3-web-gateway.test.ts` covers handshake, identity
rejection, user channels, bidirectional contexts, `ViewChart` resolution with a
result context, and stale-instance rejection/revocation with fake frames.
`tests/interop-evidence.test.ts` covers redaction, batching, retry order, queue
bounds and fetch-disabled behavior. For the display-only path,
`lattice_interop::tests` covers the exact-origin preview CSP and rejection of
unknown, non-web, insecure, credentialed and private records;
`tests/interop-directory.test.ts` covers the `previewUrl` policy field and the
persisted `previewPath` validation. Neither is a real WebView2 handshake or an
official conformance run; see `qa/fdc3/conformance-plan.md`.

## 2b. Workspace application lifecycle (Dockview)

The approved app profile is a normal Dockview panel, but its connection has a
lifecycle that must survive workspace movement:

- **Ordinary move** (tab reorder, cross-group docking, split, resize, float and
  redock in the same document): Dockview reparents the existing DOM. The iframe,
  MessagePort, channel membership and intent registrations stay intact. No
  permission is granted by a layout operation.
- **Recreated frame** (component remount or a popout that reloads the document):
  `Fdc3AppPanel` attaches the new frame; `Fdc3WebGateway.attachFrame` retires the
  old transport and drops the old generation, then the app must complete
  WCP1/WCP3/WCP4 again. A stale component unmount calls
  `detachFrame(instanceId, oldFrame)` and is ignored when the registered frame is
  already the new one, so it cannot kill the new connection.
- **Restore / preset switch**: `WorkspaceDock` reconciles gateway instances
  against the panels that actually exist. Missing instances are disconnected and
  their official handler registrations are removed; this is not run on ordinary
  moves.
- **Duplicate**: `duplicateFdc3Descriptor` keeps the approved appId/title/URL/
  origin but allocates a fresh instance id and panel id. The duplicate has its
  own frame, port, channel membership and intent registrations. `remote-app`
  duplication also preserves its descriptor (it previously dropped it).
- **Close**: panel unmount detaches by exact frame; the gateway closes the port,
  calls the official server cleanup and deletes the instance registration.
  `reconcileInstances` is the backstop after layout replacement.
- **Permissions**: the frame sandbox remains exactly
  `allow-scripts allow-same-origin allow-forms`, `referrerpolicy=no-referrer`;
  there is no NAI SDK, native capability or postMessage credential bridge in the
  approved profile.

The panel exposes read-only `data-fdc3-app-id`, `data-fdc3-instance-id`,
`data-fdc3-panel-id`, `data-fdc3-state`, `data-fdc3-generation`,
`data-fdc3-channels`, `data-fdc3-connected-at` and `data-fdc3-failure`
attributes. `scripts/qa/fdc3-workbench-acceptance.mjs` reads them through a
DevTools endpoint; `qa/fdc3/workbench-native-acceptance.md` is the full WebView2
procedure and docking matrix.

New source is prepared, not executed under the CTO gate:
`src/interop/fdc3-web/duplicate.ts`, the gateway lifecycle methods, the
`WorkspaceDock` duplicate/reconcile paths and the acceptance probe. The
Dockview/Saigon owner must verify the movement matrix before consolidated
acceptance.

### Trace identity is not W3C span identity

The FDC3 workflow `traceId` and a Lattice/W3C trace id are different namespaces:

- `metadata.traceId` is the FDC3 message/workflow trace;
- `nai.lattice.trace` carries the Lattice trace id (`id.trace_id` or
  `traceId`);
- the Interop Inspector displays both, separately, and never equates them.

The hub adds the current Lattice trace id to journal entries for correlation
when the envelope is not itself a trace context. It never copies the FDC3
trace id into a Lattice trace field.

## 3. FINOS FDC3 Sail — evaluation and decision

FDC3 Sail is an open implementation of the FDC3 standard. Its product path is a
browser-resident Desktop Agent: `@finos/sail-browser-agent` owns WCP/MessagePort
connections, `@finos/sail-headless-agent` provides agent behavior, and the
Sail shells compose examples. It targets FDC3 2.2 conformance and is extending
toward 3.0.

**Decision for this delta: do not bundle Sail into the signed host.**

Reasons, all verified:

1. The published browser agent is `3.0.0-beta.1`, and the repository/README
   describe active development and not-production-ready status.
2. It depends on `@finos/fdc3 ^2.2.3` while the dashboard pins `3.0.0`. A host
   integration would carry two FDC3 runtimes (or a controlled downgrade) and
   need explicit compatibility tests.
3. Sail is a Desktop Agent. Bundling it inside the dashboard would create a
   second desktop-agent implementation alongside `LatticeInteropHub` and expand
   the signed host's attack surface (WCP MessagePorts, app-directory trust,
   remote content) without a conformance run.
4. The existing `Fdc3Adapter` already discovers `window.fdc3`/`getAgent` and can
   be backed by any external agent. The integration seam exists without adding
   the beta dependency.

Adoption gate if the platform later chooses Sail:

1. run the FINOS conformance harness for the exact target version;
2. prove WCP/channel isolation, remote-origin trust and MessagePort lifecycle
   in the real WebView2 host;
3. resolve the FDC3 2.2/3.0 dependency skew;
4. keep the module bridge and `LatticeInteropHub` API unchanged; Sail backs the
   external boundary, not the opaque-origin module bus;
5. measure bundle size, startup and crash behavior before signing a host build.

## 4. FINOS App Directory — actual records and compatibility

The live directory now returns 10 records. The requested five:

| Requested app | appId | Type | URL | Declared Sail injection | Intents |
|---|---|---|---|---|---|
| TradingView Chart | `trading-view-chart` | web | `https://apps.connectifi-interop.com/sail/tradingviewChart.html` | `2.0` | `ViewChart` |
| Ticker Grid | `ticker-grid` | web | `https://apps.connectifi-interop.com/sail/tickerGrid.html` | `2.0` | — |
| Ticker Details | `ticker-details` | web | `https://apps.connectifi-interop.com/sail/tickerDetails.html` | `1.2` | `ViewInstrument` |
| News API | `news-api` | web | `https://apps.connectifi-interop.com/sail/newsAPI.html` | `2.0` | `ViewNews` |
| FDC3 Workbench | `fdc3-workbench` | web | `https://fdc3.finos.org/toolbox/fdc3-workbench/` | `1.2` | — |

The directory also lists `ticker-prev-close` (`ViewQuote`, injectApi 2.0),
`ticker-chart` (`ViewChart`, 2.0), `adaptable` (`ViewInstrument`, 2.0),
`fdc3-explained` (injectApi 1.2) and `symphony` (no Sail injection; chat
intents). These are additional candidates; none is automatically trusted.

Findings:

- **Four demos are currently unreachable.** `apps.connectifi-interop.com` does
  not resolve. Their FDC3 behavior and their Sail-injected API cannot be
  certified from this environment. The directory record is still shown, with
  the note and an unavailable DNS fact.
- **The Workbench is reachable.** Its current bundle calls `getAgent()` and
  contains the FDC3 3.0 `getCurrentContextWithMetadata` path, with a preload
  polling/fallback (`window.fdc3` occurs 16 times in the bundle). That mixture
  is not proof that the app only works with a Sail-injected global. The
  directory record still declares `injectApi: 1.2`, which is stale relative to
  the bundle and does not establish runtime compatibility.
- **Sail-specific injection is not emulated.** Lattice does not create
  `window.fdc3` in a remote frame. A directory declaration that says "Sail
  injectApi 2.0" is shown as `SAIL INJECT 2.0` and remains an explicit
  compatibility risk. Apps that require that injection will not receive FDC3
  messaging from Lattice's sandbox.
- **Remote web apps are not signed extensions.** The directory client
  normalizes them into `FinosRemoteApp` records with `kind: 'remote'`; they never
  enter the `nai.module.v1` catalog and never receive an extension capability.
- The directory serves the FDC3 2.x app record shape. The optional 3.0
  `fdc3Version` field is preserved when present, not invented.

### Directory implementation

`packages/lattice-dashboard/src/interop/directory.ts`:

- fetches `/v2/apps` with `credentials: 'omit'`, `mode: 'cors'`, a timeout and a
  10-minute in-memory cache;
- validates `applications`, rejects duplicates/invalid records with warnings,
  caps the list at 200;
- normalizes intents (`listensFor`/`raises`), context types, publisher,
  version, icon URL and `hostManifests.sail.injectApi`;
- labels records `sail-injected` or `unverified`; it never labels an app
  `standard` automatically;
- returns `source: 'live' | 'cached'` and warnings; on failure it serves the
  last snapshot only as `cached`, or throws when no snapshot exists.

**Display-only preview without widening the shell CSP.** The host policy
advertises `previewUrl` (`/lattice/api/interop/preview`). The dashboard persists
that path with a display-only remote descriptor and frames
`/lattice/api/interop/preview?appId=<directory-app-id>` instead of the remote
URL. The host:

- looks the app id up in the last validated FINOS directory snapshot; the remote
  URL comes from the directory record, never from the request;
- re-validates the record's HTTPS URL and rejects credentials, loopback,
  private, link-local, `.local`, non-web and unknown records;
- serves a script-free document whose CSP is
  `default-src 'none'; frame-src <exact origin>; frame-ancestors 'self'` and
  whose only content is one sandboxed iframe;
- never proxies the remote content: the browser loads it directly from its own
  origin. The preview gets no FDC3 messaging, no NAI SDK and no relay;
- keeps the sandbox to `allow-scripts allow-same-origin allow-forms`, so
  popups, top-navigation and downloads remain blocked. An app that needs those
  flows will not complete them in display-only mode.

The route is not an open frame proxy: a request can name a directory `appId`,
not a URL. An origin outside the directory cannot be framed through it.

**Production CSP and directory (source resolved, activation pending).** The
gateway needs a same-origin directory and a frame capability. Both are
implemented in host source:

- `GET /lattice/api/interop/directory` performs the FINOS fetch server-side with
  validation and a bounded cache, so the dashboard keeps `connect-src 'self'`.
  A conditional `304 Not Modified` is classified before the body is read and
  refreshes the cached timestamp; it is not treated as an empty JSON payload;
- `GET /lattice/api/interop/policy` is the authority for approved origins, the
  `previewUrl` sandbox route, provider identity and version;
- `lattice_assets.rs` emits `frame-src 'self'` by default; an authorized
  capability policy adds exactly `https://fdc3.finos.org`, never blanket
  `https:`. See “Capability policy (0.1.13)” above.

This removes the earlier hard blocker **in source**. The production host binary
still serves the old policy until a build/deploy is authorized; nothing in this
delta changed a running process. The iframe remains
`sandbox="allow-scripts allow-same-origin allow-forms"` with no injected API, no
`postMessage` bridge and no native capability. `script-src`, `style-src` and
`connect-src` for the dashboard stay tight.

## 5. Remote app launch and sandbox boundary

`packages/lattice-dashboard/src/modules/interop/InteropDirectory.vue` and
`RemoteAppPanel.vue` implement:

- directory discovery with explicit `REFRESH` and live/cached provenance;
- a confirmation dialog showing the exact origin, the third-party warning and
  the Sail-injection warning; the confirm button is focused and Escape cancels;
- `PREVIEW` opens a persisted Dockview `remote-app` panel. When the host policy
  provides `previewUrl`, the panel frames the host's script-free preview
  document for that directory `appId`; otherwise it falls back to the direct
  remote frame, which only works when the origin is already in `frame-src`;
- `VIA AGENT` calls the external Desktop Agent's `open(appId)` only; it does
  not inject anything into the app;
- external user channel list/join/leave when the agent supports it;
- a missing external agent is a normal state: the panel shows `NOT CONNECTED`,
  explains that the built-in Lattice gateway remains active for host-approved
  apps, and offers `DETECT AGAIN`. A standard FDC3 `AgentNotFound` discovery
  result is not surfaced as an error.

The remote frame policy is enforced at directory normalization, at persisted
descriptor validation (HTTPS, credentials, private hosts, origin consistency)
and again at panel render/launch (including same-origin rejection):

- absolute **HTTPS** only; no `http`, `file`, `blob`, `data` or `javascript`;
- no embedded credentials;
- no loopback, private, link-local or `.local` host;
- no same-origin with the dashboard;
- `sandbox="allow-scripts allow-same-origin allow-forms"`; no
  `allow-popups`, no top navigation, no modals;
- `referrerpolicy="no-referrer"`, minimal `allow` (fullscreen only);
- no `postMessage` into the frame, no `window.fdc3` injection, no native
  capability, no Lattice app access;
- remote icons are not auto-loaded (no third-party image beacons); the UI uses
  initials.

`allow-same-origin` is present because a cross-origin app may need its own
storage/cookies; it cannot access the dashboard because the origin differs and
same-origin is explicitly rejected. This is deliberately not a
"make the sandbox work" downgrade.

There are now two remote profiles:

- **plain `remote-app` preview** — the sandbox above, no FDC3 messaging, no
  injected API; used from the directory's `PREVIEW` path;
- **approved `fdc3-app`** — `Fdc3AppPanel.vue` plus the WCP/DACP gateway, only
  for an origin the host policy approves; it still receives no Lattice SDK, no
  native capability and no injected `window.fdc3`.

The FDC3 Workbench HTTP response exposed no `X-Frame-Options` or
`frame-ancestors` at the header level when checked on 2026-11-26. The deployed
bundle is pinned in `qa/finos-workbench/pin.json` (9 assets plus the index), but
runtime frameability and the real handshake in WebView2 remain unverified. The
Connectifi host is DNS-down, so the four demo apps' framing policy is unknown.

## 6. `Fdc3Adapter` — external ecosystem operations

`packages/lattice-dashboard/src/interop/adapter.ts` now supports:

- `openApp(appId, context?, metadata?)` through the agent's own app directory;
- `raiseIntent(intent, context, appId?, metadata?)` through the agent;
- `refreshUserChannels()`, `joinUserChannel()`, `leaveCurrentChannel()` and
  `broadcastOnUserChannel()`;
- standard intent listeners for `ViewChart`, `ViewInstrument`, `ViewNews`,
  `ViewQuote` and `ViewResearch`, forwarded to the local hub with metadata;
- metadata delivery on `onContext`/`onIntent`, normalized from the agent's
  `Date` timestamp to the ISO wire form;
- honest `unavailable`/`error` states and `lastError` details; an absent agent
  is normal and never fabricated.

The adapter still joins the `nai.lattice` app channel when the agent exposes
one, falls back to the default channel otherwise, and keeps private contexts on
the default channel. Channel selection is an external-agent capability; the
local hub keeps one app channel by design.

## 7. Markets workspace

The optional Markets workspace is a second persisted Dockview preset
(`nai.lattice.workspace.markets.v1`), separate from the canonical Saigon layout
(`nai.lattice.workspace.v1`). Switching flushes the current layout first; it
never deletes the other preset.

Modules (all ordinary built-in modules; no new runtime):

| Module | Standard intent | Publishes / subscribes |
|---|---|---|
| `markets-watchlist` | `ViewQuote` | publishes/subscribes `fdc3.instrument` |
| `markets-chart` | `ViewChart` | subscribes `fdc3.instrument` |
| `markets-company` | `ViewInstrument` | subscribes `fdc3.instrument`; publishes `fdc3.organization`; optional SIGNAL Dossier handoff (`nai.signal.dossier` / `ViewSignalDossier`) |
| `markets-news` | `ViewNews` | subscribes `fdc3.instrument`; NAI SIGNAL Newswire data source |
| `markets-research` | `ViewResearch`, `ResearchInstrument` | subscribes `fdc3.instrument`; publishes `nai.npilot.research` |

The watchlist selection broadcasts `fdc3.instrument` with the source identity
`nai.lattice.markets-watchlist`; every linked panel (and an external agent)
receives the same context. An external app can raise `ViewChart` /
`ViewInstrument` / `ViewNews` / `ViewQuote` and the local hub resolves it to the
corresponding Markets panel and linked instrument.

### Data provider and provenance

`packages/lattice-dashboard/src/markets/provider.ts` defines a bounded
`MarketDataProvider`:

- `demo` provider: deterministic local synthetic data; every value is labelled
  `demo` and the profile/news text says it is synthetic;
- optional `http` provider: `nai.markets.v1` endpoints
  (`/status`, `/quotes`, `/candles`, `/profile`, `/news`), HTTPS or a
  same-origin absolute path, no embedded credentials, 8s timeout, 60s read
  cache; the provider response must declare `live` or `delayed` provenance;
- on failure the last successful response is returned as `cached` with the
  failure detail, or `unavailable` with no fabricated data.

**News and company enrichment.** The shipped `markets-news` panel uses the
shared-tree NAI SIGNAL Newswire through the same-origin `SignalClient`: it
queries the host adapter (which owns HTTPS, credentials, cache and ledger
evidence), labels live/cached/unavailable, exposes a host cache hit as a
stale strip, keeps translated and original-language items separate and cancels
the previous search when the instrument changes. The market provider's `/news`
endpoint remains available for deployments without SIGNAL. `markets-company`
also publishes a stable instrument+organization+query `nai.signal.dossier`
context and raises `ViewSignalDossier` so the installed SIGNAL Dossier module
can resolve it. Those SIGNAL additions are owned by the concurrent SIGNAL lane
in the shared tree and are preserved here; they are not FDC3 standard intents
and do not change the standard `ViewInstrument`/`ViewNews` paths.

Every surface shows `LIVE`, `DELAYED`, `CACHED`, `DEMO` or `UNAVAILABLE` plus
provider/as-of time. There is **no live trading, brokerage integration, order
submission or market-history store**. The provider cache is a UI read cache,
not a database. `multi_dim`/the canonical ledger remains the historical
aggregation owner.

`MarketsChart.vue` uses the existing ECharts wrapper; only the candlestick
series registration was added. A future professional chart engine can replace
the chart module behind the same provider/context boundaries; no competing
chart engine or duplicate aggregation was introduced.

## 8. N-Pilot interoperability

The existing Mastra N-Pilot sidecar is a NAI OS consumer. Lattice does not
create a second agent runtime.

`packages/lattice-dashboard/src/npilot/bridge.ts` defines the optional host
contract:

- `window.naiNpilot` (version `1`) is the host's declaration and may expose
  exactly `publishContext(snapshot)` and `research(request)` (dashboard → host);
- while that declaration exists, the dashboard installs
  `window.naiLatticeInterop` v1 (host → dashboard) with `context()` and
  `raiseIntent(intent, context?)`; the authorized intent set is
  `ViewChart`, `ViewInstrument`, `ViewNews`, `ViewQuote`, `ViewResearch` and
  `ResearchInstrument`. Without `naiNpilot` this reverse API is not installed;
  the host injects it before the dashboard mounts (late injection requires a
  reload);
- `NpilotContextSnapshot` (`nai.npilot.context.v1`) contains the selected
  instrument, Lattice app ids, time window, FDC3 trace id, Lattice trace id and
  provider provenance;
- `NpilotResearchRequest` (`nai.npilot.research.v1`) adds the user question;
- the research panel publishes snapshots, raises `ViewResearch` for the
  standard instrument context and `ResearchInstrument` for the bounded research
  request through `LatticeInteropHub`.

Permission scope: no telemetry record bodies, no arbitrary context payloads, no
user identity, no credentials, no native file/network access. The agent reads
context and invokes intents through `window.naiLatticeInterop`; it cannot
bypass the hub or call native commands directly.

**Current gap:** the NAI OS/Mastra side does not yet inject `window.naiNpilot`
into this WebView. The panel reports `NOT PRESENT` and delivers the request only
to the local FDC3 intent boundary; it never fabricates an agent answer. The
next cross-repo step is to expose the existing sidecar capabilities
(`classifyIntent`/`takeIntents`/`seedIntents` are the observed N-Pilot assets)
through that bridge and to validate the native execution boundary.

## 9. Execution intelligence and the Interop Inspector

`packages/lattice-dashboard/src/interop/journal.ts` and
`InteropInspector.vue` provide a bounded, session-only inspector:

- at most 200 entries; lost on reload; no persistence and no second telemetry
  database;
- records envelope metadata: time, kind, direction, channel, source,
  destination, context type, intent, resolution, payload bytes, FDC3 trace id,
  Lattice trace id and error;
- records only whitelisted non-sensitive identifiers: instrument ticker/name,
  organization name/LEI, Lattice trace id, time-range numbers, research
  question length, remote app id/origin;
- never records payload bodies, arbitrary context strings, `metadata.custom`
  values, signature bytes or anti-replay values; those appear only as presence/
  size flags;
- displays FDC3 and Lattice trace ids separately and can focus the Lattice
  trace in the Traces panel;
- the hub adds the current Lattice trace id to non-trace envelopes for
  correlation with canonical events;
- `outbound` records the handoff attempt to the optional external adapter; it
  is not proof that the external agent delivered it (the agent's own status is
  authoritative);
- if an older external agent omits metadata, an inbound intent is attributed
  to the `fdc3.external-agent` relay in the journal; the originating app is not
  invented.

**Canonical evidence path (source only).**
`packages/lattice-dashboard/src/interop/evidence-publisher.ts` subscribes to the
journal's `onRecord` hook and POSTs bounded batches to
`/lattice/api/interop/evidence`. The host endpoint appends one
`observability.log.v1` event per accepted envelope. The publisher:

- never blocks message delivery: the hot path only enqueues;
- caps the queue (default 200, max 2,000), batch (default 20, max 50) and retry
  attempts (default 3, max 10) with exponential backoff capped at 30 s;
- requeues a failed batch as one ordered prefix and reports `pending`,
  `delivered`, `dropped`, `lastError` and `inFlight`;
- sends envelope metadata only: kind, direction, channel, app ids/instances,
  context type, intent, resolution, both trace ids, payload byte count, failure
  class, whitelisted summary identifiers/numbers and presence/size flags for
  signature, anti-replay and custom metadata. It never sends context bodies,
  signature bytes, anti-replay values or `metadata.custom` values.

The host route and its ledger write are unbuilt source under the CTO gate. Until
that build is authorized, the inspector remains a session view and canonical
persistence is not claimed.

## 10. Perspective evaluation (not bundled)

Verified capability set from the Perspective README/packages:

- WebAssembly execution (memory64), WebGL charting, virtualized grids,
  pivoting, Apache Arrow transport, expression language, streaming updates,
  custom element/React packages, theming, OPFS and WebSocket support;
- packages: `@perspective-dev/client`, `@perspective-dev/viewer`,
  `@perspective-dev/viewer-charts`, `@perspective-dev/viewer-datagrid`,
  `@perspective-dev/viewer-summary`, `@perspective-dev/react`.

WebView2 compatibility assessment (not runtime-verified here):

- modern WebView2 is Chromium-based and supports WASM, WebGL2, Web Workers and
  OPFS in principle;
- actual risk areas are the host CSP/MIME for `.wasm` and workers, GPU/driver
  variance, memory pressure on large Arrow tables, and the viewer's
  expression/evaluation surface;
- the combined viewer/client unpacked size is ~9 MB before runtime assets,
  which is material for the signed host.

**Decision and current draft:** package later as an **independent optional
extension**, not a signed-host dependency now. A draft implementation lives in
`extensions/drafts/nai.perspective.viewer/`; it reads bounded
`telemetry.query` pages, holds an initial working set of at most 20,000 rows in
the panel frame and saves only window/filter/limit preferences. The 20k bound is
not a permanent engine limit; any increase requires a measured per-extension
profile. It is not a package, not signed and not installed.

**Host CSP blocker:** the extension serving CSP is
`worker-src 'none'` and has no `'wasm-unsafe-eval'`. Perspective needs
WebAssembly and a worker, so it cannot start under the current policy. The
proposed delta is a per-extension profile keyed by signed package id + version +
publisher key, not a host-global capability and not a blanket CSP relaxation:
only that exact package gets `script-src <package> 'wasm-unsafe-eval'` and
`worker-src <package> blob:`. `connect-src 'none'`, `frame-src 'none'`, the
opaque-origin sandbox and all other packages remain unchanged. That is a host
security decision for the extension owner/CTO and was not made here.

If adopted, it must:

- declare its files in `nai.module.v1` with package-scoped script/style/wasm/
  worker sources; no network;
- read bounded observability slices or market data through the extension
  bridge / a host-provided Arrow source;
- never create a competing durable database or duplicate `multi_dim`
  aggregation;
- be coordinated with the professional chart-engine owner before any grid/
  chart overlap is shipped.

## 11. Compatibility gaps and non-goals

- **The host delta is source only.** `lattice_interop.rs`, the routes in
  `gastown_orto.rs`, the `main.rs` declaration and the `frame-src` allowlist in
  `lattice_assets.rs` are unbuilt. The production host still serves the old
  policy until the CTO authorizes a build/deploy; no running process changed.
- FDC3 conformance is **not claimed**. Gateway regression tests pass, but the
  official suite has not been run. `qa/fdc3/conformance-plan.md` records the
  pinned harness, the three verification modes and the acceptance criteria.
- WCP/DACP is a tested subset for approved frames. Agent Bridging, private
  channels, `close` and `newInstance` are not implemented. Remote->local intent
  results exist; local hub intents remain one-way, so
  `IntentResolution.getResult()` is still `undefined` there.
- Plain remote previews receive no FDC3 messaging. The approved `fdc3-app`
  profile gets WCP/DACP but still no injected `window.fdc3`, no NAI SDK and no
  native capability; an app that requires injection is unsupported.
- Four Connectifi demos are DNS-unreachable. The Workbench deployment is pinned,
  but real framing and handshake in WebView2 are unverified.
- The interop journal is in-memory; the evidence publisher and host ingest
  endpoint exist in source only, so canonical persistence is not active.
- The N-Pilot native bridge is not installed in this WebView.
- No market-data provider is configured by default; quote/chart/profile data is
  demo and clearly labelled. News uses NAI SIGNAL when the host exposes it and
  reports unavailable otherwise. No trading/orders.
- Perspective is draft-only: no runtime assets staged, no package/signature, no
  host `wasm-unsafe-eval`/`worker-src` delta, no WebView2 runtime measurement.
  The draft uses the bounded extension query path and never a durable store.
- The Workbench pin is a deployment snapshot and can rotate. Re-run the re-pin
  procedure before each release; a hash mismatch is a review trigger.

## 12. Verification evidence (2026-11-26)

New implementation files:

- `packages/lattice-dashboard/src/interop/metadata.ts`
- `packages/lattice-dashboard/src/interop/journal.ts`
- `packages/lattice-dashboard/src/interop/remote-url.ts`
- `packages/lattice-dashboard/src/interop/directory.ts`
- `packages/lattice-dashboard/src/interop/execution-chain.ts`
- `packages/lattice-dashboard/src/interop/evidence-publisher.ts`
- `packages/lattice-dashboard/src/interop/fdc3-web/gateway.ts`
- `packages/lattice-dashboard/src/interop/fdc3-web/server-context.ts`
- `packages/lattice-dashboard/src/interop/fdc3-web/identity.ts`
- `packages/lattice-dashboard/src/interop/fdc3-web/policy.ts`
- `packages/lattice-dashboard/src/interop/fdc3-web/directory.ts`
- `packages/lattice-dashboard/src/markets/provider.ts`
- `packages/lattice-dashboard/src/markets/store.ts`
- `packages/lattice-dashboard/src/npilot/bridge.ts`
- `packages/lattice-dashboard/src/npilot/snapshot.ts`
- `packages/lattice-dashboard/src/modules/interop/*.vue`
- `packages/lattice-dashboard/src/modules/markets/*.vue`
- `packages/lattice-dashboard/src/workspace/presets.ts`
- `apps/nai-fabric-host/src/lattice_interop.rs`
- `qa/finos-workbench/pin.json`
- `qa/fdc3/conformance-plan.md`

Tests added:

- `tests/fdc3-web-gateway.test.ts`
- `tests/interop-evidence.test.ts`
- `tests/interop-metadata-journal.test.ts`
- `tests/interop-directory.test.ts`
- `tests/interop-adapter-ecosystem.test.ts`
- `tests/markets.test.ts`
- `tests/workspace-presets.test.ts`
- `tests/interop-ui.test.ts`
- `tests/interop-protocol-metadata.test.ts`
- `tests/npilot-bridge.test.ts`

Evidence from this shared tree:

- `vitest run`: **59 of 60 test files passed, 378 of 379 tests passed**. The
  single failure is `tests/host-panel.test.ts > renders Intel GPU and Intel NPU
  as first-class measured devices` (expects `memory budget` / `101 GiB`); it
  belongs to the concurrent host-telemetry lane and was not touched here.
- `npm run typecheck` (`vue-tsc --noEmit`): **clean**.
- New tests: 5 gateway tests covering handshake, identity rejection, user
  channels, bidirectional contexts, the `ViewChart` result context and
  stale-instance revocation, plus 8 evidence tests (redaction, batching, retry
  order, drop after `maxAttempts`, queue bound, fetch-disabled, dispose) pass.
- Fixed during verification: an explicit `fetchImpl: null` now really disables
  network access in the policy, directory and evidence clients; the old
  `??` fallback silently used global `fetch`.
- Pinned on 2026-11-26: FINOS tag `v3.0` -> commit
  `ddb820e4ba52e0c078f59bac90ea980cf54303e2`; `fdc3-conformance` `3.0.0`
  (Node `>=22`, Playwright `^1.64.1`); deployed Workbench index plus 9 assets
  hashed in `qa/finos-workbench/pin.json`. The Workbench build is not committed
  at v3.0, so the pin records deployed bytes.
- Host endpoints and CSP are source edits only. No host build, sealed bundle,
  installer, restart or deployment was run. No worktree or branch was created.
  The production host remains untouched.

### Lifecycle delta prepared after the run above (not executed)

No `npm`, `cargo`, typecheck, host build, package, install, activation or
deployment was run for this delta under the CTO operational gate. The previous
378/379 result does not include these files or tests.

New source:

- `packages/lattice-dashboard/src/interop/fdc3-web/duplicate.ts`
- `packages/lattice-dashboard/src/interop/inspect-execution-chain.ts`
- gateway lifecycle methods (`detachFrame`, `revokeFrame`, `disconnect`,
  `reconcileInstances`, recreated-frame invalidation)
- `WorkspaceDock` duplicate branches for `fdc3-app`/`remote-app` and
  restore/preset reconciliation
- read-only `data-fdc3-*` instrumentation on the approved panel and directory
- `scripts/qa/fdc3-workbench-acceptance.mjs`
- `qa/fdc3/workbench-native-acceptance.md`
- `qa/fdc3/coordination-status.md`
- `extensions/drafts/nai.perspective.viewer/` (draft only; unsealed, unsigned,
  not installed)

New/updated tests (prepared, not run):

- `tests/fdc3-duplicate.test.ts`
- `tests/inspect-execution-chain.test.ts`
- `tests/fdc3-web-gateway.test.ts` (recreated frame, stale detach, reconcile)

Before consolidated acceptance: the Dockview/Saigon owner verifies the native
movement matrix, the hardware telemetry lane clears the host-panel memory-budget
failure, Agent 2 confirms the LUSI trace field, and the CTO authorizes the full
suite.

### Freeze closeout (2026-11-26)

The gateway source is frozen and accepted. The CTO granted a narrow exception
for the two confirmed acceptance defects; both source corrections were applied
and the freeze is restored. No build, test execution, package, install,
activation, restart or deploy was performed.

- **Conflicting Lattice trace IDs** are now rejected by
  `resolveLatticeTraceId`: all supported Lattice candidates are collected and
  validated before `setTrace`, panel request or graph fetch. Malformed
  candidates and distinct conflicting IDs reject the intent. `metadata.traceId`
  remains the separate FDC3 namespace and is not a Lattice candidate.
  Regression tests are prepared but not executed.
- **Frame navigation isolation** is corrected in source:
  `lattice_assets.rs` emits `frame-ancestors 'none'` for the embedded shell,
  assets and `/lattice/next` aliases, and `gastown_orto.rs::write_html` emits it
  for the admin and legacy HTML. The missing-bundle 302 lands on protected
  legacy HTML. Extension CSP is unchanged (signed extensions remain embeddable),
  and the approved FDC3 frame keeps `allow-same-origin`. Native adversarial
  acceptance is prepared but not run.

Perspective remains unsigned/uninstalled with a per-extension WASM/Worker
capability proposal; the 20k row bound is an initial working set, not a
permanent engine limit.

## 13. Adoption checklist for a future production agent

1. Select the exact agent and version; record its identity and license.
2. Follow `qa/fdc3/conformance-plan.md`: run the official conformance app inside
   the real host and store its report. The upstream automated pack drives the
   FINOS reference Desktop Agent and, at the pinned commit, implements 2.0/2.2
   tests only — it is not a Lattice conformance result.
3. Run `qa/fdc3/workbench-native-acceptance.md` end to end, including the
   movement matrix, duplicate identity, closure/revocation and the permission
   check; attach the probe output.
4. Prove WCP/channel isolation and remote-origin trust in the real WebView2
   host, including a malicious remote app.
5. Keep the module bridge protocol and local `nai.lattice` channel stable.
6. Resolve FDC3 dependency skew before bundling; do not ship two agent
   implementations.
7. Re-run the sandbox, directory, intent, lifecycle and trace tests; do not
   migrate until the complete suite is green.
8. Package/deploy only on explicit CTO order.
