#!/usr/bin/env node
/**
 * Minimal Chrome DevTools Protocol driver for real-browser QA.
 *
 * Connects to an already-running headless Edge/Chromium with
 * --remote-debugging-port, optionally navigates, evaluates one expression in
 * the page, and captures a PNG. No Playwright/Puppeteer dependency.
 *
 * Example:
 *   node scripts/qa/cdp.mjs --url http://127.0.0.1:8799/lattice/ \
 *     --expr "document.querySelectorAll('iframe.extension-frame').length" \
 *     --out tools/webview2-smoke/out/cdp.png
 */

import { readFile, writeFile } from 'node:fs/promises';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const debugPort = Number(arg('port', '9229'));
const url = arg('url');
const targetUrl = arg('target-url');
const targetType = arg('target-type', 'page');
let expression = arg('expr');
const expressionFile = arg('expr-file');
let frameExpression = arg('frame-expr');
const frameExpressionFile = arg('frame-expr-file');
const frameUrl = arg('frame-url');
const requestedFrameContext = Number(arg('frame-context', '0'));
const dragTab = arg('drag-tab');
const dropTab = arg('drop-tab');
const clickText = arg('click-text');
const dragFrom = arg('drag-from');
const dragTo = arg('drag-to');
const dropGroup = args.includes('--drop-group');
const dumpFrames = args.includes('--dump-frames');
const preload = arg('preload');
const out = arg('out');
const waitMs = Number(arg('wait-ms', '800'));
const width = Number(arg('width', '1600'));
const height = Number(arg('height', '1000'));

if (typeof WebSocket === 'undefined') {
  console.error('cdp: this Node runtime has no global WebSocket');
  process.exit(2);
}

