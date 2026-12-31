import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyStatisticsFilter,
  openingFilterOptions,
  validVariationForFamily,
} from '../src/analysis/playerStatisticsFilter';
import {
  aggregatePlayerMetrics,
  ratingDifferenceOf,
  type NormalizedGameMetrics,
} from '../src/analysis/playerMetrics';
import {
  DEFAULT_STATISTICS_SETTINGS,
  describeRatingFilter,
  matchesRatingFilter,
  ratingCategory,
  validateRatingFilter,
  type RatingFilter,
} from '../src/analysis/statisticsSettings';

const preset = (id: Parameters<typeof ratingCategory>[0] extends never ? never : string) =>
  ({ kind: 'preset', preset: id }) as RatingFilter;

// ------------------------------------------------------------------- presets

test('ratingCategory partitions every difference exactly once', () => {
  assert.equal(ratingCategory(-1000), 'muchLower');
  assert.equal(ratingCategory(-300), 'muchLower');
  assert.equal(ratingCategory(-299), 'lower');
  assert.equal(ratingCategory(-100), 'lower');
  assert.equal(ratingCategory(-99), 'similar');
  assert.equal(ratingCategory(0), 'similar');
  assert.equal(ratingCategory(99), 'similar');
  assert.equal(ratingCategory(100), 'higher');
  assert.equal(ratingCategory(299), 'higher');
  assert.equal(ratingCategory(300), 'muchHigher');
  assert.equal(ratingCategory(1000), 'muchHigher');
});

test('every preset matches its documented boundaries', () => {
  const cases: Array<[string, number, boolean]> = [
    ['all', -9999, true],
    ['muchLower', -300, true],
    ['muchLower', -299, false],
    ['lower', -299, true],
    ['lower', -100, true],
    ['lower', -300, false],
    ['lower', -99, false],
    ['similar', -99, true],
    ['similar', 99, true],
    ['similar', 100, false],
    ['higher', 100, true],
    ['higher', 299, true],
    ['higher', 300, false],
    ['muchHigher', 300, true],
    ['muchHigher', 299, false],
    ['anyLower', -100, true],
    ['anyLower', -99, false],
    ['anyLower', -500, true],
    ['anyHigher', 100, true],
    ['anyHigher', 99, false],
    ['anyHigher', 500, true],
  ];
  for (const [id, difference, expected] of cases) {
    assert.equal(
      matchesRatingFilter(difference, preset(id)),
      expected,
      `${id} at ${difference}`,
    );
  }
});

test('missing ratings match only the unrestricted preset', () => {
  assert.equal(matchesRatingFilter(null, preset('all')), true);
  assert.equal(matchesRatingFilter(undefined, preset('all')), true);
  assert.equal(matchesRatingFilter(null, preset('similar')), false);
  assert.equal(matchesRatingFilter(null, null), true);
  assert.equal(matchesRatingFilter(50, null), true);
});

test('custom operators compare against the difference as documented', () => {
  const between: RatingFilter = { kind: 'custom', operator: 'between', minElo: -50, maxElo: 120 };
  assert.equal(matchesRatingFilter(-50, between), true);
  assert.equal(matchesRatingFilter(120, between), true);
  assert.equal(matchesRatingFilter(-51, between), false);
  assert.equal(matchesRatingFilter(121, between), false);

  const atLeast: RatingFilter = { kind: 'custom', operator: 'atLeast', minElo: 150, maxElo: null };
  assert.equal(matchesRatingFilter(150, atLeast), true);
  assert.equal(matchesRatingFilter(149, atLeast), false);

  const atMost: RatingFilter = { kind: 'custom', operator: 'atMost', minElo: null, maxElo: -200 };
  assert.equal(matchesRatingFilter(-200, atMost), true);
  assert.equal(matchesRatingFilter(-199, atMost), false);

  const greaterThan: RatingFilter = { kind: 'custom', operator: 'greaterThan', minElo: 99, maxElo: null };
  assert.equal(matchesRatingFilter(99, greaterThan), false, 'strictly greater excludes equality');
  assert.equal(matchesRatingFilter(100, greaterThan), true);

  const lessThan: RatingFilter = { kind: 'custom', operator: 'lessThan', minElo: null, maxElo: -99 };
  assert.equal(matchesRatingFilter(-99, lessThan), false);
  assert.equal(matchesRatingFilter(-100, lessThan), true);
});

