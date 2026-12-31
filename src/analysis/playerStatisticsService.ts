// Player statistics service: the single path from stored games to player
// analytics. It loads the Rust-side scoped evaluations (engine selection and
// date range are resolved there), calculates one normalized record per game
// with the existing per-game logic, caches those records in memory, and then
// applies in-memory filters (colour, opponent rating, opening), aggregation,
// filter-option derivation and time-series bucketing over the cache.
//
// Cache identity is (player, engine selection, excluded profiles, date
// range). Colour/rating/opening/granularity changes never reload. Callers
// invalidate explicitly when profile data may have changed (sync, refresh).

import {
  library,
  type AvailableEngineProfile,
  type LibraryApi,
  type PlayerGameEvaluation,
} from '../libraryDb';
import { OpeningBook, type OpeningMatch } from '../openings';
import {
  aggregatePlayerMetrics,
  calculateGameMetrics,
  ratingDifferenceOf,
  type NormalizedGameMetrics,
  type PlayerMetricsAggregate,
} from './playerMetrics';
import {
  applyStatisticsFilter,
  openingFilterOptions,
  type OpeningFamilyOption,
  type StatisticsFilter,
  type StatisticsFilterCoverage,
} from './playerStatisticsFilter';
import type { HierarchyFilter } from '../hierarchyPicker';
import {
  resolveStatisticsSettings,
  type StatisticsSettings,
} from './statisticsSettings';
import { aggregateTimeSeries, type TimeGranularity, type TimeSeriesResult } from './timeSeries';

/** The slice of OpeningBook the service needs (injectable for tests). */
export interface OpeningIdentifier {
  readonly ready: boolean;
  load(): Promise<void>;
  identify(startFen: string, moves: readonly string[]): OpeningMatch | undefined;
}

const defaultOpeningBook = (): OpeningIdentifier =>
  new OpeningBook(async file => {
    const response = await fetch(`./assets/openings/${file}.tsv`);
    if (!response.ok) throw new Error(`opening data ${file}: ${response.status}`);
    return response.text();
  });

/** Loader-side scope (Rust): the date range. Engine selection rides in
 *  StatisticsSettings (`engineProfileId` / `excludedEngineProfileIds`). */
export interface StatisticsDateRange {
  dateFrom?: string | null;
  dateTo?: string | null;
  includeUndated?: boolean | null;
}

export interface StatisticsCoverage {
  /** Games returned by the loader (after date/engine scoping). */
  loadedGames: number;
  totalGamesBeforeDateFilter: number;
  gamesExcludedByDate: number;
  gamesWithSelectedAnalysis: number;
  gamesWithUsableEvaluations: number;
  gamesWithoutUsableEvaluations: number;
  /** Games with occurrence analyses, none matching the current revision. */
  revisionMismatchExclusions: number;
  legacyOnlyGames: number;
  /** Loaded games missing a player or opponent rating. */
  gamesWithUnknownRatings: number;
  /** Exclusions by the TS-side filters active for this report. */
  excludedByActiveFilters: StatisticsFilterCoverage;
  selectedEngineProfiles: { engineProfileId: string; engineName: string | null }[];
  availableEngineProfiles: AvailableEngineProfile[];
  /** Games the chosen time granularity could not bucket. */
  unbucketedGames: number;
}

export type StatisticsLocation = HierarchyFilter & { matchNone?: boolean };

function normalizeLocation(
  location: StatisticsLocation | null | undefined,
): StatisticsLocation | null {
  if (!location) return null;
  const normalized: StatisticsLocation = {
    classifications: [...(location.classifications ?? [])].sort(),
    providers: [...(location.providers ?? [])].sort(),
    providerIds: [...(location.providerIds ?? [])].sort(),
    collectionIds: [...(location.collectionIds ?? [])].sort(),
    onlineAccountIds: [...(location.onlineAccountIds ?? [])].sort(),
    onlineAccountKeys: [...(location.onlineAccountKeys ?? [])].sort(),
    custom: Boolean(location.custom),
    matchNone: Boolean(location.matchNone),
  };
  const empty =
    normalized.classifications!.length === 0 &&
    normalized.providers!.length === 0 &&
    normalized.providerIds!.length === 0 &&
    normalized.collectionIds!.length === 0 &&
    normalized.onlineAccountIds!.length === 0 &&
    normalized.onlineAccountKeys!.length === 0 &&
    !normalized.custom &&
    !normalized.matchNone;
  return empty ? null : normalized;
}

export interface PlayerStatisticsReport {
  settings: StatisticsSettings;
  filter: StatisticsFilter;
  dateRange: StatisticsDateRange;
  collectionId: string | null;
  location: StatisticsLocation | null;
  overall: PlayerMetricsAggregate;
  white: PlayerMetricsAggregate;
  black: PlayerMetricsAggregate;
  /** Records after TS-side filtering (the population behind the aggregates). */
  games: NormalizedGameMetrics[];
  /** All loaded records before TS-side filtering. */
  loadedGames: NormalizedGameMetrics[];
  /** Family/variation cascade options from the colour+rating-filtered records. */
  filterOptions: OpeningFamilyOption[];
  coverage: StatisticsCoverage;
  timeSeries: TimeSeriesResult;
}

