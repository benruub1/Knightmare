// TypeScript-side statistics scope filters over normalized per-game records.
// Date range and engine profile are resolved during loading (Rust-side);
// colour, opponent rating and opening are subsets applied here to the cached
// records, so changing them never triggers a backend reload and never
// recalculates chess metrics — aggregation always runs on the subset.

import { ratingDifferenceOf, type NormalizedGameMetrics } from './playerMetrics';
import { matchesRatingFilter, type RatingFilter } from './statisticsSettings';

export interface StatisticsFilter {
  color?: 'white' | 'black' | null;
  opponentRating?: RatingFilter | null;
  openingFamily?: string | null;
  /** Only meaningful together with `openingFamily`. */
  openingVariation?: string | null;
}

export interface StatisticsFilterCoverage {
  /** Records entering the filter. */
  total: number;
  excludedByColor: number;
  excludedByRating: number;
  /** Excluded because either rating was unavailable while a rating filter
   *  was active (counted separately from known-difference mismatches). */
  excludedByMissingRating: number;
  excludedByOpening: number;
  kept: number;
}

export interface FilteredRecords {
  records: NormalizedGameMetrics[];
  coverage: StatisticsFilterCoverage;
}

const ratingIsActive = (filter: RatingFilter | null | undefined): boolean =>
  !!filter && !(filter.kind === 'preset' && filter.preset === 'all');

/**
 * Apply the TS-side filters in fixed order (colour → rating → opening),
 * counting exclusions per stage. A specific opening variation only matches
 * records whose identified opening has exactly that variation (records with
 * no variation, or no opening, never match a specific variation).
 */
export function applyStatisticsFilter(
  records: readonly NormalizedGameMetrics[],
  filter: StatisticsFilter,
): FilteredRecords {
  const coverage: StatisticsFilterCoverage = {
    total: records.length,
    excludedByColor: 0,
    excludedByRating: 0,
    excludedByMissingRating: 0,
    excludedByOpening: 0,
    kept: 0,
  };
  let current = [...records];

  if (filter.color) {
    const color = filter.color;
    const next = current.filter(record => record.color === color);
    coverage.excludedByColor = current.length - next.length;
    current = next;
  }

  if (ratingIsActive(filter.opponentRating)) {
    const ratingFilter = filter.opponentRating!;
    const next: NormalizedGameMetrics[] = [];
    for (const record of current) {
      const difference = ratingDifferenceOf(record);
      if (difference === null) {
        coverage.excludedByMissingRating += 1;
      } else if (matchesRatingFilter(difference, ratingFilter)) {
        next.push(record);
      } else {
        coverage.excludedByRating += 1;
      }
    }
    current = next;
  }

  if (filter.openingFamily) {
    const family = filter.openingFamily;
    const variation = filter.openingVariation ?? null;
    const next = current.filter(record => {
      if (!record.opening || record.opening.family !== family) return false;
      // null = all variations; '' = explicitly the no-variation games.
      if (variation === null) return true;
      if (variation === '') return record.opening.variation === null;
      return record.opening.variation === variation;
    });
    coverage.excludedByOpening = current.length - next.length;
    current = next;
  }

  coverage.kept = current.length;
  return { records: current, coverage };
}

export interface OpeningFamilyOption {
  family: string;
  /** Distinct non-null variations seen for this family, sorted. */
  variations: string[];
  /** Whether games with no variation exist under this family. */
  hasNoVariation: boolean;
}

/**
 * Cascade options for the opening filters, derived from the identified
 * openings on records (never from the stored `games.opening` column, which
 * is often absent for imported games). Feed this the records after the
 * colour/rating filters but before opening filtering.
 */
export function openingFilterOptions(
  records: readonly NormalizedGameMetrics[],
): OpeningFamilyOption[] {
  const byFamily = new Map<string, { variations: Set<string>; hasNoVariation: boolean }>();
  for (const record of records) {
    if (!record.opening) continue;
    let entry = byFamily.get(record.opening.family);
    if (!entry) {
      entry = { variations: new Set(), hasNoVariation: false };
      byFamily.set(record.opening.family, entry);
    }
    if (record.opening.variation === null) entry.hasNoVariation = true;
    else entry.variations.add(record.opening.variation);
  }
  return [...byFamily.entries()]
    .map(([family, entry]) => ({
      family,
      variations: [...entry.variations].sort(),
      hasNoVariation: entry.hasNoVariation,
    }))
    .sort((a, b) => a.family.localeCompare(b.family));
}

/**
 * The variation to keep after a family change: the current variation when it
 * exists under the new family, otherwise null (invalid selections are
 * cleared, never carried across families).
 */
export function validVariationForFamily(
  options: readonly OpeningFamilyOption[],
  family: string | null | undefined,
  variation: string | null | undefined,
): string | null {
  if (!family || variation === null || variation === undefined) return null;
  const entry = options.find(option => option.family === family);
  if (!entry) return null;
  if (variation === '') return entry.hasNoVariation ? '' : null;
  return entry.variations.includes(variation) ? variation : null;
}
