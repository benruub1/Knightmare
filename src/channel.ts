// Build-time release channel. `scripts/build.mjs` replaces the declared
// constant with the literal `"dev"` or `"prod"` selected by
// `KNIGHTMARE_CHANNEL`; the `typeof` guard keeps non-esbuild consumers (for
// example the Node test harness) working without a define.
declare const __KNIGHTMARE_CHANNEL__: 'dev' | 'prod' | undefined;

export type ReleaseChannel = 'dev' | 'prod';

export const CHANNEL: ReleaseChannel =
  typeof __KNIGHTMARE_CHANNEL__ === 'string' ? __KNIGHTMARE_CHANNEL__ : 'prod';

export const IS_DEV = CHANNEL === 'dev';
