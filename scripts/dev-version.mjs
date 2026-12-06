import {
  baseVersion,
  devVersion,
  localDevRun,
  stableBase,
} from './version-lib.mjs';

const base = stableBase(await baseVersion());
const run = process.env.GITHUB_RUN_NUMBER ?? String(localDevRun());
const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';

process.stdout.write(devVersion(base, run, attempt));
