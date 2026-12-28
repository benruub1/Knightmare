import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  expectedKeyIds,
  formatKeyId,
  parsePublicKey,
} from './signing-identities.mjs';
import { devMsiVersion, isPrerelease, mainMsiVersion, readJson } from './version-lib.mjs';

const prod = await readJson('src-tauri/tauri.conf.json');
const dev = await readJson('src-tauri/tauri.dev.conf.json');
const windows = await readJson('src-tauri/tauri.windows.conf.json');
const linux = await readJson('src-tauri/tauri.linux.conf.json');
const pkg = await readJson('package.json');
const capabilities = await readJson('src-tauri/capabilities/default.json');
const cargo = await readFile('src-tauri/Cargo.toml', 'utf8');
const cargoVersion = cargo.match(/\[package\][\s\S]*?\nversion = "([^"]+)"/)?.[1];
const mainRs = await readFile('src-tauri/src/main.rs', 'utf8');
const dbRs = await readFile('src-tauri/src/db/mod.rs', 'utf8');

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

check(
  prod.productName === 'Knightmare',
  'production productName must remain "Knightmare"',
);
check(
  prod.identifier === 'com.github.benruub1.knightmare',
  'production identifier must remain "com.github.benruub1.knightmare"',
);
check(
  dev.productName === 'Knightmare Dev',
  'dev productName must be "Knightmare Dev"',
);
check(
  dev.identifier === `${prod.identifier}.dev`,
  'dev identifier must be the production identifier plus ".dev"',
);
check(
  prod.identifier !== dev.identifier,
  'production and dev identifiers must differ',
);
check(
  dev.mainBinaryName === 'knightmare-dev',
  'dev binary name must be "knightmare-dev"',
);
check(
  dev.mainBinaryName !== prod.mainBinaryName,
  'production and dev binary names must differ',
);
check(
  prod.app?.windows?.[0]?.title === 'Knightmare',
  'production window title must remain "Knightmare"',
);

// Tauri replaces WebView2's native drag-drop handler on Windows. The layout
// editor uses pointer/mouse gestures rather than HTML5 drag events, and the app
// does not consume Tauri DragDropEvents, so the handler stays off as a
// defensive setting.
for (const [channel, config] of [
  ['production', prod],
  ['dev', dev],
]) {
  check(
    config.app?.windows?.[0]?.dragDropEnabled === false,
    `${channel} window must set dragDropEnabled to false so pointer-driven layout dragging is not intercepted`,
  );
}

// `tauri dev` serves frontendDist directly. Without a beforeDevCommand it runs
// whatever stale dist/app.js happens to exist, which makes source fixes look
// broken during manual Windows verification.
check(
  typeof prod.build?.beforeDevCommand === 'string' &&
    prod.build.beforeDevCommand.includes('scripts/build.mjs'),
  'tauri dev must rebuild the frontend before launching',
);

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const prodUpgradeCode = prod.bundle?.windows?.wix?.upgradeCode;
const devUpgradeCode = dev.bundle?.windows?.wix?.upgradeCode;
check(
  uuidPattern.test(prodUpgradeCode ?? ''),
  'production WiX upgradeCode must be an explicit UUID',
);
check(
  uuidPattern.test(devUpgradeCode ?? ''),
  'dev WiX upgradeCode must be an explicit UUID',
);
check(
  prodUpgradeCode !== devUpgradeCode,
  'production and dev WiX upgrade codes must differ',
);
check(
  JSON.stringify(windows.bundle?.targets) === JSON.stringify(['nsis', 'msi']),
  'windows bundle targets must include both NSIS and MSI',
);
check(
  JSON.stringify(linux.bundle?.targets) === JSON.stringify(['deb', 'appimage']),
  'linux bundle targets must remain deb and appimage',
);
check(
  windows.bundle?.windows?.nsis?.installMode === 'currentUser',
  'NSIS must install for the current user without administrator rights',
);
const installerHooksPath = windows.bundle?.windows?.nsis?.installerHooks;
check(
  typeof installerHooksPath === 'string' &&
    installerHooksPath.endsWith('installer-hooks.nsh'),
  'NSIS must configure the installer hooks that preserve shortcuts during updates',
);
if (typeof installerHooksPath === 'string') {
  const hooks = await readFile(join('src-tauri', installerHooksPath), 'utf8');
  check(
    hooks.includes('NSIS_HOOK_PREINSTALL') &&
      hooks.includes('$UpdateMode = 1') &&
      hooks.includes('MainBinaryName'),
    'NSIS preinstall hook must skip shortcut migration on in-place updates',
  );
}
const wixTemplatePath = windows.bundle?.windows?.wix?.template;
check(
  typeof wixTemplatePath === 'string' && wixTemplatePath.endsWith('main.wxs'),
  'MSI must configure the WiX template that preserves shortcuts during upgrades',
);
if (typeof wixTemplatePath === 'string') {
  const template = await readFile(join('src-tauri', wixTemplatePath), 'utf8');
  check(
    (template.match(/<Condition>NOT WIX_UPGRADE_DETECTED<\/Condition>/g) ?? [])
      .length >= 2,
    'MSI must skip desktop and Start Menu shortcut creation during major upgrades',
  );
  check(
    template.includes('Id="RemoveDesktopShortcut"') &&
      template.includes('Id="RemoveStartMenuShortcut"') &&
      (template.match(/REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE/g) ?? [])
        .length >= 2,
    'MSI must remove shortcuts on real uninstall without removing them during upgrades',
  );
}
check(
  mainRs.includes('db::open_app_database'),
  'startup must open the database through db::open_app_database',
);
check(
  dbRs.includes('app_local_data_dir'),
  'persistent data must use Tauri\'s local app data directory',
);
check(
  dbRs.includes('migrate_legacy_database_from'),
  'legacy roaming databases must be imported safely',
);
check(
  dev.bundle?.targets === undefined,
  'dev config must inherit the platform bundle targets instead of overriding them',
);
const devWixVersion = dev.bundle?.windows?.wix?.version;
check(
  devWixVersion === undefined ||
    /^\d+\.\d+\.\d+(\.\d+)?$/.test(String(devWixVersion)),
  'dev WiX version override, when present, must be numeric',
);

