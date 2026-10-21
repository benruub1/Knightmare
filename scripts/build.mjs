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
await cp('src/app.css', 'dist/app.css');
