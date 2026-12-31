// Optional Explorer-local filters. These narrow the report's already-filtered
// game population without touching the dashboard or reloading the backend.

import type { NormalizedGameMetrics } from '../playerMetrics';

export interface ExplorerFilters {
  color: '' | 'white' | 'black';
  outcome: '' | 'win' | 'draw' | 'loss';
  openingFamily: string;
}

export const EMPTY_EXPLORER_FILTERS: Readonly<ExplorerFilters> = Object.freeze({
  color: '',
  outcome: '',
  openingFamily: '',
});

export const EXPLORER_FILTER_OPTIONS = {
  colour: [
    { value: '', label: 'All colours' },
    { value: 'white', label: 'White' },
    { value: 'black', label: 'Black' },
  ],
  outcome: [
    { value: '', label: 'All results' },
    { value: 'win', label: 'Win' },
    { value: 'draw', label: 'Draw' },
    { value: 'loss', label: 'Loss' },
  ],
} as const;

export function filterExplorerRecords(
  records: readonly NormalizedGameMetrics[],
  filters: ExplorerFilters,
): NormalizedGameMetrics[] {
  return records.filter(record => {
    if (record.outcome === 'unknown') return false;
    if (filters.color && record.color !== filters.color) return false;
    if (filters.outcome && record.outcome !== filters.outcome) return false;
    if (filters.openingFamily && record.opening?.family !== filters.openingFamily) return false;
    return true;
  });
}

export function activeExplorerFilterCount(filters: ExplorerFilters): number {
  return (
    (filters.color ? 1 : 0) +
    (filters.outcome ? 1 : 0) +
    (filters.openingFamily ? 1 : 0)
  );
}

export function openingFilterChoices(
  records: readonly NormalizedGameMetrics[],
): { value: string; label: string }[] {
  const families = new Set<string>();
  for (const record of records) {
    if (record.outcome !== 'unknown' && record.opening) families.add(record.opening.family);
  }
  return [
    { value: '', label: 'All openings' },
    ...[...families].sort((a, b) => a.localeCompare(b)).map(family => ({
      value: family,
      label: family,
    })),
  ];
}
