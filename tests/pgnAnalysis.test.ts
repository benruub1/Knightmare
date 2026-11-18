import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseEvalComment, analyzePgnTree, analyzeTree, extractPgnEvaluations } from '../src/tree/pgnAnalysis';
import parsePgnToTree from '../src/tree/pgnImport';

test('parseEvalComment reads centipawns, mates, and genuine zero', () => {
  assert.deepEqual(parseEvalComment('[%eval 0.18]'), { cp: 18 });
  assert.deepEqual(parseEvalComment('[%eval -1.2] sharp'), { cp: -120 });
  assert.deepEqual(parseEvalComment('[%eval 0.0]'), { cp: 0 });
  assert.deepEqual(parseEvalComment('[%eval #3]'), { mate: 3 });
  assert.deepEqual(parseEvalComment('[%eval #-2]'), { mate: -2 });
  assert.equal(parseEvalComment('[%eval #+0.3]'), undefined);
  assert.equal(parseEvalComment('no eval here'), undefined);
});

test('extractPgnEvaluations reads the mainline and preserves a missing root', () => {
  const { root } = parsePgnToTree('1. e4 { [%eval 0.2] } e5 { [%eval 0.0] } *');
  const extracted = extractPgnEvaluations(root);
  assert.equal(extracted.startPly, 0);
  assert.equal(extracted.startColor, 'white');
  assert.deepEqual(extracted.positions.map(point => point.ply), [1, 2]);
  assert.deepEqual(extracted.positions.map(point => point.score), [{ cp: 20 }, { cp: 0 }]);
  assert.equal(extracted.moves.length, 2);
  assert.equal(extracted.moves[0]!.color, 'white');
  assert.equal(extracted.moves[1]!.color, 'black');
});

test('extractPgnEvaluations reads a root comment without inventing an eval', () => {
  const { root } = parsePgnToTree('{ [%eval 0.15] } 1. e4 { [%eval 0.2] } *');
  const extracted = extractPgnEvaluations(root);
  assert.deepEqual(extracted.positions.map(point => point.ply), [0, 1]);
  assert.deepEqual(extracted.positions[0]!.score, { cp: 15 });
});

test('extractPgnEvaluations ignores variations and keeps black-start game colours', () => {
  const { root } = parsePgnToTree(
    '[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 { [%eval 0.1] } (1... c5 { [%eval 9.9] }) *',
  );
  const extracted = extractPgnEvaluations(root);
  assert.equal(extracted.startColor, 'black');
  assert.deepEqual(extracted.positions.map(point => point.ply), [2]);
  assert.deepEqual(extracted.positions.map(point => point.source), ['pgn']);
  assert.equal(extracted.moves[0]!.color, 'black');
});

test('analyzePgnTree builds a result from imported evals', () => {
  const { root } = parsePgnToTree(
    '{ [%eval 0.15] } 1. e4 { [%eval 0.2] } e5 { [%eval 0.0] } 2. Nf3 { [%eval 0.25] } *',
  );
  const result = analyzePgnTree(root);
  assert.equal(result.source, 'pgn');
  assert.equal(result.status, 'complete');
  assert.equal(result.moves.length, 3);
  const rootScore = result.moves[0]!.before?.score;
  assert.ok(rootScore && 'cp' in rootScore);
  assert.equal(rootScore.cp, 15);
  const blackScore = result.moves[1]!.after?.score;
  assert.ok(blackScore && 'cp' in blackScore);
  assert.equal(blackScore.cp, 0);
  assert.equal(result.players.white.acpl, 0);
  assert.equal(result.players.black.acpl, 0);
});

test('analyzePgnTree reports empty when no %eval comments exist', () => {
  const { root } = parsePgnToTree('1. e4 e5 *');
  const result = analyzePgnTree(root);
  assert.equal(result.source, 'none');
  assert.equal(result.status, 'empty');
  assert.equal(result.positions.length, 0);
  assert.equal(result.players.white.accuracy, undefined);
});


test('analyzeTree merges engine evals with PGN evals, preferring PGN', () => {
  const { root } = parsePgnToTree('1. e4 { [%eval 0.2] } e5 *');
  const result = analyzeTree(
    root,
    [
      { ply: 0, score: { cp: -10 }, depth: 12, source: 'engine' },
      { ply: 1, score: { cp: 999 }, depth: 12, source: 'engine' },
      { ply: 2, score: { mate: 3 }, depth: 14, bestmove: 'g8f6', source: 'engine' },
    ],
    'running',
  );
  assert.equal(result.source, 'mixed');
  assert.equal(result.status, 'running');
  assert.equal(result.positions.length, 3);
  assert.deepEqual(result.moves[0]!.before?.score, { cp: -10 });
  assert.deepEqual(result.moves[0]!.after?.score, { cp: 20 });
  assert.deepEqual(result.moves[1]!.after?.score, { mate: 3 });
});

test('analyzeTree reports engine-only evals and infers completion', () => {
  const { root } = parsePgnToTree('1. e4 e5 *');
  const result = analyzeTree(root, [
    { ply: 0, score: { cp: 15 }, source: 'engine' },
    { ply: 1, score: { cp: 30 }, source: 'engine' },
    { ply: 2, score: { cp: 20 }, source: 'engine' },
  ]);
  assert.equal(result.source, 'engine');
  assert.equal(result.status, 'complete');
});