const prodUpdater = prod.plugins?.updater;
const devUpdater = dev.plugins?.updater;
check(Boolean(prodUpdater?.pubkey), 'production updater public key is missing');
check(Boolean(devUpdater?.pubkey), 'dev updater public key is missing');
check(
  prodUpdater?.pubkey !== devUpdater?.pubkey,
  'production and dev updater public keys must differ',
);
for (const [channel, updater] of Object.entries({
  prod: prodUpdater,
  dev: devUpdater,
})) {
  check(
    Boolean(updater?.pubkey) &&
      formatKeyId(parsePublicKey(updater.pubkey).keyId) ===
        expectedKeyIds[channel],
    `${channel} updater public key must be ${expectedKeyIds[channel]}`,
  );
}

const prodEndpoint = prodUpdater?.endpoints?.[0];
const devEndpoint = devUpdater?.endpoints?.[0];
check(
  prodEndpoint ===
    'https://github.com/benruub1/Knightmare/releases/latest/download/latest.json',
  'production updater endpoint must use the stable GitHub release manifest',
);
check(
  devEndpoint ===
    'https://github.com/benruub1/Knightmare/releases/download/dev/latest.json',
  'dev updater endpoint must use the rolling dev release manifest',
);
check(
  prodEndpoint !== devEndpoint,
  'production and dev updater endpoints must differ',
);

check(
  prod.bundle?.createUpdaterArtifacts === true,
  'production updater artifacts must be enabled',
);
check(
  dev.bundle?.createUpdaterArtifacts === true,
  'dev updater artifacts must be enabled',
);
check(
  dev.bundle?.active === true,
  'dev bundle must remain active',
);

const buildScript = await readFile('scripts/build.mjs', 'utf8');
check(
  buildScript.includes('__KNIGHTMARE_LOCAL_DEV__') &&
    buildScript.includes('TAURI_ENV_DEBUG'),
  'the frontend build must mark tauri dev bundles so the updater can skip them',
);
check(
  buildScript.includes("cp('sound'") && buildScript.includes("dist/sound"),
  'the frontend build must copy the sound samples into dist',
);

