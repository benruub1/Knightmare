// Central configuration for player-statistics calculations. Every threshold
// lives here so a future settings interface can change them without touching
// calculation code. Thresholds are *strict* ("greater than"): a game at
// exactly the threshold percentage does not qualify.

export interface StatisticsSettings {
  /** Minimum qualifying-evaluation coverage (%) for general
   *  evaluation-derived metrics, accuracy included. Default: > 50%. */
  minCoveragePct: number;
  /** Minimum coverage (%) for volatility, which is gap-sensitive. */
  minVolatilityCoveragePct: number;
  /** Player-POV centipawns at/above which an advantage touch counts. */
  winningThresholdCp: number;
  /** Player-POV centipawns at/below which a disadvantage touch counts. */
  losingThresholdCp: number;
  /** Consecutive evaluated plies beyond a threshold required for a touch.
   *  Missing plies break a run. */
  advantagePersistencePlies: number;
  /** Explicit profile pin (engine + version + configuration + network);
   *  null/undefined means automatic selection. */
  engineProfileId?: string | null;
  /** Profiles removed from the candidate pool (no fallback to them). */
  excludedEngineProfileIds: readonly string[];
}

export const DEFAULT_STATISTICS_SETTINGS: Readonly<StatisticsSettings> = Object.freeze({
  minCoveragePct: 50,
  minVolatilityCoveragePct: 80,
  winningThresholdCp: 300,
  losingThresholdCp: -300,
  advantagePersistencePlies: 3,
  engineProfileId: null,
  excludedEngineProfileIds: [],
});

/** Merge overrides over the defaults, ignoring `undefined` fields so callers
 *  can pass partial settings safely. */
export function resolveStatisticsSettings(
  overrides?: Partial<StatisticsSettings> | null,
): StatisticsSettings {
  if (!overrides) return DEFAULT_STATISTICS_SETTINGS;
  return {
    minCoveragePct: overrides.minCoveragePct ?? DEFAULT_STATISTICS_SETTINGS.minCoveragePct,
    minVolatilityCoveragePct:
      overrides.minVolatilityCoveragePct ?? DEFAULT_STATISTICS_SETTINGS.minVolatilityCoveragePct,
    winningThresholdCp:
      overrides.winningThresholdCp ?? DEFAULT_STATISTICS_SETTINGS.winningThresholdCp,
    losingThresholdCp:
      overrides.losingThresholdCp ?? DEFAULT_STATISTICS_SETTINGS.losingThresholdCp,
    advantagePersistencePlies:
      overrides.advantagePersistencePlies ??
      DEFAULT_STATISTICS_SETTINGS.advantagePersistencePlies,
    engineProfileId: overrides.engineProfileId ?? null,
    excludedEngineProfileIds: overrides.excludedEngineProfileIds ?? [],
  };
}

// ------------------------------------------------------- opponent ratings

/**
 * Opponent-rating filter model. The difference is always
 * `opponentRating − playerRating` for the same game (positive = opponent is
 * higher-rated). Exactly one filter is active at a time: a named preset from
 * `RATING_PRESETS`, or a custom comparison. Games with a missing rating on
 * either side never match an active rating filter (except preset `all`,
 * which imposes no restriction) — missing values are excluded and counted,
 * never inferred.
 */
export type RatingPresetId =
  | 'all'
  | 'muchLower'
  | 'lower'
  | 'similar'
  | 'higher'
  | 'muchHigher'
  | 'anyLower'
  | 'anyHigher';

export type CustomRatingOperator = 'between' | 'atLeast' | 'atMost' | 'greaterThan' | 'lessThan';

export type RatingFilter =
  | { kind: 'preset'; preset: RatingPresetId }
  | { kind: 'custom'; operator: CustomRatingOperator; minElo: number | null; maxElo: number | null };

export const ALL_RATING_FILTER: RatingFilter = Object.freeze({ kind: 'preset', preset: 'all' });

interface RatingPreset {
  id: RatingPresetId;
  label: string;
  /** Inclusive Elo-difference bounds; null = unbounded on that side. */
  minElo: number | null;
  maxElo: number | null;
}

