# Isolated extension QA

These scripts exercise the extension platform without touching the production
host, pipe, ledger, endpoint or port 8787.

## Isolated host

```powershell
# 1. Build the dashboard and host first
npm run build -w lattice-dashboard
cargo build --release -p nai-fabric-host

# 2. Start an isolated host (temp LOCALAPPDATA, instance extqa, port 8799)
pwsh scripts/qa/run-extensions-qa.ps1
```

The script sets `NAI_LATTICE_EXTENSIONS_DIR` to the real per-user installed
packages but relocates `LOCALAPPDATA` to `%TEMP%\nai-lattice-extqa`, so the
ledger and endpoint are isolated. It is safe to run alongside production.

## Real-browser automation

`cdp.mjs` drives a headless Edge/Chromium through the DevTools protocol. Start
Edge with `--remote-debugging-port=9230`, then:

```powershell
node scripts/qa/cdp.mjs --port 9230 --url http://127.0.0.1:8799/lattice/ `
  --expr-file scripts/qa/extensions-demo.js `
  --out tools/webview2-smoke/out/extensions-demo.png
```

`--frame-url` / `--frame-expr` evaluates inside a sandboxed extension iframe by
probing opaque-origin execution contexts (the iframe is an OOPIF and does not
appear in the parent frame tree).

## Telemetry fixture

`emit-lusi-fixture.py` emits **QA-only** events through LUSI's real
`LatticeTelemetry` sink into the isolated host. It exists to exercise the module
UI, the fabric projection, live subscriptions and FDC3; it is not a production
inference.

```powershell
$env:PYTHONPATH = "D:\_SATIN_AI\LUSI-public-release\src;D:\_SATIN_AI\NAI-Lattice\packages\naf-client-py\src"
python scripts/qa/emit-lusi-fixture.py `
  --endpoint "$env:TEMP\nai-lattice-extqa\NAI\Lattice\v1\endpoint.json"
```

The fixture is deliberately labelled in its output and must not be presented as
observed production savings or a real model run.
