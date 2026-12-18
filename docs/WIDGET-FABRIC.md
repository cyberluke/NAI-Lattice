# NAI Widget Fabric (`nai.widget.v1`)

The Widget Fabric is the Lattice data plane for **composable desktop telemetry**.
It lets NAI OS turn the NAI Lattice toolbar icon into a native widget host
without embedding the dashboard, duplicating hardware polling or trusting a
third-party component.

The split is deliberate:

| Plane | Owner | Responsibility |
|---|---|---|
| Data | NAI Lattice host | Descriptor catalog, typed values, provider provenance, extension value publishing |
| Presentation | NAI OS | Native renderer, typography, colors, ticker compositor, overflow, per-monitor profile |
| Dashboard | Lattice web shell | Catalog/preview, investigations, provider detail; never the desktop layout |

Neither product requires the other to be installed:

- the Lattice dashboard works in a browser with no NAI OS;
- NAI OS falls back to its own native hardware sampler when the Lattice host is
  not running, and shows inference/SIGNAL widgets as unavailable instead of
  inventing values.

**No iframe is used in the toolbar.** A widget is declarative data. The desktop
renderer is the only code that touches the privileged toolbar surface.

## 1. Endpoints

All routes are loopback, same Host/Origin guarded, `Cache-Control: no-store`.

| Route | Meaning |
|---|---|
| `GET /lattice/api/widgets` | Full catalog (`nai.widgets.catalog.v1`) |
| `GET /lattice/api/widgets/snapshot?ids=a,b` | Catalog + current values for selected ids (`nai.widgets.snapshot.v1`) |
| `POST /lattice/api/widgets/publish` | Capability-gated extension value publication |

`/lattice/api/summary` advertises `widgets_api` and `widget_publish` only when
the running binary implements them. Consumers must not infer support from a
version number.

## 2. Descriptor

```json
{
  "schema": "nai.widget.v1",
  "id": "hardware.gpu.dedicated",
  "provider": "nai.lattice",
  "title": "dGPU",
  "description": "Dedicated GPU utilization and device-wide memory.",
  "category": "hardware",
  "presentation": ["metric", "sparkline"],
  "channels": [
    "hardware.gpu.dedicated.utilization",
    "hardware.gpu.dedicated.memory_used_bytes",
    "hardware.gpu.dedicated.memory_total_bytes",
    "hardware.gpu.dedicated.memory_percent",
    "hardware.gpu.dedicated.temperature_c"
  ],
  "primaryChannel": "hardware.gpu.dedicated.utilization",
  "sizing": {
    "minWidth": 64,
    "preferredWidth": 104,
    "priority": 80,
    "collapsible": true
  },
  "actions": [
    {
      "id": "open",
      "label": "Open NAI Lattice",
      "kind": "open-dashboard",
      "target": "/lattice"
    }
  ],
  "source": "builtin",
  "available": true
}
```

Rules:

- `id` is a lowercase dotted id. Extension widgets are namespaced under the
  module id (`<module.id>.<slug>`), so two packages cannot claim one identity.
- `presentation` is a subset of `metric`, `status`, `ticker`, `sparkline`,
  `counter`.
- `channels` are typed value ids. `primaryChannel` must be one of them; it is
  the compact value a metric/status rendering uses.
- `sizing.priority` decides which widgets the toolbar sheds first when the
  surface is narrow. Higher wins.
- `actions.kind` is `open-dashboard` or `open-module`. The desktop decides
  whether and how to execute it; a descriptor cannot request arbitrary command
  execution or external navigation.
- `available` describes whether the provider is present. Whether a measurement
  exists right now is the **value** state, not this flag.

## 3. Value

```json
{
  "state": "measured",
  "sampledAt": 1795738000000,
  "source": "GetSystemTimes/PDH",
  "label": "52%",
  "value": 52.0,
  "unit": "%",
  "detail": "16 cores · 24 threads",
  "channels": {
    "hardware.cpu.utilization": { "value": 52.0, "unit": "%", "state": "measured" },
    "hardware.cpu.p_core": { "value": 71.0, "unit": "%", "state": "measured" }
  },
  "messages": []
}
```

