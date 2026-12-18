#!/usr/bin/env node
/**
 * Pin the NAI SIGNAL peer-mesh renderer release.
 *
 * The Linux NAI SIGNAL service publishes a release-pinned renderer assignment at
 * `/api/experiments/resolve` and immutable, integrity-tagged assets under
 * `/api/experiments/assets/<releaseId>/`. Lattice does not vendor or rewrite the
 * renderer: this script records the exact release identity, every script/style
 * URL and the SHA-256 of the bytes Lattice will serve through its host proxy.
 *
 * The host verifies every fetched asset against this pin before serving it to a
 * sandboxed module. A changed remote release therefore fails closed instead of
 * silently replacing signed module behaviour.
 *
 * Usage:
 *   node scripts/signal/pin-renderer.mjs
 *   node scripts/signal/pin-renderer.mjs --base https://web.nanotrik.ai
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'apps', 'nai-fabric-host', 'signal-renderer-pin.json');
const MAX_ASSET_BYTES = 8 * 1024 * 1024;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

function fail(message) {
  console.error(`pin-renderer: ${message}`);
  process.exit(1);
}

const base = (arg('base', 'https://web.nanotrik.ai')).replace(/\/+$/, '');
if (!/^https:\/\//.test(base)) fail('base must be an https origin');

async function fetchBytes(path) {
  const response = await fetch(`${base}${path}`, {
    headers: { 'user-agent': 'NAI-Lattice renderer pin', accept: '*/*' },
    redirect: 'error',
  });
  if (!response.ok) fail(`${path}: HTTP ${response.status}`);
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_ASSET_BYTES) {
    fail(`${path}: declared ${declared} bytes exceeds ${MAX_ASSET_BYTES}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_ASSET_BYTES) fail(`${path}: ${bytes.length} bytes exceeds ${MAX_ASSET_BYTES}`);
  return bytes;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function verifySri(bytes, sri, label) {
  if (typeof sri !== 'string' || sri.length === 0) return null;
  const [algorithm, encoded] = sri.split('-', 2);
  if (algorithm !== 'sha256' || encoded === undefined) return `unsupported SRI ${sri}`;
  const actual = createHash('sha256').update(bytes).digest('base64');
  return actual === encoded ? null : `${label}: SRI mismatch (declared ${sri})`;
}

const resolveResponse = await fetch(`${base}/api/experiments/resolve`, {
  headers: { 'user-agent': 'NAI-Lattice renderer pin', accept: 'application/json' },
  redirect: 'error',
});
if (!resolveResponse.ok) fail(`/api/experiments/resolve: HTTP ${resolveResponse.status}`);
const assignment = await resolveResponse.json();
if (assignment?.schema !== 'peer-mesh-assignment/1') fail('unexpected assignment schema');
const releaseId = assignment?.renderer?.releaseId;
const renderer = assignment?.renderer;
if (typeof releaseId !== 'string' || !/^[a-f0-9]{64}$/.test(releaseId)) fail('releaseId is not a sha256');
if (renderer?.id !== 'C' || renderer?.version !== 'peer-field/9') {
  fail(`expected pinned renderer C/peer-field/9, got ${renderer?.id}/${renderer?.version}`);
}
if (renderer?.contract !== 'peer-mesh-renderer/1') fail('unexpected renderer contract');

const files = new Map();
async function addAsset(name, url, sri, role) {
  if (typeof url !== 'string' || !url.startsWith('/')) fail(`${name}: asset URL must be root-relative`);
  const path = url.split('?')[0];
  const expectedPrefix = `/api/experiments/assets/${releaseId}/`;
  if (!path.startsWith(expectedPrefix)) fail(`${name}: asset is outside the pinned release`);
  const bytes = await fetchBytes(path);
  const mismatch = verifySri(bytes, sri, name);
  if (mismatch !== null) fail(mismatch);
  files.set(name, {
    url: path,
    sha256: sha256(bytes),
    bytes: bytes.length,
    ...(typeof sri === 'string' && sri.length > 0 ? { sri } : {}),
    role,
  });
  return bytes;
}

const rendererBytes = await addAsset(
  renderer.script.name,
  renderer.script.url,
  renderer.script.integrity,
  'renderer',
);
if (!rendererBytes.toString('utf8').includes("version: 'peer-field/9'")) {
  fail('renderer bundle does not register peer-field/9');
}
if (!rendererBytes.toString('utf8').includes("import('/vendor/three.module.js')")) {
  fail('renderer bundle no longer imports /vendor/three.module.js; vendor mapping must be revisited');
}
await addAsset(renderer.style.name, renderer.style.url, renderer.style.integrity, 'style');

for (const shared of renderer.shared ?? []) {
  const role =
    shared.name.endsWith('.css')
      ? 'style'
      : shared.name === 'peer-mesh-data.js'
        ? 'data-port'
        : shared.name === 'peer-mesh-events.js'
          ? 'events-port'
          : shared.name === 'peer-mesh-models.js'
            ? 'models-port'
            : 'shared';
  await addAsset(shared.name, shared.url, shared.integrity, role);
}

// The renderer dynamically imports root-relative vendor modules. They are
// pinned here and served by the host at the exact paths the released bundle
// expects; the extension CSP allows only those exact paths. three.module.js
// itself imports ./three.core.js, so the core module is pinned too.
for (const vendor of [
  '/vendor/three.module.js',
  '/vendor/three.core.js',
  '/vendor/RoundedBoxGeometry.js',
]) {
  const name = vendor.slice('/vendor/'.length);
  const bytes = await fetchBytes(vendor);
  files.set(`vendor/${name}`, {
    url: vendor,
    sha256: sha256(bytes),
    bytes: bytes.length,
    role: 'vendor',
  });
}

const pin = {
  schema: 'nai.signal.renderer-pin.v1',
  generatedAt: new Date().toISOString(),
  service: base,
  releaseId,
  semanticHash: renderer.semanticHash ?? null,
  presentationVersion: renderer.presentationVersion ?? null,
  renderer: {
    id: renderer.id,
    version: renderer.version,
    contract: renderer.contract,
  },
  files: Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b))),
};

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify(pin, null, 2)}\n`, 'utf8');
console.log(
  JSON.stringify(
    {
      ok: true,
      out: OUT,
      releaseId,
      renderer: `${renderer.id}@${renderer.version}`,
      files: files.size,
      bytes: [...files.values()].reduce((sum, file) => sum + file.bytes, 0),
    },
    null,
    2,
  ),
);
