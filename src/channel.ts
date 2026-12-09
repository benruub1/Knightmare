// Build-time release channel. `scripts/build.mjs` replaces the declared
// constant with the literal `"dev"` or `"prod"` selected by
// `KNIGHTMARE_CHANNEL`; the `typeof` guard keeps non-esbuild consumers (for
// example the Node test harness) working without a define.
declare const __KNIGHTMARE_CHANNEL__: 'dev' | 'prod' | undefined;

// `scripts/build.mjs` sets this for a local `tauri dev` bundle (Tauri exports
// TAURI_ENV_DEBUG to the beforeDevCommand). It is false for packaged builds.
declare const __KNIGHTMARE_LOCAL_DEV__: boolean | undefined;

export type ReleaseChannel = 'dev' | 'prod';

export const CHANNEL: ReleaseChannel =
  typeof __KNIGHTMARE_CHANNEL__ === 'string' ? __KNIGHTMARE_CHANNEL__ : 'prod';

export const IS_DEV = CHANNEL === 'dev';

export const IS_LOCAL_DEV_BUILD =
  typeof __KNIGHTMARE_LOCAL_DEV__ === 'boolean' ? __KNIGHTMARE_LOCAL_DEV__ : false;
