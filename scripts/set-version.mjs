import { readFile, writeFile } from 'node:fs/promises';

import { CONFIG_FILES, isPrerelease } from './version-lib.mjs';

const version = process.argv[2];
if (!version) {
  console.error('usage: node scripts/set-version.mjs <version>');
  process.exit(2);
}

const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
packageJson.version = version;
await writeFile('package.json', `${JSON.stringify(packageJson, null, 2)}\n`);

const cargo = await readFile('src-tauri/Cargo.toml', 'utf8');
const cargoVersion = cargo.replace(
  /(\[package\][\s\S]*?\nversion = ")[^"]*(")/,
  `$1${version}$2`,
);
if (cargoVersion === cargo) {
  throw new Error('could not update the [package] version in src-tauri/Cargo.toml');
}
await writeFile('src-tauri/Cargo.toml', cargoVersion);

for (const file of CONFIG_FILES) {
  // The dev overlay only carries a development version. Production builds
  // leave it at its last prerelease value; the base config is authoritative.
  if (file.endsWith('tauri.dev.conf.json') && !isPrerelease(version)) continue;

  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') continue;
    throw error;
  }
  config.version = version;
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
}

console.log(`[version] set ${version}`);
