// Statistics Explorer architecture and behavior tests:
// - VariableRegistry metadata completeness
// - CompatibilityResolver decisions and explicit unsupported explanations
// - AggregationEngine Level 1, representative Level 2 and Level 3 rules
// - ChartConfigBuilder labels/units/percentage formatting/tooltips
// - ChartRenderer via the shared SVG primitives (no charting dependency)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { NormalizedGameMetrics, PlayerMoveObservation } from '../src/analysis/playerMetrics';
import { aggregatePlayerMetrics } from '../src/analysis/playerMetrics';
import {
  DEFAULT_STATISTICS_SETTINGS,
  resolveStatisticsSettings,
} from '../src/analysis/statisticsSettings';
import { DEFAULT_DATE_GRANULARITY, groupByOptionsFor, resolveCompatibility } from '../src/analysis/explorer/compatibility';
import { aggregateExplorer } from '../src/analysis/explorer/aggregation';
import { buildExplorerChart } from '../src/analysis/explorer/chartConfig';
import { renderExplorerChart } from '../src/analysis/explorer/chartRenderer';
import {
  EMPTY_EXPLORER_FILTERS,
  filterExplorerRecords,
} from '../src/analysis/explorer/filters';
import { CHART_TYPE_LABELS, type ChartType } from '../src/analysis/explorer/types';
import {
  RATING_DIFFERENCE_CATEGORIES,
  VARIABLE_REGISTRY,
  getVariable,
} from '../src/analysis/explorer/variables';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
if (!('document' in globalThis)) {
  (globalThis as Record<string, unknown>).document = dom.window.document;
}
const document = dom.window.document;

const settings = resolveStatisticsSettings();
const zeroCounts = () => ({ inaccuracy: 0, mistake: 0, blunder: 0 });

function record(overrides: Partial<NormalizedGameMetrics> = {}): NormalizedGameMetrics {
  return {
    gameId: 'g1',
    color: 'white',
    result: '1-0',
    date: '2024.01.15',
    outcome: 'win',
    selectedAnalysisId: 'a1',
    engineProfileId: 'p1',
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: true,
    revisionMatched: true,
    playerRating: 2200,
    opponentRating: 2200,
    totalPositions: 100,
    evaluatedPlies: 100,
    coveragePct: 100,
    opening: null,
    playerMoves: 40,
    accuracy: 80,
    opponentAccuracy: 80,
    relativeAccuracy: 100,
    acpl: 20,
    phaseAccuracy: {},
    phaseRelativeAccuracy: {},
    phasesPresent: { opening: true, middlegame: true, endgame: false },
    counts: zeroCounts(),
    phaseCounts: {
      opening: zeroCounts(),
      middlegame: zeroCounts(),
      endgame: zeroCounts(),
    },
    volatility: { overall: 0.05 },
    maxSwing: { overall: 100 },
    reachedWinAdvantage: false,
    reachedDisadvantage: false,
    phaseReachedWinAdvantage: { opening: false, middlegame: false, endgame: false },
    phaseReachedDisadvantage: { opening: false, middlegame: false, endgame: false },
    ...overrides,
  };
}

const move = (
  ply: number,
  piece: PlayerMoveObservation['piece'],
  overrides: Partial<PlayerMoveObservation> = {},
): PlayerMoveObservation => ({ ply, piece, ...overrides });

function explore(
  records: readonly NormalizedGameMetrics[],
  query: Parameters<typeof resolveCompatibility>[0],
  filters = { ...EMPTY_EXPLORER_FILTERS },
) {
  const resolution = resolveCompatibility(query);
  const result = aggregateExplorer(records, settings, resolution, filters);
  const config = buildExplorerChart(result, resolution);
  return { resolution, result, config };
}

const renderContainer = (): HTMLElement => {
  const el = document.createElement('div');
  document.body.append(el);
  return el;
};

// --------------------------------------------------------------- registry

test('explorer registry declares complete metadata for every variable', () => {
  const expected = [
    'gameResult',
    'pieceMoved',
    'gameMoves',
    'accuracy',
    'volatility',
    'volatilityEffect',
    'conversion',
    'comeback',
    'rating',
    'ratingDifference',
    'gamePhase',
    'date',
    'colour',
    'castlingSide',
  ];
  assert.deepEqual(
    VARIABLE_REGISTRY.map(variable => variable.id),
    expected,
  );
  for (const variable of VARIABLE_REGISTRY) {
    assert.ok(variable.name.length > 0, `${variable.id} has a display name`);
    assert.ok(variable.description.length > 0, `${variable.id} has a description`);
    assert.ok(
      ['categorical', 'ordinal', 'numeric', 'temporal'].includes(variable.dataType),
      `${variable.id} data type`,
    );
    assert.ok(variable.observationLevels.length > 0, `${variable.id} observation level`);
    assert.ok(variable.availableAggregations.length > 0, `${variable.id} aggregations`);
    assert.ok(variable.supportedChartTypes.length > 0, `${variable.id} chart types`);
    assert.ok(
      ['measurable', 'derived', 'model-derived'].includes(variable.status),
      `${variable.id} measurable/derived status`,
    );
    assert.equal(typeof variable.specialCalculation, 'string', `${variable.id} special-calculation note`);
    assert.ok(variable.specialCalculation!.length > 0, `${variable.id} special-calculation requirement`);
    assert.ok(variable.roles.length > 0, `${variable.id} roles`);
  }
  assert.equal(getVariable('volatilityEffect')?.status, 'model-derived');
  assert.equal(getVariable('conversion')?.status, 'derived');
  assert.equal(getVariable('accuracy')?.status, 'derived');
  assert.equal(getVariable('gameResult')?.status, 'measurable');
  assert.equal(getVariable('gameResult')?.dataType, 'categorical');
  assert.equal(getVariable('ratingDifference')?.dataType, 'ordinal');
  assert.deepEqual(getVariable('ratingDifference')?.categoryOrder, RATING_DIFFERENCE_CATEGORIES);
  assert.deepEqual(getVariable('pieceMoved')?.observationLevels, ['move']);
  assert.equal(getVariable('date')?.dataType, 'temporal');
});