`state` is one of `measured`, `estimated`, `stale`, `unavailable`, `error`.
**An unknown measurement is `null`/`unavailable` with a reason; it is never a
synthesized zero.** `channels` is the source of truth for renderers; `value`,
`label` and `unit` are the primary-channel convenience projection.

Ticker widgets put display text in `messages` (bounded, deduplicated). The
desktop compositor owns the motion; the host only owns the text.

## 4. Built-in providers

Built-in module identity and optional toolbar/ticker declarations live in one
NAI-Lattice-owned manifest:
`packages/lattice-dashboard/src/modules/manifests.json`, served read-only at
`GET /lattice/api/modules` (`DASHBOARD_API.md` §12a). The dashboard catalog and
the host embed the same file. A desktop shell must consume this spec instead of
redeclaring module titles, widget ids, CTA targets or ticker definitions.

The widget fabric still owns platform widgets (CPU/RAM/VRAM/dGPU/NPU, Lattice
attention/activity and SIGNAL). Module tickers are projected from the module
manifest; their declarative `ticker` block is executed by the host's read-only
orchestrator with per-source rate limits, and a value older than
`staleAfterMs` is `stale`, never a fabricated fresh value.

Host-owned sources are read directly (summary, storage, logs, traces, host
metrics, SIGNAL, AIOps). The Markets provider is dashboard-owned: one
shell-wide `ModuleTickerPublisher` posts a bounded watchlist snapshot to
`POST /lattice/api/modules/publish` while the dashboard is open (TTL 1–60 s).
When the dashboard is closed, the host keeps the last snapshot until expiry and
then reports `stale`/`unavailable`; it never invents a quote.

| Widget | Channels | Source |
|---|---|---|
| `hardware.cpu` | utilization, p_core, e_core | `GetSystemTimes` delta + hybrid topology |
| `hardware.memory` | used/total/percent | `GlobalMemoryStatusEx` |
| `hardware.gpu.dedicated` | utilization, memory, temperature | DXGI / nvidia-smi |
| `hardware.gpu.integrated` | utilization, shared memory | PDH / DXGI |
| `hardware.npu` | utilization, memory, status | PnP / PDH |
| `inference.lusi` | status, throughput, last event | `observability.log.v1`, `source:"lusi"` |
| `inference.cyberlukes-beehive` | status, throughput, native ops | LUSI telemetry attributed to CyberLuke's BEEHIVE |
| `signal.newswire` | health, latency, headlines | `signal.remote` ledger + newest cached newswire module |
| `lattice.summary` | attention level/counts/panel, storage pressure, health, warn/error records, active SSE | `/lattice/api/summary` |
| `lattice.activity` | warning/error messages | bounded newest ledger window |

The values are derived from the same bounded telemetry window the dashboard
already reads. The fabric host does not create a second hardware poller or a
second telemetry database.

`lattice.summary` projects the canonical `summary.attention` block, not the raw
warn/error volume:

- `label` is the worst finding headline (`Storage over budget`, `Fabric health
  degraded`); when there is no finding it falls back to `N warn/error records`
  or the runtime health state. It never says “issues” for log records.
- `state` is `error` for a critical measured condition and `measured`
  otherwise. `lattice.attention.level` is available for consumers that want to
  colour `warning`/`notice` distinctly without misusing the provenance state.
- `lattice.attention.panel` names the owning dashboard module. The host
  snapshot rewrites the widget action target to
  `/lattice?panel=<panel>`, so clicking the chip opens Storage (or Health)
  instead of a hardcoded panel.

SIGNAL headlines are the **last newswire module the released renderer actually
received** (or a cached search body). The toolbar never triggers a remote
SIGNAL call. If no cached newswire exists, the widget is `unavailable` with a
reason.

## 5. Extension widgets