export interface LoadPlayerStatisticsOptions {
  settings?: Partial<StatisticsSettings>;
  filter?: StatisticsFilter;
  dateRange?: StatisticsDateRange;
  /** Loader-side folder (collection) scope; null/undefined = all folders. */
  collectionId?: string | null;
  /** Library folder-picker selection (hierarchy filter) for parity with Games. */
  location?: StatisticsLocation | null;
  granularity?: TimeGranularity;
}

interface LoadedScope {
  records: NormalizedGameMetrics[];
  totalGamesBeforeDateFilter: number;
  availableEngineProfiles: AvailableEngineProfile[];
  profileNames: Map<string, string | null>;
}

export class PlayerStatisticsService {
  private readonly cache = new Map<string, Promise<LoadedScope>>();

  constructor(
    private readonly api: LibraryApi = library,
    private readonly openingBook: OpeningIdentifier = defaultOpeningBook(),
    private readonly baseSettings?: Partial<StatisticsSettings>,
  ) {}

  /** Drop cached scopes for one player (or all when omitted). Call after
   *  syncs/imports/edits that may have changed games or analyses. */
  invalidate(playerId?: string): void {
    if (playerId === undefined) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${playerId}\0`)) this.cache.delete(key);
    }
  }

  private async openingFor(
    game: PlayerGameEvaluation,
  ): Promise<OpeningMatch | undefined> {
    if (game.startFen === null || game.moves.length === 0) return undefined;
    if (!this.openingBook.ready) {
      // Identification is best-effort: without the book the game simply has
      // no opening classification, never an invented "unknown" bucket.
      try {
        await this.openingBook.load();
      } catch {
        return undefined;
      }
    }
    return this.openingBook.identify(game.startFen, game.moves);
  }

  /** Pure per-game step, exposed for tests and reuse: one loaded game plus
   *  its identified opening becomes one normalized metrics record. */
  recordFor(
    game: PlayerGameEvaluation,
    openingMatch: OpeningMatch | undefined,
    settings: StatisticsSettings,
  ): NormalizedGameMetrics {
    return calculateGameMetrics({
      gameId: game.gameId,
      color: game.color,
      result: game.result,
      date: game.date,
      whiteElo: game.whiteElo,
      blackElo: game.blackElo,
      startFen: game.startFen,
      moves: game.moves,
      checkpoints: game.checkpoints,
      selectedAnalysisId: game.selectedAnalysisId,
      engineProfileId: game.engineProfileId,
      hasLegacyAnalysis: game.hasLegacyAnalysis,
      hasOccurrenceAnalysis: game.hasOccurrenceAnalysis,
      revisionMatched: game.revisionId !== null,
      openingMatch,
      settings,
    });
  }

  private cacheKey(
    playerId: string,
    settings: StatisticsSettings,
    dateRange: StatisticsDateRange,
    collectionId: string | null,
    location: StatisticsLocation | null,
  ): string {
    return [
      playerId,
      settings.engineProfileId ?? '',
      [...settings.excludedEngineProfileIds].sort().join(','),
      // Threshold/persistence settings are baked into each normalized record;
      // coverage thresholds are applied later during aggregation.
      settings.winningThresholdCp,
      settings.losingThresholdCp,
      settings.advantagePersistencePlies,
      collectionId ?? '',
      location ? JSON.stringify(location) : '',
      dateRange.dateFrom ?? '',
      dateRange.dateTo ?? '',
      dateRange.includeUndated === null || dateRange.includeUndated === undefined
        ? 'default'
        : String(dateRange.includeUndated),
    ].join('\0');
  }

  /** Load (or reuse) the normalized records for one loader scope. Backend
   *  failures evict the cache entry so a retry can succeed. */
  loadRecords(
    playerId: string,
    settings: StatisticsSettings,
    dateRange: StatisticsDateRange = {},
    collectionId: string | null = null,
    location: StatisticsLocation | null = null,
  ): Promise<LoadedScope> {
    const normalizedLocation = normalizeLocation(location);
    const key = this.cacheKey(playerId, settings, dateRange, collectionId, normalizedLocation);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const pending = (async (): Promise<LoadedScope> => {
      const result = await this.api.getPlayerEvaluationGames({
        playerId,
        color: null,
        engineProfileId: settings.engineProfileId ?? null,
        excludedEngineProfileIds: [...settings.excludedEngineProfileIds],
        collectionId,
        classifications: normalizedLocation?.classifications ?? null,
        providers: normalizedLocation?.providers ?? null,
        providerIds: normalizedLocation?.providerIds ?? null,
        collectionIds: normalizedLocation?.collectionIds ?? null,
        custom: normalizedLocation?.custom ?? null,
        onlineAccountIds: normalizedLocation?.onlineAccountIds ?? null,
        onlineAccountKeys: normalizedLocation?.onlineAccountKeys ?? null,
        matchNone: normalizedLocation?.matchNone ?? null,
        dateFrom: dateRange.dateFrom ?? null,
        dateTo: dateRange.dateTo ?? null,
        includeUndated: dateRange.includeUndated ?? null,
      });
      const records: NormalizedGameMetrics[] = [];
      const profileNames = new Map<string, string | null>();
      for (const game of result.games) {
        const openingMatch = await this.openingFor(game);
        records.push(this.recordFor(game, openingMatch, settings));
        if (game.engineProfileId) {
          profileNames.set(game.engineProfileId, game.engineName);
        }
      }
      return {
        records,
        totalGamesBeforeDateFilter: result.totalGamesBeforeDateFilter,
        availableEngineProfiles: result.availableEngineProfiles,
        profileNames,
      };
    })();
    this.cache.set(key, pending);
    pending.catch(() => {
      if (this.cache.get(key) === pending) this.cache.delete(key);
    });
    return pending;
  }

  /** Pure report step over already-loaded records: filter, aggregate,
   *  derive cascade options and time series, and compose coverage. */
  computeReport(
    scope: LoadedScope,
    settings: StatisticsSettings,
    filter: StatisticsFilter,
    dateRange: StatisticsDateRange,
    granularity: TimeGranularity,
    collectionId: string | null = null,
    location: StatisticsLocation | null = null,
  ): PlayerStatisticsReport {
    // Unknown-result games are removed from every statistic (totals,
    // percentages, openings and time series), never just a denominator.
    const loaded = scope.records.filter(record => record.outcome !== 'unknown');
    const preOpening = applyStatisticsFilter(loaded, {
      color: filter.color ?? null,
      opponentRating: filter.opponentRating ?? null,
    });
    const filterOptions = openingFilterOptions(preOpening.records);
    const filtered = applyStatisticsFilter(loaded, filter);
    const records = filtered.records;
    const timeSeries = aggregateTimeSeries(records, granularity, settings);

    const selectedProfiles = new Map<string, string | null>();
    for (const record of loaded) {
      if (record.engineProfileId) {
        selectedProfiles.set(
          record.engineProfileId,
          scope.profileNames.get(record.engineProfileId) ?? null,
        );
      }
    }

    const coverage: StatisticsCoverage = {
      loadedGames: loaded.length,
      totalGamesBeforeDateFilter: scope.totalGamesBeforeDateFilter,
      gamesExcludedByDate: Math.max(
        0,
        scope.totalGamesBeforeDateFilter - scope.records.length,
      ),
      gamesWithSelectedAnalysis: loaded.filter(record => record.selectedAnalysisId !== null)
        .length,
      gamesWithUsableEvaluations: loaded.filter(record => record.evaluatedPlies > 0).length,
      gamesWithoutUsableEvaluations: loaded.filter(record => record.evaluatedPlies === 0).length,
      revisionMismatchExclusions: loaded.filter(
        record => record.hasOccurrenceAnalysis && !record.revisionMatched,
      ).length,
      legacyOnlyGames: loaded.filter(
        record => record.selectedAnalysisId === null && record.hasLegacyAnalysis,
      ).length,
      gamesWithUnknownRatings: loaded.filter(record => ratingDifferenceOf(record) === null)
        .length,
      excludedByActiveFilters: filtered.coverage,
      selectedEngineProfiles: [...selectedProfiles.entries()].map(
        ([engineProfileId, engineName]) => ({ engineProfileId, engineName }),
      ),
      availableEngineProfiles: scope.availableEngineProfiles,
      unbucketedGames: timeSeries.unbucketedCount,
    };

    return {
      settings,
      filter,
      dateRange,
      collectionId,
      location: normalizeLocation(location),
      overall: aggregatePlayerMetrics(records, settings),
      white: aggregatePlayerMetrics(
        records.filter(record => record.color === 'white'),
        settings,
      ),
      black: aggregatePlayerMetrics(
        records.filter(record => record.color === 'black'),
        settings,
      ),
      games: records,
      loadedGames: loaded,
      filterOptions,
      coverage,
      timeSeries,
    };
  }

  async loadForPlayer(
    playerId: string,
    options: LoadPlayerStatisticsOptions = {},
  ): Promise<PlayerStatisticsReport> {
    const settings = resolveStatisticsSettings({ ...this.baseSettings, ...options.settings });
    const filter = options.filter ?? {};
    const dateRange = options.dateRange ?? {};
    const collectionId = options.collectionId ?? null;
    const location = normalizeLocation(options.location);
    const scope = await this.loadRecords(playerId, settings, dateRange, collectionId, location);
    return this.computeReport(
      scope,
      settings,
      filter,
      dateRange,
      options.granularity ?? 'year',
      collectionId,
      location,
    );
  }
}

export const playerStatisticsService = new PlayerStatisticsService();
