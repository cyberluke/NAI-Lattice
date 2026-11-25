/**
 * Chromium/WebView2 exposes these constructors on Window, but the TypeScript
 * DOM lib models them as globals only. The ticker engine probes them through
 * `window` so it can suspend cleanly in non-DOM/test environments.
 */
interface Window {
  ResizeObserver?: typeof ResizeObserver;
  IntersectionObserver?: typeof IntersectionObserver;
  BroadcastChannel?: typeof BroadcastChannel;
}
