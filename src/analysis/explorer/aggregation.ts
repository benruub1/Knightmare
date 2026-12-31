// AggregationEngine: turns normalized player records into chart-ready data
// for one resolved Explorer query. It is the only place Explorer metrics are
// calculated; grouping always reuses the canonical aggregators in
// playerMetrics.ts (especially for conversion/comeback denominators and the
// re-estimated volatility regression).

import {
  aggregatePlayerMetrics,
  ratingDifferenceOf,
  type NormalizedGameMetrics,
  type PlayerMoveObservation,
} from '../playerMetrics';
import { qualifiesForCoverage, ratingCategory, ratingPreset, type StatisticsSettings } from '../statisticsSettings';
import { parsePgnDateParts, timeBucketKey, type TimeGranularity } from '../timeSeries';
import { filterExplorerRecords, type ExplorerFilters } from './filters';
import type { CompatibilityResolution } from './compatibility';
import { CHART_TYPE_LABELS, type AggregationId, type ChartType, type ExplorerMessage, type ObservationLevel } from './types';
import type { VariableDefinition } from './variables';

export interface ExplorerGroupedSeries {
  label: string;
  values: (number | undefined)[];
  ns: number[];
  /** Extra per-point tooltip detail (e.g. numerator/denominator). */
  details?: (string | undefined)[];
}

export interface ExplorerScatterPoint {
  x: number;
  y: number;
  n?: number;
  title?: string;
}

export interface ExplorerScatterSeries {
  label: string;
  points: ExplorerScatterPoint[];
}

export interface ExplorerBoxStats {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  n: number;
}

export interface ExplorerBoxSeries {
  label: string;
  boxes: (ExplorerBoxStats | undefined)[];
}

export interface ExplorerHeatmapCell {
  x: number;
  y: number;
  value: number;
}

export interface ExplorerResult {
  chartType: ChartType;
  ok: boolean;
  message?: ExplorerMessage;
  categories: string[];
  groupedSeries: ExplorerGroupedSeries[];
  scatterSeries: ExplorerScatterSeries[];
  boxes: ExplorerBoxSeries[];
  boxInsufficientCount: number;
  heatmap: {
    xCategories: string[];
    yCategories: string[];
    cells: ExplorerHeatmapCell[];
  } | null;
  /** Observations that contribute to plotted values. */
  observationCount: number;
  /** Candidate observations examined at the chosen level. */
  candidateCount: number;
  /** Candidates excluded for a missing value, key, precision or group. */
  missingCount: number;
  /** Records lacking move-level replay data (move/position level only). */
  recordsWithoutMoveData: number;
  aggregation: AggregationId;
  observationLevel: ObservationLevel;
  xVariable?: VariableDefinition;
  yVariable?: VariableDefinition;
  groupVariable?: VariableDefinition;
  dateGranularity: TimeGranularity;
  notes: string[];
}

interface Observation {
  record: NormalizedGameMetrics;
  move?: PlayerMoveObservation;
}

const nowEmpty = (
  resolution: CompatibilityResolution,
  message: ExplorerMessage,
  extra: Partial<ExplorerResult> = {},
): ExplorerResult => ({
  chartType: resolution.chartType ?? resolution.defaultChartType ?? 'bar',
  ok: false,
  message,
  categories: [],
  groupedSeries: [],
  scatterSeries: [],
  boxes: [],
  boxInsufficientCount: 0,
  heatmap: null,
  observationCount: 0,
  candidateCount: 0,
  missingCount: 0,
  recordsWithoutMoveData: 0,
  aggregation: resolution.aggregation ?? resolution.defaultAggregation ?? 'count',
  observationLevel: resolution.observationLevel ?? 'game',
  ...(resolution.x ? { xVariable: resolution.x } : {}),
  ...(resolution.y ? { yVariable: resolution.y } : {}),
  ...(resolution.groupBy ? { groupVariable: resolution.groupBy } : {}),
  dateGranularity: resolution.dateGranularity,
  notes: [],
  ...extra,
});

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export function observationUnit(level: ObservationLevel): { singular: string; plural: string } {
  switch (level) {
    case 'move':
      return { singular: 'move', plural: 'moves' };
    case 'position':
      return { singular: 'position', plural: 'positions' };
    case 'player':
      return { singular: 'player', plural: 'players' };
    case 'aggregate':
      return { singular: 'observation', plural: 'observations' };
    case 'game':
    default:
      return { singular: 'game', plural: 'games' };
  }
}

function observationsFor(
  records: readonly NormalizedGameMetrics[],
  level: ObservationLevel,
): { observations: Observation[]; recordsWithoutMoveData: number } {
  if (level !== 'move' && level !== 'position') {
    return { observations: records.map(record => ({ record })), recordsWithoutMoveData: 0 };
  }
  const observations: Observation[] = [];
  let recordsWithoutMoveData = 0;
  for (const record of records) {
    if (!record.moveObservations) {
      recordsWithoutMoveData += 1;
      continue;
    }
    for (const move of record.moveObservations) observations.push({ record, move });
  }
  return { observations, recordsWithoutMoveData };
}