test('custom validation rejects swapped bounds, missing and fractional values', () => {
  assert.match(
    validateRatingFilter({ kind: 'custom', operator: 'between', minElo: 100, maxElo: -100 }) ?? '',
    /Minimum cannot exceed/,
  );
  assert.equal(
    validateRatingFilter({ kind: 'custom', operator: 'between', minElo: -100, maxElo: 100 }),
    null,
  );
  assert.match(
    validateRatingFilter({ kind: 'custom', operator: 'between', minElo: null, maxElo: 100 }) ?? '',
    /required/,
  );
  assert.match(
    validateRatingFilter({ kind: 'custom', operator: 'atLeast', minElo: 10.5, maxElo: null }) ?? '',
    /whole/,
  );
  assert.match(
    validateRatingFilter({ kind: 'custom', operator: 'greaterThan', minElo: null, maxElo: null }) ?? '',
    /required/,
  );
  assert.equal(validateRatingFilter({ kind: 'preset', preset: 'higher' }), null);
});

test('describeRatingFilter renders header text including negative ranges', () => {
  assert.equal(describeRatingFilter(preset('all')), 'All opponents');
  assert.equal(describeRatingFilter(preset('muchHigher')), 'Much higher (≥ +300 Elo)');
  assert.equal(describeRatingFilter(preset('muchLower')), 'Much lower (≤ -300 Elo)');
  assert.equal(describeRatingFilter(preset('similar')), 'Similar (-99 to +99 Elo)');
  assert.equal(
    describeRatingFilter({ kind: 'custom', operator: 'between', minElo: -50, maxElo: 120 }),
    'Between -50 and +120 Elo',
  );
  assert.equal(
    describeRatingFilter({ kind: 'custom', operator: 'atLeast', minElo: 150, maxElo: null }),
    'At least +150 Elo',
  );
});

// ------------------------------------------------------------------ filtering

const emptyCounts = () => ({ inaccuracy: 0, mistake: 0, blunder: 0 });

function record(overrides: Partial<NormalizedGameMetrics> = {}): NormalizedGameMetrics {
  return {
    gameId: 'g',
    color: 'white',
    result: '1-0',
    date: '2024.01.01',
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
    volatility: {},
    maxSwing: {},
    reachedWinAdvantage: false,
    reachedDisadvantage: false,
    ...overrides,
  };
}

const sicilian = (variation: string | null): NormalizedGameMetrics['opening'] => ({
  eco: 'B90',
  name: variation ? `Sicilian Defense: ${variation}` : 'Sicilian Defense',
  family: 'Sicilian Defense',
  variation,
  ply: 4,
});

test('ratingDifferenceOf is opponent minus player, null when either is missing', () => {
  assert.equal(ratingDifferenceOf(record({ playerRating: 2000, opponentRating: 2300 })), 300);
  assert.equal(ratingDifferenceOf(record({ playerRating: 2000, opponentRating: null })), null);
  assert.equal(ratingDifferenceOf(record({ playerRating: null, opponentRating: 2000 })), null);
});

