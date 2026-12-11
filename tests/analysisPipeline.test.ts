import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSessionAnalysisPorts } from '../src/analysis/analysisPipeline';
import { policyFor } from '../src/analysis/analysisPolicy';
import {
  SESSION_DATASET_PREFIX,
  SessionAnalysisStore,
} from '../src/analysis/sessionAnalysisStore';

const policy = policyFor('standard');

test('button analysis uses in-memory dataset/evaluation ports for registered games', async () => {
  const store = new SessionAnalysisStore();
  const { datasets, evaluations } = createSessionAnalysisPorts(store);

  // A real library game id, not a session: id. The production pipeline must
  // still allocate an in-memory dataset so execution never writes legacy
  // position-keyed tables.
  const dataset = await datasets.create({
    gameId: 'game-1',
    engineProfileId: 'ep_engine',
    policy,
  });
  assert.ok(dataset.id.startsWith(SESSION_DATASET_PREFIX));
  assert.equal(dataset.gameId, 'game-1');

  await datasets.updateStatus(dataset.id, 'running');
  const checkpoint = await evaluations.saveCheckpoint({
    analysisId: dataset.id,
    positionKey: 'position-1',
    fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
    cp: 42,
    depth: 20,
    searchCompleted: true,
    pv: ['e2e4'],
  });
  assert.equal(checkpoint.engineProfileId, 'ep_engine');
  assert.equal(checkpoint.isAccepted, true);

  const same = await evaluations.accepted(dataset.id, 'position-1');
  assert.equal(same?.cp, 42);
  const best = await evaluations.bestForGame('game-1', 'ep_engine', 'position-1');
  assert.equal(best?.cp, 42, 'a later run can reuse the in-memory result');
  assert.equal(await evaluations.bestForGame('game-1', 'ep_other', 'position-1'), null);
});

test('session checkpoints remain per engine identity without touching stored data', async () => {
  const store = new SessionAnalysisStore();
  const { datasets, evaluations } = createSessionAnalysisPorts(store);
  const first = await datasets.create({
    gameId: 'game-1',
    engineProfileId: 'ep_a',
    policy,
  });
  const second = await datasets.create({
    gameId: 'game-1',
    engineProfileId: 'ep_b',
    policy,
  });
  assert.notEqual(first.id, second.id);

  await evaluations.saveCheckpoint({
    analysisId: first.id,
    positionKey: 'position-1',
    fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
    cp: 10,
    depth: 20,
    searchCompleted: true,
  });
  await evaluations.saveCheckpoint({
    analysisId: second.id,
    positionKey: 'position-1',
    fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
    cp: 90,
    depth: 20,
    searchCompleted: true,
  });

  assert.equal(
    (await evaluations.bestForGame('game-1', 'ep_a', 'position-1'))?.cp,
    10,
  );
  assert.equal(
    (await evaluations.bestForGame('game-1', 'ep_b', 'position-1'))?.cp,
    90,
  );
});
