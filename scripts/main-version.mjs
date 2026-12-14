import {
  baseVersion,
  localDevAttempt,
  mainVersion,
  stableBase,
} from './version-lib.mjs';

const base = stableBase(await baseVersion());
const run = process.env.GITHUB_RUN_NUMBER;
const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';

// GitHub Actions always provides the run number. A local invocation falls back
// to a version that sorts below every published CI main build.
process.stdout.write(
  run ? mainVersion(base, run, attempt) : mainVersion(base, 0, localDevAttempt()),
);
