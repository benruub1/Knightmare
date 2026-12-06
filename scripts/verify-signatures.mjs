#!/usr/bin/env node
// Verify Tauri updater (minisign) signatures for a generated release manifest.
//
// This is deliberately independent of the Tauri CLI so CI can run it after the
// manifest is generated and before anything is published. It verifies that:
//
//   - every manifest platform entry points at the channel's own installer;
//   - each installer signature matches the channel's embedded public key;
//   - the other channel's public key rejects the signature;
//   - a tampered copy of the installer is rejected;
//   - the release directory contains only the expected release assets, so a
//     private key or stray file can never be uploaded by accident.
//
// Tauri updater signatures are minisign signatures. They are unrelated to
// Windows Authenticode signatures.

import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import {
  expectedKeyIds,
  formatKeyId,
  parsePublicKey,
} from './signing-identities.mjs';

const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const channel = option('--channel');
const releaseDir = option('--release-dir') ?? 'release';
const expectedVersion = option('--version');

if (channel !== 'dev' && channel !== 'prod') {
  console.error(
    'usage: node scripts/verify-signatures.mjs --channel <dev|prod> [--version <version>] [--release-dir release]',
  );
  process.exit(2);
}

const DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const TRUSTED_COMMENT_PREFIX = 'trusted comment: ';

