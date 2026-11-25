# NAI Lattice module SDK v1

A dependency-free browser SDK for an independently packaged `nai.module.v1`
analytical extension. It runs inside the sandboxed iframe and talks only to the
Lattice host bridge.

```html
<script src="./sdk.js"></script>
<script src="./app.js"></script>
```

```js
const nai = NaiModule.create({
  onInit(info) {
    // info: capabilities, theme tokens, config, investigation window,
    // connection state, FDC3 directory entry and current contexts.
  },
  onWindow(window) {},
  onContext(context) {},
  onIntent(intent, context) {},
  onConfig(config) {},
  onTheme(theme) {},
  onTicker(state) {}, // ticker.read only
  onDispose() {},
});

const recent = await nai.recent({ limit: 200, filter: { q: 'inference.' } });
const history = await nai.query({ sinceMs, untilMs, filter: { q: 'inference.' }, limit: 2000 });

const subscription = nai.subscribe({ q: 'inference.' }, (records, meta) => {
  // meta: { subscriptionId, dropped, nextSequence }
}, (gap) => {
  // gap: { subscriptionId, from, to }
});

await nai.broadcast({ type: 'nai.lusi.model', modelId: 'qwen2.5-7b' });
await nai.raiseIntent('InspectExecutionChain', {
  type: 'nai.lattice.trace',
  traceId,
  id: { traceId },
});
await nai.setTimeRange({ mode: 'fixed', sinceMs, untilMs, preset: '15m' });

// ticker.read: user presentation settings, global pause and a shared phase
// reference. ticker.control (optional) adds the global pause request.
const tickerState = await nai.ticker.refresh();
const phase = nai.ticker.phaseReference(); // { epochWallMs, quantumMs, now() }
nai.ticker.onChange((next) => {
  // next.config, next.paused, next.reducedMotion, next.phase
});
await nai.ticker.setPaused(true);
```

The phase reference maps the host's monotonic epoch to UTC wall time, so a
module derives the shared age with `phase.now()` instead of assuming its own
`performance.now()` origin matches the parent. Ticker access never relaxes the
iframe sandbox; it is another capability-gated `postMessage` surface.


Copy `nai-module-sdk.v1.js` into the package as `sdk.js` and include it in the
manifest integrity list. The host appends `naiModule`, `naiInstance`,
`naiModuleVersion` and `naiSdkVersion` to the entry URL, so the SDK discovers
its identity automatically.

All requests are capability-gated by the host. See
`docs/MODULE-EXTENSION-CONTRACT.md` for the manifest, protocol, FDC3 subset,
security boundary and honesty rules.