A `nai.module.v1` package declares optional widgets and publishes values:

```json
"capabilities": ["telemetry.read", "widgets.publish"],
"widgets": [
  {
    "id": "nai.alpaca.markets.ticker",
    "title": "Alpaca",
    "description": "Latest market and news headlines.",
    "category": "market",
    "presentation": ["ticker"],
    "channels": ["nai.alpaca.headlines"],
    "primaryChannel": "nai.alpaca.headlines",
    "sizing": { "minWidth": 140, "preferredWidth": 280, "priority": 50 }
  }
]
```

The sandbox publishes through the SDK:

```js
await nai.widgets.publish('nai.alpaca.markets.ticker', {
  channels: { 'nai.alpaca.headlines': ['NVDA ▲ 2.14%', 'Semiconductor market update…'] },
  label: 'NVDA ▲ 2.14%',
  messages: ['NVDA ▲ 2.14%', 'Semiconductor market update…'],
  ttlMs: 15000,
});
```

Host enforcement:

- declaration requires `widgets.publish`; the id must be namespaced;
- publishing is accepted only for a **loadable** package and a declared widget;
- channels must be declared; values are scalars or bounded string arrays;
- payloads are capped at 32 KiB; TTL is clamped to 1–60 s and expires;
- the host never stores more than 64 descriptors or unbounded value history.

An expired or missing published value is `unavailable`; it is not remembered as
fresh. The extension can publish again on its own cadence.

## 6. Desktop composition profile (NAI OS)

The desktop owns the profile (`nai.widgets.profile.v1`):

```json
{
  "schema": "nai.widgets.profile.v1",
  "widgets": [
    {
      "widgetId": "hardware.cpu",
      "presentation": "metric",
      "kind": "info",
      "density": "full",
      "width": 64,
      "visible": true
    },
    {
      "widgetId": "hardware.memory",
      "presentation": "metric",
      "kind": "info",
      "density": "full",
      "width": 84,
      "visible": true
    },
    {
      "widgetId": "inference.lusi",
      "presentation": "status",
      "kind": "cta",
      "density": "full",
      "width": 96,
      "visible": true
    }
  ],
  "ticker": { "mode": "adaptive", "speed": "normal" }
}
```

NAI OS persists the equivalent fields under `NaiPrefs.lattice`: the same
`widgets` entries plus `tickerMode` and `tickerSpeed`. The `schema`/`ticker`
object above is the portable export shape the dashboard can copy; it is not an
implicit desktop mutation.

- The profile is local to NAI OS. The dashboard can preview/copy one, and NAI
  OS Settings accepts the exported JSON through an explicit **Import profile**
  action. A browser origin cannot silently modify desktop settings.
- One multiplexed snapshot request serves every visible widget on the shell.
  Hidden widgets are not requested.
- One ticker compositor per toolbar surface owns the shared animation clock.
  Individual widgets do not run their own animation loops.
- kind: info chips are text-only. Clicking one toggles ull ↔ 	ickered:
  full keeps the whole value and the shared ticker compositor scrolls it when
  the chip is narrower; tickered caps the value at six characters.
- kind: cta chips open the widget action target in the dashboard. A target is
  a panel id (/lattice?panel=host, …?panel=execution-chain,
  …?panel=markets-news, …?panel=health, …?panel=log-tail); the dashboard's
  deeplink handler activates that module on load and on existing-window
  navigation.
- Overflow is computed from the live available width. Full widths are preserved
  for high-priority chips and lower-priority chips are dropped before any
  unreadable shrinking; a single survivor is clamped and handled by the shared
  ticker. The host is exactly as wide as its rendered chips, so there is no
  empty slot before the launcher.

## 7. Non-goals

- No arbitrary React/Svelte/HTML from an extension in the toolbar.
- No dashboard iframe in the toolbar.
- No second hardware poller or telemetry store.
- No unsanitized markup or unrestricted external navigation from widget text.
- No claim that a value is fresh when its provider is stale or unavailable.