// ----------------------------------------------------------- resolver rules

test('resolver: categorical X × numeric Y supports bar and box with meaningful aggregations', () => {
  const bar = resolveCompatibility({ x: 'colour', y: 'accuracy' });
  assert.equal(bar.ok, true);
  assert.deepEqual(bar.availableChartTypes, ['bar', 'box']);
  assert.equal(bar.chartType, 'bar');
  assert.equal(bar.aggregation, 'average');
  assert.equal(bar.observationLevel, 'game');
  assert.deepEqual(bar.availableAggregations, ['average', 'median', 'count']);

  for (const aggregation of ['average', 'median', 'count'] as const) {
    const resolved = resolveCompatibility({ x: 'colour', y: 'gameMoves', aggregation });
    assert.equal(resolved.ok, true, aggregation);
    assert.equal(resolved.aggregation, aggregation);
  }
  const box = resolveCompatibility({ x: 'colour', y: 'accuracy', chartType: 'box' });
  assert.equal(box.ok, true);
  assert.equal(box.chartType, 'box');
  assert.equal(box.aggregation, 'none');
  assert.equal(box.aggregationRelevant, false);
  assert.match(box.notes.join(' '), /five-number summary/);
});

test('resolver: numeric × numeric is scatter-only with raw observations', () => {
  const resolved = resolveCompatibility({ x: 'accuracy', y: 'volatility' });
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.availableChartTypes, ['scatter']);
  assert.equal(resolved.chartType, 'scatter');
  assert.equal(resolved.aggregation, 'none');
  assert.equal(resolved.observationLevel, 'game');
  assert.match(resolved.notes.join(' '), /never connect/);

  const line = resolveCompatibility({ x: 'accuracy', y: 'volatility', chartType: 'line' });
  assert.equal(line.ok, false);
  assert.equal(line.error?.code, 'unsupported');
  assert.match(line.error?.message ?? '', /use a scatter plot/i);
  assert.ok(line.error?.suggestions.some(text => /Scatter/.test(text)));

  const aggregated = resolveCompatibility({ x: 'accuracy', y: 'volatility', aggregation: 'average' });
  assert.equal(aggregated.ok, false);
  assert.match(aggregated.error?.message ?? '', /not meaningful/);
});

test('resolver: Date × numeric defaults to a yearly line and supports granularity changes', () => {
  const resolved = resolveCompatibility({ x: 'date', y: 'accuracy' });
  assert.equal(resolved.ok, true);
  assert.equal(DEFAULT_DATE_GRANULARITY, 'year');
  assert.equal(resolved.dateGranularity, 'year');
  assert.equal(resolved.dateGranularityRelevant, true);
  assert.equal(resolved.chartType, 'line');
  assert.deepEqual(resolved.availableChartTypes, ['line', 'bar']);
  assert.deepEqual(resolved.availableAggregations, ['average', 'median', 'count']);

  const monthly = resolveCompatibility({
    x: 'date',
    y: 'accuracy',
    chartType: 'bar',
    aggregation: 'median',
    dateGranularity: 'month',
  });
  assert.equal(monthly.ok, true);
  assert.equal(monthly.dateGranularity, 'month');
  assert.equal(monthly.chartType, 'bar');
  assert.equal(monthly.aggregation, 'median');

  assert.equal(
    resolveCompatibility({ x: 'date', y: 'accuracy', chartType: 'scatter' }).ok,
    false,
  );
});

