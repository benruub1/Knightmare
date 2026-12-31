// Time-series aggregation over normalized per-game records: bucket records
// by their PGN date at the requested granularity, then run the existing
// aggregatePlayerMetrics per bucket (never average bucket aggregates).
//
// Dates keep their recorded precision — a `YYYY.MM` game can only enter
// month/year buckets, a `YYYY` game only year buckets, and unknown dates
// are counted as unbucketed, never coerced to a fabricated period start.

import {
  aggregatePlayerMetrics,
  type NormalizedGameMetrics,
  type PlayerMetricsAggregate,
} from './playerMetrics';
import type { StatisticsSettings } from './statisticsSettings';

export type TimeGranularity = 'day' | 'week' | 'month' | 'year';

export interface PgnDateParts {
  year: number;
  month?: number;
  day?: number;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

/**
 * Parse a stored PGN date (`YYYY.MM.DD`, partial forms allowed, `-` accepted
 * as a separator like the library bounds). `?` digits mean that component
 * is unknown: precision stops there. Returns null for wholly unknown or
 * invalid dates (`????.??.??`, month 13, February 30th…).
 */
export function parsePgnDateParts(date: string | null | undefined): PgnDateParts | null {
  if (!date) return null;
  const parts = date.trim().split(/[.\-]/);
  if (parts.length < 1 || parts.length > 3) return null;
  const numeric = (part: string): number | null => {
    if (!/^\d+$/.test(part)) return null;
    return Number.parseInt(part, 10);
  };
  const yearRaw = parts[0]!;
  if (yearRaw.length !== 4 || numeric(yearRaw) === null) return null;
  const year = numeric(yearRaw)!;
  const result: PgnDateParts = { year };
  if (parts.length === 1) return result;
  const month = numeric(parts[1]!);
  if (month === null) return result;
  if (month < 1 || month > 12) return null;
  result.month = month;
  if (parts.length === 2) return result;
  const day = numeric(parts[2]!);
  if (day === null) return result;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  result.day = day;
  return result;
}

interface IsoWeek {
  /** ISO week-numbering year (may differ from the calendar year). */
  year: number;
  week: number;
  /** Monday of the week as a sortable `YYYYMMDD` number. */
  mondayKey: number;
}

/** ISO 8601 week (Monday first) with correct week-year boundaries. */
function isoWeekOf(year: number, month: number, day: number): IsoWeek {
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayNum = (date.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(date.getTime() - dayNum * 86_400_000);
  // The Thursday of this week determines the ISO week-numbering year.
  const thursday = new Date(monday.getTime() + 3 * 86_400_000);
  const isoYear = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return {
    year: isoYear,
    week,
    mondayKey:
      monday.getUTCFullYear() * 10_000 + (monday.getUTCMonth() + 1) * 100 + monday.getUTCDate(),
  };
}

export interface TimeBucketKey {
  /** Sortable bucket identity; ISO weeks use the Monday, others the period start. */
  sortKey: number;
  label: string;
}

/** Bucket identity for one parsed date at one granularity, or null when the
 *  recorded precision cannot support that granularity. */
export function timeBucketKey(parts: PgnDateParts, granularity: TimeGranularity): TimeBucketKey | null {
  switch (granularity) {
    case 'year':
      return { sortKey: parts.year * 10_000 + 101, label: `${parts.year}` };
    case 'month':
      if (parts.month === undefined) return null;
      return {
        sortKey: parts.year * 10_000 + parts.month * 100 + 1,
        label: `${parts.year}-${pad2(parts.month)}`,
      };
    case 'day':
      if (parts.month === undefined || parts.day === undefined) return null;
      return {
        sortKey: parts.year * 10_000 + parts.month * 100 + parts.day,
        label: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`,
      };
    case 'week': {
      if (parts.month === undefined || parts.day === undefined) return null;
      const iso = isoWeekOf(parts.year, parts.month, parts.day);
      return {
        sortKey: iso.mondayKey,
        label: `${iso.year}-W${pad2(iso.week)}`,
      };
    }
  }
}

export interface TimeSeriesBucket {
  key: string;
  label: string;
  aggregate: PlayerMetricsAggregate;
}

export interface TimeSeriesResult {
  granularity: TimeGranularity;
  /** Non-empty buckets only, in chronological order. */
  buckets: TimeSeriesBucket[];
  /** Records whose dates are unknown or too imprecise for this granularity. */
  unbucketedCount: number;
  bucketedGames: number;
}

export function aggregateTimeSeries(
  records: readonly NormalizedGameMetrics[],
  granularity: TimeGranularity,
  settings: StatisticsSettings,
): TimeSeriesResult {
  const groups = new Map<string, { sortKey: number; label: string; records: NormalizedGameMetrics[] }>();
  let unbucketedCount = 0;
  for (const record of records) {
    const parts = parsePgnDateParts(record.date);
    const bucket = parts ? timeBucketKey(parts, granularity) : null;
    if (!bucket) {
      unbucketedCount += 1;
      continue;
    }
    const group = groups.get(bucket.label);
    if (group) group.records.push(record);
    else groups.set(bucket.label, { ...bucket, records: [record] });
  }
  const buckets: TimeSeriesBucket[] = [...groups.entries()]
    .sort((a, b) => a[1].sortKey - b[1].sortKey)
    .map(([key, group]) => ({
      key,
      label: group.label,
      aggregate: aggregatePlayerMetrics(group.records, settings),
    }));
  return {
    granularity,
    buckets,
    unbucketedCount,
    bucketedGames: records.length - unbucketedCount,
  };
}
