# Lattice analytical extension packages

These directories are **independent `nai.module.v1` packages**, not Lattice
frontend source. They are sealed, installed under
`%LOCALAPPDATA%\NAI\Lattice\extensions\<id>\<version>` and loaded by the host
inside a sandboxed iframe.

| Package | Owner | What it proves |
|---|---|---|
| `nai.lusi.engine` | LUSI Engine reference package | Inference, provider and runtime intelligence from real `nai.lattice.fabric` telemetry |
| `nai.lusi.aiops` | LUSI AIOps reference package | Models/v1 lane readiness and bounded N-Pilot diagnose/plan/apply handoff; shares the LUSI tab artwork |
| `nai.cyberlukes-beehive.runtime` | CyberLuke's BEEHIVE reference package | CyberLuke's BEEHIVE native operations, engine evidence and verbatim preprocessing fields |
| `nai.sample.runtime-pulse` | NAI sample | Third-party-shaped sample using only the public SDK |

## Versions

Current reference packages in this tree are **1.1.4** (LUSI Engine: the
canonical CyberLuke's BEEHIVE module id and signed tab wordmark), **1.0.0**
(LUSI AIOps: host metrics plus the bounded N-Pilot handoff, sharing the LUSI
tab artwork), **1.0.0** (CyberLuke's BEEHIVE), **1.0.1** (Runtime Pulse) and
**1.0.1** for all `nai.signal.*` packages (the frozen 1.0.0 sources plus the
signed tab wordmark).
New versions are immutable once first published; any content change after
publication requires a new immutable version, a fresh seal and a fresh
publisher signature. The host discovers every version directory; the activation
batch decides which version to install.

The `nai.signal.*` 1.0.0 packages are the frozen pre-wordmark release.
`scripts/signal/build-extensions.mjs` now targets 1.0.1, which adds
`branding/tab-artwork.png` from the same audited templates. Rebuild 1.0.1 only
until it is first published; after that it follows the same immutable-version
rule.

The ticker integration in 1.0.1 uses only the public `ticker.read` /
`ticker.control` bridge. Phase/velocity readouts are not shown in the module's
analytical surfaces; each module renders an overflowing text ticker driven by the
shared host phase/config.

The LUSI and CyberLuke's BEEHIVE implementations live in this directory for the reference
acceptance batch; their products own the manifests and can publish identical
packages from their own repositories. They are **not** imported into the
Lattice bundle.

## Build and install

```powershell
node scripts/extensions/seal-extension.mjs --all
node scripts/extensions/sign-extension.mjs --all --key .cert/extensions/nai-lattice-release-2026-11.pem --key-id nai-lattice-release-2026-11
pwsh scripts/extensions/install-extension.ps1 -All
```

`install-extension.ps1 -Force` replaces an already installed version. The host
verifies every declared SHA-256 **and** the detached Ed25519 publisher signature
in `module.sig`; unsigned packages are not installable. The private key is
gitignored under `.cert/extensions/`. Third-party publishers need a trusted key
enrolled in the host trust store.

Verify a package offline with:

```powershell
node scripts/extensions/verify-extension.mjs --package extensions/nai.lusi.engine/1.1.3 --public-key-hex <64 hex>
```

## Ownership

- LUSI owns its inference telemetry contract and module.
- CyberLuke's BEEHIVE owns its runtime instrumentation and module.
- NAI Lattice owns discovery, integrity verification, the sandbox, the module
  catalog, Dockview composition, the local interop hub and the telemetry plane.
- NAI OS owns product installation and one-click provisioning; it should invoke
  the same installer contract rather than editing the frontend.

See `docs/MODULE-EXTENSION-CONTRACT.md` for the public contract.

## Evidence caveat

The packages have been exercised in the isolated QA host with LUSI-shaped
telemetry emitted through LUSI's real `LatticeTelemetry` sink. That proves the
UI, projection, FDC3 and subscription paths, but it is not a production model
inference. A signed release batch and a real LUSI workload remain separate
acceptance steps.
