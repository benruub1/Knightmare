import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildEvalSeries,
  cpToWinningProbability,
  playerPovSeries,
  reachesThreshold,
  seriesVolatility,
  type SeriesCheckpoint,
} from '../src/analysis/evalSeries';
import { qualifiesForCoverage } from '../src/analysis/statisticsSettings';

const series = (values: readonly (number | null)[], startPly = 0) =>
  buildEvalSeries(
    values.flatMap((cp, index) =>
      cp === null ? [] : [{ ply: startPly + index, cp, mate: null }],
    ),
    'white',
  );

test('missing evaluations stay missing and are never zero', () => {
  const built = series([100, null, -50]);
  assert.equal(built.get(0), 100);
  assert.equal(built.has(1), false);
  assert.equal(built.get(2), -50);
});

test('clamps centipawns and converts mate scores to ±1000', () => {
  const built = buildEvalSeries(
    [
      { ply: 0, cp: 5000, mate: null },
      { ply: 1, cp: null, mate: 3 },
      { ply: 2, cp: null, mate: -2 },
      { ply: 3, cp: -5000, mate: null },
    ],
    'white',
  );
  assert.equal(built.get(0), 1000);
  assert.equal(built.get(1), 1000);
  assert.equal(built.get(2), -1000);
  assert.equal(built.get(3), -1000);
});

test('terminal mate 0 takes its sign from the side to move', () => {
  const mated: SeriesCheckpoint[] = [{ ply: 1, cp: null, mate: 0 }];
  // White starts, so at ply 1 Black is to move and mated: White delivered
  // mate, which is +1000 from White's perspective. The mirror case
  // (Black starts) puts White to move and mated at ply 1: -1000.
  assert.equal(buildEvalSeries(mated, 'white').get(1), 1000);
  assert.equal(buildEvalSeries(mated, 'black').get(1), -1000);
});

test('player POV flips the sign for Black and is unchanged for White', () => {
  const built = series([100, -200]);
  assert.equal(playerPovSeries(built, 'white').get(1), -200);
  assert.equal(playerPovSeries(built, 'black').get(0), -100);
  assert.equal(playerPovSeries(built, 'black').get(1), 200);
});

test('centipawns transform to winning probability with the logistic curve', () => {
  assert.equal(cpToWinningProbability(0), 0.5);
  assert.ok(Math.abs(cpToWinningProbability(100) - 1 / (1 + Math.exp(-0.368208))) < 1e-12);
  assert.ok(cpToWinningProbability(200) > cpToWinningProbability(100));
  assert.ok(Math.abs(cpToWinningProbability(100) + cpToWinningProbability(-100) - 1) < 1e-12);
});

test('volatility is mean absolute WP change and never differences across a missing ply', () => {
  const built = series([0, 100, null, 1000]);
  const result = seriesVolatility(built);
  const expected = Math.abs(cpToWinningProbability(100) - cpToWinningProbability(0));
  assert.equal(result.pairs, 1);
  assert.ok(Math.abs(result.average! - expected) < 1e-12);
  assert.equal(result.maxSwing, 100, 'max swing remains a diagnostic centipawn value');
});

test('volatility honours the later-ply scope predicate', () => {
  const built = series([0, 10, 30, 90]);
  const op = (ply: number) => ply >= 2;
  const result = seriesVolatility(built, op);
  const pair = (from: number, to: number) =>
    Math.abs(cpToWinningProbability(to) - cpToWinningProbability(from));
  assert.equal(result.pairs, 2);
  assert.ok(
    Math.abs(result.average! - (pair(10, 30) + pair(30, 90)) / 2) < 1e-12,
  );
  assert.equal(result.maxSwing, 60);
});

test('volatility of a single evaluation or none is undefined, not zero', () => {
  assert.equal(seriesVolatility(series([42])).average, undefined);
  assert.equal(seriesVolatility(series([])).pairs, 0);
});

test('a threshold touch needs the full consecutive persistence run', () => {
  const built = series([0, 300, 350, 400]);
  assert.equal(reachesThreshold(built, 300, 3, 'above'), true);
  assert.equal(reachesThreshold(built, 300, 4, 'above'), false);
});

test('a missing ply breaks a persistence run (no bridging)', () => {
  const built = series([300, 400, null, 500, 600]);
  assert.equal(reachesThreshold(built, 300, 3, 'above'), false);
  assert.equal(reachesThreshold(built, 300, 2, 'above'), true);
});

test('dropping back inside the threshold breaks the run', () => {
  const built = series([300, 400, 100, 500, 600]);
  assert.equal(reachesThreshold(built, 300, 3, 'above'), false);
});

test('below-threshold (comeback) touches mirror the winning rule', () => {
  const built = series([-300, -400, -500, 0]);
  assert.equal(reachesThreshold(built, -300, 3, 'below'), true);
  // Exactly at the threshold counts on both sides.
  assert.equal(reachesThreshold(series([-300]), -300, 1, 'below'), true);
  assert.equal(reachesThreshold(series([300]), 300, 1, 'above'), true);
});

test('coverage qualification is strictly greater than the threshold', () => {
  assert.equal(qualifiesForCoverage(50, 100, 50), false, 'exactly 50% is not enough');
  assert.equal(qualifiesForCoverage(51, 100, 50), true);
  assert.equal(qualifiesForCoverage(80, 100, 80), false, 'exactly 80% is not enough');
  assert.equal(qualifiesForCoverage(81, 100, 80), true);
  assert.equal(qualifiesForCoverage(0, 100, 50), false);
  assert.equal(qualifiesForCoverage(10, 0, 50), false);
  // Odd totals: 3 of 6 fails at >50%, 4 of 6 passes.
  assert.equal(qualifiesForCoverage(3, 6, 50), false);
  assert.equal(qualifiesForCoverage(4, 6, 50), true);
});
