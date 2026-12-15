import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';

import {
  baseVersion,
  devMsiVersion,
  devVersion,
  isPrerelease,
  isStable,
  localDevAttempt,
  mainMsiVersion,
  mainVersion,
  stableBase,
} from './version-lib.mjs';

const args = process.argv.slice(2);
const requestedChannel = args[0];
const channel = requestedChannel === 'stable' ? 'prod' : requestedChannel;
if (channel !== 'dev' && channel !== 'main' && channel !== 'prod') {
  console.error(
    'usage: node scripts/build-channel.mjs <dev|main|stable|prod> [--version <version>] [--sign] [--no-restore] [--update-repo <owner/repo>] [--bundles <list>]',
  );
  process.exit(2);
}

const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const flag = name => args.includes(name);

const explicitVersion = option('--version');
const restore = !flag('--no-restore');
const updateRepo = option('--update-repo') ?? process.env.KNIGHTMARE_UPDATE_REPO;
// Optional bundle override for platform CI jobs, e.g. `--bundles deb` on
// Linux so the job builds only the requested installer format.
const bundles = option('--bundles');

// Tauri's updater CLI only reads the standard signing variables. Map the
// channel-specific names used by CI onto them, without ever printing the key
// or password.
const env = { ...process.env };
const suffix = channel === 'dev' ? '_DEV' : '_PROD';
const channelKey = env[`TAURI_SIGNING_PRIVATE_KEY${suffix}`];
if (
  channelKey &&
  !env.TAURI_SIGNING_PRIVATE_KEY &&
  !env.TAURI_SIGNING_PRIVATE_KEY_PATH
) {
  // CI stores the key content in the secret; local developers usually point
  // at a file. Read a path and pass its content, matching the CI path exactly.
  // The key is only ever held in the child process environment, never printed.
  env.TAURI_SIGNING_PRIVATE_KEY = existsSync(channelKey)
    ? readFileSync(channelKey, 'utf8').trim()
    : channelKey;
}
if (
  !env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD &&
  env[`TAURI_SIGNING_PRIVATE_KEY_PASSWORD${suffix}`]
) {
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD =
    env[`TAURI_SIGNING_PRIVATE_KEY_PASSWORD${suffix}`];
}

// Release signing is explicit and reserved for the GitHub Actions workflows.
// Local builds are unsigned even if a key happens to be present in the
// environment; pass --sign to opt in.
const sign = flag('--sign');
if (
  sign &&
  !env.TAURI_SIGNING_PRIVATE_KEY &&
  !env.TAURI_SIGNING_PRIVATE_KEY_PATH
) {
  console.error(
    `[build] --sign requires TAURI_SIGNING_PRIVATE_KEY, TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY${suffix}`,
  );
  process.exit(2);
}

if (updateRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(updateRepo)) {
  console.error(`[build] invalid update repository: ${updateRepo}`);
  process.exit(2);
}

const base = stableBase(await baseVersion());
const mainRun = process.env.GITHUB_RUN_NUMBER;
const mainAttempt = mainRun
  ? (process.env.GITHUB_RUN_ATTEMPT ?? '1')
  : String(localDevAttempt());
const version =
  explicitVersion ??
  (channel === 'dev'
    ? devVersion(base, 0, localDevAttempt())
    : channel === 'main'
      ? mainVersion(base, mainRun ?? 0, mainAttempt)
      : base);

if (channel === 'dev' && !isPrerelease(version)) {
  console.error(`[build] dev version must be a SemVer prerelease: ${version}`);
  process.exit(2);
}
if (channel === 'main' && !isPrerelease(version)) {
  console.error(`[build] main version must be a SemVer prerelease: ${version}`);
  process.exit(2);
}
if (channel === 'prod' && !isStable(version)) {
  console.error(`[build] production version must be a stable SemVer: ${version}`);
  process.exit(2);
}

let msiVersion;
if (channel === 'dev') {
  msiVersion = devMsiVersion(version);
  if (!msiVersion) {
    console.error(
      `[build] dev version ${version} cannot be converted to an MSI version; use <major>.<minor>.<patch>-dev.<run>.<attempt>`,
    );
    process.exit(2);
  }
}
if (channel === 'main') {
  msiVersion = mainMsiVersion(version);
  if (!msiVersion) {
    console.error(
      `[build] main version ${version} cannot be converted to an MSI version; use <major>.<minor>.<patch>-main.<run>.<attempt>`,
    );
    process.exit(2);
  }
}

const buildConfigFile = '.tauri-build.conf.json';
const trackedFiles = [
  'package.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/tauri.conf.json',
  'src-tauri/tauri.dev.conf.json',
];

const originals = new Map();
if (restore) {
  for (const file of trackedFiles) {
    try {
      originals.set(file, await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

let exitCode = 0;
try {
  const versionResult = spawnSync(
    process.execPath,
    ['scripts/set-version.mjs', version],
    { stdio: 'inherit', env },
  );
  if (versionResult.status !== 0) {
    throw new Error(`set-version exited with ${versionResult.status}`);
  }

  const overlay = {
    version,
    bundle: {
      createUpdaterArtifacts: sign,
    },
  };
  if (channel === 'dev' || channel === 'main') {
    // Keep the NSIS/MSI targets inherited from tauri.windows.conf.json and
    // give WiX the numeric version it requires.
    overlay.bundle.windows = { wix: { version: msiVersion } };
  }
  if (updateRepo) {
    const channelConfig = JSON.parse(
      await readFile(
        channel === 'dev'
          ? 'src-tauri/tauri.dev.conf.json'
          : 'src-tauri/tauri.conf.json',
        'utf8',
      ),
    );
    const baseUrl = `https://github.com/${updateRepo}`;
    overlay.plugins = {
      updater: {
        ...channelConfig.plugins?.updater,
        endpoints: [
          channel === 'dev'
            ? `${baseUrl}/releases/download/dev/latest.json`
            : `${baseUrl}/releases/latest/download/latest.json`,
        ],
      },
    };
  }
  await writeFile(buildConfigFile, `${JSON.stringify(overlay, null, 2)}\n`);

  const tauriArgs = ['tauri', 'build'];
  if (channel === 'dev') {
    tauriArgs.push('-c', 'src-tauri/tauri.dev.conf.json');
  }
  tauriArgs.push('-c', buildConfigFile);
  if (bundles) tauriArgs.push('--bundles', bundles);

  const result = spawnSync('pnpm', tauriArgs, {
    stdio: 'inherit',
    // Main test builds use the stable application identity and updater key,
    // so the frontend bundle gets the production channel constant.
    env: { ...env, KNIGHTMARE_CHANNEL: channel === 'dev' ? 'dev' : 'prod' },
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    exitCode = result.status ?? 1;
  }
} finally {
  await rm(buildConfigFile, { force: true });
  if (restore) {
    for (const [file, content] of originals) {
      await writeFile(file, content);
    }
  }
}

if (exitCode === 0) {
  console.log(
    `[build] ${channel} ${version} complete${sign ? ' (signed updater artifacts)' : ''}`,
  );
}
process.exitCode = exitCode;
