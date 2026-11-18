import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MoveClassificationService,
  moveClassificationService,
  type EngineEvaluation,
  type EngineProfile,
  type MoveReference,
} from '../src/analysis/moveClassification';
import type { EvalScore } from '../src/gameAnalysis';

const stockfish: EngineProfile = {
  id: 'stockfish-17-skill20',
  engineId: 'stockfish',
  name: 'Stockfish',
  version: '17',
  optionsFingerprint: 'threads=2;hash=64',
};

const lc0: EngineProfile = {
  id: 'lc0-bt4',
  engineId: 'lc0',
  name: 'Lc0',
  version: '0.32',
};

const cp = (value: number): EvalScore => ({ cp: value });
const mate = (value: number): EvalScore => ({ mate: value });

const move: MoveReference = {
  ply: 1,
  color: 'white',
  before: 'start',
  after: 'after',
  san: 'e4',
  uci: 'e2e4',
};

const evaluation = (
  score: EvalScore,
  position = move.after,
  profile = stockfish,
  depth = 24,
  nodes = 1_000_000,
): EngineEvaluation => ({ profile, position, score, depth, nodes });

const classify = (
  before: EngineEvaluation | undefined,
  after: EngineEvaluation | undefined,
  color: Color = 'white',
  policy?: { minDepth?: number; minNodes?: number },
) =>
  moveClassificationService.classify({
    move: { ...move, color },
    before,
    after,
    policy,
  });

test('normal, improving, inaccuracy, mistake, and blunder use Lichess thresholds', () => {
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-5))).judgement, 'good');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(150))).judgement, 'good');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-60))).judgement, 'inaccuracy');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-120))).judgement, 'mistake');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-250))).judgement, 'blunder');
});

test('classifications respect the mover perspective for both colours', () => {
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-60)), 'white').judgement, 'inaccuracy');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(60)), 'white').judgement, 'good');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(60)), 'black').judgement, 'inaccuracy');
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(cp(-60)), 'black').judgement, 'good');
});

test('classification uses unclamped Lichess winning chances above 1000cp', () => {
  assert.equal(
    classify(evaluation(cp(3000), move.before), evaluation(cp(700))).judgement,
    'inaccuracy',
  );
});

test('forced mate creation and loss match Lichess mate advice', () => {
  assert.deepEqual(classify(evaluation(cp(0), move.before), evaluation(mate(-3))).detail, {
    judgement: 'blunder',
    kind: 'mate',
    mateSequence: 'created',
  });
  assert.deepEqual(classify(evaluation(mate(3), move.before), evaluation(cp(0))).detail, {
    judgement: 'blunder',
    kind: 'mate',
    mateSequence: 'lost',
  });
  assert.deepEqual(classify(evaluation(cp(-800), move.before), evaluation(mate(-2))).detail, {
    judgement: 'mistake',
    kind: 'mate',
    mateSequence: 'created',
  });
  assert.deepEqual(classify(evaluation(mate(2), move.before), evaluation(cp(800))).detail, {
    judgement: 'mistake',
    kind: 'mate',
    mateSequence: 'lost',
  });
});

test('gaining a mate, or keeping a forced mate, is not classified as an error', () => {
  assert.equal(classify(evaluation(cp(0), move.before), evaluation(mate(3))).judgement, 'good');
  assert.equal(classify(evaluation(mate(3), move.before), evaluation(mate(2))).judgement, 'good');
  assert.equal(classify(evaluation(mate(-3), move.before), evaluation(cp(0))).judgement, 'good');
});

test('missing evaluations are pending and do not invent a judgement', () => {
  const missingBoth = classify(undefined, undefined);
  assert.equal(missingBoth.status, 'pending');
  assert.equal(missingBoth.judgement, undefined);
  assert.equal(missingBoth.reason, 'missing-evaluations');

  const missingBefore = classify(undefined, evaluation(cp(-500)));
  assert.equal(missingBefore.status, 'pending');
  assert.equal(missingBefore.reason, 'missing-before');

  const missingAfter = classify(evaluation(cp(0), move.before), undefined);
  assert.equal(missingAfter.status, 'pending');
  assert.equal(missingAfter.reason, 'missing-after');
});

test('incompatible engine profiles are never compared', () => {
  const result = classify(
    evaluation(cp(0), move.before, stockfish, 30),
    evaluation(cp(-500), move.after, lc0, 30),
  );
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'profile-mismatch');
  assert.equal(result.judgement, undefined);
});

test('a profile version or options change is incompatible', () => {
  const changedVersion = classify(
    evaluation(cp(0), move.before, stockfish, 30),
    evaluation(cp(-500), move.after, { ...stockfish, version: '16' }, 30),
  );
  assert.equal(changedVersion.reason, 'profile-mismatch');

  const changedOptions = classify(
    evaluation(cp(0), move.before, stockfish, 30),
    evaluation(cp(-500), move.after, { ...stockfish, optionsFingerprint: 'threads=8' }, 30),
  );
  assert.equal(changedOptions.reason, 'profile-mismatch');
});

test('evaluations must reference the move positions', () => {
  const result = classify(
    evaluation(cp(0), 'somewhere-else', stockfish, 30),
    evaluation(cp(-500), move.after, stockfish, 30),
  );
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'position-mismatch');
});

test('evaluations below configured requirements are provisional but still classified', () => {
  const result = classify(
    evaluation(cp(0), move.before, stockfish, 8, 1000),
    evaluation(cp(-250), move.after, stockfish, 8, 1000),
    'white',
    { minDepth: 20, minNodes: 500_000 },
  );
  assert.equal(result.status, 'provisional');
  assert.equal(result.reason, 'insufficient-depth');
  assert.equal(result.judgement, 'blunder');
});

test('recalculation after deeper analysis can change status and judgement', () => {
  const service = new MoveClassificationService({ minDepth: 20 });
  const shallow = service.classify({
    move,
    before: evaluation(cp(0), move.before, stockfish, 8),
    after: evaluation(cp(-250), move.after, stockfish, 8),
  });
  const deep = service.recalculate(
    {
      move,
      before: evaluation(cp(0), move.before, stockfish, 8),
      after: evaluation(cp(-250), move.after, stockfish, 8),
    },
    evaluation(cp(0), move.before, stockfish, 24),
    evaluation(cp(-60), move.after, stockfish, 24),
  );

  assert.equal(shallow.status, 'provisional');
  assert.equal(shallow.judgement, 'blunder');
  assert.equal(deep.status, 'evaluated');
  assert.equal(deep.judgement, 'inaccuracy');
});

test('results reference positions and moves instead of mutating the tree', () => {
  const result = classify(evaluation(cp(0), move.before), evaluation(cp(-250)));
  assert.deepEqual(result.move, move);
  assert.equal(result.move.before, 'start');
  assert.equal(result.move.after, 'after');
});
