import { isStable } from './version-lib.mjs';

const tag = process.argv[2];
if (!tag || !tag.startsWith('v')) {
  console.error(`[release] production tags must look like v1.2.3 (got ${tag ?? '<none>'})`);
  process.exit(2);
}

const version = tag.slice(1);
if (!isStable(version)) {
  console.error(
    `[release] production tags must be stable SemVer without a prerelease suffix (got ${tag})`,
  );
  process.exit(2);
}

console.log(`[release] production tag ${tag} is a stable SemVer`);
