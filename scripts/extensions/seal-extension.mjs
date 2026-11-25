#!/usr/bin/env node
/**
 * Seal an independent analytical extension package.
 *
 * Writes `module.json.integrity.files` from the actual package contents
 * (SHA-256, forward-slash relative paths). The host verifies these digests on
 * every served asset, so this is the packaging step that makes a module
 * loadable. It never edits implementation files and never adds a file to the
 * allowlist that is not physically present.
 *
 * Usage:
 *   node scripts/extensions/seal-extension.mjs --package extensions/nai.lusi.engine/1.0.0
 *   node scripts/extensions/seal-extension.mjs --all
 */

import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSIONS_ROOT = join(ROOT, 'extensions');
const MANIFEST = 'module.json';
const MAX_FILES = 256;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

function fail(message) {
  console.error(`seal-extension: ${message}`);
  process.exit(1);
}

async function walk(directory) {
  const out = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === MANIFEST || entry.name === 'module.sig') continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function sha256(path) {
  const bytes = await readFile(path);
  return createHash('sha256').update(bytes).digest('hex');
}

async function sealPackage(packageDir) {
  const manifestPath = join(packageDir, MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    fail(`${manifestPath}: ${error.message}`);
  }
  if (manifest.schema !== 'nai.module.v1') {
    fail(`${manifestPath}: schema must be nai.module.v1`);
  }
  if (typeof manifest.id !== 'string' || !/^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9-]*)+$/.test(manifest.id)) {
    fail(`${manifestPath}: invalid module id`);
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    fail(`${manifestPath}: invalid semver version`);
  }
  if (typeof manifest.entry !== 'string' || !manifest.entry.endsWith('.html')) {
    fail(`${manifestPath}: entry must be a package-relative .html file`);
  }

  const files = await walk(packageDir);
  if (files.length === 0) fail(`${packageDir}: package has no files`);
  if (files.length > MAX_FILES) fail(`${packageDir}: more than ${MAX_FILES} files`);

  const integrity = {};
  for (const file of files.sort()) {
    const rel = relative(packageDir, file).split(sep).join('/');
    if (rel.startsWith('../') || rel.includes('..')) fail(`${packageDir}: unsafe path ${rel}`);
    const info = await stat(file);
    if (info.size > MAX_FILE_BYTES) fail(`${packageDir}: ${rel} exceeds ${MAX_FILE_BYTES} bytes`);
    integrity[rel] = await sha256(file);
  }
  if (!(manifest.entry in integrity)) {
    fail(`${packageDir}: entry ${manifest.entry} is not a file`);
  }

  manifest.integrity = { algorithm: 'sha256', files: integrity };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return {
    packageDir,
    id: manifest.id,
    version: manifest.version,
    entry: manifest.entry,
    files: Object.keys(integrity).length,
    status: 'sealed',
  };
}

async function discover() {
  const packages = [];
  const ids = await readdir(EXTENSIONS_ROOT, { withFileTypes: true });
  for (const idEntry of ids) {
    if (!idEntry.isDirectory()) continue;
    const idDir = join(EXTENSIONS_ROOT, idEntry.name);
    const versions = await readdir(idDir, { withFileTypes: true });
    for (const versionEntry of versions) {
      if (!versionEntry.isDirectory()) continue;
      const packageDir = join(idDir, versionEntry.name);
      try {
        const info = await stat(join(packageDir, MANIFEST));
        if (info.isFile()) packages.push(packageDir);
      } catch {
        // Not a package; skip.
      }
    }
  }
  return packages;
}

const args = process.argv.slice(2);
let packages = [];
if (args.includes('--all') || args.length === 0) {
  packages = await discover();
} else {
  const index = args.indexOf('--package');
  if (index < 0 || args[index + 1] === undefined) {
    fail('usage: seal-extension.mjs --package <dir> | --all');
  }
  packages = [resolve(args[index + 1])];
}
if (packages.length === 0) fail('no packages found under extensions/<id>/<version>');

const sealed = [];
for (const packageDir of packages) {
  sealed.push(await sealPackage(packageDir));
}
console.log(JSON.stringify({ sealed }, null, 2));
