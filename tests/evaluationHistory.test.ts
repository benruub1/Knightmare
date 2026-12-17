import assert from 'node:assert/strict';
import { test } from 'node:test';

import { policyFor } from '../src/analysis/analysisPolicy';
import {
  liveCheckpoint,
  UnifiedEvaluationHistory,
} from '../src/analysis/evaluationHistory';
import type { EvaluationCheckpoint } from '../src/analysis/positionEvaluationRepository';

const checkpoint = (
  positionKey: string,
  depth: number,
  overrides: Partial<EvaluationCheckpoint> = {},
): EvaluationCheckpoint => ({
  id: `${positionKey}-${depth}`,
  analysisId: `analysis-${positionKey}`,
  evaluationId: `evaluation-${positionKey}`,
  gameId: 'game-1',
  engineProfileId: 'profile-1',
  positionKey,
  cp: 20,
  mate: null,
  perspective: 'white',
  depth,
  selDepth: null,
  nodes: null,
  timeMs: null,
  multipv: 1,
  pv: [],
  searchCompleted: true,
  acceptance: 'accepted',
  acceptanceReason: null,
  isLatest: true,
  isAccepted: true,
  createdAt: depth,
  ...overrides,
});

test('unified history keeps the deepest completed checkpoint', () => {
  const history = new UnifiedEvaluationHistory();
  history.mergePersisted([checkpoint('a', 12), checkpoint('a', 22)]);
  history.mergePersisted([checkpoint('a', 18)]);
  assert.equal(history.best('a')?.depth, 22);
});

test('a completed shallower result outranks an interrupted deeper one', () => {
  const history = new UnifiedEvaluationHistory();
  history.mergePersisted([
    checkpoint('a', 30, { searchCompleted: false, acceptance: 'interrupted' }),
    checkpoint('a', 16),
  ]);
  assert.equal(history.best('a')?.depth, 16);
});

test('live and persisted results share one winner without mutating persistence', () => {
  const history = new UnifiedEvaluationHistory();
  history.mergePersisted([checkpoint('a', 18)]);
  history.recordLive(checkpoint('a', 24, { id: 'live-a-24', analysisId: 'live-game' }));
  assert.equal(history.best('a')?.depth, 24);
  assert.equal(history.bestMap().get('a')?.depth, 24);
  assert.equal(history.best('missing'), undefined);
});

test('live provisional snapshots update visible feedback without weakening accepted data', () => {
  const history = new UnifiedEvaluationHistory();
  const quick = policyFor('quick');
  history.mergePersisted([checkpoint('a', 18)]);
  const provisional = (depth: number, cp: number): EvaluationCheckpoint =>
    liveCheckpoint({
      gameId: 'game-1',
      engineProfileId: 'profile-1',
      positionKey: 'a',
      fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
      cp,
      depth,
      pv: ['e2e4'],
      searchCompleted: false,
    });

  history.recordProvisional(provisional(12, 50));
  assert.equal(history.best('a')?.depth, 18);
  assert.equal(history.visibleMap().get('a')?.depth, 18);

  history.recordProvisional(provisional(18, 99));
  assert.equal(history.visibleMap().get('a')?.depth, 18);
  assert.equal(history.visibleMap().get('a')?.cp, 20);

  history.setRunning('a', true);
  history.recordProvisional(provisional(20, 60));
  assert.equal(history.visibleMap().get('a')?.depth, 20);
  assert.equal(history.visibleMap().get('a')?.cp, 60);
  assert.equal(history.state('a', quick), 'running');

  history.recordProvisional(provisional(20, 65));
  assert.equal(history.visibleMap().get('a')?.cp, 65);

  history.recordLive(
    checkpoint('a', 20, { id: 'live-a-20', analysisId: 'live-game', cp: 66 }),
  );
  history.setRunning('a', false);
  assert.equal(history.visibleMap().get('a')?.cp, 66);
  assert.equal(history.state('a', quick), 'accepted');
});

test('intermediate live evaluations stay visible after an interrupted search', () => {
  const history = new UnifiedEvaluationHistory();
  const quick = policyFor('quick');
  const provisional = (depth: number, cp: number): EvaluationCheckpoint =>
    liveCheckpoint({
      gameId: 'game-1',
      engineProfileId: 'profile-1',
      positionKey: 'a',
      fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
      cp,
      depth,
      pv: ['e2e4'],
      searchCompleted: false,
    });

  history.setRunning('a', true);
  history.recordProvisional(provisional(15, 120));
  history.recordProvisional(provisional(16, 128));
  history.recordProvisional(provisional(17, 135));
  assert.equal(history.visibleMap().get('a')?.depth, 17);
  assert.equal(history.visibleMap().get('a')?.cp, 135);

  history.setRunning('a', false);
  assert.equal(history.state('a', quick), 'accepted', 'no incomplete attribution');
  assert.equal(history.visibleMap().get('a')?.depth, 17, 'interruption keeps the graph point');

  history.recordProvisional(provisional(12, 50));
  assert.equal(history.visibleMap().get('a')?.depth, 17, 'a weaker provisional cannot downgrade');

  history.setRunning('a', true);
  history.recordProvisional(provisional(18, 140));
  assert.equal(history.visibleMap().get('a')?.cp, 140);
  assert.equal(history.state('a', quick), 'running');

  const standard = policyFor('standard');
  history.setRunning('a', false);
  history.mergePersisted([checkpoint('a', 16, { cp: 90 })]);
  assert.equal(history.visibleMap().get('a')?.depth, 18);
  assert.equal(
    history.state('a', standard),
    'accepted',
    'a displayed interrupted snapshot carries no separate attribution',
  );
});

