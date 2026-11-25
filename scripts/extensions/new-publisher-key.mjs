#!/usr/bin/env node
/**
 * Generate an Ed25519 extension-publisher key pair.
 *
 * The private key is written to `.cert/extensions/<key-id>.pem` (gitignored).
 * Only the raw public key hex and its SHA-256 fingerprint are printed; the
 * private key is never printed and never enters the repository.
 *
 * Usage:
 *   node scripts/extensions/new-publisher-key.mjs --key-id nai-lattice-release-2026-11
 */

import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : null;
}

const keyId = arg('key-id');
if (keyId === null || !/^[a-z0-9][a-z0-9.-]{2,80}$/.test(keyId)) {
  console.error('usage: new-publisher-key.mjs --key-id <lowercase-key-id>');
  process.exit(2);
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const jwk = publicKey.export({ format: 'jwk' });
const publicKeyHex = Buffer.from(jwk.x, 'base64url').toString('hex');
const fingerprint = createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex');
const keyDir = join(ROOT, '.cert', 'extensions');
const keyPath = join(keyDir, `${keyId}.pem`);
await mkdir(keyDir, { recursive: true });
await writeFile(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });

console.log(
  JSON.stringify(
    {
      keyId,
      algorithm: 'ed25519',
      publicKeyHex,
      fingerprintSha256: fingerprint,
      privateKeyPath: keyPath,
    },
    null,
    2,
  ),
);