/** Detailed categories partition every known difference exactly once;
 *  `anyLower`/`anyHigher` are unions of the detailed ones. */
export const RATING_PRESETS: readonly RatingPreset[] = [
  { id: 'all', label: 'All opponents', minElo: null, maxElo: null },
  { id: 'muchLower', label: 'Much lower', minElo: null, maxElo: -300 },
  { id: 'lower', label: 'Lower', minElo: -299, maxElo: -100 },
  { id: 'similar', label: 'Similar', minElo: -99, maxElo: 99 },
  { id: 'higher', label: 'Higher', minElo: 100, maxElo: 299 },
  { id: 'muchHigher', label: 'Much higher', minElo: 300, maxElo: null },
  { id: 'anyLower', label: 'Any lower', minElo: null, maxElo: -100 },
  { id: 'anyHigher', label: 'Any higher', minElo: 100, maxElo: null },
];

export function ratingPreset(id: RatingPresetId): RatingPreset {
  return RATING_PRESETS.find(preset => preset.id === id) ?? RATING_PRESETS[0]!;
}

/** The detailed category a difference falls into (never `all`/`any*`). */
export function ratingCategory(difference: number): Exclude<RatingPresetId, 'all' | 'anyLower' | 'anyHigher'> {
  if (difference <= -300) return 'muchLower';
  if (difference <= -100) return 'lower';
  if (difference <= 99) return 'similar';
  if (difference <= 299) return 'higher';
  return 'muchHigher';
}

const within = (difference: number, minElo: number | null, maxElo: number | null): boolean =>
  (minElo === null || difference >= minElo) && (maxElo === null || difference <= maxElo);

/**
 * Validate a custom rating filter. Returns an error message, or null when
 * valid. Bounds are never silently swapped or clamped: a `between` with
 * min > max, a missing required bound, or a non-integer value is an error.
 */
export function validateRatingFilter(filter: RatingFilter): string | null {
  if (filter.kind === 'preset') return null;
  const checkInteger = (value: number | null, name: string): string | null => {
    if (value === null) return `A ${name} value is required for this comparison.`;
    if (!Number.isInteger(value)) return `The ${name} must be a whole Elo difference.`;
    return null;
  };
  switch (filter.operator) {
    case 'between': {
      const minError = checkInteger(filter.minElo, 'minimum');
      if (minError) return minError;
      const maxError = checkInteger(filter.maxElo, 'maximum');
      if (maxError) return maxError;
      if (filter.minElo! > filter.maxElo!) {
        return 'Minimum cannot exceed maximum.';
      }
      return null;
    }
    case 'atLeast':
    case 'greaterThan':
      return checkInteger(filter.minElo, 'threshold');
    case 'atMost':
    case 'lessThan':
      return checkInteger(filter.maxElo, 'threshold');
  }
}

/**
 * Whether a known/unknown Elo difference passes the filter. `null` (either
 * rating missing) passes only the unrestricted preset.
 */
export function matchesRatingFilter(
  difference: number | null | undefined,
  filter: RatingFilter | null | undefined,
): boolean {
  if (!filter || (filter.kind === 'preset' && filter.preset === 'all')) return true;
  if (difference === null || difference === undefined) return false;
  if (filter.kind === 'preset') {
    const preset = ratingPreset(filter.preset);
    return within(difference, preset.minElo, preset.maxElo);
  }
  switch (filter.operator) {
    case 'between':
      return within(difference, filter.minElo, filter.maxElo);
    case 'atLeast':
      return filter.minElo !== null && difference >= filter.minElo;
    case 'atMost':
      return filter.maxElo !== null && difference <= filter.maxElo;
    case 'greaterThan':
      return filter.minElo !== null && difference > filter.minElo;
    case 'lessThan':
      return filter.maxElo !== null && difference < filter.maxElo;
  }
}

const fmtElo = (value: number): string => (value > 0 ? `+${value}` : `${value}`);