function numericValue(
  variable: VariableDefinition,
  observation: Observation,
  settings: StatisticsSettings,
): number | undefined {
  const { record, move } = observation;
  switch (variable.id) {
    case 'accuracy': {
      if (move) return move.accuracy;
      if (!qualifiesForCoverage(record.evaluatedPlies, record.totalPositions, settings.minCoveragePct)) {
        return undefined;
      }
      return record.accuracy;
    }
    case 'volatility':
      if (!qualifiesForCoverage(record.evaluatedPlies, record.totalPositions, settings.minVolatilityCoveragePct)) {
        return undefined;
      }
      return record.volatility.overall;
    case 'gameMoves':
      return record.playerMoves;
    case 'rating':
      return record.playerRating ?? undefined;
    default:
      return undefined;
  }
}

function categoricalValue(variable: VariableDefinition, observation: Observation): string | undefined {
  const { record, move } = observation;
  switch (variable.id) {
    case 'gameResult':
      return record.outcome === 'unknown' ? undefined : capitalize(record.outcome);
    case 'colour':
      return record.color === 'white' ? 'White' : 'Black';
    case 'pieceMoved':
      return move ? capitalize(move.piece) : undefined;
    case 'gamePhase':
      return move?.phase ? capitalize(move.phase) : undefined;
    case 'ratingDifference': {
      const difference = ratingDifferenceOf(record);
      return difference === null ? undefined : ratingPreset(ratingCategory(difference)).label;
    }
    case 'castlingSide': {
      if (!record.moveObservations) return undefined;
      let kingside = false;
      let queenside = false;
      for (const one of record.moveObservations) {
        if (one.castlingSide === 'kingside') kingside = true;
        if (one.castlingSide === 'queenside') queenside = true;
      }
      if (kingside && queenside) return 'Both sides';
      if (kingside) return 'Kingside';
      if (queenside) return 'Queenside';
      return 'No castling';
    }
    default:
      return undefined;
  }
}

function dateBucket(
  observation: Observation,
  granularity: TimeGranularity,
): { label: string; sortKey: number } | null {
  const parts = parsePgnDateParts(observation.record.date);
  if (!parts) return null;
  return timeBucketKey(parts, granularity);
}

function orderCategories(
  present: Iterable<string>,
  variable?: VariableDefinition | null,
  explicitOrder?: readonly string[],
): string[] {
  const values = [...new Set(present)];
  const order = explicitOrder ?? variable?.categoryOrder;
  if (order) {
    const rank = new Map(order.map((label, index) => [label, index]));
    return values.sort((a, b) => {
      const ra = rank.get(a);
      const rb = rank.get(b);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b);
    });
  }
  return values.sort((a, b) => a.localeCompare(b));
}

function medianSorted(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function quantile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

function boxStats(values: readonly number[]): ExplorerBoxStats | undefined {
  if (values.length < 3) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0]!,
    q1: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    q3: quantile(sorted, 0.75),
    max: sorted[sorted.length - 1]!,
    n: sorted.length,
  };
}

function aggregateNumeric(
  values: readonly number[],
  aggregation: AggregationId,
): number | undefined {
  if (values.length === 0) return undefined;
  switch (aggregation) {
    case 'average':
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    case 'median':
      return medianSorted([...values].sort((a, b) => a - b));
    case 'count':
      return values.length;
    case 'sum':
      return values.reduce((sum, value) => sum + value, 0);
    default:
      return undefined;
  }
}

function niceBinStep(range: number, targetBins = 5): number {
  const raw = range / Math.max(1, targetBins);
  if (!(raw > 0)) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const normalized = raw / magnitude;
  const factor =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return factor * magnitude;
}

interface NumericBin {
  lower: number;
  upper: number;
  label: string;
  includesUpper: boolean;
}

function numericBins(
  values: readonly number[],
  format: (value: number) => string,
): NumericBin[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) {
    return [{ lower: min, upper: max, label: format(min), includesUpper: true }];
  }
  const step = niceBinStep(max - min, 5);
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;
  const bins: NumericBin[] = [];
  for (let lower = start; lower < end - step * 1e-9; lower += step) {
    const upper = lower + step;
    const isLast = upper >= end - step * 1e-9;
    bins.push({
      lower,
      upper,
      label: `${format(lower)}–${format(upper)}`,
      includesUpper: isLast,
    });
  }
  return bins.length > 0 ? bins : [{ lower: min, upper: max, label: format(min), includesUpper: true }];
}

function binIndex(bins: readonly NumericBin[], value: number): number {
  for (let index = 0; index < bins.length; index += 1) {
    const bin = bins[index]!;
    if (bin.includesUpper) {
      if (value >= bin.lower && value <= bin.upper) return index;
    } else if (value >= bin.lower && value < bin.upper) {
      return index;
    }
  }
  return bins.length - 1;
}

type SpecialAggregateId = 'conversion' | 'comeback' | 'volatilityEffect';

const isSpecialAggregate = (variable: VariableDefinition | null | undefined): boolean =>
  variable?.id === 'conversion' || variable?.id === 'comeback' || variable?.id === 'volatilityEffect';

