/**
 * Release-key provenance check.
 *
 * Read-only. Compares the host trust store's publisher key identity with the
 * canonical release-note fingerprint and each package's declared publisher.
 * Signature verification remains scripts/extensions/verify-extension.mjs.
 *
 * Usage:
 *   node scripts/qa/verify-release-key.mjs
 *   node scripts/qa/verify-release-key.mjs --package <dir> [--package <dir>]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', '..');
const args = process.argv.slice(2);
const packageArgs = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--package' && args[index + 1] !== undefined) {
    packageArgs.push(resolve(args[index + 1]));
    index += 1;
  }
}

function readHostTrustKey() {
  const source = readFileSync(join(root, 'apps/nai-fabric-host/src/lattice_extensions.rs'), 'utf8');
  const keyId = source.match(/key_id:\s*"([^"]+)"/)?.[1];
  const vendorId = source.match(/vendor_id:\s*"([^"]+)"/)?.[1];
  const publicKeyHex = source.match(/public_key_hex:\s*"([0-9a-fA-F]+)"/)?.[1];
  if (!keyId || !vendorId || !publicKeyHex) {
    throw new Error('could not read the host trusted publisher key');
  }
  return { keyId, vendorId, publicKeyHex };
}

function readReleaseFingerprint() {
  const dist = join(root, 'dist');
  if (!existsSync(dist)) return null;
  const candidates = readdirSync(dist)
    .map((name) => join(dist, name, 'RELEASE-NOTES.md'))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const path of candidates) {
    const text = readFileSync(path, 'utf8');
    const match = text.match(/public-key\s+fingerprint\s+`([0-9a-f]{8})\.\.\.([0-9a-f]{5})`/i);
    if (match) return { path, prefix: match[1].toLowerCase(), suffix: match[2].toLowerCase() };
  }
  return null;
}

function defaultPackages() {
  const local = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'), 'NAI/Lattice/extensions');
  const packages = [
    join(local, 'nai.lusi.engine/1.1.2'),
    join(local, 'nai.beehive.runtime/1.0.2'),
    join(local, 'nai.sample.runtime-pulse/1.0.0'),
    join(root, 'extensions/nai.sample.runtime-pulse/1.0.1'),
  ].filter((path) => existsSync(path));
  return packages;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function inspectPackage(packageDir, key) {
  const manifestPath = join(packageDir, 'module.json');
  const signaturePath = join(packageDir, 'module.sig');
  const result = {
    package: packageDir,
    ok: true,
    id: null,
    version: null,
    keyId: null,
    vendorId: null,
    problems: [],
  };
  if (!existsSync(manifestPath) || !existsSync(signaturePath)) {
    result.ok = false;
    result.problems.push('module.json or module.sig is missing');
    return result;
  }
  const manifest = readJson(manifestPath);
  const signature = readJson(signaturePath);
  result.id = manifest.id ?? null;
  result.version = manifest.version ?? null;
  result.keyId = signature.keyId ?? null;
  result.vendorId = signature.vendorId ?? null;
  if (signature.schema !== 'nai.module.signature.v1') result.problems.push('unexpected signature schema');
  if (signature.algorithm !== 'ed25519') result.problems.push('unexpected signature algorithm');
  if (signature.keyId !== key.keyId) result.problems.push('signature keyId does not match the host trust store');
  if (signature.vendorId !== key.vendorId) result.problems.push('signature vendorId does not match the host trust store');
  if (manifest.publisher?.keyId !== key.keyId) result.problems.push('manifest publisher keyId does not match');
  if (manifest.publisher?.vendorId !== key.vendorId) result.problems.push('manifest publisher vendorId does not match');
  if (manifest.vendor?.id !== key.vendorId) result.problems.push('manifest vendor does not match');
  result.ok = result.problems.length === 0;
  return result;
}

try {
  const key = readHostTrustKey();
  const fingerprint = createHash('sha256')
    .update(Buffer.from(key.publicKeyHex, 'hex'))
    .digest('hex');
  const release = readReleaseFingerprint();
  const fingerprintOk =
    release !== null &&
    fingerprint.startsWith(release.prefix) &&
    fingerprint.endsWith(release.suffix);
  const packages = (packageArgs.length > 0 ? packageArgs : defaultPackages()).map((path) =>
    inspectPackage(path, key),
  );
  const output = {
    ok: fingerprintOk && packages.every((entry) => entry.ok),
    trustStore: {
      keyId: key.keyId,
      vendorId: key.vendorId,
      publicKeySha256: fingerprint,
    },
    canonicalProvenance: release
      ? {
          path: release.path,
          fingerprint: `${release.prefix}...${release.suffix}`,
          matches: fingerprintOk,
        }
      : { path: null, fingerprint: null, matches: false },
    packages,
  };
  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error) }, null, 2));
  process.exitCode = 1;
}
