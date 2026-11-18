import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'esm',
  outfile: 'dist/app.js',
  sourcemap: true,
  target: ['es2022'],
  logLevel: 'info',
});

await cp('index.html', 'dist/index.html');
await cp('Knightmare_logo.png', 'dist/Knightmare_logo.png');
await cp('src/sound', 'dist/sound', { recursive: true });
// Board textures and piece sets (Settings → Board) are static files served
// next to the app; the Tauri asset resolver embeds dist/ as-is.
await cp('assets', 'dist/assets', { recursive: true });
// CSS (chessground themes + app.css) is bundled by esbuild into dist/app.css
