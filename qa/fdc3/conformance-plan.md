# FDC3 conformance plan — Lattice web Desktop Agent gateway

Status: **plan and pinned identities only. Conformance is not claimed.** Owned by
NAI-Lattice. Written 2026-11-26 against the source implementation in the shared
tree; no host build, package, install, restart or deployment was performed.

This plan separates three things that are easy to conflate:

1. our own regression tests for the implemented WCP/DACP subset;
2. the official FINOS conformance application, run inside the real host;
3. the upstream automated conformance pack, which targets the FINOS reference
   Desktop Agent, not Lattice.

Only (2), executed end to end in the real WebView2 host and recorded with its
report, can support an FDC3 conformance statement. Nothing in this tree does yet.

## 1. Pinned upstream identities

Verified by read-only fetch on 2026-11-26:

| Item | Value |
|---|---|
| Repository | `https://github.com/finos/FDC3` |
| Tag | `v3.0` |
| Commit | `ddb820e4ba52e0c078f59bac90ea980cf54303e2` (lightweight tag; resolved via `git/refs/tags/v3.0`) |
| Conformance package | `toolbox/fdc3-conformance`, `name: fdc3-conformance`, `version: 3.0.0` |
| Conformance engines | Node `>=22`, `@playwright/test ^1.64.1` |
| Reference implementation package | `@finos/fdc3-web-impl@3.0.0` (already installed by the dashboard) |
| Deployed Workbench snapshot | `qa/finos-workbench/pin.json` (origin `https://fdc3.finos.org`) |

The Workbench build is **not** committed in the repository at v3.0. The pin
therefore records the deployed bytes; it is evidence of what the approved origin
serves, not a reproducible repository build.

## 2. What Lattice implements today

`packages/lattice-dashboard/src/interop/fdc3-web/` wraps the official
`DefaultFDC3Server`, `BroadcastHandler`, `IntentHandler` and `BasicDirectory`
from `@finos/fdc3-web-impl`:

- `WCP1Hello` -> `WCP3Handshake` with MessagePort transfer;
- `WCP4ValidateAppIdentity` with exact origin, URL, window, instance and
  generation validation; opaque (`null`) origins and URL/origin mismatches are
  rejected;
- `WCP6Goodbye` and stale-instance revocation;
- DACP requests routed through the official handlers: intent resolution,
  `findIntents`, user-channel join/leave, broadcast and context retrieval;
- one Lattice app channel (`fdc3.channel.nai-lattice`) bridged both ways;
- remote intent resolution with a bounded result context;
- a policy gate: only origins approved by the host are frameable and only apps
  from the host directory may connect.

Implemented and tested in jsdom with fake frames. **Not verified:** a real
browser MessagePort handshake in WebView2, cross-origin frame behavior in the
production CSP, and any official conformance test.

## 3. Modes of verification

### A. Local regression (runs today, not conformance)

```powershell
npm test --workspace packages/lattice-dashboard -- tests/fdc3-web-gateway.test.ts
npm test --workspace packages/lattice-dashboard -- tests/interop-evidence.test.ts
npm run typecheck --workspace packages/lattice-dashboard
```

The gateway tests cover handshake, identity rejection, user channels,
bidirectional contexts, `ViewChart` resolution with a result context, stale
instance rejection and revocation. They are regression guards, **not** a FINOS
conformance run.

### B. Official conformance app inside the real host (required for any claim)

The full native procedure, including workspace docking, duplication, closure and
the permission negative control, is `qa/fdc3/workbench-native-acceptance.md`.
The read-only probe is `scripts/qa/fdc3-workbench-acceptance.mjs`.

Prerequisites, all currently gated:

1. the host source delta (`lattice_interop.rs`, `gastown_orto.rs`,
   `lattice_assets.rs`) is built and deployed by the CTO; today it is unbuilt;
2. the dashboard CSP allows `frame-src 'self' https://fdc3.finos.org` and keeps
   `connect-src 'self'`;
