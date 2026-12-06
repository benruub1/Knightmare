import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';

import {
  baseVersion,
  devMsiVersion,
  devVersion,
  isPrerelease,
  isStable,
  localDevRun,
  stableBase,
} from './version-lib.mjs';

const args = process.argv.slice(2);
const requestedChannel = args[0];
const channel = requestedChannel === 'stable' ? 'prod' : requestedChannel;
if (channel !== 'dev' && channel !== 'prod') {
  console.error(
    'usage: node scripts/build-channel.mjs <dev|stable|prod> [--version <version>] [--sign] [--no-restore] [--update-repo <owner/repo>]',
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

// Tauri's updater CLI only reads the standard signing variables. Map the
// channel-specific names used by CI and local builds onto them, without ever
// printing the key or password.
const env = { ...process.env };
const suffix = channel === 'dev' ? '_DEV' : '_PROD';
if (!env.TAURI_SIGNING_PRIVATE_KEY && env[`TAURI_SIGNING_PRIVATE_KEY${suffix}`]) {
  env.TAURI_SIGNING_PRIVATE_KEY = env[`TAURI_SIGNING_PRIVATE_KEY${suffix}`];
}
if (
  !env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD &&
  env[`TAURI_SIGNING_PRIVATE_KEY_PASSWORD${suffix}`]
) {
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD =
    env[`TAURI_SIGNING_PRIVATE_KEY_PASSWORD${suffix}`];
}

// Sign automatically when a key is available; --sign forces it (and fails
// clearly if the key is missing).
const sign = flag('--sign') || Boolean(env.TAURI_SIGNING_PRIVATE_KEY);

if (updateRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(updateRepo)) {
  console.error(`[build] invalid update repository: ${updateRepo}`);
  process.exit(2);
}

const base = stableBase(await baseVersion());
const version =
  explicitVersion ??
  (channel === 'dev' ? devVersion(base, localDevRun(), 1) : base);

if (channel === 'dev' && !isPrerelease(version)) {
  console.error(`[build] dev version must be a SemVer prerelease: ${version}`);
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
  if (channel === 'dev') {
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

  const result = spawnSync('pnpm', tauriArgs, {
    stdio: 'inherit',
    env: { ...env, KNIGHTMARE_CHANNEL: channel },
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