test('graph states distinguish accepted, provisional, running, and missing', () => {
  const history = new UnifiedEvaluationHistory();
  const quick = policyFor('quick');
  const standard = policyFor('standard');
  history.mergePersisted([checkpoint('accepted', 14)]);
  history.recordProvisional(
    checkpoint('provisional', 18, {
      searchCompleted: false,
      acceptance: 'interrupted',
      isAccepted: false,
    }),
  );
  history.setRunning('provisional', true);
  history.setRunning('running', true);
  assert.equal(history.state('accepted', quick), 'accepted');
  assert.equal(
    history.state('accepted', standard),
    'accepted',
    'no minimum-depth sufficiency gate',
  );
  assert.equal(history.state('provisional', standard), 'running');
  history.setRunning('provisional', false);
  assert.equal(history.state('provisional', standard), 'accepted');
  assert.equal(history.state('running', quick), 'running');
  assert.equal(history.state('missing', quick), 'missing');
});

test('rejected results are hidden; interrupted ones stay visible', () => {
  const history = new UnifiedEvaluationHistory();
  const quick = policyFor('quick');
  history.mergePersisted([
    checkpoint('rejected', 40, { acceptance: 'rejected', isAccepted: false }),
    checkpoint('incomplete', 40, {
      searchCompleted: false,
      acceptance: 'interrupted',
      isAccepted: false,
    }),
  ]);
  assert.equal(history.best('rejected'), undefined);
  assert.equal(history.best('incomplete')?.depth, 40);
  assert.equal(history.state('rejected', quick), 'missing');
  // A saved Live snapshot is interrupted by nature; it must still be shown
  // after reopening instead of leaving a gap, with no separate attribution.
  assert.equal(history.state('incomplete', quick), 'accepted');
  assert.equal(history.visibleMap().get('incomplete')?.depth, 40);
});

test('live checkpoints are completed by construction and can be cleared', () => {
  const checkpoint = liveCheckpoint({
    gameId: 'game-1',
    engineProfileId: 'profile-1',
    positionKey: 'position-1',
    fen: '8/8/8/8/8/8/8/4K3 w - - 0 1',
    cp: 35,
    depth: 18,
    pv: ['e2e4'],
  });
  assert.equal(checkpoint.searchCompleted, true);
  const history = new UnifiedEvaluationHistory();
  history.recordLive(checkpoint);
  assert.equal(history.hasData(), true);
  assert.equal(history.liveCheckpoints().length, 1);
  history.clear();
  assert.equal(history.hasData(), false);
});

test('a restored Live snapshot is visible and a deeper completed result wins', () => {
  const history = new UnifiedEvaluationHistory();
  // What reopening a saved game feeds the graph: interrupted Live rows.
  history.mergePersisted([
    checkpoint('a', 18, {
      searchCompleted: false,
      acceptance: 'interrupted',
      isAccepted: false,
    }),
  ]);
  assert.equal(history.visibleMap().get('a')?.depth, 18, 'restored, not a gap');
  history.mergePersisted([checkpoint('a', 24)]);
  assert.equal(history.visibleMap().get('a')?.depth, 24, 'the completed deeper result wins');
});

test('a partially covered profile shows gaps and never borrows another profile', () => {
  const history = new UnifiedEvaluationHistory();
  const quick = policyFor('quick');
  history.mergePersisted([
    checkpoint('a', 20, { engineProfileId: 'profile-a' }),
    checkpoint('b', 22, { engineProfileId: 'profile-a' }),
    checkpoint('c', 30, { engineProfileId: 'profile-b' }),
  ]);
  assert.deepEqual([...history.visibleMap('profile-a').keys()].sort(), ['a', 'b']);
  assert.deepEqual([...history.visibleMap('profile-b').keys()], ['c']);
  assert.equal(history.state('c', quick, 'profile-a'), 'missing', 'no substitution');
  assert.equal(history.state('c', quick, 'profile-b'), 'accepted', 'a shallow evaluation is valid');
});

test('different installed engine identities keep independent graph data', () => {
  const history = new UnifiedEvaluationHistory();
  history.mergePersisted([
    checkpoint('a', 20, { engineProfileId: 'profile-a', cp: 20 }),
    checkpoint('a', 40, { engineProfileId: 'profile-b', cp: 80 }),
  ]);
  assert.equal(history.visibleMap('profile-a').get('a')?.cp, 20);
  assert.equal(history.visibleMap('profile-b').get('a')?.cp, 80);
  assert.equal(history.best('a', 'profile-a')?.depth, 20);
  assert.equal(history.best('a', 'profile-b')?.depth, 40);

  const quick = policyFor('quick');
  history.setRunning('a', true, 'profile-a');
  assert.equal(history.state('a', quick, 'profile-a'), 'running');
  assert.equal(history.state('a', quick, 'profile-b'), 'accepted');
});

test('clearing the selected analysis keeps Live working data', () => {
  const history = new UnifiedEvaluationHistory();
  history.mergePersisted([
    checkpoint('a', 30, { engineProfileId: 'profile-a', cp: 70 }),
  ]);
  history.recordLive(
    checkpoint('a', 18, {
      id: 'live-a',
      analysisId: 'live-game',
      engineProfileId: 'profile-a',
      cp: 10,
    }),
  );

  history.clearPersisted();
  assert.equal(history.visibleMap('profile-a').get('a')?.depth, 18);
  assert.equal(history.visibleMap('profile-a').get('a')?.cp, 10);
  assert.equal(history.liveCheckpoints().length, 1);

  history.clear();
  assert.equal(history.visibleMap('profile-a').size, 0);
});
