// Ensure a stable tag matches the version recorded in every application
// manifest before the release workflow builds. The build script also sets the
// version from the tag, but a mismatch here means the tagged source tree does
// not describe the release it claims to be.

import { readFile } from 'node:fs/promises';

import { readJson } from './version-lib.mjs';

const tag = process.argv[2];
const version = String(tag ?? '').replace(/^v/, '');
if (!version) {
  console.error('usage: node scripts/check-tag-version.mjs <vX.Y.Z>');
  process.exit(2);
}

const pkg = await readJson('package.json');
const tauri = await readJson('src-tauri/tauri.conf.json');
const cargo = await readFile('src-tauri/Cargo.toml', 'utf8');
const cargoVersion = cargo.match(/\[package\][\s\S]*?\nversion = "([^"]+)"/)?.[1];

const mismatches = [];
if (pkg.version !== version) {
  mismatches.push(`package.json is ${pkg.version}, tag is ${version}`);
}
if (tauri.version !== version) {
  mismatches.push(`src-tauri/tauri.conf.json is ${tauri.version}, tag is ${version}`);
}
if (cargoVersion !== version) {
  mismatches.push(`src-tauri/Cargo.toml is ${cargoVersion ?? '<missing>'}, tag is ${version}`);
}

if (mismatches.length > 0) {
  console.error('[release] tag and application versions do not match:');
  for (const mismatch of mismatches) console.error(`[release]   ${mismatch}`);
  console.error(
    '[release] run `node scripts/set-version.mjs <version>` on main before tagging',
  );
  process.exit(1);
}

console.log(`[release] tag ${tag} matches package.json, Cargo.toml and tauri.conf.json`);
