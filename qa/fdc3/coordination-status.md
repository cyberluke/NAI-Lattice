# FDC3 / Dockview / telemetry coordination status

As of 2026-11-26. Shared source tree only; no branches or worktrees. This file
records ownership and the integration contract so concurrent lanes do not
revert each other.

## Freeze

The FDC3 gateway source is frozen and accepted. The CTO granted a narrow
exception for the two confirmed acceptance defects only; both source corrections
were applied and the freeze is restored. No build, test execution, package,
install, activation, restart or deploy was performed. Perspective remains
deferred, unsigned and uninstalled.

## Saigon / Dockview lane

Owned files include `WorkspaceDock.vue`, `PanelHost.vue`, `schema.ts`,
`store.ts`, `presets.ts`, `LatticeTab.vue`, the Saigon theme and their tests.
This lane added only the following additive behaviour:

- `gateway.reconcileInstances(activeIds)` after layout restore, preset switch
  and reset, never after ordinary moves;
- frame-identity-safe `gateway.detachFrame(...)` on panel unmount and
  `revokeFrame(...)` on a frame error, so a recreated frame is not killed by a
  stale unmount;
- duplicate handling for `fdc3-app` and `remote-app` that preserves their
  descriptors and assigns fresh instance identities;
- read-only `data-fdc3-*` attributes on the approved panel and directory rows.

No Dockview lifecycle option, serialization shape or Saigon theme rule was
changed. Verification requested from the Dockview owner:

1. tab reorder / cross-group move / split / float / redock / resize followed by
   `fdc3-web-gateway.test.ts` lifecycle cases and the native matrix in
   `qa/fdc3/workbench-native-acceptance.md`;
2. duplicated FDC3 panels have distinct `data-fdc3-instance-id` values and
   independent connections;
3. close/restore leaves no orphan gateway instance (`instanceIds()` empty for
   absent panels);
4. workspace restore does not rely on a stale persisted descriptor; the
   approved URL/origin validation still runs.

## Hardware telemetry lane (P0.3)

The hardware lane has prepared its source corrections for the
`tests/host-panel.test.ts` memory-budget regression. Consolidated verification
owns the run and the acceptance evidence; this lane did not edit `HostPanel.vue`
or its test and will not revert the implementation or weaken the expectation.

## Agent 2 / LUSI traces (P0.2)

`InspectExecutionChain` now composes through
`src/interop/inspect-execution-chain.ts`:

- accepts canonical Lattice `trace_id`/`traceId` at the top level and inside
  `id`; `metadata.traceId` is the separate FDC3 namespace and is not a Lattice
  candidate;
- collects and validates all supported Lattice candidates before any mutation;
- sets the investigation trace and requests the `execution-chain` panel before
  returning the investigation result;
- returns the existing `ready`, `catching_up`, `incomplete`, `absent` and
  `unavailable` distinctions from `execution-chain.ts`.

**Conflicting Lattice trace IDs:** `resolveLatticeTraceId` now rejects malformed
candidates and distinct conflicting IDs before `setTrace`, panel request or graph
fetch. Regression tests are prepared; execution remains part of consolidated
verification.

Requested from Agent 2: confirm the canonical LUSI context type and trace field
name, and provide one retained LUSI trace id for the native acceptance record.
The host graph route remains `/lattice/api/v2/traces/{id}/graph`; the durable
projection is not rebuilt by this lane.

## FDC3 frame navigation isolation

`qa/fdc3/workbench-native-acceptance.md` §F records the route audit and the
adversarial case. The source correction now emits `frame-ancestors 'none'` for
the embedded shell and all aliases (`lattice_assets.rs`) and for the privileged
admin/legacy HTML (`gastown_orto.rs::write_html`). The missing-bundle 302 lands
on protected legacy HTML. The extension CSP is unchanged, so signed extensions
remain embeddable, and the approved FDC3 frame keeps `allow-same-origin`.

The existing case-insensitive `Host` parsing, duplicate-`Host` rejection,
loopback `Host`/`Origin` authority checks and trusted extension-origin config
remain owned by the Rust host lane; no trusted authority is taken from the
incoming `Host` header. No native run or host build was performed.

## Extension owner (P1 Perspective)

The draft extension lives outside the installable version tree until the owner
provides the Perspective runtime assets, package identity and signing. It uses
the existing `telemetry.query` bridge, not a new database or network path. See
`extensions/drafts/nai.perspective.viewer/README.md`.

Blocking host delta: the extension CSP currently has `worker-src 'none'` and no
`'wasm-unsafe-eval'`. Perspective cannot start under it. The proposed change is
an explicitly authorized **per-extension** profile keyed by signed package id +
version + publisher key, not a host-global capability and not a blanket CSP
relaxation: only that package gets `script-src <package> 'wasm-unsafe-eval'` and
`worker-src <package> blob:`. `connect-src 'none'`, `frame-src 'none'`, the
opaque-origin sandbox and all other packages remain unchanged. No host CSP edit
was made; this needs the extension owner and host security approval.

## Consolidated acceptance gate

Not executed in this delta; the CTO order forbids independent build/test runs.

When authorized, the gate is:

```powershell
npm run typecheck --workspace packages/lattice-dashboard
npm test --workspace packages/lattice-dashboard
cargo test -p nai-fabric-host --lib
```

The dashboard suite must be **60/60 files and all tests green**, including the
host-panel lane's fix; the host suite must include the interop/extensions tests.
Attach the command, exit code, timestamp and HEAD to the acceptance record. Do
not use an earlier 378/379 run as evidence for the new lifecycle tests.

## Coordination channel

No Agent Manager session or board participant other than this main session was
exposed when this note was written, so coordination is by non-destructive,
additive source changes plus this record. If a peer lane is active, reply here
with the accepted handoff and verification evidence.
