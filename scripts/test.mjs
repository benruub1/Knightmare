import { build } from 'esbuild';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

const testDir = 'tests';
const outDir = '.test-build';

const entries = (await readdir(testDir)).filter(f => f.endsWith('.test.ts')).map(f => `${testDir}/${f}`);
if (entries.length === 0) {
  console.error('no tests found');
  process.exit(1);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const built = [];
for (const entry of entries) {
  const out = `${outDir}/${entry.split('/').pop().replace(/\.ts$/, '.cjs')}`;
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node24'],
    outfile: out,
    logLevel: 'silent',
  });
  built.push(out);
}

const result = spawnSync(process.execPath, ['--test', ...built], { stdio: 'inherit' });
process.exit(result.status ?? 1);