async function target() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json`);
  if (!response.ok) throw new Error(`DevTools JSON failed: HTTP ${response.status}`);
  const targets = await response.json();
  const page = targetUrl
    ? targets.find(
        (entry) =>
          entry.type === targetType &&
          typeof entry.url === 'string' &&
          entry.url.includes(targetUrl),
      )
    : targets.find((entry) => entry.type === 'page');
  if (!page) throw new Error('no page target; start Edge with --remote-debugging-port');
  return page;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    const eventHandlers = new Set();
    let nextId = 0;
    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}, sessionId = null) {
          nextId += 1;
          const id = nextId;
          const message = { id, method, params };
          if (sessionId !== null) message.sessionId = sessionId;
          socket.send(JSON.stringify(message));
          return new Promise((resolveSend, rejectSend) => {
            pending.set(id, { resolve: resolveSend, reject: rejectSend });
          });
        },
        onEvent(handler) {
          eventHandlers.add(handler);
          return () => {
            eventHandlers.delete(handler);
          };
        },
        close() {
          socket.close();
        },
      });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method !== undefined) {
        for (const handler of eventHandlers) {
          try {
            handler(message);
          } catch {
            // A QA event handler must not break the CDP connection.
          }
        }
        return;
      }
      if (message.id === undefined) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('error', () => reject(new Error('DevTools websocket failed')));
  });
}

try {
  const page = await target();
  const cdp = await connect(page.webSocketDebuggerUrl);
  const executionContexts = [];
  const sessions = new Map();
  const attachedTargets = [];
  cdp.onEvent(async (message) => {
    if (message.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = message.params;
      sessions.set(sessionId, targetInfo);
      attachedTargets.push({ sessionId, ...targetInfo });
      await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});
      return;
    }
    if (message.method === 'Runtime.executionContextCreated') {
      executionContexts.push({ ...message.params.context, sessionId: message.sessionId ?? null });
    }
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  try {
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
  } catch {
    // Older targets may not expose auto-attach; frame evaluation falls back.
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  if (preload) {
    const source = await readFile(preload, 'utf8');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
  }
  if (url) {
    await cdp.send('Page.navigate', { url });
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  if (clickText) {
    try { await cdp.send('Page.bringToFront'); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
    const quoted = JSON.stringify(clickText);
    const rect = await cdp.send('Runtime.evaluate', {
      expression: `(function(){
        const el = Array.from(document.querySelectorAll('.dv-tab')).find((node) =>
          (node.textContent || '').includes(${quoted}));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      returnByValue: true,
      userGesture: true,
    });
    const point = rect.result?.value;
    if (point) {
      const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }

  if (!expression && expressionFile) {
    expression = await readFile(expressionFile, 'utf8');
  }
  if (!frameExpression && frameExpressionFile) {
    frameExpression = await readFile(frameExpressionFile, 'utf8');
  }
  const result = {};
  if (expression) {
    const evaluated = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (evaluated.exceptionDetails) {
      result.error = evaluated.exceptionDetails.text;
      result.exception = evaluated.exceptionDetails.exception?.description ?? null;
    } else {
      result.value = evaluated.result?.value;
    }
    result.type = evaluated.result?.type;
  }
  if (dumpFrames) {
    const flatten = (node, depth = 0, out = []) => {
      if (!node || !node.frame) return out;
      out.push({ depth, id: node.frame.id, url: node.frame.url, name: node.frame.name });
      for (const child of node.childFrames ?? []) flatten(child, depth + 1, out);
      return out;
    };
    const tree = await cdp.send('Page.getFrameTree');
    result.frames = flatten(tree.frameTree);
    result.contexts = executionContexts.map((context) => ({
      id: context.id,
      origin: context.origin,
      name: context.name,
      auxData: context.auxData,
    }));
  }
  if (frameUrl) {
    const findTarget = () =>
      [...sessions.entries()].find(
        ([, info]) => typeof info.url === 'string' && info.url.includes(frameUrl),
      );
    let target = findTarget();
    if (!target) {
      try {
        const { targetInfos } = await cdp.send('Target.getTargets');
        for (const info of targetInfos) {
          if (typeof info.url === 'string' && info.url.includes(frameUrl)) {
            const { sessionId } = await cdp.send('Target.attachToTarget', {
              targetId: info.targetId,
              flatten: true,
            });
            sessions.set(sessionId, info);
            target = [sessionId, info];
            break;
          }
        }
      } catch {
        // Fall through to the frame-tree path below.
      }
    }
    if (!target) {
      const iframes = [...sessions.entries()].filter(([, info]) => info.type === 'iframe');
      if (iframes.length === 1) target = iframes[0];
    }
    if (target) {
      const [sessionId, info] = target;
      try {
        await cdp.send('Runtime.enable', {}, sessionId);
      } catch {
        // The target may already have Runtime enabled.
      }
      const expressionToRun = frameExpression ?? '({url: location.href, title: document.title})';
      const evaluated = await cdp.send(
        'Runtime.evaluate',
        {
          expression: expressionToRun,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
        sessionId,
      );
      result.frame = {
        id: info.targetId,
        url: info.url,
        value: evaluated.exceptionDetails ? null : evaluated.result?.value,
        exception: evaluated.exceptionDetails?.exception?.description ?? null,
        error: evaluated.exceptionDetails?.text ?? null,
      };
    } else {
      // Sandboxed iframes are opaque-origin OOPIFs: they do not appear in the
      // parent Page.getFrameTree, but Runtime.executionContextCreated still
      // exposes their context. Probe each context's location for the package.
      let frameContext =
        requestedFrameContext > 0
          ? executionContexts.find((entry) => entry.id === requestedFrameContext) ?? null
          : null;
      if (!frameContext) {
        for (const context of [...executionContexts].reverse()) {
          try {
            const probe = await cdp.send(
              'Runtime.evaluate',
              {
                expression: 'location.href',
                contextId: context.id,
                returnByValue: true,
              },
              context.sessionId ?? null,
            );
            const href = probe.result?.value;
            if (typeof href === 'string' && href.includes(frameUrl)) {
              frameContext = context;
              break;
            }
          } catch {
            // Context may be destroyed or belong to a detached target.
          }
        }
      }
      if (frameContext) {
        const expressionToRun =
          frameExpression ?? '({url: location.href, title: document.title})';
        const evaluated = await cdp.send(
          'Runtime.evaluate',
          {
            expression: expressionToRun,
            contextId: frameContext.id,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          },
          frameContext.sessionId ?? null,
        );
        result.frame = {
          id: frameContext.auxData?.frameId ?? null,
          url: frameContext.origin ?? null,
          value: evaluated.exceptionDetails ? null : evaluated.result?.value,
          exception: evaluated.exceptionDetails?.exception?.description ?? null,
          error: evaluated.exceptionDetails?.text ?? null,
        };
      } else {
        // Last-resort same-process frame lookup.
        const findFrame = (node) => {
        if (!node || !node.frame) return null;
        if (typeof node.frame.url === 'string' && node.frame.url.includes(frameUrl)) return node.frame;
        for (const child of node.childFrames ?? []) {
          const found = findFrame(child);
          if (found) return found;
        }
        return null;
      };
      const tree = await cdp.send('Page.getFrameTree');
      const frame = findFrame(tree.frameTree);
      if (!frame) {
        result.frameError = `no frame target matching ${frameUrl}`;
      } else {
        const context = [...executionContexts]
          .reverse()
          .find(
            (entry) =>
              entry.auxData &&
              entry.auxData.frameId === frame.id &&
              entry.auxData.isDefault,
          );
        if (!context) {
          result.frameError = 'frame has no default execution context';
        } else if (frameExpression) {
          const evaluated = await cdp.send('Runtime.evaluate', {
            expression: frameExpression,
            contextId: context.id,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          });
          result.frame = {
            id: frame.id,
            url: frame.url,
            value: evaluated.exceptionDetails ? null : evaluated.result?.value,
            exception: evaluated.exceptionDetails?.exception?.description ?? null,
            error: evaluated.exceptionDetails?.text ?? null,
          };
        } else {
          result.frame = { id: frame.id, url: frame.url };
        }
      }
    }
    }
  }
  if ((dragTab && dropTab) || (dragFrom && dragTo)) {
    const expressionForPoint = (label) =>
      `(() => { const tab = Array.from(document.querySelectorAll('.dv-tab')).find((node) => node.textContent.includes(${JSON.stringify(
        label,
      )})); if (!tab) return null; const r = tab.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`;
    const parsePoint = (value) => {
      const [x, y] = String(value).split(',').map(Number);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    };
    let from = dragFrom && dragTo ? parsePoint(dragFrom) : null;
    let to = dragFrom && dragTo ? parsePoint(dragTo) : null;
    if (!from || !to) {
      const fromResult = await cdp.send('Runtime.evaluate', {
        expression: expressionForPoint(dragTab),
        returnByValue: true,
      });
      const toResult = await cdp.send('Runtime.evaluate', {
        expression: dropGroup
          ? `(() => { const tab = Array.from(document.querySelectorAll('.dv-tab')).find((node) => node.textContent.includes(${JSON.stringify(
              dropTab,
            )})); if (!tab) return null; const group = tab.closest('.dv-groupview'); if (!group) return null; const r = group.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(120, r.height / 2) }; })()`
          : expressionForPoint(dropTab),
        returnByValue: true,
      });
      from = fromResult.result?.value;
      to = toResult.result?.value;
    }
    if (!from || !to) {
      result.dragError = `drag target not found: ${!from ? 'source' : 'drop'}`;
    } else {
      const steps = 12;
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: from.x,
        y: from.y,
        button: 'none',
        buttons: 0,
        pointerType: 'mouse',
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: from.x,
        y: from.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      for (let step = 1; step <= steps; step += 1) {
        const x = from.x + ((to.x - from.x) * step) / steps;
        const y = from.y + ((to.y - from.y) * step) / steps;
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: 'left',
          buttons: 1,
          pointerType: 'mouse',
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: to.x,
        y: to.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const groups = await cdp.send('Runtime.evaluate', {
        expression:
          "Array.from(document.querySelectorAll('.dv-groupview')).map((group) => Array.from(group.querySelectorAll('.dv-tab')).map((tab) => tab.textContent.trim()))",
        returnByValue: true,
      });
      result.drag = { from, to, groups: groups.result?.value ?? null };
    }
  }
  if (out) {
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    });
    await writeFile(out, Buffer.from(shot.data, 'base64'));
    result.png = out;
  }
  console.log(JSON.stringify(result));
  cdp.close();
} catch (error) {
  console.error(`cdp: ${error.message}`);
  process.exit(2);
}