// Release workflows must keep their signing credentials isolated and must
// verify the signed artifacts before publishing.
// Windows checkouts may convert the line endings to CRLF. Normalise before
// matching on multi-line YAML so the same checks pass on every runner.
const readWorkflow = async path =>
  (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
const devWorkflow = await readWorkflow('.github/workflows/dev-release.yml');
const prodWorkflow = await readWorkflow('.github/workflows/prod-release.yml');
const mainWorkflow = await readWorkflow('.github/workflows/main-build.yml');
const referencesSecret = (workflow, name) =>
  workflow.includes(`secrets.${name}`);
check(
  referencesSecret(devWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_DEV'),
  'dev workflow must use the dev signing key secret',
);
check(
  referencesSecret(devWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV'),
  'dev workflow must use the dev signing password secret',
);
check(
  !referencesSecret(devWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PROD') &&
    !referencesSecret(devWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD'),
  'dev workflow must not use production signing credentials',
);
check(
  referencesSecret(prodWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PROD'),
  'production workflow must use the production signing key secret',
);
check(
  referencesSecret(prodWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD'),
  'production workflow must use the production signing password secret',
);
check(
  !referencesSecret(prodWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_DEV') &&
    !referencesSecret(prodWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV'),
  'production workflow must not use dev signing credentials',
);
check(
  devWorkflow.includes('scripts/verify-signatures.mjs'),
  'the dev workflow must verify updater signatures before publishing',
);
check(
  prodWorkflow.includes('scripts/verify-signatures.mjs') &&
    prodWorkflow.includes('scripts/check-tag-version.mjs'),
  'the production workflow must verify tag/version consistency and updater signatures',
);
check(
  devWorkflow.includes('--sign') && prodWorkflow.includes('--sign'),
  'both release workflows must request a signed build',
);
check(
  mainWorkflow.includes('push:') &&
    /branches:\s*\n\s*-\s*main\b/.test(mainWorkflow),
  'the main build workflow must run on pushes to main',
);
check(
  !/\n\s*tags:/.test(mainWorkflow),
  'the main build workflow must not run for version tags',
);
check(
  mainWorkflow.includes('permissions:\n  contents: read'),
  'the main build workflow must be read-only; it must not publish releases',
);
check(
  !/\n\s*gh release\b/.test(mainWorkflow),
  'the main build workflow must never create or update a GitHub release',
);
check(
  referencesSecret(mainWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PROD') &&
    referencesSecret(
      mainWorkflow,
      'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD',
    ),
  'the main build workflow must sign with the production key secrets',
);
check(
  !referencesSecret(mainWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_DEV') &&
    !referencesSecret(mainWorkflow, 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV'),
  'the main build workflow must not use dev signing credentials',
);
check(
  mainWorkflow.includes('scripts/verify-signatures.mjs'),
  'the main build workflow must verify updater signatures',
);
check(
  mainWorkflow.includes('--sign'),
  'the main build workflow must request a signed build',
);
check(
  mainWorkflow.includes('actions/upload-artifact@v4') &&
    mainWorkflow.includes('retention-days: 30'),
  'the main build workflow must upload artifacts retained for 30 days',
);
check(
  mainWorkflow.includes('bundle/nsis') &&
    mainWorkflow.includes('bundle/msi') &&
    mainWorkflow.includes('release-main/latest.json'),
  'the main build workflow must upload NSIS, MSI and updater artifacts',
);
check(
  mainWorkflow.includes('scripts/main-version.mjs') &&
    mainWorkflow.includes('--version'),
  'the main build workflow must use a unique main version',
);
check(
  mainWorkflow.includes('linux-deb') &&
    mainWorkflow.includes('ubuntu-22.04') &&
    mainWorkflow.includes('--bundles deb') &&
    mainWorkflow.includes('bundle/deb'),
  'the main build workflow must build and upload a Linux .deb artifact',
);
check(
  devWorkflow.includes('workflow_dispatch:') &&
    !/\n\s*push:/.test(devWorkflow),
  'the dev workflow must only run manually (workflow_dispatch), not on pushes',
);
check(
  devWorkflow.includes('linux-deb') &&
    devWorkflow.includes('--bundles deb') &&
    devWorkflow.includes('bundle/deb'),
  'the dev workflow must build and attach a Linux .deb',
);
check(
  prodWorkflow.includes('linux-deb') &&
    prodWorkflow.includes('--bundles deb') &&
    prodWorkflow.includes('bundle/deb'),
  'the production workflow must build and attach a Linux .deb',
);

check(
  capabilities.permissions?.includes('updater:default'),
  'capabilities must include updater:default',
);
check(
  capabilities.permissions?.includes('process:allow-restart'),
  'capabilities must include process:allow-restart',
);

check(
  pkg.version === prod.version,
  `package.json version ${pkg.version} must match tauri.conf.json ${prod.version}`,
);
check(
  cargoVersion === prod.version,
  `Cargo.toml version ${cargoVersion} must match tauri.conf.json ${prod.version}`,
);
check(
  isPrerelease(dev.version),
  `dev version ${dev.version} must be a SemVer prerelease`,
);
check(
  Boolean(devMsiVersion(dev.version)),
  `dev version ${dev.version} must convert to a numeric MSI version`,
);
check(
  Boolean(mainMsiVersion(`${prod.version}-main.1.1`)),
  `main build version ${prod.version}-main.1.1 must convert to a numeric MSI version`,
);
check(
  dev.app?.windows?.[0]?.title === 'Knightmare Dev',
  'dev window title must identify the development channel',
);

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`[distribution] ${failure}`);
  }
  process.exit(1);
}

console.log('[distribution] configuration checks passed');