3. an approved directory record for the conformance app on
   `https://fdc3.finos.org/toolbox/fdc3-conformance/` is present (the origin is
   already the single approved frame origin);
4. a real WebView2 workstation session.

Procedure once those exist:

1. open the FDC3 application panel for the conformance record and confirm the
   origin shown is exactly `https://fdc3.finos.org`;
2. let the app complete `WCP1Hello`/`WCP3Handshake`/`WCP4` (the inspector must
   show `app.connect`, not `app.connect.failed`);
3. select the 3.0 suites and run them; tests that require a human intent
   resolver or channel selector are interactive by design — operate them and
   record the choices;
4. export or screenshot the results, record host version, dashboard commit,
   Workbench/conformance origin, date, and every failing test;
5. file the report with the release evidence. Only an all-green 3.0 run may be
   described as "FDC3 3.0 conformance"; a subset is "tested subset".

### C. Upstream automated pack (environment check only)

At the pinned commit:

```powershell
npm run build
npx playwright install chromium
npm run test:ci --workspace fdc3-conformance
```

This launches the conformance app inside the **FINOS reference Desktop Agent**.
It does not drive the Lattice WebView2 host, so a green run says the harness
works in this environment — not that Lattice conforms. In addition, the
conformance README at v3.0 states that the automated tests implement versions
2.0 and 2.2; there is no automated 3.0 pack. Treat a green run as harness
verification only.

### D. Future automated Lattice run

To drive our gateway from Playwright, a test-only browser host would have to
speak WCP over a real `MessageChannel`, expose AppD v2 records backed by our
directory, and mount the conformance app in a frame with our approved policy.
That is a separate, explicitly authorized deliverable. Do not fake it with the
reference DA and do not claim its results.

## 4. Acceptance criteria before using the word "conformant"

- [ ] pinned host version and dashboard commit recorded;
- [ ] real WebView2 session, production CSP, approved origin only;
- [ ] official 3.0 suite run end to end with its own report;
- [ ] zero unexplained failures; interactive tests operated and recorded;
- [ ] report stored with the release, linked from `docs/INTEROP-FDC3.md`;
- [ ] identity policy and revocation demonstrated with a negative test
      (unapproved origin, mismatched URL, stale instance);
- [ ] evidence publisher delivers bounded metadata to the canonical ledger and
      drops payloads, signatures and custom values (unit-tested today; host
      endpoint is unbuilt);
- [ ] the workspace matrix in `qa/fdc3/workbench-native-acceptance.md` is green:
      move preserves the connection where the frame survives, recreated frames
      invalidate the old generation, duplicates get distinct instance ids and
      closing leaves no orphan port/registration.

## 5. Re-pin procedure

Run before each release, or when the deployed asset names change:

```powershell
$h = @{ 'User-Agent' = 'Mozilla/5.0' }
$tag = Invoke-RestMethod 'https://api.github.com/repos/finos/FDC3/git/refs/tags/v3.0' -Headers $h
$tag.object.sha
$base = 'https://fdc3.finos.org/toolbox/fdc3-workbench'
$index = Invoke-WebRequest "$base/" -Headers $h -UseBasicParsing
($index.Content -split "`n" | Select-String 'assets/[^"'']+' -AllMatches).Matches.Value | Select-Object -Unique
# download each asset, then
Get-FileHash -Algorithm SHA256 <file>
```

Update `qa/finos-workbench/pin.json` with the measured bytes and the new tag
commit. A mismatch against the current pin is a review trigger: it means the
approved origin is serving different code than the release was reviewed
against.

## 6. Known gaps

- No FINOS conformance run of any version against Lattice.
- No real WebView2 handshake or cross-origin frame test.
- Host endpoints and CSP delta are source only; unbuilt under the CTO gate.
- Remote apps still receive no injected FDC3 API; an app that needs
  `window.fdc3` injection cannot be served by this gateway.
- Agent Bridging, private channels and full AppD v2 serving are out of scope
  for this delta.
- The automated upstream pack implements 2.0/2.2 only at the pinned commit.
