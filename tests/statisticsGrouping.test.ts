import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  aggregateGroups,
  EXPLORE_METRICS,
  exploreMetric,
} from '../src/analysis/statisticsGrouping';
import type { NormalizedGameMetrics } from '../src/analysis/playerMetrics';
import { DEFAULT_STATISTICS_SETTINGS } from '../src/analysis/statisticsSettings';

const emptyCounts = () => ({ inaccuracy: 0, mistake: 0, blunder: 0 });

function record(overrides: Partial<NormalizedGameMetrics> = {}): NormalizedGameMetrics {
  return {
    gameId: 'g',
    color: 'white',
    result: '1-0',
    date: '2024.01.15',
    outcome: 'win',
    selectedAnalysisId: 'a',
    engineProfileId: 'p',
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: true,
    revisionMatched: true,
    totalPositions: 100,
    evaluatedPlies: 100,
    coveragePct: 100,
    opening: null,
    playerMoves: 40,
    playerRating: 2200,
    opponentRating: 2200,
    phaseAccuracy: {},
    phaseRelativeAccuracy: {},
    phasesPresent: { opening: true, middlegame: true, endgame: false },
    counts: emptyCounts(),
    phaseCounts: { opening: emptyCounts(), middlegame: emptyCounts(), endgame: emptyCounts() },
    volatility: { overall: 20 },
    maxSwing: { overall: 100 },
    reachedWinAdvantage: false,
    reachedDisadvantage: false,
    ...overrides,
  };
}

test('outcome groups aggregate volatility only over qualifying games', () => {
  const { groups, ungroupedCount } = aggregateGroups(
    [
      record({ outcome: 'win', volatility: { overall: 10 } }),
      record({ outcome: 'win', volatility: { overall: 30 } }),
      record({ outcome: 'loss', volatility: { overall: 50 } }),
      // Below the volatility coverage threshold: in the group, not in the mean.
      record({ outcome: 'win', volatility: { overall: 999 }, evaluatedPlies: 40, coveragePct: 40 }),
    ],
    'outcome',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(ungroupedCount, 0);
  assert.deepEqual(groups.map(g => g.key), ['win', 'loss']);
  assert.equal(groups[0]!.aggregate.volatility.overall.value, 20);
  assert.equal(groups[0]!.aggregate.volatility.overall.n, 2);
  assert.equal(groups[0]!.aggregate.games, 3, 'below-threshold game still counts as a game');
  assert.equal(groups[1]!.aggregate.volatility.overall.value, 50);
});

test('colour groups keep natural order and only present colours', () => {
  const { groups } = aggregateGroups(
    [record({ color: 'black' }), record({ color: 'white' })],
    'colour',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.deepEqual(groups.map(g => g.key), ['white', 'black']);
});

test('opening groups sort by games and count ungrouped records', () => {
  const sicilian = {
    eco: 'B90',
    name: 'Sicilian Defense: Najdorf Variation',
    family: 'Sicilian Defense',
    variation: 'Najdorf Variation',
    ply: 6,
  };
  const english = {
    eco: 'A10',
    name: 'English Opening',
    family: 'English Opening',
    variation: null,
    ply: 2,
  };
  const { groups, ungroupedCount } = aggregateGroups(
    [
      record({ opening: english }),
      record({ opening: sicilian }),
      record({ opening: sicilian }),
      record({ opening: null }),
    ],
    'opening',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(ungroupedCount, 1);
  assert.deepEqual(groups.map(g => g.key), ['Sicilian Defense', 'English Opening']);
  assert.equal(groups[0]!.aggregate.games, 2);
});

test('rating-category groups exclude unrated games into the ungrouped count', () => {
  const { groups, ungroupedCount } = aggregateGroups(
    [
      record({ opponentRating: 2600 }), // +400 much higher
      record({ opponentRating: 2250 }), // +50 similar
      record({ opponentRating: null }),
    ],
    'ratingCategory',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(ungroupedCount, 1);
  assert.deepEqual(groups.map(g => g.key), ['similar', 'muchHigher']);
});

test('explore metric registry extracts values with sample sizes and engine flags', () => {
  const { groups } = aggregateGroups(
    [record({ outcome: 'win', reachedWinAdvantage: true })],
    'outcome',
    DEFAULT_STATISTICS_SETTINGS,
  );
  const aggregate = groups[0]!.aggregate;
  assert.equal(exploreMetric('winPct').engineDependent, false);
  assert.equal(exploreMetric('accuracy').engineDependent, true);
  assert.deepEqual(exploreMetric('winPct').extract(aggregate), { value: 100, n: 1 });
  assert.deepEqual(exploreMetric('conversion').extract(aggregate), { value: 100, n: 1 });
  assert.equal(exploreMetric('does-not-exist').id, 'accuracy', 'unknown ids fall back to accuracy');
  assert.ok(EXPLORE_METRICS.length >= 12);
});
