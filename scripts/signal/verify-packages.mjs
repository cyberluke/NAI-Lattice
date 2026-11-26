#!/usr/bin/env node
/**
 * Verify the signed NAI SIGNAL module packages without compiling the host.
 *
 * This is the fast source gate; the authoritative host gate is
 * `cargo test -p nai-fabric-host shipped_signal_extensions_are_signed_and_loadable`
 * (which additionally runs the Rust manifest parser, trusted-key check and
 * renderer compatibility). Run both when the shared tree compiles.
 *
 *   node scripts/signal/verify-packages.mjs
 */

import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSIONS = join(ROOT, 'extensions');
const PIN = JSON.parse(
  await readFile(join(ROOT, 'apps', 'nai-fabric-host', 'signal-renderer-pin.json'), 'utf8'),
);

const MODULES = [
  { id: 'nai.signal.newswire', renderer: false, pin: true, stream: true },
  { id: 'nai.signal.research', renderer: true, pin: true, stream: false },
  { id: 'nai.signal.peer-mesh', renderer: true, pin: true, stream: false },
  { id: 'nai.signal.connections', renderer: false, pin: true, stream: false },
  { id: 'nai.signal.momentum', renderer: false, pin: false, stream: false },
  { id: 'nai.signal.dossier', renderer: true, pin: true, stream: false },
  { id: 'nai.signal.media', renderer: false, pin: true, stream: true },
];

const failures = [];
const summary = [];

function fail(id, message) {
  failures.push(`${id}: ${message}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

const targetVersion = arg('version', '1.0.1');

for (const expected of MODULES) {
  const dir = join(EXTENSIONS, expected.id, targetVersion);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, 'module.json'), 'utf8'));
  } catch (error) {
    fail(expected.id, `module.json unreadable: ${error.message}`);
    continue;
  }
  if (manifest.schema !== 'nai.module.v1') fail(expected.id, 'schema is not nai.module.v1');
  if (manifest.id !== expected.id) fail(expected.id, `id mismatch: ${manifest.id}`);
  if (manifest.version !== targetVersion) fail(expected.id, `version mismatch: ${manifest.version}`);
  if (manifest.sdk?.protocol !== 'nai.module.sdk.v1' || manifest.sdk?.minVersion !== 1) {
    fail(expected.id, 'SDK protocol must be nai.module.sdk.v1/1');
  }
  if (typeof manifest.minLatticeVersion !== 'string' || manifest.minLatticeVersion.length === 0) {
    fail(expected.id, 'minLatticeVersion is missing');
  }
  if (manifest.signal?.service !== 'nai.signal') fail(expected.id, 'signal.service is not nai.signal');
  const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  for (const required of ['signal.read', 'workspace.config', 'fdc3.broadcast', 'fdc3.intent', 'external.open']) {
    if (!capabilities.includes(required)) fail(expected.id, `missing capability ${required}`);
  }
  if (expected.pin !== capabilities.includes('signal.pin')) {
    fail(expected.id, `signal.pin must be ${expected.pin}`);
  }
  if (expected.stream !== capabilities.includes('signal.stream')) {
    fail(expected.id, `signal.stream must be ${expected.stream}`);
  }
  if (expected.renderer) {
    if (!capabilities.includes('signal.render')) fail(expected.id, 'missing signal.render');
    if (manifest.signal?.renderer !== PIN.renderer.version) {
      fail(expected.id, `renderer must be ${PIN.renderer.version}`);
    }
    if (!manifest.requiresHostCapabilities?.includes('signal_renderer')) {
      fail(expected.id, 'missing signal_renderer host requirement');
    }
    let provenance;
    try {
      provenance = JSON.parse(await readFile(join(dir, 'provenance.json'), 'utf8'));
    } catch (error) {
      fail(expected.id, `provenance.json unreadable: ${error.message}`);
    }
    if (provenance !== undefined) {
      if (provenance.releaseId !== PIN.releaseId) fail(expected.id, 'provenance releaseId differs from pin');
      if (provenance.renderer !== `${PIN.renderer.id}@${PIN.renderer.version}`) {
        fail(expected.id, 'provenance renderer identity differs from pin');
      }
    }
    try {
      await stat(join(dir, 'renderer.js'));
    } catch {
      fail(expected.id, 'renderer.js is missing');
    }
  } else {
    if (capabilities.includes('signal.render')) fail(expected.id, 'unexpected signal.render');
    if (manifest.signal?.renderer !== undefined) fail(expected.id, 'unexpected signal.renderer');
    for (const forbidden of ['renderer.js', 'provenance.json']) {
      try {
        await stat(join(dir, forbidden));
        fail(expected.id, `${forbidden} must not exist for a native module`);
      } catch {
        // expected
      }
    }
  }
  if (expected.pin && !manifest.requiresHostCapabilities?.includes('signal_pins')) {
    fail(expected.id, 'missing signal_pins host requirement');
  }
  if (!manifest.fdc3?.contexts || !Array.isArray(manifest.fdc3.contexts.publishes)) {
    fail(expected.id, 'fdc3 contexts are missing');
  }
  if (manifest.integrity?.algorithm !== 'sha256' || typeof manifest.integrity.files !== 'object') {
    fail(expected.id, 'integrity map is missing');
    continue;
  }
  const files = Object.entries(manifest.integrity.files);
  if (files.length === 0) fail(expected.id, 'integrity map is empty');
  for (const [name, expectedHash] of files) {
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) {
      fail(expected.id, `unsafe integrity path ${name}`);
      continue;
    }
    try {
      const bytes = await readFile(join(dir, name));
      const actual = sha256(bytes);
      if (actual !== expectedHash) fail(expected.id, `integrity mismatch: ${name}`);
    } catch (error) {
      fail(expected.id, `integrity file missing: ${name} (${error.message})`);
    }
  }
  try {
    const sig = await readFile(join(dir, 'module.sig'));
    if (sig.length === 0) fail(expected.id, 'module.sig is empty');
  } catch {
    fail(expected.id, 'module.sig is missing');
  }
  const installed = await readdir(dir);
  summary.push({ id: expected.id, files: files.length, renderer: expected.renderer, installed: installed.length });
}

if (failures.length > 0) {
  console.error(JSON.stringify({ ok: false, failures }, null, 2));
  process.exit(1);
}
console.log(
  JSON.stringify(
    {
      ok: true,
      rendererRelease: PIN.releaseId,
      renderer: `${PIN.renderer.id}@${PIN.renderer.version}`,
      packages: summary,
    },
    null,
    2,
  ),
);
