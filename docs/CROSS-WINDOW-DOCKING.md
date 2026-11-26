# Cross-window docking — deferred architecture note

Status: **not implemented**. NAI Lattice uses Dockview 8.9.1 with the official
pointer drag strategy (`dndStrategy: 'pointer'`). That strategy gives reliable
mouse, pen and touch docking inside one document, but it cannot transfer a
pointer gesture between two native OS windows: there is no shared pointer
capture and no HTML5 drag session to carry across documents.

We deliberately do **not** replace the pointer strategy with HTML5 dragging to
get cross-window behaviour. The native NAI OS dashboard runs in a Tauri WebView2
window whose OS drag-drop handler suppresses HTML5 `dragstart` on Windows; HTML5
would reintroduce the original "tabs do not drag" failure.

## Current boundary

- In-window tab reorder, cross-group docking, horizontal/vertical splits,
  whole-group drag, floating groups (Shift + group tab-strip void), titlebar
  movement and redocking, splitters, duplication and layout restore are
  pointer-driven and in scope.
- Dockview popout windows remain available as same-origin windows. Dragging a
  panel from a popout back into the main window is not supported by the pointer
  backend.
- No cross-window panel transfer is in the current release scope.

## Future design (requires separate authorization)

Any native transfer must be brokered by a trusted host (NAI fabric host / NAI OS),
not by page-to-page `postMessage` or HTML5 drag data.

### 1. Panel identity and payload

- Stable `instanceId` (existing `moduleType@n` / `extensionId@n`), module type,
  extension id/version, per-instance config and the panel's FDC3 context.
- A layout fragment, not live DOM: the receiver materializes a new panel with
  the same parameters. A live iframe or Vue component is never transferred.
- A content hash of the layout fragment plus a sender generation counter, so a
  stale transfer cannot overwrite a newer layout.

### 2. Transfer token and ownership

- The broker issues a short-lived, single-use transfer token bound to the
  sender window, receiver window, panel identity and user gesture.
- The source marks the panel `transferring`, suspends its panel-scoped work and
  keeps a tombstone until the receiver acknowledges.
- The receiver creates the panel and returns an ack with the new layout
  generation. Only then does the source remove its copy and persist the layout.
- Timeout, receiver crash or a rejected token rolls back to the source panel;
  the token is revoked and no duplicate panel is persisted.

### 3. State and FDC3 continuity

- Built-in panels expose an explicit `captureState` / `restoreState` contract for
  investigation range, selected trace/instrument, filters and scroll focus.
  Raw DOM and scroll offsets are not transferred.
- The receiver's InteropHub joins the same FDC3 user channel and restores the
  panel's channel membership only after the broker confirms the transfer.
  Pending intents are cancelled or acknowledged; no duplicate broadcast is
  allowed. Channel ACLs are checked by the broker, not the page.
- Extension panels are re-created in the receiver as opaque-origin sandboxed
  iframes and repeat the normal SDK handshake. The transfer cannot bypass
  capability checks or inject an API into the iframe.

### 4. Multi-monitor coordinates

- Window bounds are stored in physical pixels plus the monitor work area and
  DPI, never as a bare top-left coordinate.
- On restore, clamp the window into the visible work area; handle monitor
  removal, DPI changes, mixed-DPI setups and negative coordinates.
- The receiver window is created by the host with the target monitor's
  work-area constraints; the dashboard cannot create arbitrary native windows.

### 5. Acceptance for a future implementation

- Two windows on one monitor and across two monitors with different DPI.
- Transfer a built-in panel, an installed signed extension and a floating group.
- Verify channel membership and intent continuity, no duplicate panel, no
  duplicate telemetry subscription, and rollback on timeout/crash.
- Verify layout persistence only after the receiver ack, and that the pointer
  strategy remains the in-window mechanism.