const publicKeyObject = raw =>
  createPublicKey({
    key: Buffer.concat([DER_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });

const parseSignature = value => {
  const trimmed = value.trim();
  const text = trimmed.startsWith('untrusted comment:')
    ? trimmed
    : Buffer.from(trimmed, 'base64').toString('utf8');
  const lines = text.trim().split(/\r?\n/);
  if (lines.length !== 4) {
    throw new Error(`invalid minisign signature: expected 4 lines, got ${lines.length}`);
  }
  if (!lines[2].startsWith(TRUSTED_COMMENT_PREFIX)) {
    throw new Error('invalid minisign signature: missing trusted comment');
  }
  const bin = Buffer.from(lines[1], 'base64');
  if (bin.length !== 74) {
    throw new Error(`invalid minisign signature length: ${bin.length}`);
  }
  const alg = bin.subarray(0, 2).toString();
  if (alg !== 'Ed' && alg !== 'ED') {
    throw new Error(`unsupported signature algorithm: ${alg}`);
  }
  const global = Buffer.from(lines[3], 'base64');
  if (global.length !== 64) {
    throw new Error(`invalid minisign global signature length: ${global.length}`);
  }
  return {
    prehashed: alg === 'ED',
    keyId: bin.subarray(2, 10),
    signature: bin.subarray(10, 74),
    trustedComment: lines[2].slice(TRUSTED_COMMENT_PREFIX.length),
    globalSignature: global,
  };
};

const verifySignature = (data, signature, publicKey) => {
  if (!signature.keyId.equals(publicKey.keyId)) {
    throw new Error(
      `signature key ID ${formatKeyId(signature.keyId)} does not match public key ${formatKeyId(publicKey.keyId)}`,
    );
  }
  const payload = signature.prehashed
    ? createHash('blake2b512').update(data).digest()
    : data;
  if (!verify(null, payload, publicKeyObject(publicKey.key), signature.signature)) {
    throw new Error('installer signature is invalid');
  }
  const globalPayload = Buffer.concat([
    signature.signature,
    Buffer.from(signature.trustedComment),
  ]);
  if (
    !verify(
      null,
      globalPayload,
      publicKeyObject(publicKey.key),
      signature.globalSignature,
    )
  ) {
    throw new Error('trusted-comment signature is invalid');
  }
};

const expectRejection = (label, action) => {
  try {
    action();
  } catch {
    return;
  }
  throw new Error(`${label} unexpectedly verified`);
};

const main = async () => {
  const configPath =
    channel === 'dev'
      ? 'src-tauri/tauri.dev.conf.json'
      : 'src-tauri/tauri.conf.json';
  const otherConfigPath =
    channel === 'dev'
      ? 'src-tauri/tauri.conf.json'
      : 'src-tauri/tauri.dev.conf.json';

  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const otherConfig = JSON.parse(await readFile(otherConfigPath, 'utf8'));
  const publicKeyValue = config?.plugins?.updater?.pubkey;
  const otherPublicKeyValue = otherConfig?.plugins?.updater?.pubkey;
  if (!publicKeyValue || !otherPublicKeyValue) {
    throw new Error('both channel updater public keys must be configured');
  }
  const publicKey = parsePublicKey(publicKeyValue);
  const otherPublicKey = parsePublicKey(otherPublicKeyValue);
  if (publicKey.keyId.equals(otherPublicKey.keyId)) {
    throw new Error('channel public keys are not distinct');
  }

  const otherChannel = channel === 'dev' ? 'prod' : 'dev';
  const actualKeyId = formatKeyId(publicKey.keyId);
  if (actualKeyId !== expectedKeyIds[channel]) {
    throw new Error(
      `embedded ${channel} public key is ${actualKeyId}, expected ${expectedKeyIds[channel]}`,
    );
  }
  const actualOtherKeyId = formatKeyId(otherPublicKey.keyId);
  if (actualOtherKeyId !== expectedKeyIds[otherChannel]) {
    throw new Error(
      `embedded ${otherChannel} public key is ${actualOtherKeyId}, expected ${expectedKeyIds[otherChannel]}`,
    );
  }

  const manifestPath = join(releaseDir, 'latest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(
      `manifest version ${manifest.version} does not match expected ${expectedVersion}`,
    );
  }

  const prefix = channel === 'dev' ? 'knightmare-dev' : 'knightmare';
  const expectedPlatforms = {
    'windows-x86_64-nsis': `${prefix}-setup.exe`,
    'windows-x86_64-msi': `${prefix}.msi`,
    'windows-x86_64': `${prefix}-setup.exe`,
  };

  for (const [platform, asset] of Object.entries(expectedPlatforms)) {
    const entry = manifest?.platforms?.[platform];
    if (!entry) {
      throw new Error(`manifest is missing platform ${platform}`);
    }
    if (typeof entry.signature !== 'string' || !entry.signature.trim()) {
      throw new Error(`manifest platform ${platform} has no signature`);
    }
    let assetName;
    try {
      assetName = decodeURIComponent(new URL(entry.url).pathname.split('/').pop());
    } catch {
      throw new Error(`manifest platform ${platform} has an invalid URL`);
    }
    if (assetName !== asset) {
      throw new Error(
        `manifest platform ${platform} points at ${assetName}, expected ${asset}`,
      );
    }
  }

  const nsisSignature = manifest.platforms['windows-x86_64-nsis'].signature.trim();
  const fallbackSignature = manifest.platforms['windows-x86_64'].signature.trim();
  if (nsisSignature !== fallbackSignature) {
    throw new Error('windows-x86_64 must use the NSIS signature');
  }

  const assets = new Map([
    [expectedPlatforms['windows-x86_64-nsis'], nsisSignature],
    [expectedPlatforms['windows-x86_64-msi'], manifest.platforms['windows-x86_64-msi'].signature.trim()],
  ]);

  const releaseRoot = resolve(releaseDir);
  const allowed = new Set(['latest.json']);
  for (const [asset, signature] of assets) {
    allowed.add(asset);
    allowed.add(`${asset}.sig`);

    const assetPath = resolve(releaseRoot, basename(asset));
    if (!assetPath.startsWith(`${releaseRoot}${sep}`)) {
      throw new Error(`asset path escapes the release directory: ${asset}`);
    }
    const data = await readFile(assetPath);
    const parsed = parseSignature(signature);
    verifySignature(data, parsed, publicKey);

    const signatureFile = (await readFile(`${assetPath}.sig`, 'utf8')).trim();
    if (signatureFile !== signature) {
      throw new Error(`${asset}.sig does not match latest.json`);
    }

    expectRejection(`${asset} with the other channel key`, () =>
      verifySignature(data, parsed, otherPublicKey),
    );

    const tampered = Buffer.from(data);
    tampered[0] ^= 0xff;
    expectRejection(`tampered ${asset}`, () =>
      verifySignature(tampered, parsed, publicKey),
    );

    console.log(
      `[verify] ${channel} ${asset}: signature valid, cross-channel rejected, tamper rejected`,
    );
  }

  const entries = await readdir(releaseRoot);
  for (const name of entries) {
    if (!allowed.has(name)) {
      throw new Error(`unexpected file in ${releaseDir}: ${name}`);
    }
  }

  console.log(
    `[verify] OK: ${channel} ${manifest.version} (${assets.size} signed assets verified)`,
  );
};

main().catch(error => {
  console.error(
    `[verify] FAIL: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
