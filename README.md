<div align="center">

<img src="assets/icons/lattice-hub-256.png" alt="NAI Lattice" width="160" />

# NAI-Lattice

**A local-first, enterprise-grade, event-sourcing + CQRS multi-dimensional datalake.**

_The Ambient Fabric's observability plane — an event store that runs like a real
backend you own, not a cloud you rent._

[Source](https://github.com/cyberluke/NAI-Lattice) · [NAI OS](https://github.com/cyberluke/NAI-OS) · [Architecture](docs/ARCHITECTURE.md) · [Screenshots](#views) · [Enterprise](#enterprise) · [Donate](https://revolut.me/lukalita) · [License](LICENSE)

</div>

---

## Why this exists

Every serious agentic system eventually needs to **answer questions about its
own history**: "what did this trace do", "show me all events for this entity
over the last hour", "which producer emitted that error", "replay me the exact
delta since cursor X". Do that naively and you scan the whole event store per
query — that does not scale past a weekend of telemetry.

NAI-Lattice stores events the way a serious log/audit backend should — with a
canonical write path, hash-chained segments, crash-consistent replay — and then
lays **materialized, time-ordered, multi-dimensional indexes** (CQRS projections)
over the store so first-class queries are a B-tree key descent, not a scan.

It runs **entirely on your own machine**. No cloud, no data leaves your box, no
vendor locks your logs.

## What you get

- **Event-sourcing ledger** — append-only, immutable, BLAKE3 hash-chained,
  SurrealKV-backed. Nothing is overwritten or deleted.
- **Deterministic write path** — one linearizable append lock; batch
  durable group-commit; crash recovery seals a torn tail and replays forward.
- **Read models you actually trust** — `LedgerReadModel` (live tail/cursor)
  and `MultiDimIndex` (namespace/entity/type/producer/correlation/time-range),
  each with its own lock/bulkhead, each resuming from a **durable cursor**
  (O(restart-delta), never a cold scan).
- **First-class indexed queries** via the `index.query` capability —
  newest-N-per-key from a materialized time-keyed B-tree. On a 1M-event ledger
  a single-producer query is ~**68× faster** than a full linear scan.
- **Windows-first, release-shipped** — builds and ships as a release binary.
- **Observability-first** — a live dashboard + SSE, and the fabric's own
  telemetry writes back into the same ledger it serves.

## First production integration: NAI OS

<p align="center">
  <a href="https://github.com/cyberluke/NAI-OS">
    <img src="assets/nai-os-logo.png" alt="NAI OS" width="420" />
  </a>
</p>

**[NAI OS](https://github.com/cyberluke/NAI-OS)** is the first production-ready
integration of NAI Lattice — an AI-native Windows desktop with a dock, launcher,
window manager, widgets, themes, a curated store for AI and agentic apps
(MCP + `SKILL.md`), and N-Pilot, its local agent.

It runs `nai-fabric-host` as the per-user runtime and gives the shell one
durable substrate:

- **N-Pilot** keeps task, thread and relationship state in the canonical ledger
  instead of an app-private database.
- **Observability** is the host's live dashboard and event stream on
  `127.0.0.1:8787`, backed by the same canonical ledger.
- **App assets** can be federated through AAF and CAS instead of duplicated.
- **Host lifecycle** follows the production path: versioned runtime,
  `active.json`, supervised monitor/worker, live release swap and crash recovery.

Integration notes: [docs/NAI-OS.md](docs/NAI-OS.md).

## Views

### LATTICE view

<p align="center">
  <img src="assets/screenshots/lattice-view.png" alt="NAI Lattice observability terminal: KPI ribbon, query bar, Log Tail and Overview, Health & Stream, Host & GPU and execution traces" width="100%" />
</p>

The default workspace: live ledger telemetry, the query bar, KPI ribbon, log
tail, stream health, host/GPU telemetry and execution traces on one screen.

### MARKETS view

<p align="center">
  <img src="assets/screenshots/markets-view.png" alt="NAI Lattice Markets terminal: watchlist and company rail, AAPL candlestick chart with volume, N-Pilot Research and SIGNAL Peer Mesh" width="100%" />
</p>

The Markets workspace: a dense terminal grid with the watchlist and company
facts, chart and volume, research and the SIGNAL peer-mesh field side by side
(demo data shown).

## Quick start

```bash
cargo build --release -p nai-fabric-host
target/release/nai-fabric-host.exe
# resolves endpoint.json (named pipe), binds control HTTP on 127.0.0.1:8787
```

> **Shipping the host inside a NAI product?** Follow
> [docs/PRODUCT_BUNDLING.md](docs/PRODUCT_BUNDLING.md): bundle the exe +
> manifest, install into the shared `runtime\<version>` root, maintain
> `active.json`, and spawn the host directly. The optional
> `helldesk-release` binary is developer tooling, **not** the product contract;
> products never invoke it or write `releases\current.json`.

Then write an event:

```bash
target/release/nai-lattice-cli event append \
  --namespace observability.log.v1 \
  --event-type log.record \
  --payload '{"level":"info","message":"hello from the ledger"}'
```

And query it through the multi-dim index:

```bash
target/release/nai-lattice-cli index query \
  --dim namespace --value observability.log.v1 --limit 10
```

## Architecture in 60 seconds

```
Writes  →  Ledger (one authoritative append, hash-chained)
              │
              ▼  (background worker, 250ms, idempotent replay)
Reads   →  LedgerReadModel (hot-queue tail)  +  MultiDimIndex (b-tree dims)
              │
              ▼
         event.read_range | index.query | dashboard/SSE
```

Every read model owns its own lock and its own durable cursor. The write path
never serves reads; a slow reader can never slow a writer. Full detail in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Client libraries

- TypeScript: [`packages/naf-client-ts`](packages/naf-client-ts)
- Python: [`nai-lattice-client`](packages/naf-client-py) — install, quickstart,
  endpoint discovery, and live-test notes in
  [`docs/PYTHON_CLIENT.md`](docs/PYTHON_CLIENT.md)

## Status

Active, production hardware in daily use for the NAI Ambient Fabric observability
plane. Exploratory but honest: the index ships only because its benchmark beats
a full scan on the query it exists to serve. We measure before we project.

<a id="enterprise"></a>

## Beyond Open Source — Enterprise & Custom Solutions

NAI Lattice is designed to be extended, customized and integrated into your own
ecosystem.

Whether you are an independent developer, a financial institution, an AI startup
or an enterprise engineering team, we are open to discussing your requirements.

We can help with:

- **Custom development** — tailored modules, dashboards, workspaces and
  specialized workflows.
- **Enterprise integration** — existing infrastructure, internal APIs,
  proprietary systems and FDC3 interoperability.
- **AI & AIOps** — agent orchestration, runtime observability, execution tracing
  and intelligent automation.
- **Financial intelligence** — market data integrations, research terminals and
  alternative data sources.
- **Private deployments** — self-hosted, on-premises and hybrid environments.
- **Hardware integration** — specialized compute infrastructure, accelerated
  inference and native system integrations.
- **Engineering partnerships** — architecture, consulting, long-term development
  and technical support.

Open source is our foundation, not the limit of what we can build together.

Have an unconventional idea, a complex integration or a requirement that doesn't
fit into a standard product?

**Let's talk. We like difficult engineering problems.**

📩 [info@nai-haus.com](mailto:info@nai-haus.com)

## ❤️ Support Independent Development

NAI-Lattice is independently developed and open source.

If you enjoy my projects and would like to support their continued development, voluntary donations are always appreciated.

[☕ Donate via Revolut](https://revolut.me/lukalita)

<a href="https://revolut.me/lukalita">
  <img src="assets/revolut-qr.png" width="160" alt="Scan to donate via Revolut">
</a>

Scan the QR code or use the link above to make a one-time donation.

Every contribution helps. Thank you for your support! 🧪

## Contributing & license

- [CONTRIBUTING.md](CONTRIBUTING.md) — process, contracts (`LEDGER-*`,
  `CQRS-*`, `NAF-*`), and the "SurrealKV stays authoritative" ground rule.
- [LICENSE](LICENSE) / [LICENSE-MIT](LICENSE-MIT) — **MIT OR Apache-2.0** (patent grant, enterprise-friendly).
