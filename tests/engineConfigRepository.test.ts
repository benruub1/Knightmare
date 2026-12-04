// engineConfigRepository.ts: command names and wire shapes for the external
// engine CRUD/probe/select API.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EngineConfigRepository } from '../src/engineConfigRepository';

const fake = () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const repo = new EngineConfigRepository((command, args) => {
    calls.push({ command, args });
    if (command === 'engine_probe') {
      return Promise.resolve({ name: 'TestFish 19', version: '19', author: 'Test' });
    }
    if (command === 'engine_browse') {
      return Promise.resolve('/picked/engine');
    }
    return Promise.resolve(undefined);
  });
  return { repo, calls };
};

test('engine CRUD uses the backend command names and camelCase payloads', async () => {
  const { repo, calls } = fake();
  await repo.list();
  await repo.get('e1');
  await repo.create({ displayName: 'TestFish', executablePath: '/opt/testfish' });
  await repo.update({
    id: 'e1',
    displayName: 'TestFish',
    executablePath: '/opt/testfish-2',
  });
  await repo.check('e1');
  await repo.remove('e1');

  assert.deepEqual(
    calls.map(call => call.command),
    [
      'db_engine_list',
      'db_engine_get',
      'db_engine_create',
      'db_engine_update',
      'db_engine_check',
      'db_engine_delete',
    ],
  );
  assert.deepEqual(calls[1]!.args, { id: 'e1' });
  assert.deepEqual(calls[2]!.args, {
    input: { displayName: 'TestFish', executablePath: '/opt/testfish' },
  });
  assert.deepEqual(calls[3]!.args, {
    input: {
      id: 'e1',
      displayName: 'TestFish',
      executablePath: '/opt/testfish-2',
    },
  });
  assert.deepEqual(calls[5]!.args, { id: 'e1' });
});

test('probe and selection use the standalone engine commands', async () => {
  const { repo, calls } = fake();
  const probe = await repo.probe('/opt/testfish');
  assert.deepEqual(probe, { name: 'TestFish 19', version: '19', author: 'Test' });
  await repo.selectPath('/opt/testfish');
  await repo.selectPath(null);

  assert.deepEqual(calls, [
    { command: 'engine_probe', args: { path: '/opt/testfish' } },
    { command: 'engine_select_path', args: { path: '/opt/testfish' } },
    { command: 'engine_select_path', args: { path: null } },
  ]);
});

test('browse uses the backend picker command shared by desktop and web', async () => {
  const { repo, calls } = fake();
  assert.equal(await repo.browse(), '/picked/engine');
  assert.deepEqual(calls, [{ command: 'engine_browse', args: undefined }]);
});
