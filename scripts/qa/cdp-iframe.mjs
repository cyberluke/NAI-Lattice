/**
 * Evaluate one expression in an out-of-process iframe target.
 *
 * Sandboxed extension frames are OOPIFs: they do not appear in the parent's
 * Page.getFrameTree and cannot be evaluated by connecting to their own page
 * endpoint. This helper connects to the browser endpoint, attaches to the
 * matching iframe target with a flat session, and evaluates in that session.
 *
 * Usage:
 *   node scripts/qa/cdp-iframe.mjs --port 9241 --match lusi.engine \
 *     --expr "getComputedStyle(document.documentElement).getPropertyValue('--nai-accent')"
 */
const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const port = Number(arg('port', '9229'));
const match = arg('match');
const expression = arg('expr', '({url: location.href, title: document.title})');
const type = arg('type', 'iframe');
const waitMs = Number(arg('wait-ms', '0'));

if (typeof WebSocket === 'undefined') {
  console.error('cdp-iframe: this Node runtime has no global WebSocket');
  process.exit(2);
}
if (match === null) {
  console.error('cdp-iframe: --match is required');
  process.exit(2);
}

const versionResponse = await fetch(`http://127.0.0.1:${port}/json/version`);
if (!versionResponse.ok) throw new Error(`DevTools version failed: HTTP ${versionResponse.status}`);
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
  socket.addEventListener('error', () => reject(new Error('DevTools websocket failed')), { once: true });
});

function send(method, params = {}, sessionId = undefined) {
  nextId += 1;
  const id = nextId;
  const message = { id, method, params };
  if (sessionId !== undefined) message.sessionId = sessionId;
  socket.send(JSON.stringify(message));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

try {
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  const { targetInfos } = await send('Target.getTargets');
  const target = targetInfos.find(
    (entry) =>
      entry.type === type &&
      typeof entry.url === 'string' &&
      entry.url.includes(match),
  );
  if (!target) {
    console.log(JSON.stringify({ ok: false, error: `no ${type} target matching ${match}`, targets: targetInfos.map((entry) => ({ type: entry.type, url: entry.url })) }));
    process.exit(0);
  }

  const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;
  try { await send('Runtime.enable', {}, sessionId); } catch { /* optional */ }
  const evaluated = await send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    sessionId,
  );
  console.log(JSON.stringify({
    ok: !evaluated.exceptionDetails,
    target: { type: target.type, url: target.url },
    value: evaluated.result?.value ?? null,
    exception: evaluated.exceptionDetails?.exception?.description ?? null,
    error: evaluated.exceptionDetails?.text ?? null,
  }));
} finally {
  socket.close();
}
