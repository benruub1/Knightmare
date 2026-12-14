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
 * A monotonic main-branch test version. It is a SemVer prerelease of the
 * current stable base, so it sorts below that base's eventual stable release
 * and can never be mistaken for the Stable update channel. Main builds are
 * uploaded as workflow artifacts only; the version exists to keep installers
 * and signatures unique and inspectable.
 */
export const mainVersion = (base, run, attempt = 1) =>
  `${stableBase(base)}-main.${run}.${attempt}`;

/**
 * Local builds have no CI run number. Use a run part of 0 and the UTC minute
 * of the day as the attempt: the resulting `-dev.0.<minute>` version always
 * sorts below a published CI build `-dev.<run>.<attempt>` (run >= 1), so a
 * locally installed Dev build can still update from the Dev release channel.
 * The attempt also stays inside WiX's 65535 limit (max 1440).
 */
export const localDevAttempt = (now = Date.now()) => {
  const date = new Date(now);
  return date.getUTCHours() * 60 + date.getUTCMinutes() + 1;
};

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

/**
 * WiX requires a purely numeric ProductVersion. Main builds keep the stable
 * base's major.minor.patch and use the workflow run number as the fourth
 * field, so successive main installers have distinct MSI versions while a
 * later stable release still sorts above them.
 */
export const mainMsiVersion = version => {
  const match = /^(\d+)\.(\d+)\.(\d+)-main\.(\d+)(?:\.(\d+))?$/.exec(
    String(version),
  );
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const run = Number(match[4]);
  if (major > 255 || minor > 255 || patch > 65_535 || run > 65_535) {
    return undefined;
  }
  return `${major}.${minor}.${patch}.${run}`;
};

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