test('resolver: categorical × categorical offers stacked, 100% stacked and heatmap', () => {
  const resolved = resolveCompatibility({ x: 'ratingDifference', y: 'gameResult' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.chartType, 'stackedBar');
  assert.deepEqual(resolved.availableChartTypes, ['stackedBar', 'stacked100', 'heatmap']);
  assert.deepEqual(resolved.availableAggregations, ['count']);
  assert.equal(resolved.aggregationRelevant, false);

  for (const chartType of ['stackedBar', 'stacked100', 'heatmap'] as ChartType[]) {
    assert.equal(
      resolveCompatibility({ x: 'ratingDifference', y: 'gameResult', chartType }).ok,
      true,
      chartType,
    );
  }
  assert.equal(
    resolveCompatibility({ x: 'ratingDifference', y: 'gameResult', chartType: 'bar' }).ok,
    false,
  );
  const grouped = resolveCompatibility({
    x: 'ratingDifference',
    y: 'gameResult',
    groupBy: 'colour',
  });
  assert.equal(grouped.ok, false);
  assert.match(grouped.error?.message ?? '', /Group by is not available/);
});

test('resolver: single-variable distributions choose histogram, frequency bars or time series', () => {
  const numeric = resolveCompatibility({ x: 'accuracy' });
  assert.equal(numeric.ok, true);
  assert.deepEqual(numeric.availableChartTypes, ['histogram']);
  assert.equal(numeric.chartType, 'histogram');
  assert.equal(numeric.aggregation, 'count');

  const categorical = resolveCompatibility({ x: 'gameResult' });
  assert.equal(categorical.ok, true);
  assert.deepEqual(categorical.availableChartTypes, ['bar']);
  assert.equal(categorical.observationLevel, 'game');

  const moveCategorical = resolveCompatibility({ x: 'pieceMoved' });
  assert.equal(moveCategorical.ok, true);
  assert.equal(moveCategorical.observationLevel, 'move');

  const temporal = resolveCompatibility({ x: 'date' });
  assert.equal(temporal.ok, true);
  assert.deepEqual(temporal.availableChartTypes, ['line', 'bar']);
  assert.equal(temporal.chartType, 'line');
  assert.equal(temporal.dateGranularityRelevant, true);
  assert.equal(temporal.dateGranularity, 'year');

  const rejectedAgg = resolveCompatibility({ x: 'gameResult', aggregation: 'average' });
  assert.equal(rejectedAgg.ok, false);
  assert.match(rejectedAgg.error?.message ?? '', /counts observations/);
});

test('resolver: numeric X × categorical Y offers boxes, grouped bars and binned distributions', () => {
  const ungrouped = resolveCompatibility({ x: 'accuracy', y: 'pieceMoved' });
  assert.equal(ungrouped.ok, true);
  assert.equal(ungrouped.observationLevel, 'move');
  assert.equal(ungrouped.chartType, 'box');
  assert.deepEqual(ungrouped.availableChartTypes, [
    'box',
    'bar',
    'stackedBar',
    'stacked100',
    'heatmap',
  ]);
  assert.equal(ungrouped.aggregation, 'none');

  const grouped = resolveCompatibility({
    x: 'accuracy',
    y: 'pieceMoved',
    groupBy: 'colour',
  });
  assert.equal(grouped.ok, true);
  assert.deepEqual(grouped.availableChartTypes, ['bar', 'box']);
  assert.equal(grouped.chartType, 'bar');
  assert.equal(grouped.aggregation, 'average');
  assert.equal(
    resolveCompatibility({
      x: 'accuracy',
      y: 'pieceMoved',
      groupBy: 'colour',
      chartType: 'stackedBar',
    }).ok,
    false,
  );

  const binned = resolveCompatibility({ x: 'accuracy', y: 'pieceMoved', chartType: 'stacked100' });
  assert.equal(binned.ok, true);
  assert.equal(binned.aggregation, 'count');
});

test('resolver: Date × categorical offers stacked bars and proportion lines', () => {
  const resolved = resolveCompatibility({ x: 'date', y: 'gameResult' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.chartType, 'stackedBar');
  assert.deepEqual(resolved.availableChartTypes, ['stackedBar', 'stacked100', 'proportionLine']);
  assert.equal(resolved.aggregation, 'count');
  assert.equal(resolved.dateGranularityRelevant, true);

  const grouped = resolveCompatibility({ x: 'date', y: 'gameResult', groupBy: 'colour' });
  assert.equal(grouped.ok, false);
  assert.match(grouped.error?.message ?? '', /Group by is not available when X is Date/);
});

test('resolver: group-by only offers combinations that can be computed correctly', () => {
  const level2 = groupByOptionsFor('gamePhase', 'accuracy').map(variable => variable.id);
  assert.ok(level2.includes('colour'));
  assert.ok(level2.includes('pieceMoved'));
  assert.equal(level2.includes('date'), false, 'Date is not a grouping variable');

  const aggregateY = groupByOptionsFor('colour', 'conversion').map(variable => variable.id);
  assert.equal(aggregateY.includes('gameResult'), false);
  assert.equal(aggregateY.includes('pieceMoved'), false);
  assert.ok(aggregateY.includes('ratingDifference'));
  assert.ok(aggregateY.includes('castlingSide'));

  assert.deepEqual(groupByOptionsFor('pieceMoved', null), []);
  assert.deepEqual(groupByOptionsFor('colour', 'gameResult'), []);
});

test('resolver: Level 3 restrictions reject meaningless operations with explanations', () => {
  const gameResultAverage = resolveCompatibility({
    x: 'colour',
    y: 'gameResult',
    chartType: 'stackedBar',
    aggregation: 'average',
  });
  assert.equal(gameResultAverage.ok, false);
  assert.match(gameResultAverage.error?.message ?? '', /Game result is a categorical outcome/);
  assert.ok(gameResultAverage.error?.suggestions.length);

  const ratingSum = resolveCompatibility({
    x: 'colour',
    y: 'rating',
    chartType: 'bar',
    aggregation: 'sum',
  });
  assert.equal(ratingSum.ok, false);
  assert.match(ratingSum.error?.message ?? '', /Summing ratings is not meaningful/);

  const conversionAverage = resolveCompatibility({
    x: 'colour',
    y: 'conversion',
    chartType: 'bar',
    aggregation: 'average',
  });
  assert.equal(conversionAverage.ok, false);
  assert.match(conversionAverage.error?.message ?? '', /underlying counts|averaging percentages/);

  const volatilityAverage = resolveCompatibility({
    x: 'ratingDifference',
    y: 'volatilityEffect',
    chartType: 'bar',
    aggregation: 'average',
  });
  assert.equal(volatilityAverage.ok, false);
  assert.match(volatilityAverage.error?.message ?? '', /regression-derived/);

  const outcomeX = resolveCompatibility({ x: 'gameResult', y: 'conversion' });
  assert.equal(outcomeX.ok, false);
  assert.match(outcomeX.error?.message ?? '', /cannot be grouped by Game result|slicing by the outcome/);

  const outcomeGroup = resolveCompatibility({
    x: 'colour',
    y: 'comeback',
    groupBy: 'gameResult',
  });
  assert.equal(outcomeGroup.ok, false);
  assert.match(outcomeGroup.error?.message ?? '', /Game result cannot group/);

  const moveX = resolveCompatibility({ x: 'gamePhase', y: 'volatilityEffect' });
  assert.equal(moveX.ok, false);
  assert.match(moveX.error?.message ?? '', /computed from game-level counts or regression/);

  const mixedLevels = resolveCompatibility({ x: 'gameMoves', y: 'pieceMoved' });
  assert.equal(mixedLevels.ok, false);
  assert.match(mixedLevels.error?.message ?? '', /No shared observation level/);
  assert.ok(mixedLevels.error?.suggestions.some(text => /never mixed silently/.test(text)));
});

// ---------------------------------------------------- aggregation Level 1

test('Level 1: categorical X × numeric Y averages, medians and counts with missing values excluded', () => {
  const records = [
    record({ gameId: 'w1', color: 'white', accuracy: 80 }),
    record({ gameId: 'w2', color: 'white', accuracy: 100 }),
    record({ gameId: 'w3', color: 'white', accuracy: 20, evaluatedPlies: 10 }), // coverage gate
    record({ gameId: 'b1', color: 'black', accuracy: 50 }),
    record({ gameId: 'b2', color: 'black', accuracy: undefined }),
  ];
  const average = explore(records, { x: 'colour', y: 'accuracy' });
  assert.equal(average.result.ok, true);
  assert.deepEqual(average.result.categories, ['White', 'Black']);
  assert.deepEqual(average.result.groupedSeries[0]!.values, [90, 50]);
  assert.deepEqual(average.result.groupedSeries[0]!.ns, [2, 1]);
  assert.equal(average.result.candidateCount, 5);
  assert.equal(average.result.observationCount, 3);
  assert.equal(average.result.missingCount, 2);
  assert.equal(average.config.yLabel, 'Average Accuracy (%)');
  assert.match(average.config.summary, /3 games/);
  assert.match(average.config.summary, /2 excluded/);
  assert.match(average.config.groupedSeries[0]!.titles![0]!, /White: 90\.0% \(n=2\)/);

  const median = explore(records, {
    x: 'colour',
    y: 'accuracy',
    chartType: 'bar',
    aggregation: 'median',
  });
  assert.deepEqual(median.result.groupedSeries[0]!.values, [90, 50]);
  const three = explore(
    [record({ gameId: '1', accuracy: 80 }), record({ gameId: '2', accuracy: 100 }), record({ gameId: '3', accuracy: 90 })],
    { x: 'colour', y: 'accuracy', aggregation: 'median' },
  );
  assert.equal(three.result.groupedSeries[0]!.values[0], 90);

  const count = explore(records, { x: 'colour', y: 'accuracy', aggregation: 'count' });
  assert.deepEqual(count.result.groupedSeries[0]!.values, [2, 1]);
  assert.equal(count.config.yLabel, 'Accuracy (count)');
  assert.equal(count.config.formatValue(2), '2');
});

test('Level 1: numeric × numeric scatter places one point per observation and never connects', () => {
  const records = [
    record({ gameId: 'g1', accuracy: 80, volatility: { overall: 0.05 } }),
    record({ gameId: 'g2', accuracy: 95, volatility: { overall: 0.12 } }),
    record({ gameId: 'g3', accuracy: 70, volatility: { overall: 0.04 }, evaluatedPlies: 10 }),
  ];
  const { result, config } = explore(records, { x: 'accuracy', y: 'volatility' });
  assert.equal(result.ok, true);
  assert.equal(result.observationCount, 2);
  assert.equal(result.missingCount, 1);
  assert.equal(result.scatterSeries.length, 1);
  assert.equal(result.scatterSeries[0]!.points.length, 2);
  assert.deepEqual(
    result.scatterSeries[0]!.points.map(point => [point.x, point.y]),
    [
      [80, 0.05],
      [95, 0.12],
    ],
  );
  assert.equal(config.lines.length, 0);
  assert.deepEqual(config.domainX, [0, 100]);
  assert.match(config.xLabel, /Accuracy/);
  assert.match(config.yLabel, /Volatility/);
  assert.match(config.scatterSeries[0]!.points[0]!.title ?? '', /Accuracy: 80\.0%/);
  assert.match(config.scatterSeries[0]!.points[0]!.title ?? '', /game g1/);

  const container = renderContainer();
  renderExplorerChart(container, config);
  assert.equal(container.querySelectorAll('polyline').length, 0, 'scatter never draws connecting lines');
  assert.equal(container.querySelectorAll('circle').length, 2);
  container.remove();
});

test('Level 1: Date × numeric uses chronological buckets and default yearly granularity', () => {
  const records = [
    record({ gameId: '1', date: '2024.01.15', accuracy: 80 }),
    record({ gameId: '2', date: '2024.06.15', accuracy: 100 }),
    record({ gameId: '3', date: '2023.05.01', accuracy: 60 }),
    record({ gameId: '4', date: '2024', accuracy: 90 }), // year precision only
  ];
  const yearly = explore(records, { x: 'date', y: 'accuracy' });
  assert.equal(yearly.result.ok, true);
  assert.deepEqual(yearly.result.categories, ['2023', '2024']);
  assert.deepEqual(yearly.result.groupedSeries[0]!.values, [60, 90]);
  assert.deepEqual(yearly.result.groupedSeries[0]!.ns, [1, 3]);
  assert.equal(yearly.config.xLabel, 'Date (year)');

  const monthly = explore(records, {
    x: 'date',
    y: 'accuracy',
    dateGranularity: 'month',
  });
  assert.deepEqual(monthly.result.categories, ['2023-05', '2024-01', '2024-06']);
  assert.equal(monthly.result.missingCount, 1, 'year-only date excluded from monthly buckets');
  assert.equal(monthly.config.xLabel, 'Date (month)');

  const none = explore([record({ date: '2024' })], {
    x: 'date',
    y: 'accuracy',
    dateGranularity: 'month',
  });
  assert.equal(none.result.ok, false);
  assert.equal(none.result.message?.code, 'insufficient');
  assert.match(none.result.message?.message ?? '', /dates precise enough for month/);
  assert.ok(none.result.message?.suggestions.some(text => /coarser/.test(text)));
});

test('Level 1: categorical × categorical counts preserve natural category order and heatmaps', () => {
  const records = [
    record({ gameId: '1', color: 'black', outcome: 'loss', result: '1-0' }),
    record({ gameId: '2', color: 'white', outcome: 'win', result: '1-0' }),
    record({ gameId: '3', color: 'white', outcome: 'draw', result: '1/2-1/2' }),
    record({ gameId: '4', color: 'white', outcome: 'win', result: '1-0' }),
  ];
  const stacked = explore(records, { x: 'colour', y: 'gameResult' });
  assert.equal(stacked.result.ok, true);
  assert.deepEqual(stacked.result.categories, ['White', 'Black']);
  assert.deepEqual(
    stacked.result.groupedSeries.map(series => series.label),
    ['Win', 'Draw', 'Loss'],
  );
  assert.deepEqual(stacked.result.groupedSeries[0]!.values, [2, 0]);
  assert.deepEqual(stacked.result.groupedSeries[1]!.values, [1, 0]);
  assert.deepEqual(stacked.result.groupedSeries[2]!.values, [0, 1]);

  const heatmap = explore(records, { x: 'colour', y: 'gameResult', chartType: 'heatmap' });
  assert.equal(heatmap.result.ok, true);
  assert.deepEqual(heatmap.result.heatmap?.xCategories, ['White', 'Black']);
  assert.deepEqual(heatmap.result.heatmap?.yCategories, ['Win', 'Draw', 'Loss']);
  assert.deepEqual(
    heatmap.result.heatmap?.cells.map(cell => [cell.x, cell.y, cell.value]),
    [
      [0, 0, 2],
      [0, 1, 1],
      [1, 2, 1],
    ],
  );

  const ordered = explore(
    [
      record({ opponentRating: 2700 }),
      record({ opponentRating: 1700 }),
      record({ opponentRating: 2050 }),
      record({ opponentRating: 2200 }),
      record({ opponentRating: 2350 }),
    ],
    { x: 'ratingDifference', y: 'gameMoves' },
  );
  assert.deepEqual(ordered.result.categories, [...RATING_DIFFERENCE_CATEGORIES]);
});

test('Level 1: single-variable numeric, categorical and date distributions', () => {
  const numeric = explore(
    [record({ accuracy: 80 }), record({ accuracy: 90 }), record({ accuracy: 100 })],
    { x: 'accuracy' },
  );
  assert.equal(numeric.result.ok, true);
  assert.equal(numeric.result.chartType, 'histogram');
  assert.equal(
    numeric.result.groupedSeries[0]!.values.reduce<number>((sum, count) => sum + (count ?? 0), 0),
    3,
  );
  assert.equal(numeric.config.yLabel, 'Number of games');
  assert.ok(numeric.result.notes.some(note => /Automatic bins/.test(note)));

  const categorical = explore(
    [
      record({
        gameId: '1',
        moveObservations: [move(1, 'pawn'), move(3, 'knight'), move(5, 'pawn')],
      }),
    ],
    { x: 'pieceMoved' },
  );
  assert.equal(categorical.result.ok, true);
  assert.deepEqual(categorical.result.categories, ['Pawn', 'Knight']);
  assert.deepEqual(categorical.result.groupedSeries[0]!.values, [2, 1]);
  assert.equal(categorical.result.observationCount, 3);
  assert.equal(categorical.result.observationLevel, 'move');
  assert.ok(
    !categorical.result.notes.some(note => /Frequency bars count one observation per/.test(note)),
    'categorical frequency notes are not shown in Explorer',
  );

  const date = explore(
    [
      record({ gameId: '1', date: '2023.01.01' }),
      record({ gameId: '2', date: '2024.01.01' }),
      record({ gameId: '3', date: '2024.02.01' }),
    ],
    { x: 'date' },
  );
  assert.equal(date.result.ok, true);
  assert.deepEqual(date.result.categories, ['2023', '2024']);
  assert.deepEqual(date.result.groupedSeries[0]!.values, [1, 2]);
  assert.equal(date.config.xLabel, 'Date (year)');

  const container = renderContainer();
  renderExplorerChart(container, numeric.config);
  assert.ok(container.querySelector('.players__analytics-chart-svg'));
  container.remove();
});

// ---------------------------------------------------- aggregation Level 2

test('Level 2: numeric × categorical box plots show five-number summaries and omit tiny samples', () => {
  const records = [
    record({
      gameId: 'g1',
      moveObservations: [
        move(1, 'pawn', { accuracy: 70 }),
        move(3, 'pawn', { accuracy: 80 }),
        move(5, 'pawn', { accuracy: 90 }),
        move(7, 'knight', { accuracy: 60 }),
        move(9, 'knight', { accuracy: 70 }),
      ],
    }),
  ];
  const box = explore(records, { x: 'accuracy', y: 'pieceMoved' });
  assert.equal(box.result.ok, true);
  assert.equal(box.result.observationLevel, 'move');
  assert.deepEqual(box.result.categories, ['Pawn', 'Knight']);
  const pawn = box.result.boxes[0]!.boxes[0]!;
  assert.deepEqual(
    { min: pawn.min, q1: pawn.q1, median: pawn.median, q3: pawn.q3, max: pawn.max, n: pawn.n },
    { min: 70, q1: 75, median: 80, q3: 85, max: 90, n: 3 },
  );
  assert.equal(box.result.boxes[0]!.boxes[1], undefined);
  assert.equal(box.result.boxInsufficientCount, 1);
  assert.equal(box.config.yLabel, 'Accuracy (%)');
  assert.ok(box.result.notes.some(note => /omitted for having fewer than 3/.test(note)));

  const insufficient = explore(
    [record({ moveObservations: [move(1, 'pawn', { accuracy: 70 })] })],
    { x: 'accuracy', y: 'pieceMoved' },
  );
  assert.equal(insufficient.result.ok, false);
  assert.equal(insufficient.result.message?.code, 'insufficient');
  assert.match(insufficient.result.message?.message ?? '', /at least 3 observations/);
  assert.ok(insufficient.result.message?.suggestions.some(text => /Bar chart/.test(text)));
});

test('Level 2: grouped move-level accuracy grouped by colour produces separate series', () => {
  const records = [
    record({
      gameId: 'white-game',
      color: 'white',
      accuracy: 10, // deliberately different from move accuracies
      moveObservations: [
        move(1, 'pawn', { phase: 'opening', accuracy: 80 }),
        move(3, 'knight', { phase: 'opening', accuracy: 60 }),
        move(4, 'pawn', { phase: 'middlegame', accuracy: 90 }),
      ],
    }),
    record({
      gameId: 'black-game',
      color: 'black',
      outcome: 'loss',
      result: '0-1',
      accuracy: 20,
      moveObservations: [
        move(2, 'pawn', { phase: 'opening', accuracy: 50 }),
        move(4, 'knight', { phase: 'opening', accuracy: 70 }),
        move(6, 'pawn', { phase: 'middlegame', accuracy: 60 }),
      ],
    }),
  ];
  const { resolution, result, config } = explore(records, {
    x: 'gamePhase',
    y: 'accuracy',
    groupBy: 'colour',
  });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.observationLevel, 'move');
  assert.equal(result.observationLevel, 'move');
  assert.deepEqual(result.categories, ['Opening', 'Middlegame']);
  assert.deepEqual(
    result.groupedSeries.map(series => series.label),
    ['White', 'Black'],
  );
  assert.deepEqual(result.groupedSeries[0]!.values, [70, 90]);
  assert.deepEqual(result.groupedSeries[1]!.values, [60, 60]);
  assert.deepEqual(result.groupedSeries[0]!.ns, [2, 1]);
  assert.match(config.groupedSeries[0]!.titles![0]!, /Opening · White: 70\.0% \(n=2\)/);

  // Game-level accuracy by colour must use the game accuracy, not move accuracy.
  const gameLevel = explore(records, { x: 'colour', y: 'accuracy' });
  assert.equal(gameLevel.resolution.observationLevel, 'game');
  assert.deepEqual(gameLevel.result.groupedSeries[0]!.values, [10, 20]);
});

test('Level 2: numeric × categorical grouped bars and binned categorical distributions', () => {
  const records = [
    record({
      gameId: 'w1',
      color: 'white',
      moveObservations: [
        move(1, 'pawn', { accuracy: 70 }),
        move(3, 'pawn', { accuracy: 90 }),
      ],
    }),
    record({
      gameId: 'b1',
      color: 'black',
      outcome: 'loss',
      result: '0-1',
      moveObservations: [
        move(2, 'pawn', { accuracy: 50 }),
        move(4, 'knight', { accuracy: 80 }),
      ],
    }),
  ];
  const grouped = explore(records, { x: 'accuracy', y: 'pieceMoved', groupBy: 'colour' });
  assert.equal(grouped.result.ok, true);
  assert.deepEqual(grouped.result.categories, ['Pawn', 'Knight']);
  assert.deepEqual(
    grouped.result.groupedSeries.map(series => series.label),
    ['White', 'Black'],
  );
  assert.deepEqual(grouped.result.groupedSeries[0]!.values, [80, undefined]);
  assert.deepEqual(grouped.result.groupedSeries[1]!.values, [50, 80]);

  const binned = explore(records, {
    x: 'accuracy',
    y: 'pieceMoved',
    chartType: 'stackedBar',
  });
  assert.equal(binned.result.ok, true);
  assert.ok(binned.result.categories.length >= 1);
  const total = binned.result.groupedSeries.reduce<number>(
    (sum, series) =>
      sum + series.values.reduce<number>((inner, value) => inner + (value ?? 0), 0),
    0,
  );
  assert.equal(total, 4, 'all four move observations counted into bins');
  assert.equal(binned.config.yLabel, 'Number of moves');

  const heatmap = explore(records, {
    x: 'accuracy',
    y: 'pieceMoved',
    chartType: 'heatmap',
  });
  assert.equal(heatmap.result.ok, true);
  assert.equal(
    heatmap.result.heatmap?.cells.reduce((sum, cell) => sum + cell.value, 0),
    4,
  );
});

test('Level 2: Date × categorical stacked bars and proportion lines use per-bucket shares', () => {
  const records = [
    record({ gameId: '1', date: '2024.01.15', outcome: 'win', result: '1-0' }),
    record({ gameId: '2', date: '2024.02.15', outcome: 'loss', result: '1-0' }),
    record({ gameId: '3', date: '2023.03.15', outcome: 'draw', result: '1/2-1/2' }),
  ];
  const stacked = explore(records, { x: 'date', y: 'gameResult' });
  assert.equal(stacked.result.ok, true);
  assert.deepEqual(stacked.result.categories, ['2023', '2024']);
  assert.deepEqual(
    stacked.result.groupedSeries.map(series => series.label),
    ['Win', 'Draw', 'Loss'],
  );
  assert.deepEqual(stacked.result.groupedSeries[0]!.values, [0, 1]);
  assert.deepEqual(stacked.result.groupedSeries[1]!.values, [1, 0]);
  assert.deepEqual(stacked.result.groupedSeries[2]!.values, [0, 1]);

  const proportions = explore(records, {
    x: 'date',
    y: 'gameResult',
    chartType: 'proportionLine',
  });
  assert.equal(proportions.result.ok, true);
  assert.equal(proportions.config.domain?.[0], 0);
  assert.equal(proportions.config.domain?.[1], 100);
  const winSeries = proportions.result.groupedSeries.find(series => series.label === 'Win')!;
  assert.deepEqual(winSeries.values, [0, 50]);
  const drawSeries = proportions.result.groupedSeries.find(series => series.label === 'Draw')!;
  assert.deepEqual(drawSeries.values, [100, 0]);
  assert.equal(proportions.config.formatValue(50), '50.0%');
  assert.match(proportions.config.yLabel, /%/);

  const stacked100 = explore(records, {
    x: 'date',
    y: 'gameResult',
    chartType: 'stacked100',
  });
  assert.equal(stacked100.config.formatAxisValue(100), '100%');
  assert.match(stacked100.config.yLabel, /Share of games \(%\)/);
});

// ---------------------------------------------------- aggregation Level 3

test('Level 3: grouped conversion and comeback rates recompute counts per group', () => {
  const records = [
    // White: one qualifying conversion (win); two non-threshold games excluded
    // from the denominator rather than counted as 0% conversions.
    record({ gameId: 'w-win', color: 'white', outcome: 'win', result: '1-0', reachedWinAdvantage: true }),
    record({ gameId: 'w-a', color: 'white', outcome: 'loss', result: '0-1', reachedWinAdvantage: false }),
    record({ gameId: 'w-b', color: 'white', outcome: 'draw', result: '1/2-1/2', reachedWinAdvantage: false }),
    // Black: one win and one loss at the threshold => 1/2 = 50%.
    record({ gameId: 'b-win', color: 'black', outcome: 'win', result: '0-1', reachedWinAdvantage: true }),
    record({ gameId: 'b-loss', color: 'black', outcome: 'loss', result: '1-0', reachedWinAdvantage: true }),
    record({ gameId: 'b-c', color: 'black', outcome: 'draw', result: '1/2-1/2', reachedWinAdvantage: false }),
    // Comeback rates: white draws after reaching disadvantage => 1/1;
    // black wins one and loses one => 1/2.
    record({ gameId: 'w-cb', color: 'white', outcome: 'draw', result: '1/2-1/2', reachedDisadvantage: true }),
    record({ gameId: 'b-cb1', color: 'black', outcome: 'win', result: '0-1', reachedDisadvantage: true }),
    record({ gameId: 'b-cb2', color: 'black', outcome: 'loss', result: '1-0', reachedDisadvantage: true }),
    record({ gameId: 'b-cb3', color: 'black', outcome: 'draw', result: '1/2-1/2', reachedDisadvantage: false }),
  ];
  const conversion = explore(records, { x: 'colour', y: 'conversion' });
  assert.equal(conversion.result.ok, true);
  assert.deepEqual(conversion.result.groupedSeries[0]!.values, [100, 50]);
  assert.deepEqual(conversion.result.groupedSeries[0]!.ns, [1, 2]);
  assert.match(conversion.result.groupedSeries[0]!.details![0]!, /1 won of 1/);
  assert.match(conversion.result.groupedSeries[0]!.details![1]!, /1 won of 2/);
  assert.match(conversion.result.notes.join(' '), /never averaged/);
  assert.equal(conversion.config.domain?.[0], 0);
  assert.equal(conversion.config.domain?.[1], 100);
  assert.match(conversion.config.groupedSeries[0]!.titles![0]!, /100\.0% \(n=1/);
  assert.match(conversion.config.groupedSeries[0]!.titles![0]!, /1 won of 1/);

  const comeback = explore(records, { x: 'colour', y: 'comeback' });
  assert.equal(comeback.result.ok, true);
  assert.deepEqual(comeback.result.groupedSeries[0]!.values, [100, 50]);
  assert.deepEqual(comeback.result.groupedSeries[0]!.ns, [1, 2]);
  assert.match(comeback.result.groupedSeries[0]!.details![0]!, /drawn or won/);

  // Grouping by date re-computes the rate independently inside each bucket.
  const byYear = explore(records, {
    x: 'date',
    y: 'conversion',
    dateGranularity: 'year',
  });
  assert.equal(byYear.result.ok, true);
  assert.deepEqual(byYear.result.categories, ['2024']);
});

function volatilityDataset(color: 'white' | 'black'): NormalizedGameMetrics[] {
  const outcomes = ['win', 'loss', 'draw', 'win', 'loss', 'win'] as const;
  const results = { win: color === 'white' ? '1-0' : '0-1', loss: color === 'white' ? '0-1' : '1-0', draw: '1/2-1/2' };
  return Array.from({ length: 30 }, (_, index) => {
    const base = color === 'white' ? index : 29 - index;
    const volatility = 0.03 + (base % 15) * 0.009;
    const outcome = outcomes[(base + Math.floor(base / 5)) % outcomes.length]!;
    return record({
      gameId: `${color}-${index}`,
      color,
      date: '2024.01.15',
      outcome,
      result: results[outcome],
      volatility: { overall: volatility },
      playerRating: 2200,
      opponentRating: 2200 + ((index % 5) - 2) * 50,
    });
  });
}

test('Level 3: grouped volatility effect is re-estimated per group, never averaged', () => {
  const records = [...volatilityDataset('white'), ...volatilityDataset('black')];
  const { resolution, result, config } = explore(records, {
    x: 'date',
    y: 'volatilityEffect',
    groupBy: 'colour',
    dateGranularity: 'year',
  });
  assert.equal(resolution.ok, true);
  assert.equal(resolution.observationLevel, 'game');
  assert.equal(result.ok, true);
  assert.deepEqual(result.categories, ['2024']);
  const white = records.filter(one => one.color === 'white');
  const black = records.filter(one => one.color === 'black');
  const expectedWhite = aggregatePlayerMetrics(white, settings).volatilityResult.overall;
  const expectedBlack = aggregatePlayerMetrics(black, settings).volatilityResult.overall;
  assert.ok(expectedWhite.value !== undefined);
  assert.ok(expectedBlack.value !== undefined);
  const whiteSeries = result.groupedSeries.find(series => series.label === 'White')!;
  const blackSeries = result.groupedSeries.find(series => series.label === 'Black')!;
  assert.ok(Math.abs(whiteSeries.values[0]! - expectedWhite.value!) < 1e-12);
  assert.ok(Math.abs(blackSeries.values[0]! - expectedBlack.value!) < 1e-12);
  assert.equal(whiteSeries.ns[0], expectedWhite.n);
  assert.equal(blackSeries.ns[0], expectedBlack.n);
  assert.match(whiteSeries.details![0]!, /Re-estimated from/);
  assert.match(result.notes.join(' '), /never averaged across groups/);
  assert.match(config.groupedSeries[0]!.titles![0]!, /Re-estimated from/);
});

// -------------------------------------------- empty / insufficient states

test('empty and insufficient states explain why and suggest alternatives', () => {
  const records = [record({ gameId: 'g1', color: 'white', outcome: 'win' })];

  const empty = explore(
    records,
    { x: 'colour', y: 'accuracy' },
    { ...EMPTY_EXPLORER_FILTERS, outcome: 'loss' },
  );
  assert.equal(empty.result.ok, false);
  assert.equal(empty.result.message?.code, 'empty');
  assert.match(empty.result.message?.message ?? '', /No games match the current filters/);
  assert.ok(empty.result.message?.suggestions.some(text => /filters/.test(text)));

  const unknownOnly = filterExplorerRecords(
    [record({ outcome: 'unknown' }), record({ outcome: 'win' })],
    { ...EMPTY_EXPLORER_FILTERS },
  );
  assert.equal(unknownOnly.length, 1, 'unknown-result games are excluded from Explorer populations');

  const noMetric = explore(
    [
      record({ gameId: 'a', accuracy: undefined }),
      record({ gameId: 'b', accuracy: undefined }),
    ],
    { x: 'colour', y: 'accuracy' },
  );
  assert.equal(noMetric.result.ok, false);
  assert.equal(noMetric.result.message?.code, 'insufficient');
  assert.match(noMetric.result.message?.message ?? '', /No games have both Colour and Accuracy defined/);
  assert.ok(noMetric.result.message?.suggestions.some(text => /coverage threshold/.test(text)));

  const noReplay = explore(
    [record({ gameId: 'a' })],
    { x: 'pieceMoved', y: 'accuracy' },
  );
  assert.equal(noReplay.result.ok, false);
  assert.equal(noReplay.result.message?.code, 'insufficient');
  assert.match(noReplay.result.message?.message ?? '', /No move-level observations/);
  assert.equal(noReplay.result.recordsWithoutMoveData, 1);
  assert.ok(noReplay.result.message?.suggestions.some(text => /Re-import/.test(text)));

  const tooFewVolatility = explore(
    [
      record({ gameId: 'a', outcome: 'win', volatility: { overall: 0.03 } }),
      record({ gameId: 'b', outcome: 'loss', volatility: { overall: 0.08 } }),
    ],
    { x: 'date', y: 'volatilityEffect' },
  );
  assert.equal(tooFewVolatility.result.ok, false);
  assert.equal(tooFewVolatility.result.message?.code, 'insufficient');
  assert.match(tooFewVolatility.result.message?.message ?? '', /could not be estimated/);
  assert.ok(tooFewVolatility.result.message?.suggestions.some(text => /at least 3/.test(text)));

  const unsupported = explore(records, { x: 'colour', y: 'gameResult', aggregation: 'average' });
  assert.equal(unsupported.result.ok, false);
  assert.equal(unsupported.result.message?.code, 'unsupported');
  assert.match(unsupported.result.message?.message ?? '', /categorical outcome/);
  const container = renderContainer();
  renderExplorerChart(container, unsupported.config);
  assert.equal(container.querySelector('.statistics-explorer__state--unsupported')?.textContent?.includes('Game result'), true);
  assert.ok(container.querySelectorAll('.statistics-explorer__state-suggestions li').length > 0);
  container.remove();
});

// ------------------------------------------- chart config and rendering

test('chart renderer draws grouped bars, heatmaps and box plots with labels below plots', () => {
  const records = [
    record({ gameId: 'w', color: 'white', accuracy: 80, opponentRating: 2400 }),
    record({ gameId: 'b', color: 'black', outcome: 'loss', result: '0-1', accuracy: 60, opponentRating: 2000 }),
  ];
  const grouped = explore(records, { x: 'colour', y: 'accuracy', groupBy: 'ratingDifference' });
  const barContainer = renderContainer();
  renderExplorerChart(barContainer, grouped.config);
  const svg = barContainer.querySelector<SVGSVGElement>('.players__analytics-chart-svg')!;
  assert.ok(svg);
  assert.match(svg.textContent ?? '', /Average Accuracy \(%\)/);
  assert.match(svg.textContent ?? '', /Colour/);
  assert.match(svg.textContent ?? '', /White/);
  assert.ok(svg.querySelectorAll('rect').length >= 2);
  // Legend is below the plot area.
  const legendText = [...svg.querySelectorAll('text')].find(text => text.textContent?.includes('Higher') || text.textContent?.includes('Similar'));
  assert.ok(legendText, 'series legend rendered');
  const y = Number(legendText!.getAttribute('y'));
  const barTop = Math.min(
    ...[...svg.querySelectorAll('rect')].map(rect => Number(rect.getAttribute('y'))),
  );
  assert.ok(y > barTop + 100, 'legend sits below the plotted bars');
  barContainer.remove();

  const heatmap = explore(records, { x: 'colour', y: 'ratingDifference', chartType: 'heatmap' });
  const heatContainer = renderContainer();
  renderExplorerChart(heatContainer, heatmap.config);
  assert.ok(heatContainer.querySelectorAll('rect').length >= 2);
  assert.match(heatContainer.textContent ?? '', /Count/);
  heatContainer.remove();

  const boxRecords = [
    record({
      gameId: 'moves',
      moveObservations: [
        move(1, 'pawn', { accuracy: 60 }),
        move(3, 'pawn', { accuracy: 70 }),
        move(5, 'pawn', { accuracy: 80 }),
      ],
    }),
  ];
  const box = explore(boxRecords, { x: 'accuracy', y: 'pieceMoved' });
  const boxContainer = renderContainer();
  renderExplorerChart(boxContainer, box.config);
  const boxSvg = boxContainer.querySelector<SVGSVGElement>('.players__analytics-chart-svg')!;
  assert.ok(boxSvg.querySelector('title')?.textContent?.includes('median 70.0%'));
  assert.ok([...boxSvg.querySelectorAll('title')].some(title => /n=3/.test(title.textContent ?? '')));
  boxContainer.remove();
});

test('chart config labels percentage axes, count aggregations and sample sizes', () => {
  const records = [record({ accuracy: 80 }), record({ accuracy: 90 })];
  const bar = explore(records, { x: 'colour', y: 'accuracy' });
  assert.equal(bar.config.xLabel, 'Colour');
  assert.equal(bar.config.yLabel, 'Average Accuracy (%)');
  assert.equal(bar.config.formatValue(80), '80.0%');
  assert.equal(bar.config.formatAxisValue(80), '80%');
  assert.deepEqual(bar.config.domain, [0, 100]);
  assert.equal(bar.config.ariaLabel, 'Bar chart: Accuracy by Colour');

  const count = explore(records, { x: 'colour', y: 'accuracy', aggregation: 'count' });
  assert.equal(count.config.formatValue(2), '2');
  assert.equal(count.config.formatAxisValue(1), '1');
  assert.equal(count.config.yLabel, 'Accuracy (count)');

  const histogram = explore([record({ accuracy: 80 }), record({ accuracy: 90 })], { x: 'accuracy' });
  assert.equal(histogram.config.yLabel, 'Number of games');
  assert.equal(histogram.config.xLabel, 'Accuracy (%)');
  assert.equal(histogram.config.formatValue(2), '2');

  // Every chart label is sourced from the registry/compatibility layer, not UI constants.
  for (const variable of VARIABLE_REGISTRY) {
    for (const chartType of variable.supportedChartTypes) {
      assert.ok(CHART_TYPE_LABELS[chartType], `${variable.id} chart label ${chartType}`);
    }
  }
  assert.equal(DEFAULT_STATISTICS_SETTINGS.minCoveragePct, 50);
});
