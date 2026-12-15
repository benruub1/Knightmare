import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

// `--release` is used by Tauri's beforeBuildCommand. Release bundles must not
// carry source maps or other development artefacts; `pnpm build` keeps them
// for local debugging.
const release = process.argv.includes('--release');
const channel = process.env.KNIGHTMARE_CHANNEL === 'dev' ? 'dev' : 'prod';
// Tauri runs the beforeDevCommand with TAURI_ENV_DEBUG=true. Such a bundle is a
// local development build, not an installed release: the updater must skip its
// startup check (there is no installer identity to update and the channel
// manifest may not exist yet).
const localDev = !release && process.env.TAURI_ENV_DEBUG === 'true';
console.log(
  `[build] channel: ${channel}${release ? ' (release)' : ''}${localDev ? ' (local dev)' : ''}`,
);

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'esm',
  outfile: 'dist/app.js',
  sourcemap: !release,
  minify: release,
  target: ['es2022'],
  // CSS references the close-button mask, so the file loader is needed to
  // copy it next to the bundle and rewrite the url().
  loader: { '.png': 'file' },
  assetNames: 'assets/[name]-[hash]',
  define: {
    __KNIGHTMARE_CHANNEL__: JSON.stringify(channel),
    __KNIGHTMARE_LOCAL_DEV__: JSON.stringify(localDev),
  },
  logLevel: 'info',
});

await cp('index.html', 'dist/index.html');
await cp('Knightmare_logo.png', 'dist/Knightmare_logo.png');
// Board textures and piece sets (Settings → Board) are static files served
// next to the app; the Tauri asset resolver embeds dist/ as-is.
await cp('assets', 'dist/assets', { recursive: true });
// Move/capture sample playback fetches these at runtime.
await cp('sounds', 'dist/sounds', { recursive: true });
// CSS (chessground themes + app.css) is bundled by esbuild into dist/app.css
