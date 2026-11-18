// Download the Stockfish binary for this (or another) platform.
//
// The engine is a ~100 MB artifact and is not committed: every checkout needs
// its own copy under `engine/stockfish/`. This script pulls the official
// release asset and drops the executable where the app expects it.
//
//   node scripts/fetch-stockfish.mjs                     # host platform
//   node scripts/fetch-stockfish.mjs --platform=windows  # cross-fetch
//   node scripts/fetch-stockfish.mjs --version=sf_19      # pin a release
//   node scripts/fetch-stockfish.mjs --force             # re-download
//
// The Windows binary is fetched from a Linux/macOS machine the same way —
// it is only used when building on Windows, so the download is optional
// elsewhere.

import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';

const REPO = 'https://github.com/official-stockfish/Stockfish/releases/download';
const DEFAULT_VERSION = 'sf_19';
const ENGINE_DIR = 'engine/stockfish';

/** Release asset + installed file name, per target platform. */
const TARGETS = {
  linux: {
    asset: 'stockfish-linux-x86-64-universal.tar.gz',
    binary: 'stockfish-linux-x86-64-universal',
  },
  windows: {
    asset: 'stockfish-windows-x86-64-universal.zip',
    binary: 'stockfish-windows-x86-64-universal.exe',
  },
  macos: {
    asset: 'stockfish-macos-universal.tar.gz',
    binary: 'stockfish-macos-universal',
  },
};

function parseArgs(argv) {
  const options = { platform: null, version: DEFAULT_VERSION, force: false };
  for (const arg of argv) {
    if (arg.startsWith('--platform=')) options.platform = arg.slice('--platform='.length);
    else if (arg.startsWith('--version=')) options.version = arg.slice('--version='.length);
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function detectPlatform() {
  switch (process.platform) {
    case 'win32':
      return 'windows';
    case 'darwin':
      return 'macos';
    default:
      return 'linux';
  }
}

const run = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', code =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with code ${code}: ${stderr.trim()}`)),
    );
  });

/**
 * Extract an archive. The Windows asset is a zip (`unzip` first, `tar` as a
 * fallback since bsdtar reads zips too), the others are gzip tarballs.
 */
async function extract(archive, targetDir) {
  const attempts = archive.endsWith('.zip')
    ? [
        ['unzip', ['-q', archive, '-d', targetDir]],
        ['tar', ['-xf', archive, '-C', targetDir]],
      ]
    : [['tar', ['-xf', archive, '-C', targetDir]]];
  let lastError;
  for (const [command, args] of attempts) {
    try {
      await run(command, args);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function download(url, destination) {
  const response = await fetch(url, { headers: { 'User-Agent': 'knightmare-fetch' } });
  if (!response.ok) {
    throw new Error(`download failed (${response.status} ${response.statusText}): ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

/** Find the extracted engine binary by name, wherever the archive put it. */
async function findBinary(root, binary) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = await findBinary(path, binary);
      if (found) return found;
    } else if (entry.name === binary) {
      return path;
    }
  }
  return null;
}

const options = parseArgs(process.argv.slice(2));

if (options.help) {
  console.log(
    [
      'Usage: node scripts/fetch-stockfish.mjs [options]',
      '',
      '  --platform=<linux|windows|macos>  platform to fetch (default: this machine)',
      `  --version=<tag>                    release tag (default: ${DEFAULT_VERSION})`,
      '  --force                            re-download even when the binary exists',
    ].join('\n'),
  );
  process.exit(0);
}

const platform = options.platform ?? detectPlatform();
const target = TARGETS[platform];
if (!target) {
  console.error(`unsupported platform: ${platform}`);
  console.error(`known platforms: ${Object.keys(TARGETS).join(', ')}`);
  process.exit(1);
}

const destination = join(ENGINE_DIR, target.binary);

if (!options.force) {
  try {
    const info = await stat(destination);
    console.log(`Stockfish already present: ${destination} (${(info.size / 1048576).toFixed(1)} MB)`);
    console.log('Use --force to download it again.');
    process.exit(0);
  } catch {
    // Not downloaded yet — fall through.
  }
}

await mkdir(ENGINE_DIR, { recursive: true });
const work = await mkdtemp(join(tmpdir(), 'knightmare-stockfish-'));
const archive = join(work, target.asset);
const url = `${REPO}/${options.version}/${target.asset}`;

try {
  console.log(`Downloading ${url}`);
  await download(url, archive);
  console.log('Extracting...');
  await extract(archive, work);
  const extracted = await findBinary(work, target.binary);
  if (!extracted) {
    throw new Error(`${target.binary} not found inside ${target.asset}`);
  }
  await copyFile(extracted, destination);
  if (platform !== 'windows') {
    await chmod(destination, 0o755);
  }
  const info = await stat(destination);
  console.log(`Installed ${destination} (${(info.size / 1048576).toFixed(1)} MB)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
