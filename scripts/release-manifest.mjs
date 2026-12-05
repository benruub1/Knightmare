import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const channel = option('--channel');
const version = option('--version');
const tag = option('--tag');
const repo = option('--repo');
const outDir = option('--out') ?? 'release';
const notes =
  option('--notes') ??
  (channel === 'dev'
    ? 'Automated development build.'
    : `Stable release ${version}.`);

if (!channel || !version || !tag || !repo) {
  console.error(
    'usage: node scripts/release-manifest.mjs --channel <dev|prod> --version <version> --tag <tag> --repo <owner/repo> [--out release] [--notes text]',
  );
  process.exit(2);
}
if (channel !== 'dev' && channel !== 'prod') {
  console.error(`[release] unknown channel: ${channel}`);
  process.exit(2);
}
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  console.error(`[release] invalid repository: ${repo}`);
  process.exit(2);
}

const bundleRoot = 'src-tauri/target/release/bundle';

const findInstaller = async (dir, suffix, label) => {
  const entries = await readdir(dir).catch(() => []);
  const matches = entries
    .filter(
      name =>
        name.includes(version) &&
        name.endsWith(suffix) &&
        !name.endsWith('.sig'),
    )
    .sort();
  if (matches.length === 0) {
    throw new Error(`[release] missing ${label} for ${version} in ${dir}`);
  }
  return join(dir, matches[matches.length - 1]);
};

const readSignature = async installer => {
  const path = `${installer}.sig`;
  const signature = (await readFile(path, 'utf8')).trim();
  if (!signature) {
    throw new Error(`[release] empty signature: ${path}`);
  }
  return signature;
};

const nsisInstaller = await findInstaller(
  join(bundleRoot, 'nsis'),
  '-setup.exe',
  'NSIS installer',
);

const prefix = channel === 'dev' ? 'knightmare-dev' : 'knightmare';
const nsisAsset = `${prefix}-setup.exe`;

await mkdir(outDir, { recursive: true });
await copyFile(nsisInstaller, join(outDir, nsisAsset));
await copyFile(`${nsisInstaller}.sig`, join(outDir, `${nsisAsset}.sig`));

const nsisSignature = await readSignature(nsisInstaller);
const urlFor = asset =>
  `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${asset}`;

const platforms = {
  'windows-x86_64-nsis': {
    signature: nsisSignature,
    url: urlFor(nsisAsset),
  },
  'windows-x86_64': {
    signature: nsisSignature,
    url: urlFor(nsisAsset),
  },
};

let msiAsset;
if (channel === 'prod') {
  // WiX rejects the dev channel's non-numeric prerelease identifier, so only
  // stable builds ship an MSI. The dev channel uses the NSIS updater entry.
  const msiInstaller = await findInstaller(
    join(bundleRoot, 'msi'),
    '.msi',
    'MSI installer',
  );
  msiAsset = `${prefix}.msi`;
  await copyFile(msiInstaller, join(outDir, msiAsset));
  await copyFile(`${msiInstaller}.sig`, join(outDir, `${msiAsset}.sig`));
  platforms['windows-x86_64-msi'] = {
    signature: await readSignature(msiInstaller),
    url: urlFor(msiAsset),
  };
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};

await writeFile(
  join(outDir, 'latest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

console.log(`[release] wrote ${join(outDir, 'latest.json')} for ${channel} ${version}`);
console.log(`[release] NSIS: ${nsisAsset}`);
if (msiAsset) console.log(`[release] MSI:  ${msiAsset}`);
