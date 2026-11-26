# Docking reliability acceptance

Status: **prepared, not executed in this pass**. The CTO-authorized cycle owns
build, test execution, packaging, installation, restart and deployment.

## 1. Signed extensions

Target packages and verified provenance:

| Package | Version | Key id | Vendor |
|---|---|---|---|
| `nai.lusi.engine` | 1.1.2 | `nai-lattice-release-2026-11` | `nanotrik` |
| `nai.beehive.runtime` | 1.0.2 | `nai-lattice-release-2026-11` | `nanotrik` |
| `nai.sample.runtime-pulse` | 1.0.1 (signed repo package; production has 1.0.0) | `nai-lattice-release-2026-11` | `nanotrik` |

`node scripts/qa/verify-release-key.mjs` recomputes
`sha256(publicKey) = 6b6a5d54…c1bbc` and matches the canonical release-note
fingerprint. It also checks `module.sig` / manifest publisher identity. The
Ed25519 signature/files check remains `scripts/extensions/verify-extension.mjs`.

The extension iframe keeps `sandbox="allow-scripts"` (opaque origin) and the
package CSP keeps `connect-src 'none'`. No package is modified.

## 2. Isolated acceptance host

The QA proxy is **not** a production dependency. The host now derives the
extension CSP origin from the bound loopback port or an explicit
`NAI_LATTICE_PUBLIC_ORIGIN`; it never trusts the incoming Host header.

1. Copy the signed packages into a temporary extensions root (no edits).
2. Start the isolated host:
   `scripts/qa/run-extensions-qa.ps1 -ExtensionsRoot <tmp> -Instance <id> -Port 8799 -DataRoot <tmp> -PublicOrigin http://localhost:8800`
3. Start Vite on `127.0.0.1:5173` and the QA proxy:
   `node scripts/qa/lattice-qa-proxy.mjs`
4. Open `http://localhost:8800/lattice/`.

The host now parses `Host` case-insensitively, rejects duplicate Host headers,
requires a loopback Host (except `/health`), matches Host and Origin authority,
and refuses extension assets to non-loopback authorities. The QA proxy must
send a loopback `Host` and the runbook must set `NAI_LATTICE_PUBLIC_ORIGIN` so
the extension CSP names the public page origin.

## 3. WebView2 performance harness

Preserved and extended:

```
tools/webview2-smoke/webview2-smoke.exe \
  --url http://localhost:8800/lattice/ \
  --audit-dock --require-extensions \
  --width 2400 --height 1600
```

Metrics: preview latency, frame p50/p95/p99 vs the observed refresh interval,
dropped-frame estimate, long animation frames, pointerup→dock completion,
extension iframe mount/unmount/move counts, per-dashboard EventSource counts,
workspace persistence latency, and live ownership invariants after every
operation. The result is labelled `webview2-standalone`, `isTauri: false`.

### Compound regression

```
webview2-smoke.exe ... --audit-dock-compound --require-extensions
```

The scenario preserves the previously failing order and the **legacy
self-overlapping redock target**:

`group merge → float active → redock at (0.55w, 0.45h) → extension tab move`

It records Dockview runtime errors and validates the panel/group/iframe
invariants after every step. This is the deterministic regression: a green run
proves the stale-reference path is closed; a failure records the original
`removePanel` error and the live ownership violation, not a cosmetic mismatch.

The product-side overlapping mutation found during investigation was
`onDidAddGroup` synchronously calling `setHeaderPosition()` while a redock was
still publishing a new group. Header application is now deferred until the
mutation settles and until an active drag lock is released.

### SSE counter scopes

- `telemetryScopes.perDashboardEventSource`: the `EventSource` instances owned
  by **one dashboard page** (preload counter).
- `telemetryScopes.hostWideSummaryStream`: `/lattice/api/summary` → `stream`
  (`activeSseClients`, `subscribers`, `pushTotal`, …) covering **all dashboard
  windows** connected to that host.

The two numbers are not expected to be equal. A theme change must not increase
the host-wide count or create another per-dashboard EventSource.

## 4. Keyboard acceptance

- Active Dockview tabs are focusable (`tabindex=0`); arrow keys move focus.
- **Tab context menu:** focus the active tab, press Shift+F10 or the Context
  Menu key, verify Maximize / Float / Open in New Window / Close / Close Others,
  and Escape closes the menu.
- **Workspace commands:** `Alt+M` (catalog), `Alt+L` (Layout & Appearance),
  catalog OPEN, and the WORKSPACE menu are keyboard-native. Escape closes the
  catalog/studio and cancels an active drag.
- **Splitters:** Dockview 8.9.1 sashes are not keyboard-resizable and are not
  given a synthetic arrow-key implementation in this reliability pass. Record
  this as a known acceptance gap; do not claim keyboard splitter parity.
- Catalog → workspace via keyboard uses OPEN; pointer drag remains a separate
  gesture.

## 5. Invariants after every operation

The state-machine tests and the live probe check:

- unique panel ids and unique group ids;
- every panel has exactly one owning group and every group lists its panels;
- no panel references a group that is no longer in `api.groups`;
- one iframe per extension instance, no duplicate iframe instance;
- FDC3 generation is present and never negative;
- serialized layout keys match panel ids and have no duplicate identities;
- a recent saved layout has a DOM tab for every panel;
- seeded operation sequences (200 seeds × 80 operations) keep the model valid.

## 6. Native authority and isolation

- Extension CSP origins are trusted configuration (`NAI_LATTICE_PUBLIC_ORIGIN`
  or the bound loopback port), never the request Host.
- Host/Origin authority must agree; missing Host is rejected outside `/health`.
- Duplicate Host and malformed authorities are rejected.
- Extension assets are never served to a non-loopback authority, even with the
  developer override.
- The separately approved FDC3 application profile is unchanged.

## 7. Not claimed

No native installed-Tauri pointer run, no build, no test execution, no package
installation/restart/deployment. A successful clean audit is independent
evidence; the compound scenario must be run in the authorized cycle.
