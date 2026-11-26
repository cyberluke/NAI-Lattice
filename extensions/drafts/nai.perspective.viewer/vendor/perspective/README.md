# Perspective runtime staging contract

This directory is empty in the draft. The extension owner stages the official
Perspective runtime here; the package is not installable before that.

Required files (names must match the staged bundles; the stage script verifies
the first three):

| File | Purpose |
|---|---|
| `perspective.js` | UMD/global bundle exposing `window.perspective` (`table`/`worker`) |
| `perspective-viewer.js` | registers the `<perspective-viewer>` custom element |
| `perspective-viewer.css` | viewer styles |
| `*.wasm` | Perspective WebAssembly assets referenced by the bundles |
| worker files | any worker bundle emitted by the runtime |

The host serves only files declared in `module.json`; the stage script computes
the integrity map for every copied file.

## Adapter (preferred)

The owner may stage `adapter.js` (loaded before `viewer.js`) exposing:

```js
window.NaiPerspective = {
  async render({ container, rows, columns, themeTokens }) {
    // Return { update(rows), dispose() }.
  },
  // Optional, only when the host later provides bounded Arrow IPC:
  async renderArrow({ container, ipc, themeTokens }) {
    // Return { update(ipc), dispose() }.
  },
};
```

`render` must not fetch, persist rows or create a second data store. It receives
only the bounded rows already loaded by `viewer.js`.

## CSP requirements

The current extension CSP is `worker-src 'none'` and does not allow
`'wasm-unsafe-eval'`. Perspective cannot start under it. The owner and host
security owner must approve the capability-gated delta described in
`../README.md`; `connect-src 'none'` must remain.

## Version pin

Record the exact Perspective package identities (name, version, shasum,
integrity) in the release evidence, not as prose copied from this draft. The
earlier evaluation identified `@perspective-dev/client@5.10.0` and
`@perspective-dev/viewer@5.10.0`; re-verify them at staging time.
