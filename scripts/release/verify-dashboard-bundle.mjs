#!/usr/bin/env node
/**
 * Verify a dashboard dist directory against its own bundle-manifest.json.
 * Usage: node scripts/release/verify-dashboard-bundle.mjs <dist-dir>
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { blake3 } from 'hash-wasm';

const dir = resolve(process.argv[2] ?? '');
if (!process.argv[2]) {
  console.error('usage: verify-dashboard-bundle.mjs <dist-dir>');
  process.exit(2);
}
const manifestPath = join(dir, 'bundle-manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (manifest.schema !== 1) throw new Error(`unsupported schema ${String(manifest.schema)}`);
if (manifest.entry !== 'index.html') throw new Error('entry must be index.html');
if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
  throw new Error('files[] is empty');
}
const paths = manifest.files.map((file) => file.path);
const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
if (JSON.stringify(paths) !== JSON.stringify(sorted)) throw new Error('files[] not sorted');
if (!paths.includes('index.html')) throw new Error('index.html missing from manifest');

const onDisk = [];
async function walk(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) await walk(absolute, path);
    else if (entry.isFile() && path !== 'bundle-manifest.json') onDisk.push(path);
  }
}
await walk(dir);
onDisk.sort();
if (JSON.stringify(onDisk) !== JSON.stringify(paths)) {
  throw new Error(`manifest files differ from disk: manifest=${paths.join(',')} disk=${onDisk.join(',')}`);
}

for (const file of manifest.files) {
  const bytes = await readFile(join(dir, file.path));
  const digest = await blake3(bytes);
  if (digest !== file.blake3) {
    throw new Error(`blake3 mismatch for ${file.path}: ${digest} != ${file.blake3}`);
  }
  const size = (await stat(join(dir, file.path))).size;
  if (size !== file.bytes) throw new Error(`size mismatch for ${file.path}`);
}
const entry = manifest.files.find((file) => file.path === 'index.html');
console.log(JSON.stringify({ ok: true, dir, files: manifest.files.length, entryBlake3: entry.blake3 }));
