import { compareStable, isStable } from './version-lib.mjs';

const tag = process.argv[2];
const latestTag = process.argv[3];
const version = String(tag ?? '').replace(/^v/, '');

if (!version || !isStable(version)) {
  console.error(`[release] invalid production version: ${tag ?? '<none>'}`);
  process.exit(2);
}

if (!latestTag) {
  console.log(`[release] ${version} is the first stable release`);
  process.exit(0);
}

const latestVersion = String(latestTag).replace(/^v/, '');
if (!isStable(latestVersion)) {
  console.error(`[release] latest stable release has an invalid tag: ${latestTag}`);
  process.exit(2);
}

if (compareStable(version, latestVersion) <= 0) {
  console.error(
    `[release] ${version} must be newer than the latest stable release ${latestVersion}`,
  );
  process.exit(1);
}

console.log(`[release] ${version} is newer than ${latestVersion}`);