/** Human-readable one-line description, e.g. for the statistics header. */
export function describeRatingFilter(filter: RatingFilter | null | undefined): string {
  if (!filter || (filter.kind === 'preset' && filter.preset === 'all')) return 'All opponents';
  if (filter.kind === 'preset') {
    const preset = ratingPreset(filter.preset);
    if (preset.minElo !== null && preset.maxElo !== null) {
      return `${preset.label} (${fmtElo(preset.minElo)} to ${fmtElo(preset.maxElo)} Elo)`;
    }
    if (preset.minElo !== null) return `${preset.label} (≥ ${fmtElo(preset.minElo)} Elo)`;
    return `${preset.label} (≤ ${fmtElo(preset.maxElo ?? 0)} Elo)`;
  }
  switch (filter.operator) {
    case 'between':
      return `Between ${fmtElo(filter.minElo ?? 0)} and ${fmtElo(filter.maxElo ?? 0)} Elo`;
    case 'atLeast':
      return `At least ${fmtElo(filter.minElo ?? 0)} Elo`;
    case 'atMost':
      return `At most ${fmtElo(filter.maxElo ?? 0)} Elo`;
    case 'greaterThan':
      return `Higher than ${fmtElo(filter.minElo ?? 0)} Elo`;
    case 'lessThan':
      return `Lower than ${fmtElo(filter.maxElo ?? 0)} Elo`;
  }
}

/**
 * Strict-greater-than coverage test on integer counts, so the exact boundary
 * (50 played of 100 total at a 50% threshold) never qualifies and floating
 * point cannot smuggle it in: `evaluated * 100 > thresholdPct * total`.
 */
export function qualifiesForCoverage(
  evaluatedPlies: number,
  totalPositions: number,
  thresholdPct: number,
): boolean {
  if (totalPositions <= 0 || evaluatedPlies <= 0) return false;
  return evaluatedPlies * 100 > thresholdPct * totalPositions;
}

// ------------------------------------------------- editable metric parameters

/** The numeric parameters exposed by the Statistics → Metrics reference.
 *  (`engineProfileId` and `excludedEngineProfileIds` are filter controls on
 *  the dashboard, not metric parameters.) */
export type EditableStatisticsSettingKey =
  | 'minCoveragePct'
  | 'minVolatilityCoveragePct'
  | 'winningThresholdCp'
  | 'losingThresholdCp'
  | 'advantagePersistencePlies';

export interface StatisticsSettingDefinition {
  key: EditableStatisticsSettingKey;
  label: string;
  description: string;
  /** Unit shown next to the input. */
  unit: string;
  /** Default in the same display units as the input. */
  defaultValue: number;
  step: number;
  min: number;
  max: number;
  /** Stored value = display value × scale (e.g. pawns × 100 = centipawns). */
  scale: number;
}

const CP_SCALE = 100;

/** Ordered parameter definitions used by the metrics page and its tests. */
export const STATISTICS_SETTING_DEFINITIONS: readonly StatisticsSettingDefinition[] = [
  {
    key: 'minCoveragePct',
    label: 'Minimum evaluation coverage',
    description:
      'Only games whose qualifying evaluated plies strictly exceed this share of mainline positions contribute to evaluation-derived metrics.',
    unit: '%',
    defaultValue: DEFAULT_STATISTICS_SETTINGS.minCoveragePct,
    step: 1,
    min: 0,
    max: 100,
    scale: 1,
  },
  {
    key: 'minVolatilityCoveragePct',
    label: 'Minimum volatility coverage',
    description:
      'Volatility is sensitive to missing plies, so it uses its own stricter evaluation-coverage threshold.',
    unit: '%',
    defaultValue: DEFAULT_STATISTICS_SETTINGS.minVolatilityCoveragePct,
    step: 1,
    min: 0,
    max: 100,
    scale: 1,
  },
  {
    key: 'winningThresholdCp',
    label: 'Winning position threshold',
    description:
      'Player-perspective evaluation at or above which a position counts as a winning advantage.',
    unit: 'pawns',
    defaultValue: DEFAULT_STATISTICS_SETTINGS.winningThresholdCp / CP_SCALE,
    step: 0.5,
    min: 0.01,
    max: 100,
    scale: CP_SCALE,
  },
  {
    key: 'losingThresholdCp',
    label: 'Losing position threshold',
    description:
      'Player-perspective evaluation at or below which a position counts as a significant disadvantage.',
    unit: 'pawns',
    defaultValue: DEFAULT_STATISTICS_SETTINGS.losingThresholdCp / CP_SCALE,
    step: 0.5,
    min: -100,
    max: -0.01,
    scale: CP_SCALE,
  },
  {
    key: 'advantagePersistencePlies',
    label: 'Advantage persistence',
    description:
      'Consecutive evaluated plies beyond the winning/losing threshold required before the advantage or disadvantage counts. Missing plies break a run.',
    unit: 'plies',
    defaultValue: DEFAULT_STATISTICS_SETTINGS.advantagePersistencePlies,
    step: 1,
    min: 1,
    max: 100,
    scale: 1,
  },
];

