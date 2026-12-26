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
      return Promise.resolve({
        name: 'TestFish 19',
        version: '19',
        author: 'Test',
        options: [{ name: 'Threads', type: 'spin', default: 1, min: 1, max: 1024 }],
      });
    }
    if (command === 'engine_options') {
      return Promise.resolve({
        path: '/opt/testfish',
        name: 'TestFish 19',
        author: 'Test',
        version: '19',
        pathMatches: true,
        options: [
          { name: 'Threads', type: 'spin', default: 1, min: 1, max: 1024 },
          { name: 'Ponder', type: 'check', default: false },
          { name: 'Backend', type: 'combo', default: 'cpu', vars: ['cpu', 'gpu'] },
          { name: 'SyzygyPath', type: 'string', default: '' },
          { name: 'Clear Hash', type: 'button' },
        ],
        active: { Threads: '4' },
      });
    }
    if (command === 'db_engine_options_get') {
      return Promise.resolve([{ name: 'Threads', value: '4' }]);
    }
    if (command === 'engine_configure') {
      return Promise.resolve({
        saved: { Threads: '4' },
        active: { Threads: '4' },
        applied: true,
        restarted: false,
        rejected: [],
        path: '/opt/testfish',
        pathMatches: true,
      });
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
  assert.deepEqual(probe, {
    name: 'TestFish 19',
    version: '19',
    author: 'Test',
    options: [{ name: 'Threads', type: 'spin', default: 1, min: 1, max: 1024 }],
  });
  await repo.selectPath('/opt/testfish');
  await repo.selectPath(null);

  assert.deepEqual(calls, [
    { command: 'engine_probe', args: { path: '/opt/testfish' } },
    { command: 'engine_select_path', args: { path: '/opt/testfish' } },
    { command: 'engine_select_path', args: { path: null } },
  ]);
});

test('running-engine options use the shared engine command', async () => {
  const { repo, calls } = fake();
  const snapshot = await repo.options('/opt/testfish');
  await repo.options();

  assert.equal(snapshot.path, '/opt/testfish');
  assert.equal(snapshot.options.length, 5);
  assert.deepEqual(snapshot.options[2], {
    name: 'Backend',
    type: 'combo',
    default: 'cpu',
    vars: ['cpu', 'gpu'],
  });
  assert.deepEqual(calls, [
    { command: 'engine_options', args: { expectedPath: '/opt/testfish' } },
    { command: 'engine_options', args: { expectedPath: null } },
  ]);
});

test('browse uses the backend picker command shared by desktop and web', async () => {
  const { repo, calls } = fake();
  assert.equal(await repo.browse(), '/picked/engine');
  assert.deepEqual(calls, [{ command: 'engine_browse', args: undefined }]);
});

test('saved options load and configure uses the structured backend command', async () => {
  const { repo, calls } = fake();
  assert.deepEqual(await repo.getOptions('e1'), [{ name: 'Threads', value: '4' }]);
  const result = await repo.configureOptions({
    engineId: 'e1',
    expectedPath: '/opt/testfish',
    values: [{ name: 'Threads', value: '4' }],
    actions: ['Clear Hash'],
  });
  assert.equal(result.applied, true);
  assert.equal(result.active.Threads, '4');
  assert.deepEqual(calls, [
    { command: 'db_engine_options_get', args: { id: 'e1' } },
    {
      command: 'engine_configure',
      args: {
        input: {
          engineId: 'e1',
          expectedPath: '/opt/testfish',
          values: [{ name: 'Threads', value: '4' }],
          actions: ['Clear Hash'],
          reset: false,
        },
      },
    },
  ]);
});
