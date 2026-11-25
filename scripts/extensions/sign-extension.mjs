#!/usr/bin/env node
/**
 * Sign an extension manifest with a publisher Ed25519 key.
 *
 * `module.sig` is a detached signature over the exact bytes of `module.json`.
 * It is independent of the SHA-256 file-integrity map: file integrity proves
 * the package bytes are unchanged; this signature proves which publisher
 * asserted that manifest (id, version, file hashes, capabilities, FDC3 names).
 *
 * Workflow:
 *   1. author `module.json` including `publisher` {vendorId,keyId,algorithm}
 *   2. node scripts/extensions/seal-extension.mjs --package ...
 *   3. node scripts/extensions/sign-extension.mjs --package ... \
 *        --key .cert/extensions/<key-id>.pem --key-id <key-id>
 *
 * `module.sig` is not listed in integrity.files (it cannot sign itself), and
 * the host does not serve it as an asset.
 */

import { createPrivateKey, sign } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXTENSIONS_ROOT = join(ROOT, 'extensions');
const MANIFEST = 'module.json';
const SIGNATURE = 'module.sig';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

function fail(message) {
  console.error(`sign-extension: ${message}`);
  process.exit(1);
}

async function discoverPackages() {
  const out = [];
  for (const idEntry of await readdir(EXTENSIONS_ROOT, { withFileTypes: true })) {
    if (!idEntry.isDirectory()) continue;
    const idDir = join(EXTENSIONS_ROOT, idEntry.name);
    for (const versionEntry of await readdir(idDir, { withFileTypes: true })) {
      if (!versionEntry.isDirectory()) continue;
      const packageDir = join(idDir, versionEntry.name);
      try {
        if ((await stat(join(packageDir, MANIFEST))).isFile()) out.push(packageDir);
      } catch {
        // not a package
      }
    }
  }
  return out;
}

const keyPath = resolve(arg('key', join(ROOT, '.cert', 'extensions', 'nai-lattice-release-2026-11.pem')));
const keyId = arg('key-id');
const requestedPackage = arg('package');
if (!keyId) fail('--key-id is required');
if (!requestedPackage && !process.argv.includes('--all')) fail('use --package <dir> or --all');

const privateKey = createPrivateKey(await readFile(keyPath, 'utf8'));
const packages = requestedPackage ? [resolve(requestedPackage)] : await discoverPackages();
if (packages.length === 0) fail('no extension packages found');

const signed = [];
for (const packageDir of packages) {
  const manifestPath = join(packageDir, MANIFEST);
  let manifest;
  let manifestBytes;
  try {
    manifestBytes = await readFile(manifestPath);
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    fail(`${manifestPath}: ${error.message}`);
  }
  const publisher = manifest.publisher;
  if (publisher === null || typeof publisher !== 'object' || Array.isArray(publisher)) {
    fail(`${manifestPath}: publisher block is required before signing`);
  }
  if (publisher.algorithm !== 'ed25519') fail(`${manifestPath}: publisher.algorithm must be ed25519`);
  if (publisher.keyId !== keyId) {
    fail(`${manifestPath}: publisher.keyId ${publisher.keyId} does not match --key-id ${keyId}`);
  }
  if (publisher.vendorId !== manifest.vendor?.id) {
    fail(`${manifestPath}: publisher.vendorId must match vendor.id`);
  }

  const signature = sign(null, manifestBytes, privateKey).toString('hex');
  const envelope = {
    schema: 'nai.module.signature.v1',
    algorithm: 'ed25519',
    keyId,
    vendorId: publisher.vendorId,
    signatureHex: signature,
  };
  await writeFile(join(packageDir, SIGNATURE), `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
  signed.push({
    id: manifest.id,
    version: manifest.version,
    keyId,
    signatureHex: `${signature.slice(0, 16)}…`,
  });
}

console.log(JSON.stringify({ signed }, null, 2));