export function settingDefinition(
  key: EditableStatisticsSettingKey,
): StatisticsSettingDefinition {
  return (
    STATISTICS_SETTING_DEFINITIONS.find(definition => definition.key === key) ??
    STATISTICS_SETTING_DEFINITIONS[0]!
  );
}

/** Display value shown in a parameter input for the current settings. */
export function settingInputValue(
  settings: Pick<StatisticsSettings, EditableStatisticsSettingKey>,
  key: EditableStatisticsSettingKey,
): number {
  const definition = settingDefinition(key);
  const internal = settings[key];
  const value = internal / definition.scale;
  // Trim floating noise from the display conversion (e.g. 300 / 100 = 3).
  return Number(value.toFixed(4));
}

/** Format a setting from stored units for display (e.g. +3.00 pawns). */
export function formatSettingDisplay(
  settings: Pick<StatisticsSettings, EditableStatisticsSettingKey>,
  key: EditableStatisticsSettingKey,
): string {
  const value = settingInputValue(settings, key);
  if (key === 'winningThresholdCp' || key === 'losingThresholdCp') {
    return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
  }
  return Number.isInteger(value) ? String(value) : String(value);
}

export interface ParsedSetting {
  /** Stored value in the settings model (centipawns for thresholds). */
  value?: number;
  error?: string;
}

/** Parse + validate one UI input value. Invalid input never changes settings. */
export function parseSettingInput(
  key: EditableStatisticsSettingKey,
  raw: string,
): ParsedSetting {
  const definition = settingDefinition(key);
  const trimmed = raw.trim();
  if (trimmed === '') return { error: `${definition.label} is required.` };
  const displayValue = Number(trimmed);
  if (!Number.isFinite(displayValue)) {
    return { error: `${definition.label} must be a number.` };
  }
  if (key === 'advantagePersistencePlies' && !Number.isInteger(displayValue)) {
    return { error: 'Advantage persistence must be a whole number of plies.' };
  }
  if (displayValue < definition.min - 1e-9 || displayValue > definition.max + 1e-9) {
    if (key === 'winningThresholdCp') {
      return { error: 'Winning position threshold must be greater than 0.' };
    }
    if (key === 'losingThresholdCp') {
      return { error: 'Losing position threshold must be below 0.' };
    }
    if (definition.max === 100 && definition.min === 0) {
      return { error: `${definition.label} must be between 0% and 100%.` };
    }
    return { error: `${definition.label} must be between ${definition.min} and ${definition.max} ${definition.unit}.` };
  }
  const internal = definition.scale === 1 ? displayValue : Math.round(displayValue * definition.scale);
  if (key === 'advantagePersistencePlies' && internal < 1) {
    return { error: 'Advantage persistence must be at least 1 ply.' };
  }
  return { value: internal };
}

/** Apply a stored value to a settings object, keeping other fields intact. */
export function withSettingValue(
  settings: StatisticsSettings,
  key: EditableStatisticsSettingKey,
  value: number,
): StatisticsSettings {
  return resolveStatisticsSettings({ ...settings, [key]: value });
}
