# Host CSP delta proposal — Perspective capability

Status: **proposal only. No host source edit.** Owner: host security/extension
owner. Required before `nai.perspective.viewer` can run.

## Current policy (observed in `apps/nai-fabric-host/src/lattice_extensions.rs`)

```text
default-src 'none';
script-src <package-prefix>;
style-src <package-prefix> 'unsafe-inline';
img-src <package-prefix> data:;
font-src <package-prefix> data:;
connect-src 'none';
media-src 'none';
object-src 'none';
frame-src 'none';
worker-src 'none';
base-uri 'none';
form-action 'none'
```

## Delta

Add an **explicitly authorized per-extension capability profile**, keyed by the
signed package id + version + enrolled publisher key. This is not a host-global
capability and not a page-wide CSP change: only the manifest of that exact
package may declare `analytics.perspective.v1`, and only that package's served
CSP gets the extra sources.

When that profile is active:

- append `'wasm-unsafe-eval'` to that package's `script-src` so WebAssembly can
  instantiate;
- replace that package's `worker-src 'none'` with
  `worker-src <package-prefix> blob:`;
- keep `connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`, and the
  opaque-origin sandbox unchanged. Do not add `allow-same-origin` to extension
  frames.

Sketch:

```rust
let perspective = facts.package_id == "nai.perspective.viewer"
    && facts
        .capabilities
        .iter()
        .any(|capability| capability == "analytics.perspective.v1")
    && host_profile_allows(facts.package_id, &facts.version, &facts.publisher_key_id);
let wasm_script = if perspective { " 'wasm-unsafe-eval'" } else { "" };
let worker_src = if perspective {
    format!("{package_prefix} blob:")
} else {
    "'none'".to_string()
};
let csp = format!(
    "default-src 'none'; script-src {package_prefix}{extra_script}{wasm_script}; \
     style-src {package_prefix} 'unsafe-inline'{extra_style}; ... \
     worker-src {worker_src}; ... connect-src 'none'; ..."
);
```

The profile must be refused when the package id, version, publisher key or
signature does not match the authorization; the host must not infer it from a
capability string alone.

## Required tests

- extension without the capability still gets `worker-src 'none'` and no
  `'wasm-unsafe-eval'`;
- a different extension cannot inherit the profile by declaring the same
  capability string, or by using another package's path;
- the authorized package gets the scoped script/worker sources and still
  `connect-src 'none'`, opaque-origin sandbox and `frame-src 'none'`;
- an expired/revoked publisher key or a version mismatch is refused;
- undeclared files and traversal remain rejected;
- one native WebView2 test proves Perspective starts and its worker/WASM memory
  stays within the panel budget, with no network request.

Do not apply a blanket `script-src 'unsafe-eval'` or `worker-src *`; those are
not equivalent to this delta.
