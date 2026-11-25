#!/usr/bin/env node
/**
 * Real two-window ticker-synchronization check.
 *
 * Launches a headless Edge/Chromium with one profile, opens two independent
 * dashboard windows on the same origin, and verifies over CDP that:
 *   - the shared ticker epoch matches (configuration + phase reference),
 *   - a velocity change propagates,
 *   - global pause/resume propagates in both directions.
 *
 * BroadcastChannel is the production transport; this is an actual two-window
 * browser test, not two engines in one JavaScript realm.
 *
 * Usage:
 *   node scripts/qa/ticker-two-window.mjs \
 *     --url http://127.0.0.1:8801/lattice \
 *     --out tools/webview2-smoke/out/ticker-two-window.json
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const url = arg('url', 'http://127.0.0.1:8801/lattice');
const outPath = arg('out', join('tools', 'webview2-smoke', 'out', 'ticker-two-window.json'));
const port = Number(arg('port', '9231'));
const edge =
  arg('edge') ||
  process.env.NAI_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

if (typeof WebSocket === 'undefined') {
  console.error('ticker-two-window: Node runtime has no global WebSocket');
  process.exit(2);
}

const profile = await mkdtemp(join(tmpdir(), 'nai-ticker-two-window-'));
const browser = spawn(
  edge,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1400,1000',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBrowser() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // Browser is still starting.
    }
    await delay(250);
  }
  throw new Error('headless browser did not expose the DevTools endpoint');
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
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
        close() {
          socket.close();
        },
      });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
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

function evaluate(cdp, sessionId, expression) {
  return cdp
    .send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      sessionId,
    )
    .then((result) => {
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text || 'evaluation failed');
      }
      return result.result?.value;
    });
}

const STATE_EXPR = `(function(){
  const api = window.__NAI_TICKER__;
  if (!api) return { ready: false };
  const state = api.state();
  return {
    ready: true,
    paused: state.paused,
    velocity: state.config.velocityPxPerSecond,
    reducedMotion: state.reducedMotion,
    epochWallMs: state.phase.epochWallMs,
    quantumMs: state.phase.quantumMs,
    sharedNowMs: state.phase.sharedNowMs,
    wallNowMs: Date.now()
  };
})()`;

let cdp = null;
try {
  const version = await waitForBrowser();
  cdp = await connect(version.webSocketDebuggerUrl);
  const sessions = [];
  for (let index = 0; index < 2; index += 1) {
    const created = await cdp.send('Target.createTarget', { url, newWindow: true });
    const attached = await cdp.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    await cdp.send('Runtime.enable', {}, attached.sessionId);
    sessions.push({ targetId: created.targetId, sessionId: attached.sessionId });
  }
  await delay(9_000);

  const a = await evaluate(cdp, sessions[0].sessionId, STATE_EXPR);
  const b = await evaluate(cdp, sessions[1].sessionId, STATE_EXPR);
  if (!a?.ready || !b?.ready) {
    throw new Error('one of the dashboard windows did not expose the ticker API');
  }

  const epochDeltaMs = Math.abs(a.epochWallMs - b.epochWallMs);
  const phaseOk =
    epochDeltaMs <= 50 && a.quantumMs === 250 && b.quantumMs === 250 && a.quantumMs === b.quantumMs;

  await evaluate(
    cdp,
    sessions[0].sessionId,
    "window.__NAI_TICKER__.setConfig({ velocityPxPerSecond: 36 }); 'ok'",
  );
  await delay(600);
  const bAfterConfig = await evaluate(cdp, sessions[1].sessionId, STATE_EXPR);
  const configOk = bAfterConfig.velocity === 36;

  await evaluate(cdp, sessions[0].sessionId, "window.__NAI_TICKER__.setPaused(true); 'ok'");
  await delay(600);
  const bAfterPause = await evaluate(cdp, sessions[1].sessionId, STATE_EXPR);
  const pauseOk = bAfterPause.paused === true;

  await evaluate(cdp, sessions[1].sessionId, "window.__NAI_TICKER__.setPaused(false); 'ok'");
  await delay(600);
  const aAfterResume = await evaluate(cdp, sessions[0].sessionId, STATE_EXPR);
  const resumeOk = aAfterResume.paused === false;

  await evaluate(
    cdp,
    sessions[0].sessionId,
    "window.__NAI_TICKER__.setConfig({ velocityPxPerSecond: 24 }); 'ok'",
  );
  await delay(300);

  const result = {
    ok: phaseOk && configOk && pauseOk && resumeOk,
    url,
    windows: 2,
    phase: {
      ok: phaseOk,
      epochDeltaMs,
      a: {
        epochWallMs: a.epochWallMs,
        quantumMs: a.quantumMs,
        sharedNowMs: a.sharedNowMs,
      },
      b: {
        epochWallMs: b.epochWallMs,
        quantumMs: b.quantumMs,
        sharedNowMs: b.sharedNowMs,
      },
    },
    config: {
      ok: configOk,
      expectedVelocity: 36,
      observedInOtherWindow: bAfterConfig.velocity,
    },
    pause: {
      ok: pauseOk,
      observedInOtherWindow: bAfterPause.paused,
    },
    resume: {
      ok: resumeOk,
      observedInOtherWindow: aAfterResume.paused,
    },
  };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 2;
} catch (error) {
  const result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.error(JSON.stringify(result, null, 2));
  process.exitCode = 2;
} finally {
  try {
    cdp?.close();
  } catch {
    // ignore
  }
  browser.kill();
  await delay(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
