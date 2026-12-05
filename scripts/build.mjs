import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

// `--release` is used by Tauri's beforeBuildCommand. Release bundles must not
// carry source maps or other development artefacts; `pnpm build` keeps them
// for local debugging.
const release = process.argv.includes('--release');
const channel = process.env.KNIGHTMARE_CHANNEL === 'dev' ? 'dev' : 'prod';
console.log(`[build] channel: ${channel}${release ? ' (release)' : ''}`);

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
  define: {
    __KNIGHTMARE_CHANNEL__: JSON.stringify(channel),
  },
  logLevel: 'info',
});

await cp('index.html', 'dist/index.html');
await cp('Knightmare_logo.png', 'dist/Knightmare_logo.png');
await cp('src/sound', 'dist/sound', { recursive: true });
// Board textures and piece sets (Settings → Board) are static files served
// next to the app; the Tauri asset resolver embeds dist/ as-is.
await cp('assets', 'dist/assets', { recursive: true });
// CSS (chessground themes + app.css) is bundled by esbuild into dist/app.css
