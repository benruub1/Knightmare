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

export const isStable = version =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(String(version));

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
