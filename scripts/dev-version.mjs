import {
  baseVersion,
  devVersion,
  localDevAttempt,
  stableBase,
} from './version-lib.mjs';

const base = stableBase(await baseVersion());
const run = process.env.GITHUB_RUN_NUMBER;
const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';

// GitHub Actions always provides the run number. A local invocation falls back
// to a version that sorts below every published CI build.
process.stdout.write(
  run ? devVersion(base, run, attempt) : devVersion(base, 0, localDevAttempt()),
);