interface SpecialValue {
  value?: number;
  n: number;
  detail?: string;
}

function specialAggregate(
  id: SpecialAggregateId,
  records: readonly NormalizedGameMetrics[],
  settings: StatisticsSettings,
): SpecialValue {
  if (records.length === 0) return { n: 0 };
  const aggregate = aggregatePlayerMetrics(records, settings);
  if (id === 'conversion') {
    const conversion = aggregate.conversion.advantageConversion;
    return {
      value: conversion.percentage,
      n: conversion.total,
      detail:
        conversion.total > 0
          ? `${conversion.wins} won of ${conversion.total} reaching the advantage threshold`
          : 'No games reached the advantage threshold',
    };
  }
  if (id === 'comeback') {
    const comeback = aggregate.conversion.comeback;
    return {
      value: comeback.percentage,
      n: comeback.total,
      detail:
        comeback.total > 0
          ? `${comeback.wins + comeback.draws} drawn or won of ${comeback.total} reaching the disadvantage threshold`
          : 'No games reached the disadvantage threshold',
    };
  }
  const estimate = aggregate.volatilityResult.overall;
  return {
    value: estimate.value,
    n: estimate.n,
    detail:
      estimate.value === undefined
        ? 'Not estimable for this group (needs at least 3 qualifying games with varying volatility)'
        : `Re-estimated from ${estimate.n} qualifying games`,
  };
}

