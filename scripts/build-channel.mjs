import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';

import {
  baseVersion,
  devVersion,
  isPrerelease,
  isStable,
  stableBase,
} from './version-lib.mjs';

const args = process.argv.slice(2);
const channel = args[0];
if (channel !== 'dev' && channel !== 'prod') {
  console.error(
    'usage: node scripts/build-channel.mjs <dev|prod> [--version <version>] [--sign] [--no-restore] [--update-repo <owner/repo>]',
  );
  process.exit(2);
}

const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const flag = name => args.includes(name);

const explicitVersion = option('--version');
const sign = flag('--sign');
const restore = !flag('--no-restore');
const updateRepo = option('--update-repo') ?? process.env.KNIGHTMARE_UPDATE_REPO;

if (updateRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(updateRepo)) {
  console.error(`[build] invalid update repository: ${updateRepo}`);
  process.exit(2);
}

const base = stableBase(await baseVersion());
const version =
  explicitVersion ??
  (channel === 'dev' ? devVersion(base, Date.now(), 1) : base);

if (channel === 'dev' && !isPrerelease(version)) {
  console.error(`[build] dev version must be a SemVer prerelease: ${version}`);
  process.exit(2);
}
if (channel === 'prod' && !isStable(version)) {
  console.error(`[build] production version must be a stable SemVer: ${version}`);
  process.exit(2);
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
    { stdio: 'inherit', env: process.env },
  );
  if (versionResult.status !== 0) {
    throw new Error(`set-version exited with ${versionResult.status}`);
  }

  const overlay = {
    version,
    bundle: {
      createUpdaterArtifacts: sign,
      // WiX (MSI) rejects non-numeric prerelease identifiers, so the dev
      // channel ships the NSIS installer only. Stable builds keep NSIS + MSI.
      ...(channel === 'dev' && process.platform === 'win32'
        ? { targets: ['nsis'] }
        : {}),
    },
  };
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
    env: { ...process.env, KNIGHTMARE_CHANNEL: channel },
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
