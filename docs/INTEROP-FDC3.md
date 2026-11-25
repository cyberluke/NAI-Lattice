# Lattice interop: local hub, FINOS Sail, and external FDC3 agents

Status: **v1** (2026-11-25). Owner: NAI-Lattice.

Lattice has exactly two interop layers, with different jobs:

| Layer | Owner | Scope |
|---|---|---|
| `LatticeInteropHub` | NAI-Lattice | Typed contexts, app directory and intent routing **inside one Lattice dashboard**, including sandboxed extension instances |
| `Fdc3Adapter` + external Desktop Agent | Optional host/vendor | Cross-application FDC3 interoperability across desktop apps, channels and app directories |

They are not competing implementations of the same thing. The hub is not
advertised as an FDC3 Desktop Agent and does not claim FDC3 conformance. The
adapter is the only path to a real external agent.

## 1. `LatticeInteropHub` — why it exists

An extension runs in `sandbox="allow-scripts"` without `allow-same-origin`. It
has an opaque origin, no parent DOM, no `window.fdc3`, and no network egress.
It still needs a **bounded, typed** way to:

- publish and subscribe to `nai.lattice.*` / product contexts inside the same
  dashboard;
- resolve an intent to a built-in or installed module and open it on demand;
- read and change one shared investigation window;
- do so without exposing the parent's `window.fdc3` or native privileges.

The hub is the host-mediated answer:

- an app channel with last-value-per-type semantics and typed/wildcard listeners;
- an app directory fused from built-in modules + installed `nai.module.v1`
  packages (advertised as `FDC3 LOCAL: n apps` in the shell);
- bounded intent delivery, including queued delivery while a Dockview panel
  boots;
- no WCP, no desktop app launch, no private channels, no full
  `IntentResolution.getResult()`, no FDC3 3.0 DACP.

It is deliberately separate from the **shared investigation window** and the
telemetry plane: contexts are small application messages (≤ 64 KiB), never a
record transport.

## 2. `Fdc3Adapter` — the external boundary

`packages/lattice-dashboard/src/interop/adapter.ts` discovers a Desktop Agent
through `window.fdc3` or `@finos/fdc3`'s `getAgent({ channelSelector: false,
intentResolver: false })`. It:

- joins the `nai.lattice` app channel (or the default channel if the agent does
  not expose an app channel);
- registers `InspectTrace` and a wildcard context listener when supported;
- publishes trace/log-selection contexts and forwards received contexts to the
  local hub;
- reports `FDC3: no desktop agent` when none exists and `FDC3 LOCAL: n apps`
  for the internal directory.

Consequently, a **host that provides a real Desktop Agent** — OpenFin, a HERE
agent, FDC3 Sail, or another implementation — can back external interop without
changing Lattice's module packages. The adapter is the compatibility seam, not
the hub.

## 3. FINOS FDC3 Sail — verified relationship

Facts verified from the FINOS `FDC3-Sail` README (2026-11-25):

- FDC3 Sail is an **open-source implementation of the FDC3 standard** under
  FINOS (incubating).
- Its supported product path is a **browser-resident Desktop Agent**:
  `@finos/sail-browser-agent` owns WCP and MessagePort connections in the page;
  `@finos/sail-headless-agent` provides FDC3 2.2/3.0 behavior; `sail-platform`
  and `sail-one`/`sail-finance` compose example shells.
- It targets **FDC3 2.2 conformance** and is extending toward 3.0.
- Its README explicitly says it is in active development and **not yet ready
  for production use**.
- It is one FDC3 desktop agent among several; FDC3 apps can use another agent
  where supported.

Therefore:

- Sail is a candidate **external Desktop Agent** behind `Fdc3Adapter`, not the
  internal module bus.
- Lattice must **not** take a production dependency on an incubating agent, and
  must not fork Sail into a second internal interop system.
- The module SDK/bridge protocol is agent-neutral. If Sail becomes the chosen
  production agent, the integration is an adapter/host decision; installed
  LUSI/Beehive/sample packages do not change.

## 4. Non-goals and explicit limits (v1)

- `LatticeInteropHub` is not a general FDC3 Desktop Agent and has no WCP,
  MessagePort channel provider, app-directory federation, private channels or
  FDC3 3.0 DACP.
- `IntentResolution.getResult()` returns `undefined`; intent delivery is
  one-way for the v1 module contract.
- The hub only knows modules that the host catalog exposes; it cannot launch
  arbitrary desktop applications.
- FDC3 2.2/3.0 conformance is **not claimed** for Lattice. The external agent
  owns conformance; the local subset is documented and tested for Lattice's
  own modules.
- High-volume telemetry never uses FDC3.

## 5. Migration path

If a production Desktop Agent (Sail or another) becomes the platform choice:

1. keep the module bridge protocol (`fdc3.broadcast`, `fdc3.raiseIntent`,
   `fdc3.getDirectory`) unchanged;
2. back `LatticeInteropHub` with the external agent where the API overlaps,
   or delegate cross-application contexts/intents to it through `Fdc3Adapter`;
3. keep the local app channel for same-dashboard modules and the shared
   investigation window;
4. run the FINOS conformance harness against the external agent, not against
   the local hub;
5. remove any overlapping local behavior rather than maintaining two
   app-directory implementations.

The current split is the justified minimum: the hub solves the opaque-origin
sandbox and Dockview module lifecycle; the adapter solves external FDC3.
