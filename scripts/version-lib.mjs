import { readFile } from 'node:fs/promises';

export const CONFIG_FILES = [
  'src-tauri/tauri.conf.json',
  'src-tauri/tauri.dev.conf.json',
];

export const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

/** The stable version currently recorded in the base Tauri configuration. */
export const baseVersion = async () => (await readJson('src-tauri/tauri.conf.json')).version;

/** Strip any prerelease suffix so repeated local builds stay idempotent. */
export const stableBase = version => String(version).split('-')[0];

/** A monotonic development version. `attempt` keeps re-runs unique. */
export const devVersion = (base, run, attempt = 1) =>
  `${stableBase(base)}-dev.${run}.${attempt}`;

/**
 * Local builds have no CI run number. Use whole days since 2020 so the value
 * stays inside WiX's 65535 limit; CI always passes GITHUB_RUN_NUMBER.
 */
export const localDevRun = (now = Date.now()) =>
  Math.floor((now - Date.UTC(2020, 0, 1)) / 86_400_000);

export const isStable = version =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(String(version));

/**
 * WiX requires a purely numeric ProductVersion (major.minor.patch.build). Dev
 * app versions stay SemVer prereleases, so derive a monotonic numeric MSI
 * version from the build counter instead of the prerelease label.
 */
export const devMsiVersion = version => {
  const match = /^(\d+)\.(\d+)\.(\d+)-dev\.(\d+)(?:\.(\d+))?$/.exec(
    String(version),
  );
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const run = Number(match[4]);
  const attempt = Number(match[5] ?? '1');
  if (major > 255 || minor > 255 || run > 65_535 || attempt > 65_535) {
    return undefined;
  }
  return `${major}.${minor}.${run}.${attempt}`;
};

export const isPrerelease = version =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*$/.test(
    String(version),
  );

/** Compare two stable `major.minor.patch` versions (a leading `v` is allowed). */
export const compareStable = (a, b) => {
  const parse = version =>
    String(version)
      .replace(/^v/, '')
      .split('.')
      .map(Number);
  const [aMajor, aMinor, aPatch] = parse(a);
  const [bMajor, bMinor, bPatch] = parse(b);
  return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch;
};