test('colour + rating + opening filters combine and count exclusions per stage', () => {
  const records = [
    record({ gameId: 'keep', opponentRating: 2600, opening: sicilian('Najdorf Variation') }),
    record({ gameId: 'wrong-color', color: 'black', opponentRating: 2600, opening: sicilian('Najdorf Variation') }),
    record({ gameId: 'missing-rating', opponentRating: null, opening: sicilian('Najdorf Variation') }),
    record({ gameId: 'too-low', opponentRating: 2300, opening: sicilian('Najdorf Variation') }),
    record({ gameId: 'wrong-variation', opponentRating: 2600, opening: sicilian('Kan Variation') }),
  ];
  const { records: kept, coverage } = applyStatisticsFilter(records, {
    color: 'white',
    opponentRating: preset('muchHigher'),
    openingFamily: 'Sicilian Defense',
    openingVariation: 'Najdorf Variation',
  });
  assert.deepEqual(kept.map(r => r.gameId), ['keep']);
  assert.equal(coverage.total, 5);
  assert.equal(coverage.excludedByColor, 1);
  assert.equal(coverage.excludedByRating, 1);
  assert.equal(coverage.excludedByMissingRating, 1);
  assert.equal(coverage.excludedByOpening, 1);
  assert.equal(coverage.kept, 1);
  // Input records are not mutated or consumed.
  assert.equal(records.length, 5);
});

test('the no-variation sentinel selects only variation-less openings', () => {
  const records = [
    record({ gameId: 'najdorf', opening: sicilian('Najdorf Variation') }),
    record({ gameId: 'plain', opening: sicilian(null) }),
    record({ gameId: 'none', opening: null }),
  ];
  const { records: kept } = applyStatisticsFilter(records, {
    openingFamily: 'Sicilian Defense',
    openingVariation: '',
  });
  assert.deepEqual(kept.map(r => r.gameId), ['plain']);
});

test('unrestricted filters keep every record, including unrated ones', () => {
  const records = [record({ opponentRating: null }), record({})];
  const { records: kept, coverage } = applyStatisticsFilter(records, {
    opponentRating: preset('all'),
  });
  assert.equal(kept.length, 2);
  assert.equal(coverage.excludedByMissingRating, 0);
});

test('cascade options derive families and variations from identified openings', () => {
  const options = openingFilterOptions([
    record({ opening: sicilian('Najdorf Variation') }),
    record({ opening: sicilian('Kan Variation') }),
    record({ opening: sicilian(null) }),
    record({
      opening: { eco: 'A10', name: 'English Opening', family: 'English Opening', variation: null, ply: 2 },
    }),
    record({ opening: null }),
  ]);
  assert.deepEqual(options, [
    { family: 'English Opening', variations: [], hasNoVariation: true },
    {
      family: 'Sicilian Defense',
      variations: ['Kan Variation', 'Najdorf Variation'],
      hasNoVariation: true,
    },
  ]);
});

test('changing family clears a variation that does not belong to it', () => {
  const options = openingFilterOptions([
    record({ opening: sicilian('Najdorf Variation') }),
    record({
      opening: { eco: 'A10', name: 'English Opening', family: 'English Opening', variation: null, ply: 2 },
    }),
  ]);
  assert.equal(validVariationForFamily(options, 'Sicilian Defense', 'Najdorf Variation'), 'Najdorf Variation');
  assert.equal(validVariationForFamily(options, 'English Opening', 'Najdorf Variation'), null);
  assert.equal(validVariationForFamily(options, 'English Opening', ''), '');
  assert.equal(validVariationForFamily(options, null, 'Najdorf Variation'), null);
});

test('conversion aliases mirror the Phase 2 counts exactly', () => {
  const aggregate = aggregatePlayerMetrics(
    [
      record({ reachedWinAdvantage: true, outcome: 'win' }),
      record({ reachedWinAdvantage: true, reachedDisadvantage: true, outcome: 'draw' }),
      record({ reachedDisadvantage: true, outcome: 'loss' }),
    ],
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.deepEqual(aggregate.conversion.advantageConversion, {
    wins: 1,
    draws: 1,
    losses: 0,
    total: 2,
    percentage: 50,
  });
  assert.deepEqual(aggregate.conversion.comeback, {
    wins: 0,
    draws: 1,
    losses: 1,
    total: 2,
    percentage: 50,
  });
  assert.equal(aggregate.conversion.conversionRate, 50);
});