/** Aggregate one resolved query over records after Explorer-local filters. */
export function aggregateExplorer(
  records: readonly NormalizedGameMetrics[],
  settings: StatisticsSettings,
  resolution: CompatibilityResolution,
  filters: ExplorerFilters = { color: '', outcome: '', openingFamily: '' },
): ExplorerResult {
  if (!resolution.ok || !resolution.x || !resolution.chartType) {
    return nowEmpty(
      resolution,
      resolution.error ?? {
        code: 'unsupported',
        message: 'This variable combination is not supported.',
        suggestions: [],
      },
    );
  }

  const x = resolution.x;
  const y = resolution.y ?? null;
  const group = resolution.groupBy ?? null;
  const chartType = resolution.chartType;
  const aggregation = resolution.aggregation ?? resolution.defaultAggregation ?? 'count';
  const level = resolution.observationLevel ?? 'game';
  const baseNotes: string[] = [...resolution.notes];
  const filtered = filterExplorerRecords(records, filters);

  if (filtered.length === 0) {
    return nowEmpty(
      resolution,
      {
        code: 'empty',
        message: 'No games match the current filters.',
        suggestions: [
          'Clear or broaden the Explorer filters.',
          'Use a wider date range or all colours on the dashboard.',
        ],
      },
      { notes: baseNotes },
    );
  }

  const { observations, recordsWithoutMoveData } = observationsFor(filtered, level);
  const base = {
    chartType,
    observationLevel: level,
    aggregation,
    xVariable: x,
    ...(y ? { yVariable: y } : {}),
    ...(group ? { groupVariable: group } : {}),
    dateGranularity: resolution.dateGranularity,
    recordsWithoutMoveData,
    notes: baseNotes,
  } satisfies Partial<ExplorerResult>;

  if (observations.length === 0) {
    const unit = observationUnit(level);
    return nowEmpty(
      resolution,
      {
        code: 'insufficient',
        message:
          level === 'move' || level === 'position'
            ? `No move-level observations are available: ${recordsWithoutMoveData} game${recordsWithoutMoveData === 1 ? '' : 's'} lack a replayed mainline with move data.`
            : `No ${unit.plural} are available for this selection.`,
        suggestions: [
          'Choose game-level variables such as Game result, Accuracy (game level), Colour or Date.',
          'Re-import games with move data so move-level variables can be computed.',
        ],
      },
      { ...base, candidateCount: recordsWithoutMoveData },
    );
  }

  const candidateCount = observations.length;
  const unit = observationUnit(level);

  // ------------------------------------------------ single-variable distribution
  if (!y) {
    if (x.dataType === 'numeric') {
      const values: number[] = [];
      let missing = 0;
      for (const observation of observations) {
        const value = numericValue(x, observation, settings);
        if (value === undefined) missing += 1;
        else values.push(value);
      }
      if (values.length === 0) {
        return nowEmpty(
          resolution,
          {
            code: 'insufficient',
            message: `${x.name} is unavailable for all ${candidateCount} ${unit.plural} (coverage, missing values or engine analysis).`,
            suggestions: [
              'Choose another variable or lower the relevant coverage threshold on Metrics.',
              'Relax the Explorer filters or choose a larger date range.',
            ],
          },
          { ...base, candidateCount, missingCount: missing },
        );
      }
      const bins = numericBins(values, x.formatAxisValue);
      const counts = new Array<number>(bins.length).fill(0);
      for (const value of values) counts[binIndex(bins, value)]! += 1;
      return {
        ...base,
        ok: true,
        categories: bins.map(bin => bin.label),
        groupedSeries: [
          {
            label: `${capitalize(unit.plural)}`,
            values: counts,
            ns: counts,
            details: counts.map(count => `${count} ${count === 1 ? unit.singular : unit.plural}`),
          },
        ],
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: null,
        observationCount: values.length,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          `Automatic bins of ${x.name} (${bins.length} bins); each ${unit.singular} falls into exactly one bin.`,
        ],
      };
    }

    if (x.dataType === 'temporal') {
      const buckets = new Map<string, { label: string; sortKey: number; count: number }>();
      let missing = 0;
      for (const observation of observations) {
        const bucket = dateBucket(observation, resolution.dateGranularity);
        if (!bucket) {
          missing += 1;
          continue;
        }
        const entry = buckets.get(bucket.label);
        if (entry) entry.count += 1;
        else buckets.set(bucket.label, { ...bucket, count: 1 });
      }
      if (buckets.size === 0) {
        return nowEmpty(
          resolution,
          {
            code: 'insufficient',
            message: `No ${unit.plural} have dates precise enough for ${resolution.dateGranularity} granularity.`,
            suggestions: [
              'Choose a coarser date granularity (month or year).',
              'Games with unknown or partial dates are excluded rather than fabricated.',
            ],
          },
          { ...base, candidateCount, missingCount: missing },
        );
      }
      const ordered = [...buckets.values()].sort((a, b) => a.sortKey - b.sortKey);
      const counts = ordered.map(entry => entry.count);
      return {
        ...base,
        ok: true,
        categories: ordered.map(entry => entry.label),
        groupedSeries: [
          {
            label: `${capitalize(unit.plural)}`,
            values: counts,
            ns: counts,
            details: counts.map(count => `${count} ${count === 1 ? unit.singular : unit.plural}`),
          },
        ],
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: null,
        observationCount: candidateCount - missing,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          `Chronological ${resolution.dateGranularity} buckets; dates without enough precision are excluded.`,
        ],
      };
    }

    const counts = new Map<string, number>();
    let missing = 0;
    for (const observation of observations) {
      const value = categoricalValue(x, observation);
      if (value === undefined) {
        missing += 1;
        continue;
      }
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    if (counts.size === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `${x.name} is unavailable for all ${candidateCount} ${unit.plural}.`,
          suggestions: [
            'Choose a game-level variable such as Game result, Colour or Date.',
            'Move-level variables require games with replayable mainlines.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const categories = orderCategories(counts.keys(), x);
    const values = categories.map(category => counts.get(category) ?? 0);
    return {
      ...base,
      ok: true,
      categories,
      groupedSeries: [
        {
          label: capitalize(unit.plural),
          values,
          ns: values,
          details: values.map(count => `${count} ${count === 1 ? unit.singular : unit.plural}`),
        },
      ],
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: candidateCount - missing,
      candidateCount,
      missingCount: missing,
      notes: [...baseNotes],
    };
  }

  // ------------------------------- aggregate / model-derived Y (game level)
  if (isSpecialAggregate(y)) {
    const specialId = y.id as SpecialAggregateId;
    const xIsTemporal = x.dataType === 'temporal';
    const buckets = new Map<string, { label: string; sortKey: number }>();
    const pools = new Map<string, { records: NormalizedGameMetrics[]; groupLabel?: string }>();
    const groupLabels = new Set<string>();
    let missing = 0;
    let contributing = 0;
    for (const observation of observations) {
      const record = observation.record;
      let keyLabel: string | undefined;
      if (x.dataType === 'temporal') {
        const bucket = dateBucket(observation, resolution.dateGranularity);
        if (!bucket) {
          missing += 1;
          continue;
        }
        keyLabel = bucket.label;
        buckets.set(bucket.label, bucket);
      } else {
        keyLabel = x.dataType === 'numeric' ? undefined : categoricalValue(x, observation);
        if (keyLabel === undefined) {
          missing += 1;
          continue;
        }
        buckets.set(keyLabel, { label: keyLabel, sortKey: 0 });
      }
      let groupLabel: string | undefined;
      if (group) {
        groupLabel = categoricalValue(group, observation);
        if (groupLabel === undefined) {
          missing += 1;
          continue;
        }
        groupLabels.add(groupLabel);
      }
      const key = `${keyLabel}\u0000${groupLabel ?? ''}`;
      const pool = pools.get(key);
      if (pool) pool.records.push(record);
      else pools.set(key, { records: [record], ...(groupLabel ? { groupLabel } : {}) });
      contributing += 1;
    }
    const categories = xIsTemporal
      ? [...buckets.values()].sort((a, b) => a.sortKey - b.sortKey).map(bucket => bucket.label)
      : orderCategories(buckets.keys(), x);
    const seriesLabels = group ? orderCategories(groupLabels, group) : [];
    const series: ExplorerGroupedSeries[] = (seriesLabels.length > 0 ? seriesLabels : ['']).map(label => {
      const values: (number | undefined)[] = [];
      const ns: number[] = [];
      const details: (string | undefined)[] = [];
      for (const category of categories) {
        const pool = pools.get(`${category}\u0000${label}`);
        const special = specialAggregate(specialId, pool?.records ?? [], settings);
        values.push(special.value);
        ns.push(special.n);
        details.push(special.detail);
      }
      return { label: label || y.name, values, ns, details };
    });
    const anyValue = series.some(one => one.values.some(value => value !== undefined));
    if (!anyValue) {
      const message =
        specialId === 'volatilityEffect'
          ? 'Volatility effect could not be estimated for any group in this selection.'
          : `${y.name} has no qualifying games in this selection (no games reached the required threshold with sufficient evaluation coverage).`;
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message,
          suggestions: [
            specialId === 'volatilityEffect'
              ? 'Each group needs at least 3 qualifying games with varying volatility; use a broader grouping or fewer groups.'
              : 'Broaden the selection or lower the coverage/threshold settings on Metrics.',
            'Inspect the underlying sample sizes in the dashboard overall tiles.',
          ],
        },
        { ...base, candidateCount, missingCount: missing, observationCount: contributing },
      );
    }
    return {
      ...base,
      ok: true,
      categories,
      groupedSeries: series,
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: contributing,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        ...(specialId === 'volatilityEffect'
          ? ['Regression is re-estimated independently inside each plotted group; estimates are never averaged across groups.']
          : ['Rates are recomputed from underlying numerator and denominator counts inside each plotted group; group percentages are never averaged.']),
      ],
    };
  }

  const xTemporal = x.dataType === 'temporal';
  const xNumeric = x.dataType === 'numeric';
  const yNumeric = y.dataType === 'numeric';
  const yCategorical = y.dataType === 'categorical' || y.dataType === 'ordinal';
  const xCategorical = x.dataType === 'categorical' || x.dataType === 'ordinal';

  // ---------------------------------------------------- numeric × numeric scatter
  if (xNumeric && yNumeric) {
    const seriesPools = new Map<string, ExplorerScatterPoint[]>();
    const groupLabels = new Set<string>();
    let missing = 0;
    for (const observation of observations) {
      const xv = numericValue(x, observation, settings);
      const yv = numericValue(y, observation, settings);
      if (xv === undefined || yv === undefined) {
        missing += 1;
        continue;
      }
      let groupLabel = '';
      if (group) {
        const value = categoricalValue(group, observation);
        if (value === undefined) {
          missing += 1;
          continue;
        }
        groupLabel = value;
        groupLabels.add(value);
      }
      const context = observation.move
        ? `move ${observation.move.ply + 1} of ${observation.record.gameId}`
        : `game ${observation.record.gameId}`;
      const point: ExplorerScatterPoint = { x: xv, y: yv, n: 1, title: undefined };
      // Context is stored on the point as a marker; ChartConfigBuilder builds
      // the formatted tooltip with the variable formatters.
      (point as ExplorerScatterPoint & { context?: string }).context = context;
      const list = seriesPools.get(groupLabel);
      if (list) list.push(point);
      else seriesPools.set(groupLabel, [point]);
    }
    if (seriesPools.size === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No ${unit.plural} have both ${x.name} and ${y.name} defined.`,
          suggestions: [
            'Choose different variables or relax coverage thresholds on Metrics.',
            'Game-level and move-level observations are never mixed silently.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const labels = group ? orderCategories(groupLabels, group) : [''];
    const scatterSeries = labels.map(label => ({
      label: label || y.name,
      points: [...(seriesPools.get(label) ?? [])],
    }));
    return {
      ...base,
      ok: true,
      categories: [],
      groupedSeries: [],
      scatterSeries,
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: candidateCount - missing,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        'One point per observation; points are never connected by a line.',
      ],
    };
  }

  // ------------------------------------------------ date × numeric / date × categorical
  if (xTemporal && (yNumeric || yCategorical)) {
    const buckets = new Map<string, { label: string; sortKey: number }>();
    const groupLabels = new Set<string>();
    const valuePools = new Map<string, { values: number[]; details?: string[] }>();
    const categoryPools = new Map<string, Map<string, number>>();
    let missing = 0;
    let contributing = 0;
    for (const observation of observations) {
      const bucket = dateBucket(observation, resolution.dateGranularity);
      if (!bucket) {
        missing += 1;
        continue;
      }
      buckets.set(bucket.label, bucket);
      let groupLabel = '';
      if (group) {
        const value = categoricalValue(group, observation);
        if (value === undefined) {
          missing += 1;
          continue;
        }
        groupLabel = value;
        groupLabels.add(value);
      }
      if (yNumeric) {
        const yv = numericValue(y, observation, settings);
        const key = `${bucket.label}\u0000${groupLabel}`;
        if (yv === undefined) {
          missing += 1;
          continue;
        }
        const pool = valuePools.get(key);
        if (pool) pool.values.push(yv);
        else valuePools.set(key, { values: [yv] });
        contributing += 1;
      } else {
        const yc = categoricalValue(y, observation);
        if (yc === undefined) {
          missing += 1;
          continue;
        }
        let pool = categoryPools.get(bucket.label);
        if (!pool) {
          pool = new Map<string, number>();
          categoryPools.set(bucket.label, pool);
        }
        pool.set(yc, (pool.get(yc) ?? 0) + 1);
        contributing += 1;
      }
    }
    const orderedBuckets = [...buckets.values()].sort((a, b) => a.sortKey - b.sortKey);
    if (orderedBuckets.length === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No ${unit.plural} have dates precise enough for ${resolution.dateGranularity} granularity.`,
          suggestions: [
            'Choose a coarser date granularity (month or year).',
            'Unknown or partially dated games are excluded rather than fabricated.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const categories = orderedBuckets.map(bucket => bucket.label);

    if (yNumeric) {
      const labels = group ? orderCategories(groupLabels, group) : [''];
      const series = labels.map(label => ({
        label: label || y.name,
        values: categories.map(category => {
          const pool = valuePools.get(`${category}\u0000${label}`);
          return pool ? aggregateNumeric(pool.values, aggregation) : undefined;
        }),
        ns: categories.map(category => valuePools.get(`${category}\u0000${label}`)?.values.length ?? 0),
      }));
      if (contributing === 0) {
        return nowEmpty(
          resolution,
          {
            code: 'insufficient',
            message: `No dated observations have ${y.name} defined.`,
            suggestions: [
              'Choose another metric or relax the coverage threshold on Metrics.',
              'Check that the selected games have engine analysis for this metric.',
            ],
          },
          { ...base, candidateCount, missingCount: missing },
        );
      }
      return {
        ...base,
        ok: true,
        categories,
        groupedSeries: series,
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: null,
        observationCount: contributing,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          `Chronological ${resolution.dateGranularity} buckets; missing bucket values remain gaps, never zero.`,
        ],
      };
    }

    // Date × categorical
    const yPresent = new Set<string>();
    for (const pool of categoryPools.values()) for (const key of pool.keys()) yPresent.add(key);
    if (yPresent.size === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No dated observations have ${y.name} defined.`,
          suggestions: ['Choose another Y variable or broaden the selection.'],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const yCategories = orderCategories(yPresent, y);
    const rowTotals = categories.map(category => {
      const pool = categoryPools.get(category);
      if (!pool) return 0;
      let total = 0;
      for (const count of pool.values()) total += count;
      return total;
    });
    const isProportion = chartType === 'proportionLine';
    const series = yCategories.map(yCategory => {
      const counts = categories.map(category => categoryPools.get(category)?.get(yCategory) ?? 0);
      const percentValues = counts.map((count, index) => {
        const total = rowTotals[index]!;
        return total > 0 ? (count / total) * 100 : undefined;
      });
      return {
        label: yCategory,
        values: isProportion ? percentValues : counts,
        ns: isProportion
          ? rowTotals.map(total => total)
          : counts,
        details: counts.map((count, index) => `${count} of ${rowTotals[index]!} ${rowTotals[index] === 1 ? unit.singular : unit.plural}`),
      };
    });
    return {
      ...base,
      ok: true,
      categories,
      groupedSeries: series,
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: contributing,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        isProportion
          ? 'Proportion lines show each category’s percentage share within each chronological date bucket.'
          : 'Stacked/grouped bars show observation counts in chronological date buckets.',
      ],
    };
  }

  // ---------------------------------------------------- categorical × categorical
  if (xCategorical && yCategorical) {
    const counts = new Map<string, number>();
    const xPresent = new Set<string>();
    const yPresent = new Set<string>();
    let missing = 0;
    for (const observation of observations) {
      const xv = categoricalValue(x, observation);
      const yv = categoricalValue(y, observation);
      if (xv === undefined || yv === undefined) {
        missing += 1;
        continue;
      }
      xPresent.add(xv);
      yPresent.add(yv);
      const key = `${xv}\u0000${yv}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (counts.size === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No ${unit.plural} have both ${x.name} and ${y.name} defined.`,
          suggestions: [
            'Choose variables with a shared observation level.',
            'Relax filters or coverage thresholds so more observations qualify.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const xCategories = orderCategories(xPresent, x);
    const yCategories = orderCategories(yPresent, y);
    if (chartType === 'heatmap') {
      const cells: ExplorerHeatmapCell[] = [];
      yCategories.forEach((yCategory, yIndex) => {
        xCategories.forEach((xCategory, xIndex) => {
          const value = counts.get(`${xCategory}\u0000${yCategory}`) ?? 0;
          if (value > 0) cells.push({ x: xIndex, y: yIndex, value });
        });
      });
      return {
        ...base,
        ok: true,
        categories: xCategories,
        groupedSeries: [],
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: { xCategories, yCategories, cells },
        observationCount: candidateCount - missing,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          'Heatmap cells count observations for each category pair; natural category order is preserved.',
        ],
      };
    }
    const series = yCategories.map(yCategory => ({
      label: yCategory,
      values: xCategories.map(xCategory => counts.get(`${xCategory}\u0000${yCategory}`) ?? 0),
      ns: xCategories.map(xCategory => counts.get(`${xCategory}\u0000${yCategory}`) ?? 0),
    }));
    return {
      ...base,
      ok: true,
      categories: xCategories,
      groupedSeries: series,
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: candidateCount - missing,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        'Stacked distributions count observations; natural category order is preserved.',
      ],
    };
  }

  // ---------------------------------------------------- categorical X × numeric Y
  if (xCategorical && yNumeric) {
    const groupLabels = new Set<string>();
    const categoriesPresent = new Set<string>();
    const pools = new Map<string, { values: number[]; category: string; group: string }>();
    let missing = 0;
    for (const observation of observations) {
      const xv = categoricalValue(x, observation);
      const yv = numericValue(y, observation, settings);
      if (xv === undefined || yv === undefined) {
        missing += 1;
        continue;
      }
      let groupLabel = '';
      if (group) {
        const value = categoricalValue(group, observation);
        if (value === undefined) {
          missing += 1;
          continue;
        }
        groupLabel = value;
        groupLabels.add(value);
      }
      categoriesPresent.add(xv);
      const key = `${xv}\u0000${groupLabel}`;
      const pool = pools.get(key);
      if (pool) pool.values.push(yv);
      else pools.set(key, { values: [yv], category: xv, group: groupLabel });
    }
    if (pools.size === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No ${unit.plural} have both ${x.name} and ${y.name} defined.`,
          suggestions: [
            'Relax coverage thresholds on Metrics or choose another variable.',
            'Check that analysed games have engine evaluations.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const categories = orderCategories(categoriesPresent, x);
    const seriesLabels = group ? orderCategories(groupLabels, group) : [];

    if (chartType === 'box') {
      const series = (seriesLabels.length > 0 ? seriesLabels : ['']).map(label => {
        const boxes = categories.map(category => {
          const pool = pools.get(`${category}\u0000${label}`);
          return pool ? boxStats(pool.values) : undefined;
        });
        return { label: label || 'All observations', boxes };
      });
      const boxCount = series.reduce(
        (count, one) => count + one.boxes.filter(box => box !== undefined).length,
        0,
      );
      const insufficientCount = series.reduce(
        (count, one) => count + one.boxes.filter(box => box === undefined).length,
        0,
      );
      if (boxCount === 0) {
        const message = `Box plots need at least 3 observations in a category to show a distribution; ${insufficientCount} categor${insufficientCount === 1 ? 'y has' : 'ies have'} too few.`;
        return nowEmpty(
          resolution,
          {
            code: 'insufficient',
            message,
            suggestions: [
              'Switch the chart type to Bar chart to show averages/medians with smaller samples.',
              'Broaden the filters or remove the group-by to combine observations.',
            ],
          },
          { ...base, candidateCount, missingCount: missing },
        );
      }
      return {
        ...base,
        ok: true,
        categories,
        groupedSeries: [],
        scatterSeries: [],
        boxes: series,
        boxInsufficientCount: insufficientCount,
        heatmap: null,
        observationCount: candidateCount - missing,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          ...(insufficientCount > 0
            ? [`${insufficientCount} box${insufficientCount === 1 ? '' : 'es'} omitted for having fewer than 3 observations.`]
            : []),
          'Box plots show min, quartiles, median and max of raw observations.',
        ],
      };
    }

    const series = (seriesLabels.length > 0 ? seriesLabels : ['']).map(label => {
      const values = categories.map(category => {
        const pool = pools.get(`${category}\u0000${label}`);
        return pool ? aggregateNumeric(pool.values, aggregation) : undefined;
      });
      const ns = categories.map(category => pools.get(`${category}\u0000${label}`)?.values.length ?? 0);
      return { label: label || y.name, values, ns };
    });
    return {
      ...base,
      ok: true,
      categories,
      groupedSeries: series,
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: candidateCount - missing,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        `${y.name} is aggregated with ${aggregation}; missing values are excluded and counted.`,
      ],
    };
  }

  // ---------------------------------------------------- numeric X × categorical Y
  if (xNumeric && yCategorical) {
    const groupLabels = new Set<string>();
    const yPresent = new Set<string>();
    const xValues: number[] = [];
    const pairs: Array<{ x: number; y: string; group: string }> = [];
    let missing = 0;
    for (const observation of observations) {
      const xv = numericValue(x, observation, settings);
      const yv = categoricalValue(y, observation);
      if (xv === undefined || yv === undefined) {
        missing += 1;
        continue;
      }
      let groupLabel = '';
      if (group) {
        const value = categoricalValue(group, observation);
        if (value === undefined) {
          missing += 1;
          continue;
        }
        groupLabel = value;
        groupLabels.add(value);
      }
      yPresent.add(yv);
      xValues.push(xv);
      pairs.push({ x: xv, y: yv, group: groupLabel });
    }
    if (pairs.length === 0) {
      return nowEmpty(
        resolution,
        {
          code: 'insufficient',
          message: `No ${unit.plural} have both ${x.name} and ${y.name} defined.`,
          suggestions: [
            'Choose another numeric or categorical variable.',
            'Relax the coverage threshold or filters.',
          ],
        },
        { ...base, candidateCount, missingCount: missing },
      );
    }
    const yCategories = orderCategories(yPresent, y);
    const seriesLabels = group ? orderCategories(groupLabels, group) : [];

    if (chartType === 'bar' || chartType === 'box') {
      const pools = new Map<string, number[]>();
      for (const pair of pairs) {
        const key = `${pair.y}\u0000${pair.group}`;
        const list = pools.get(key);
        if (list) list.push(pair.x);
        else pools.set(key, [pair.x]);
      }
      if (chartType === 'box') {
        const series = (seriesLabels.length > 0 ? seriesLabels : ['']).map(label => ({
          label: label || 'All observations',
          boxes: yCategories.map(category => {
            const pool = pools.get(`${category}\u0000${label}`);
            return pool ? boxStats(pool) : undefined;
          }),
        }));
        const boxCount = series.reduce(
          (count, one) => count + one.boxes.filter(box => box !== undefined).length,
          0,
        );
        const insufficientCount = series.reduce(
          (count, one) => count + one.boxes.filter(box => box === undefined).length,
          0,
        );
        if (boxCount === 0) {
          return nowEmpty(
            resolution,
            {
              code: 'insufficient',
              message: `Box plots need at least 3 observations in a category; none of the ${insufficientCount} categories/series qualifies.`,
              suggestions: [
                'Switch to Bar chart for averages/medians with smaller samples.',
                'Remove Group by or broaden the selection.',
              ],
            },
            { ...base, candidateCount, missingCount: missing },
          );
        }
        return {
          ...base,
          ok: true,
          categories: yCategories,
          groupedSeries: [],
          scatterSeries: [],
          boxes: series,
          boxInsufficientCount: insufficientCount,
          heatmap: null,
          observationCount: pairs.length,
          candidateCount,
          missingCount: missing,
          notes: [
            ...baseNotes,
            ...(insufficientCount > 0
              ? [`${insufficientCount} box${insufficientCount === 1 ? '' : 'es'} omitted for having fewer than 3 observations.`]
              : []),
          ],
        };
      }
      const series = (seriesLabels.length > 0 ? seriesLabels : ['']).map(label => ({
        label: label || x.name,
        values: yCategories.map(category => {
          const pool = pools.get(`${category}\u0000${label}`);
          return pool ? aggregateNumeric(pool, aggregation) : undefined;
        }),
        ns: yCategories.map(category => pools.get(`${category}\u0000${label}`)?.length ?? 0),
      }));
      return {
        ...base,
        ok: true,
        categories: yCategories,
        groupedSeries: series,
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: null,
        observationCount: pairs.length,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          `${x.name} is aggregated with ${aggregation} across ${y.name} categories.`,
        ],
      };
    }

    // Binned categorical distributions (stackedBar / stacked100 / heatmap).
    const bins = numericBins(xValues, x.formatAxisValue);
    const counts = new Map<string, number>();
    for (const pair of pairs) {
      const category = bins[binIndex(bins, pair.x)]!.label;
      const key = `${category}\u0000${pair.y}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const categories = bins.map(bin => bin.label);
    if (chartType === 'heatmap') {
      const cells: ExplorerHeatmapCell[] = [];
      yCategories.forEach((yCategory, yIndex) => {
        categories.forEach((category, xIndex) => {
          const value = counts.get(`${category}\u0000${yCategory}`) ?? 0;
          if (value > 0) cells.push({ x: xIndex, y: yIndex, value });
        });
      });
      return {
        ...base,
        ok: true,
        categories,
        groupedSeries: [],
        scatterSeries: [],
        boxes: [],
        boxInsufficientCount: 0,
        heatmap: { xCategories: categories, yCategories, cells },
        observationCount: pairs.length,
        candidateCount,
        missingCount: missing,
        notes: [
          ...baseNotes,
          `Automatic ${x.name} bins; heatmap counts observations per bin and ${y.name} category.`,
        ],
      };
    }
    const series = yCategories.map(yCategory => ({
      label: yCategory,
      values: categories.map(category => counts.get(`${category}\u0000${yCategory}`) ?? 0),
      ns: categories.map(category => counts.get(`${category}\u0000${yCategory}`) ?? 0),
    }));
    return {
      ...base,
      ok: true,
      categories,
      groupedSeries: series,
      scatterSeries: [],
      boxes: [],
      boxInsufficientCount: 0,
      heatmap: null,
      observationCount: pairs.length,
      candidateCount,
      missingCount: missing,
      notes: [
        ...baseNotes,
        `Automatic ${x.name} bins; bars count observations per bin and ${y.name} category.`,
      ],
    };
  }

  // ------------------------------------------------------------ fallback
  return nowEmpty(
    resolution,
    {
      code: 'unsupported',
      message: `The combination ${x.name} × ${y.name} is not supported by the Explorer aggregation engine.`,
      suggestions: [
        'Try a categorical, date or numeric X with a numeric Y, or two categorical variables.',
      ],
    },
    { ...base, candidateCount },
  );
}

/** Human-readable exploration label reused by tooltips/tests. */
export function explorerDescription(resolution: CompatibilityResolution): string {
  const x = resolution.x?.name ?? 'X';
  const y = resolution.y?.name;
  const group = resolution.groupBy?.name;
  const aggregation = resolution.aggregation ? resolution.aggregation : '';
  const chart = resolution.chartType ? CHART_TYPE_LABELS[resolution.chartType] : 'Chart';
  return [chart, y ? `${y} by ${x}` : x, group ? `grouped by ${group}` : '', aggregation]
    .filter(Boolean)
    .join(' · ');
}
