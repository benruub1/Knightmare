// Dimensional grouping over normalized per-game records, and the metric
// registry used by the explore chart. Every group is aggregated with the
// existing aggregatePlayerMetrics over its record subset — there is no
// second aggregation implementation. Time grouping lives in timeSeries.ts.

import {
  aggregatePlayerMetrics,
  ratingDifferenceOf,
  type MetricMean,
  type NormalizedGameMetrics,
  type PlayerMetricsAggregate,
} from './playerMetrics';
import { ratingCategory, ratingPreset, type StatisticsSettings } from './statisticsSettings';

export type StatisticsDimension = 'opening' | 'colour' | 'outcome' | 'ratingCategory';

export interface MetricGroup {
  key: string;
  label: string;
  aggregate: PlayerMetricsAggregate;
}

export interface GroupingResult {
  groups: MetricGroup[];
  /** Records that could not be placed in any group (e.g. no rating known,
   *  or no identified opening for the opening dimension). */
  ungroupedCount: number;
}

const OUTCOME_LABELS: Record<'win' | 'draw' | 'loss', string> = {
  win: 'Wins',
  draw: 'Draws',
  loss: 'Losses',
};

/**
 * Aggregate records per dimension value. Groups appear only when they hold
 * at least one record. Opening groups are sorted by games descending;
 * colour/outcome/rating groups use their natural order.
 */
export function aggregateGroups(
  records: readonly NormalizedGameMetrics[],
  dimension: StatisticsDimension,
  settings: StatisticsSettings,
): GroupingResult {
  const buckets = new Map<string, { label: string; order: number; records: NormalizedGameMetrics[] }>();
  let ungroupedCount = 0;
  const push = (key: string, label: string, order: number, record: NormalizedGameMetrics): void => {
    const bucket = buckets.get(key);
    if (bucket) bucket.records.push(record);
    else buckets.set(key, { label, order, records: [record] });
  };

  for (const record of records) {
    // Unknown-result games are excluded from statistics entirely.
    if (record.outcome === 'unknown') continue;
    switch (dimension) {
      case 'opening': {
        if (!record.opening) {
          ungroupedCount += 1;
          break;
        }
        push(record.opening.family, record.opening.family, 0, record);
        break;
      }
      case 'colour':
        push(record.color, record.color === 'white' ? 'White' : 'Black', record.color === 'white' ? 0 : 1, record);
        break;
      case 'outcome':
        push(
          record.outcome,
          OUTCOME_LABELS[record.outcome],
          { win: 0, draw: 1, loss: 2 }[record.outcome],
          record,
        );
        break;
      case 'ratingCategory': {
        const difference = ratingDifferenceOf(record);
        if (difference === null) {
          ungroupedCount += 1;
          break;
        }
        const category = ratingCategory(difference);
        push(category, ratingPreset(category).label, { muchLower: 0, lower: 1, similar: 2, higher: 3, muchHigher: 4 }[category], record);
        break;
      }
    }
  }

  const groups: MetricGroup[] = [...buckets.entries()].map(([key, bucket]) => ({
    key,
    label: bucket.label,
    aggregate: aggregatePlayerMetrics(bucket.records, settings),
  }));
  if (dimension === 'opening') {
    groups.sort(
      (a, b) => b.aggregate.games - a.aggregate.games || a.label.localeCompare(b.label),
    );
  } else {
    const orderOf = (key: string): number => buckets.get(key)?.order ?? 99;
    groups.sort((a, b) => orderOf(a.key) - orderOf(b.key));
  }
  return { groups, ungroupedCount };
}

// ------------------------------------------------------------- metric registry

export interface ExploreMetric {
  id: string;
  label: string;
  format: (value: number) => string;
  /** False for result-only metrics that need no engine analysis. */
  engineDependent: boolean;
  extract: (aggregate: PlayerMetricsAggregate) => MetricMean;
}

const pct1 = (value: number): string => `${value.toFixed(1)}%`;
const signedPp = (value: number): string => `${value > 0 ? '+' : ''}${value.toFixed(1)} pp`;
const signedPawns = (value: number): string =>
  `${value > 0 ? '+' : ''}${(value / 100).toFixed(2)}`;
const whole = (value: number): string => value.toFixed(0);
const volatilityPp = (value: number): string => `${(value * 100).toFixed(1)} pp`;

/** Every metric the explore chart (and selectors) can plot, extracted from
 *  the standard aggregate — per-metric sample sizes ride along as `n`. */
export const EXPLORE_METRICS: readonly ExploreMetric[] = [
  { id: 'accuracy', label: 'Accuracy', format: pct1, engineDependent: true, extract: a => a.accuracy },
  { id: 'relativeAccuracy', label: 'Relative accuracy', format: pct1, engineDependent: true, extract: a => a.relativeAccuracy },
  { id: 'acpl', label: 'ACPL', format: whole, engineDependent: true, extract: a => a.acpl },
  { id: 'winPct', label: 'Win % (known results)', format: pct1, engineDependent: false, extract: a => ({ value: a.winPct, n: a.knownResults }) },
  { id: 'games', label: 'Games', format: whole, engineDependent: false, extract: a => ({ value: a.games, n: a.games }) },
  { id: 'inaccuraciesPerGame', label: 'Inaccuracies / game', format: v => v.toFixed(1), engineDependent: true, extract: a => a.mistakes.inaccuraciesPerGame },
  { id: 'blundersPer100', label: 'Blunders / 100 moves', format: v => v.toFixed(1), engineDependent: true, extract: a => a.mistakes.blundersPer100Moves },
  { id: 'openingExitEval', label: 'Opening exit eval', format: signedPawns, engineDependent: true, extract: a => a.phaseEvaluations.openingExitEval },
  { id: 'middlegameChange', label: 'Middlegame eval change', format: signedPawns, engineDependent: true, extract: a => a.phaseEvaluations.middlegameChange },
  { id: 'endgameChange', label: 'Endgame eval change', format: signedPawns, engineDependent: true, extract: a => a.phaseEvaluations.endgameChange },
  { id: 'volatility', label: 'Volatility (overall)', format: volatilityPp, engineDependent: true, extract: a => a.volatility.overall },
  { id: 'volatilityMiddlegame', label: 'Volatility (middlegame)', format: volatilityPp, engineDependent: true, extract: a => a.volatility.middlegame },
  { id: 'volatilityEndgame', label: 'Volatility (endgame)', format: volatilityPp, engineDependent: true, extract: a => a.volatility.endgame },
  { id: 'maxSwing', label: 'Max eval swing', format: whole, engineDependent: true, extract: a => a.volatility.maxSwingOverall },
  { id: 'openingVolatility', label: 'Volatility (opening)', format: volatilityPp, engineDependent: true, extract: a => a.volatility.opening },
  { id: 'volatilityResult', label: 'Volatility effect', format: signedPp, engineDependent: true, extract: a => a.volatilityResult.overall },
  {
    id: 'conversion', label: 'Conversion rate', format: pct1, engineDependent: true,
    extract: a => ({ value: a.conversion.advantageConversion.percentage, n: a.conversion.advantageConversion.total }),
  },
  {
    id: 'comeback', label: 'Comeback rate', format: pct1, engineDependent: true,
    extract: a => ({ value: a.conversion.comeback.percentage, n: a.conversion.comeback.total }),
  },
];

export function exploreMetric(id: string): ExploreMetric {
  return EXPLORE_METRICS.find(metric => metric.id === id) ?? EXPLORE_METRICS[0]!;
}
