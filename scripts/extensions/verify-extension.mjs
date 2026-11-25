#!/usr/bin/env node
/**
 * Verify an extension publisher signature and file-integrity map offline.
 *
 * Usage:
 *   node scripts/extensions/verify-extension.mjs \
 *     --package extensions/nai.lusi.engine/1.0.0 \
 *     --public-key-hex <64 hex chars>
 */

import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : null;
}

function fail(message) {
  console.error(`verify-extension: ${message}`);
  process.exit(1);
}

const packageDir = arg('package');
const publicKeyHex = arg('public-key-hex');
if (!packageDir) fail('--package is required');
if (publicKeyHex === null || !/^[a-f0-9]{64}$/.test(publicKeyHex)) {
  fail('--public-key-hex must be 64 lowercase hex characters');
}

const manifestBytes = await readFile(join(packageDir, 'module.json'));
const manifest = JSON.parse(manifestBytes.toString('utf8'));
const envelope = JSON.parse(await readFile(join(packageDir, 'module.sig'), 'utf8'));
if (envelope.schema !== 'nai.module.signature.v1') fail('unsupported signature schema');
if (envelope.algorithm !== 'ed25519') fail('signature algorithm must be ed25519');
if (envelope.keyId !== manifest.publisher?.keyId) fail('signature keyId does not match manifest');
if (envelope.vendorId !== manifest.publisher?.vendorId) fail('signature vendorId does not match manifest');

const publicKey = createPublicKey({
  key: {
    kty: 'OKP',
    crv: 'Ed25519',
    x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
  },
  format: 'jwk',
});
const signatureOk = verify(null, manifestBytes, publicKey, Buffer.from(envelope.signatureHex, 'hex'));

const integrityFailures = [];
for (const [relative, expected] of Object.entries(manifest.integrity?.files ?? {})) {
  try {
    const bytes = await readFile(join(packageDir, relative));
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected) integrityFailures.push(relative);
  } catch {
    integrityFailures.push(relative);
  }
}

// The manifest and signature must be regular files, and the signature is not
// part of the served allowlist.
for (const file of [join(packageDir, 'module.json'), join(packageDir, 'module.sig')]) {
  if (!(await stat(file)).isFile()) fail(`${file} is not a file`);
}

console.log(
  JSON.stringify(
    {
      package: packageDir,
      id: manifest.id,
      version: manifest.version,
      signatureVerified: signatureOk,
      integrityVerified: integrityFailures.length === 0,
      integrityFailures,
      keyId: envelope.keyId,
      fingerprintSha256: createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex'),
    },
    null,
    2,
  ),
);
if (!signatureOk || integrityFailures.length > 0) process.exit(1);
