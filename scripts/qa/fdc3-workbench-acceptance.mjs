/**
 * Read-only native acceptance probe for the approved FDC3 web application
 * profile (WebView2 or any Chromium host with a DevTools endpoint).
 *
 * It never injects an API into the remote application and never adds a
 * permission. It reads only the dashboard's own data attributes and the
 * iframe's declared sandbox/allow attributes. `--frame-guard` temporarily adds
 * a hidden same-origin iframe to the dashboard to prove privileged HTML cannot
 * be framed; it is removed before the probe returns.
 *
 * Usage:
 *   node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241
 *   node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --open
 *   node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --assert-connected
 *   node scripts/qa/fdc3-workbench-acceptance.mjs --port 9241 --frame-guard
 *
 * WebView2 remote debugging must be enabled by the host operator, for example
 * with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9241.
 * This script does not start, build, install, restart or deploy the host.
 */
const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
function flag(name) {
  return args.includes(`--${name}`);
}

const port = Number(arg('port', '9241'));
const match = arg('match', '/lattice/');
const waitMs = Number(arg('wait-ms', '800'));
const wantedState = flag('assert-connected') ? 'connected' : null;

if (typeof WebSocket === 'undefined') {
  console.error('fdc3-acceptance: this Node runtime has no global WebSocket');
  process.exit(2);
}

const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`);
if (!versionResponse.ok) {
  throw new Error(`DevTools version failed: HTTP ${versionResponse.status}`);
}
const version = await versionResponse.json();
const socket = new WebSocket(version.webSocketDebuggerUrl);
const pending = new Map();
let nextId = 0;

socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data));
  if (message.id === undefined) return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(new Error(message.error.message));
  else waiter.resolve(message.result);
});

await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', () => reject(new Error('DevTools websocket failed')), {
    once: true,
  });
});

function send(method, params = {}, sessionId = undefined) {
  nextId += 1;
  const id = nextId;
  const message = { id, method, params };
  if (sessionId !== undefined) message.sessionId = sessionId;
  socket.send(JSON.stringify(message));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evaluate(sessionId, expression) {
  const result = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    sessionId,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed');
  }
  return result.result?.value ?? null;
}

const snapshotExpression = `(() => {
  const panels = [...document.querySelectorAll('[data-fdc3-surface="approved"]')].map((el) => ({
    appId: el.getAttribute('data-fdc3-app-id'),
    instanceId: el.getAttribute('data-fdc3-instance-id'),
    panelId: el.getAttribute('data-fdc3-panel-id'),
    state: el.getAttribute('data-fdc3-state'),
    generation: el.getAttribute('data-fdc3-generation'),
    channels: el.getAttribute('data-fdc3-channels'),
    connectedAt: el.getAttribute('data-fdc3-connected-at'),
    failure: el.getAttribute('data-fdc3-failure'),
  }));
  const frames = [...document.querySelectorAll('[data-fdc3-surface="approved"] iframe')].map((el) => ({
    src: el.getAttribute('src'),
    sandbox: el.getAttribute('sandbox'),
    allow: el.getAttribute('allow'),
    referrerpolicy: el.getAttribute('referrerpolicy'),
  }));
  return { href: location.href, panels, frames };
})()`;

const openExpression = `(() => {
  const row = document.querySelector('[data-fdc3-app-id="fdc3-workbench"]');
  if (!row) return { ok: false, reason: 'directory row not present; open the Interop Directory panel first' };
  const open = row.querySelector('[data-fdc3-action="open-fdc3"]');
  if (!open) return { ok: false, reason: 'OPEN FDC3 action is not present' };
  if (open.disabled) return { ok: false, reason: 'OPEN FDC3 is disabled by policy/directory state' };
  open.click();
  return { ok: true };
})()`;

const confirmExpression = `(() => {
  const confirm = document.querySelector('[data-fdc3-action="confirm"]');
  if (!confirm) return { ok: false, reason: 'confirmation was not rendered (already open or policy denied)' };
  if (confirm.disabled) return { ok: false, reason: 'confirmation is disabled' };
  confirm.click();
  return { ok: true };
})()`;

const frameGuardExpression = `(async () => {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  iframe.src = '/lattice/?frame-guard=' + Date.now();
  iframe.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(iframe);
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setTimeout(resolve, 50);
    };
    iframe.addEventListener('load', finish, { once: true });
    iframe.addEventListener('error', finish, { once: true });
    setTimeout(finish, 2500);
  });
  let sameOriginDocument = false;
  try {
    sameOriginDocument = Boolean(iframe.contentDocument);
  } catch {
    sameOriginDocument = false;
  }
  iframe.remove();
  return { ok: !sameOriginDocument, sameOriginDocument };
})()`;

try {
  const { targetInfos } = await send('Target.getTargets');
  const target = targetInfos.find(
    (entry) =>
      entry.type === 'page' &&
      (match === null || (typeof entry.url === 'string' && entry.url.includes(match))),
  );
  if (!target) {
    console.log(
      JSON.stringify({
        ok: false,
        error: 'no dashboard page target',
        targets: targetInfos.map((entry) => ({ type: entry.type, url: entry.url })),
      }),
    );
    process.exit(0);
  }

  const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;
  try {
    await send('Runtime.enable', {}, sessionId);
  } catch {
    /* optional */
  }

  let opened = null;
  if (flag('open')) {
    opened = await evaluate(sessionId, openExpression);
    if (opened?.ok) {
      // Let Vue render the confirmation dialog before selecting it.
      await new Promise((resolve) => setTimeout(resolve, 350));
      const confirmed = await evaluate(sessionId, confirmExpression);
      opened = { open: opened, confirm: confirmed };
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  } else if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const snapshot = await evaluate(sessionId, snapshotExpression);
  const frameGuard = flag('frame-guard') ? await evaluate(sessionId, frameGuardExpression) : null;
  const panels = Array.isArray(snapshot?.panels) ? snapshot.panels : [];
  const connected = panels.some((panel) => panel.state === 'connected');
  const result = {
    ok:
      (wantedState === null || connected) &&
      (frameGuard === null || frameGuard.ok === true),
    target: { type: target.type, url: target.url },
    opened,
    connected,
    frameGuard,
    snapshot,
  };
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
} finally {
  socket.close();
}
