# Lattice dashboard module SDK v1

> **Scope:** this documents the legacy same-origin `window.naiLattice` global
> used by code embedded in the Lattice bundle. Independently packaged
> extensions (`nai.module.v1`) do **not** use it; they run in a sandboxed iframe
> and use `packages/lattice-extension-sdk/nai-module-sdk.v1.js` as described in
> `docs/MODULE-EXTENSION-CONTRACT.md`.

The shell installs one same-origin global for embedded modules:

```ts
window.naiLattice: {
  version: 1;
  channel: string | null;
  focusTrace(id: string): void;
  raiseSelection(context: unknown): Promise<boolean>;
}
```

Source: `src/sdk/module-sdk.ts`; declaration: `src/types/nai-lattice.d.ts`.

## Rules

- The SDK is same-origin only. It does not create or impersonate a Desktop
  Agent; with no agent, `channel` is `null` and raises resolve `false`.
- `focusTrace(id)` trims the id, sets the shell's trace filter, requests the
  Traces panel, and raises `nai.lattice.trace` on the app channel when one is
  available.
- `raiseSelection(context)` validates a `nai.lattice.logSelection` v1 context
  (`schema_version: 1`, string `id.runtime_sequence`, numeric `sequence`) before
  raising it. Invalid contexts are rejected locally and never broadcast.
- `channel` is `nai.lattice` only after the shell joined the app channel. When
  the Desktop Agent lacks channel support the shell uses the agent's default
  channel; `channel` is then `null` so a module does not claim the wrong scope.
- No message body, prompt, token or credential is added by the SDK. The
  selection context carries only sequence, level, component and timestamp.

## Example

```ts
const sdk = window.naiLattice;
if (sdk?.version === 1) {
  sdk.focusTrace('trace-abc');
  await sdk.raiseSelection({
    type: 'nai.lattice.logSelection',
    schema_version: 1,
    id: { runtime_sequence: '42', trace_id: 'trace-abc' },
    sequence: 42,
    level: 'warn',
    component: 'nai-os.agent',
    timestamp_utc_ms: Date.now(),
  });
}
```

The shell removes `window.naiLattice` on teardown only when it still points to
the instance the shell installed.

## Ticker text

Long paths, IDs, namespaces, operations, status details and error messages must
use the shared presentation primitive instead of local ellipsis or a bespoke
marquee:

```vue
<script setup lang="ts">
import NaiTickerText from '../../ticker/NaiTickerText.vue';
</script>

<template>
  <NaiTickerText :value="component.namespace" kind="component" />
  <NaiTickerText :value="storage.base" kind="path" copy />
</template>
```

- `kind` selects the user-configurable field category (`path`, `storage`,
  `runtime`, `component`, `process`, `model`, `trace`, `span`, `operation`,
  `dependency`, `feature`, `status`, `error`, `table`, `hardware`, `title`,
  `generic`).
- `path` is a shorthand for `kind="path"`; static fallback (ticker disabled or
  reduced motion) shows the recognizable root plus trailing components. The
  complete original value is always the element title and the COPY value.
- Never animate values that fit, ordinary numbers, timestamps, editable inputs
  or multiline log payloads (use the record inspector).
- Do not add a private timer, `requestAnimationFrame` loop or CSS marquee. The
  shared engine owns one clock, one frame loop, visibility suspension, global
  pause, reduced-motion handling and persisted settings; a mounted primitive
  inherits them automatically.
- Hover, focus, pointer press and text selection pause that field and expose the
  full value. `window.__NAI_TICKER__` exposes `snapshot()`, `setPaused()` and
  `setConfig()` for embedded hosts without the dashboard shell; Alt+Shift+P is
  the global pause shortcut in both shell and embed contexts.
