import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  aggregateTimeSeries,
  parsePgnDateParts,
  timeBucketKey,
} from '../src/analysis/timeSeries';
import type { NormalizedGameMetrics } from '../src/analysis/playerMetrics';
import { DEFAULT_STATISTICS_SETTINGS } from '../src/analysis/statisticsSettings';

test('parsePgnDateParts keeps recorded precision and rejects unknowns', () => {
  assert.deepEqual(parsePgnDateParts('2024.06.15'), { year: 2024, month: 6, day: 15 });
  assert.deepEqual(parsePgnDateParts('2024.06'), { year: 2024, month: 6 });
  assert.deepEqual(parsePgnDateParts('2024'), { year: 2024 });
  assert.deepEqual(parsePgnDateParts('2024-06-15'), { year: 2024, month: 6, day: 15 });
  assert.equal(parsePgnDateParts('????.??.??'), null);
  assert.equal(parsePgnDateParts('2024.??.??')?.month, undefined);
  assert.equal(parsePgnDateParts(null), null);
  assert.equal(parsePgnDateParts(''), null);
  assert.equal(parsePgnDateParts('2024.13.01'), null);
  assert.equal(parsePgnDateParts('2024.02.30'), null, 'February 30th does not exist');
  assert.equal(parsePgnDateParts('24.06.15'), null);
});

test('bucket keys respect date precision per granularity', () => {
  const full = parsePgnDateParts('2024.06.15')!;
  assert.equal(timeBucketKey(full, 'day')?.label, '2024-06-15');
  assert.equal(timeBucketKey(full, 'month')?.label, '2024-06');
  assert.equal(timeBucketKey(full, 'year')?.label, '2024');

  const monthOnly = parsePgnDateParts('2024.06')!;
  assert.equal(timeBucketKey(monthOnly, 'day'), null);
  assert.equal(timeBucketKey(monthOnly, 'week'), null);
  assert.equal(timeBucketKey(monthOnly, 'month')?.label, '2024-06');

  const yearOnly = parsePgnDateParts('2024')!;
  assert.equal(timeBucketKey(yearOnly, 'month'), null);
  assert.equal(timeBucketKey(yearOnly, 'year')?.label, '2024');
});

test('ISO weeks handle week-year boundaries correctly', () => {
  // 2019-12-30 (Monday) belongs to ISO week 1 of 2020.
  assert.equal(timeBucketKey(parsePgnDateParts('2019.12.30')!, 'week')?.label, '2020-W01');
  // 2021-01-01 (Friday) belongs to ISO week 53 of 2020.
  assert.equal(timeBucketKey(parsePgnDateParts('2021.01.01')!, 'week')?.label, '2020-W53');
  // 2021-01-04 (Monday) opens ISO week 1 of 2021.
  assert.equal(timeBucketKey(parsePgnDateParts('2021.01.04')!, 'week')?.label, '2021-W01');
  // Chronological order is by Monday, so W53 precedes the next W01.
  const w53 = timeBucketKey(parsePgnDateParts('2021.01.01')!, 'week')!;
  const w01 = timeBucketKey(parsePgnDateParts('2021.01.04')!, 'week')!;
  assert.ok(w53.sortKey < w01.sortKey);
});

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
    accuracy: 80,
    opponentAccuracy: 70,
    relativeAccuracy: 10,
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

test('buckets aggregate independently with their own sample sizes', () => {
  const series = aggregateTimeSeries(
    [
      record({ date: '2024.01.10', accuracy: 80 }),
      record({ date: '2024.01.20', accuracy: 90 }),
      record({ date: '2024.02.05', accuracy: 60 }),
      // January game below the accuracy coverage threshold: counted in the
      // bucket's games, excluded from its accuracy mean.
      record({ date: '2024.01.25', accuracy: 100, evaluatedPlies: 40, coveragePct: 40 }),
    ],
    'month',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(series.unbucketedCount, 0);
  assert.equal(series.bucketedGames, 4);
  assert.deepEqual(series.buckets.map(b => b.label), ['2024-01', '2024-02']);
  assert.equal(series.buckets[0]!.aggregate.games, 3);
  assert.equal(series.buckets[0]!.aggregate.accuracy.n, 2);
  assert.equal(series.buckets[0]!.aggregate.accuracy.value, 85);
  assert.equal(series.buckets[1]!.aggregate.accuracy.value, 60);
});

test('partial and unknown dates bucket only at compatible granularities', () => {
  const records = [
    record({ date: '2024' }),
    record({ date: '2024.03' }),
    record({ date: '2024.03.11' }),
    record({ date: '????.??.??' }),
    record({ date: null }),
  ];
  const byYear = aggregateTimeSeries(records, 'year', DEFAULT_STATISTICS_SETTINGS);
  assert.equal(byYear.unbucketedCount, 2);
  assert.equal(byYear.buckets[0]!.aggregate.games, 3);

  const byMonth = aggregateTimeSeries(records, 'month', DEFAULT_STATISTICS_SETTINGS);
  assert.equal(byMonth.unbucketedCount, 3, 'year-only joins the unbucketed at month level');
  assert.equal(byMonth.buckets.length, 1);
  assert.equal(byMonth.buckets[0]!.aggregate.games, 2);

  const byDay = aggregateTimeSeries(records, 'day', DEFAULT_STATISTICS_SETTINGS);
  assert.equal(byDay.unbucketedCount, 4);
  assert.equal(byDay.buckets[0]!.aggregate.games, 1);
});

test('empty buckets are omitted and ordering is chronological', () => {
  const series = aggregateTimeSeries(
    [record({ date: '2024.03.01' }), record({ date: '2023.12.01' })],
    'month',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.deepEqual(series.buckets.map(b => b.label), ['2023-12', '2024-03']);
});

test('a bucket with games but no qualifying accuracy stays present with undefined value', () => {
  const series = aggregateTimeSeries(
    [record({ evaluatedPlies: 10, coveragePct: 10, accuracy: 95 })],
    'month',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(series.buckets.length, 1);
  assert.equal(series.buckets[0]!.aggregate.games, 1);
  assert.equal(series.buckets[0]!.aggregate.accuracy.value, undefined);
  assert.equal(series.buckets[0]!.aggregate.accuracy.n, 0);
});

test('weekly buckets group by ISO week across month boundaries', () => {
  const series = aggregateTimeSeries(
    [
      record({ date: '2024.01.29' }), // Monday, ISO 2024-W05
      record({ date: '2024.02.02' }), // Friday, same ISO week
      record({ date: '2024.02.05' }), // Monday, ISO 2024-W06
    ],
    'week',
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.deepEqual(series.buckets.map(b => b.label), ['2024-W05', '2024-W06']);
  assert.equal(series.buckets[0]!.aggregate.games, 2);
});
