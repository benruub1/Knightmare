// Statistics view: search a player (normalized text suggestions, like the
// library player search) and show their analytics dashboard, plus the Metrics
// reference subtab under Statistics. The dashboard rendering below is the
// relocated player-profile analytics section: period, colour and folder are
// the always-visible basic filters; every other option lives under the
// "Advanced filters" disclosure. Metric calculation and caching stay in
// PlayerStatisticsService; this view only searches, filters and renders.

import {
  library,
  type LibraryApi,
  type LibraryTree,
  type PlayerWithStats,
} from './libraryDb';
import {
  PlayerStatisticsService,
  type PlayerStatisticsReport,
  type StatisticsDateRange,
  type StatisticsLocation,
} from './analysis/playerStatisticsService';
import type {
  ConversionAggregate,
  MetricMean,
  PlayerMetricsAggregate,
} from './analysis/playerMetrics';
import {
  validVariationForFamily,
  type OpeningFamilyOption,
  type StatisticsFilter,
} from './analysis/playerStatisticsFilter';
import {
  DEFAULT_STATISTICS_SETTINGS,
  describeRatingFilter,
  formatSettingDisplay,
  parseSettingInput,
  resolveStatisticsSettings,
  settingDefinition,
  settingInputValue,
  validateRatingFilter,
  withSettingValue,
  type CustomRatingOperator,
  type EditableStatisticsSettingKey,
  type RatingFilter,
  type RatingPresetId,
  type StatisticsSettings,
} from './analysis/statisticsSettings';
import { renderFormula } from './analysis/formulaMath';
import { METRIC_REFERENCES, METRIC_REFERENCE_GROUPS } from './analysis/metricsReference';
import {
  NEUTRAL_COLOR,
  NEGATIVE_COLOR,
  POSITIVE_COLOR,
  renderLineChart,
  renderOpeningResultsChart,
  SERIES_PALETTE,
  type ThresholdColors,
} from './analysis/svgCharts';
import type { TimeGranularity } from './analysis/timeSeries';
import { renderCollectionFilterDropdown, type CollectionFilterDropdownController } from './collectionFilterDropdown';
import { filterForSelection, flattenLeaves } from './hierarchyPicker';
import { initStatisticsExplorer } from './statisticsExplorer';

export interface StatisticsViewOptions {
  api?: LibraryApi;
  /** Injectable so tests can drive the dashboard without the backend. */
  statistics?: Pick<PlayerStatisticsService, 'loadForPlayer' | 'invalidate'>;
  /** Initial metric-parameter overrides (defaults are used when omitted). */
  settings?: Partial<StatisticsSettings>;
}

export interface StatisticsView {
  root: HTMLElement;
  /** Reload the current player's dashboard (invalidates the cache first). */
  refresh(): Promise<void>;
  /** Open one player's dashboard (also used by tests). */
  selectPlayer(player: { id: string; name: string }): Promise<void>;
  /** Switch between Statistics pages selected from the navigation menu. */
  setPage(page: 'dashboard' | 'metrics'): void;
}

const SEARCH_DEBOUNCE_MS = 200;
const SUGGESTION_LIMIT = 8;

const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

type Tone = 'positive' | 'negative' | 'neutral';

interface TrendSpec {
  key: string;
  /** Short indicator name used in the switch's accessible label. */
  label: string;
  /** Chart heading shown above the inline chart when enabled. */
  caption: string;
  render: (container: HTMLElement) => void;
}

export function initStatisticsView(root: HTMLElement, opts: StatisticsViewOptions = {}): StatisticsView {
  const api = opts.api ?? library;
  const statisticsService: Pick<PlayerStatisticsService, 'loadForPlayer' | 'invalidate'> =
    opts.statistics ?? new PlayerStatisticsService(api);

  const dashboardEl = root.querySelector<HTMLElement>('.statistics__dashboard');
  const metricsEl = root.querySelector<HTMLElement>('.statistics__metrics');

  const searchInputEl = root.querySelector<HTMLInputElement>('.statistics__search-input')!;
  const suggestionsEl = root.querySelector<HTMLElement>('.statistics__suggestions')!;
  const playerNameEl = root.querySelector<HTMLInputElement>('.statistics__player-name')!;
  const emptyEl = root.querySelector<HTMLElement>('.statistics__empty')!;
  const analyticsEl = root.querySelector<HTMLElement>('.players__analytics');
  const analyticsBodyEl = analyticsEl?.querySelector<HTMLElement>('.players__analytics-body') ?? null;
  const advancedToggleEl = analyticsEl?.querySelector<HTMLButtonElement>(
    '.players__analytics-advanced-toggle',
  ) ?? null;
  const advancedEl = analyticsEl?.querySelector<HTMLElement>(
    '.players__analytics-filters-advanced',
  ) ?? null;
  const folderEl = analyticsEl?.querySelector<HTMLElement>('.players__analytics-folder') ?? null;
  const analyticsControls = analyticsEl
    ? {
        period: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-period')!,
        dates: analyticsEl.querySelector<HTMLElement>('.players__analytics-dates')!,
        dateFrom: analyticsEl.querySelector<HTMLInputElement>('.players__analytics-date-from')!,
        dateTo: analyticsEl.querySelector<HTMLInputElement>('.players__analytics-date-to')!,
        color: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-color')!,
        ratingPreset: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-rating-preset')!,
        ratingCustom: analyticsEl.querySelector<HTMLElement>('.players__analytics-rating-custom')!,
        ratingOperator: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-rating-operator')!,
        ratingMin: analyticsEl.querySelector<HTMLInputElement>('.players__analytics-rating-min')!,
        ratingMax: analyticsEl.querySelector<HTMLInputElement>('.players__analytics-rating-max')!,
        family: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-family')!,
        variation: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-variation')!,
        engine: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-engine')!,
        granularity: analyticsEl.querySelector<HTMLSelectElement>('.players__analytics-granularity')!,
        ratingSummary: analyticsEl.querySelector<HTMLElement>('.players__analytics-rating-summary')!,
      }
    : null;
  const explorerEl = root.querySelector<HTMLElement>('.statistics-explorer');
  const explorer = explorerEl ? initStatisticsExplorer(explorerEl) : null;

  let currentPlayer: { id: string; name: string } | null = null;
  // Analytics filter state (reset per player). Engine + date range + folder
  // are loader-side; colour/rating/opening/granularity re-aggregate the cache.
  let analyticsSeq = 0;
  let analyticsFilter: StatisticsFilter = {};
  let analyticsDateRange: StatisticsDateRange = {};
  let analyticsGranularity: TimeGranularity = 'year';
  let analyticsEngineId: string | null = null;
  // Metric parameters live for the lifetime of this view (shared between the
  // Dashboard and Metrics reference subtab). Defaults come from settings.
  let analyticsSettings: StatisticsSettings = resolveStatisticsSettings(opts.settings);
  const settingErrors: Partial<Record<EditableStatisticsSettingKey, string>> = {};
  // Folder-picker selection (leaf keys), mirroring the game library.
  let folderTree: LibraryTree = { roots: [] };
  let selectedFolderKeys: string[] = [];
  let folderDropdown: CollectionFilterDropdownController | null = null;
  // Per-indicator over-time switches; all off by default.
  const openTrends = new Set<string>();
  let lastFilterOptions: OpeningFamilyOption[] = [];
  // Visualization state (pure re-renders of the last report; never reloads).
  let lastAnalyticsReport: PlayerStatisticsReport | null = null;
  let openingTimeFamily: string | null = null;

  const fmtPct = (value: number | undefined): string =>
    value === undefined ? '—' : `${value.toFixed(1)}%`;
  const fmtMean = (mean: MetricMean, format: (value: number) => string): string =>
    mean.value === undefined ? '—' : format(mean.value);

  const signedTone = (value: number | undefined): Tone | undefined =>
    value === undefined || value === 0 ? undefined : value > 0 ? 'positive' : 'negative';
  const relativeTone = (value: number | undefined): Tone | undefined =>
    value === undefined || value === 100 ? undefined : value > 100 ? 'positive' : 'negative';

  /** One analytics row: stat tile with methodology/sample size in its title. */
  const analyticsRow = (
    label: string,
    value: string,
    info: string,
    tone?: Tone,
  ): HTMLElement => {
    const dt = document.createElement('dt');
    dt.textContent = label;
    // Methodology and sample-size details remain available as a native
    // tooltip; the visible ⓘ buttons were removed in favour of the Metrics
    // reference page.
    dt.title = info;
    const dd = document.createElement('dd');
    dd.textContent = value;
    const wrap = document.createElement('div');
    wrap.className = tone ? `players__stat players__stat--${tone}` : 'players__stat';
    wrap.append(dt, dd);
    return wrap;
  };

  const fmtCp = (value: number | undefined): string =>
    value === undefined ? '—' : `${value > 0 ? '+' : ''}${(value / 100).toFixed(2)}`;
  const fmtVolatility = (value: number | undefined): string =>
    value === undefined ? '—' : `${(value * 100).toFixed(1)} pp`;
  const pctFormat = (value: number): string => `${value.toFixed(1)}%`;
  const signedPpFormat = (value: number): string =>
    `${value > 0 ? '+' : ''}${value.toFixed(1)} pp`;
  const capPhase = (phase: string): string => phase.charAt(0).toUpperCase() + phase.slice(1);
  const conversionMean = (conversion: ConversionAggregate): MetricMean => ({
    value: conversion.advantageConversion.percentage,
    n: conversion.advantageConversion.total,
  });
  const comebackMean = (conversion: ConversionAggregate): MetricMean => ({
    value: conversion.comeback.percentage,
    n: conversion.comeback.total,
  });

  const thresholdOptions = (value: number): { thresholdColors: ThresholdColors } => ({
    thresholdColors: {
      value,
      above: POSITIVE_COLOR,
      below: NEGATIVE_COLOR,
    },
  });

  const makeTrendToggle = (spec: TrendSpec): HTMLElement => {
    const label = document.createElement('label');
    label.className = 'players__analytics-trend';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'players__analytics-trend-toggle';
    input.dataset.trendKey = spec.key;
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', `Over time: ${spec.label}`);
    input.checked = openTrends.has(spec.key);
    const track = document.createElement('span');
    track.className = 'players__analytics-trend-track';
    track.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'players__analytics-trend-text';
    text.textContent = 'Over time';
    label.append(input, track, text);
    input.addEventListener('change', () => {
      if (input.checked) openTrends.add(spec.key);
      else openTrends.delete(spec.key);
      if (lastAnalyticsReport) renderAnalyticsReport(lastAnalyticsReport);
    });
    return label;
  };

  /** Rating filter from the controls, or the validation message to show. */
  const buildRatingFilter = (): RatingFilter | string => {
    const controls = analyticsControls;
    if (!controls) return { kind: 'preset', preset: 'all' };
    if (controls.ratingPreset.value !== 'custom') {
      return { kind: 'preset', preset: controls.ratingPreset.value as RatingPresetId };
    }
    const parse = (input: HTMLInputElement): number | null => {
      const text = input.value.trim();
      if (!text) return null;
      const parsed = Number(text);
      return Number.isInteger(parsed) ? parsed : Number.NaN;
    };
    const filter: RatingFilter = {
      kind: 'custom',
      operator: controls.ratingOperator.value as CustomRatingOperator,
      minElo: parse(controls.ratingMin),
      maxElo: parse(controls.ratingMax),
    };
    return validateRatingFilter(filter) ?? filter;
  };

  const syncEngineOptions = (report: PlayerStatisticsReport): void => {
    const controls = analyticsControls;
    if (!controls || report.settings.engineProfileId) return;
    const current = analyticsEngineId ?? '';
    controls.engine.innerHTML = '';
    const automatic = document.createElement('option');
    automatic.value = '';
    automatic.textContent = 'Automatic (best available per game)';
    controls.engine.append(automatic);
    for (const profile of report.coverage.availableEngineProfiles) {
      const option = document.createElement('option');
      option.value = profile.engineProfileId;
      option.textContent = profile.engineVersion
        ? `${profile.engineName} ${profile.engineVersion}`
        : profile.engineName;
      controls.engine.append(option);
    }
    controls.engine.value = [...controls.engine.options].some(o => o.value === current)
      ? current
      : '';
    if (controls.engine.value === '') analyticsEngineId = null;
  };

  const syncVariationOptions = (): void => {
    const controls = analyticsControls;
    if (!controls) return;
    const family = analyticsFilter.openingFamily ?? null;
    const entry = lastFilterOptions.find(option => option.family === family);
    controls.variation.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All variations';
    controls.variation.append(all);
    if (entry?.hasNoVariation) {
      const none = document.createElement('option');
      none.value = '__none__';
      none.textContent = '(no variation)';
      controls.variation.append(none);
    }
    for (const variation of entry?.variations ?? []) {
      const option = document.createElement('option');
      option.value = variation;
      option.textContent = variation;
      controls.variation.append(option);
    }
    controls.variation.disabled = !family;
    const variationField = controls.variation.closest<HTMLElement>(
      '.players__analytics-variation-field',
    );
    if (variationField) variationField.hidden = !family;
    const current = analyticsFilter.openingVariation ?? null;
    controls.variation.value =
      current === '' ? '__none__' : current ?? '';
    if (![...controls.variation.options].some(o => o.value === controls.variation.value)) {
      controls.variation.value = '';
      analyticsFilter.openingVariation = null;
    }
  };

  const syncFamilyOptions = (report: PlayerStatisticsReport): void => {
    const controls = analyticsControls;
    if (!controls) return;
    lastFilterOptions = report.filterOptions;
    const current = analyticsFilter.openingFamily ?? null;
    controls.family.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = 'All openings';
    controls.family.append(all);
    for (const option of report.filterOptions) {
      const element = document.createElement('option');
      element.value = option.family;
      element.textContent = option.family;
      controls.family.append(element);
    }
    if (current && report.filterOptions.some(o => o.family === current)) {
      controls.family.value = current;
    } else {
      controls.family.value = '';
      analyticsFilter.openingFamily = null;
      analyticsFilter.openingVariation = null;
    }
    syncVariationOptions();
  };

  // -------------------------------------------------------- folder picker
  // Uses the same tri-state hierarchy dropdown as the game library so the
  // folder options, semantics ("all folders" vs "nothing selected") and
  // hierarchy filters match exactly.
  const folderLocation = (): StatisticsLocation | null => {
    const leaves = flattenLeaves(folderTree.roots);
    if (leaves.length === 0) return null;
    if (selectedFolderKeys.length === 0) {
      return {
        classifications: [],
        providers: [],
        providerIds: [],
        collectionIds: [],
        onlineAccountIds: [],
        onlineAccountKeys: [],
        custom: false,
        matchNone: true,
      };
    }
    const filter = filterForSelection(folderTree, selectedFolderKeys);
    const hasFilter =
      filter.classifications.length > 0 ||
      filter.providers.length > 0 ||
      filter.providerIds.length > 0 ||
      filter.collectionIds.length > 0 ||
      filter.onlineAccountIds.length > 0 ||
      filter.onlineAccountKeys.length > 0 ||
      filter.custom;
    return hasFilter ? { ...filter, matchNone: false } : null;
  };

  const renderFolderDropdown = (): void => {
    if (!folderEl) return;
    if (folderTree.roots.length === 0) {
      folderEl.replaceChildren();
      return;
    }
    folderDropdown = renderCollectionFilterDropdown(
      folderEl,
      folderTree,
      selectedFolderKeys,
      keys => {
        selectedFolderKeys = keys;
        void applyAnalytics();
      },
    );
  };

  const loadFolderTree = async (): Promise<void> => {
    if (!folderEl || folderDropdown) return;
    try {
      const tree = await api.libraryTree();
      folderTree = tree;
      selectedFolderKeys = [...flattenLeaves(tree.roots)];
      renderFolderDropdown();
    } catch {
      folderTree = { roots: [] };
      selectedFolderKeys = [];
      renderFolderDropdown();
    }
  };

  // ------------------------------------------------------- report rendering

  const renderPhaseMetricChart = (
    report: PlayerStatisticsReport,
    parent: HTMLElement,
    caption: string,
    extract: (aggregate: PlayerMetricsAggregate) => MetricMean,
    format: (value: number) => string,
    options: {
      domain?: readonly [number, number];
      referenceValue?: number;
      thresholdColors?: ThresholdColors;
      color?: string;
    } = {},
  ): void => {
    const points = report.timeSeries.buckets.map(bucket => {
      const mean = extract(bucket.aggregate);
      return {
        label: bucket.label,
        value: mean.value,
        n: mean.n,
        title:
          mean.value === undefined
            ? `${bucket.label}: no qualifying measurement`
            : `${bucket.label}: ${format(mean.value)} (${mean.n} games)`,
      };
    });
    renderLineChart(
      parent,
      [
        {
          label: caption,
          points,
          ...(options.color ? { color: options.color } : {}),
        },
      ],
      {
        ...(options.domain ? { domain: options.domain } : {}),
        ...(options.referenceValue !== undefined ? { referenceValue: options.referenceValue } : {}),
        ...(options.thresholdColors ? { thresholdColors: options.thresholdColors } : {}),
        formatValue: format,
        ariaLabel: caption,
      },
    );
  };

  const renderAnalyticsReport = (report: PlayerStatisticsReport): void => {
    if (!analyticsEl || !analyticsBodyEl) return;
    syncEngineOptions(report);
    syncFamilyOptions(report);
    const overall = report.overall;
    const settings = report.settings;
    if (analyticsControls) {
      const description = describeRatingFilter(report.filter.opponentRating);
      analyticsControls.ratingSummary.textContent =
        description === 'All opponents' ? '' : `Opponent rating: ${description}`;
    }
    analyticsBodyEl.innerHTML = '';
    // Layer-1 (result-only) sections render even with no usable engine
    // analysis; engine-dependent charts show their own empty notes.
    if (overall.games === 0) {
      analyticsEl.hidden = true;
      explorer?.clear();
      return;
    }
    analyticsEl.hidden = false;

    const coverageNote = `Only games with more than ${settings.minCoveragePct}% qualifying evaluation coverage contribute.`;
    const volatilityNote = `Only games with more than ${settings.minVolatilityCoveragePct}% qualifying evaluation coverage contribute.`;
    const body = analyticsBodyEl;

    const addSection = (title: string): HTMLElement => {
      const details = document.createElement('details');
      details.className = 'players__analytics-section';
      details.open = true;
      const summary = document.createElement('summary');
      summary.textContent = title;
      details.append(summary);
      body.append(details);
      return details;
    };
    const sectionHeading = (parent: HTMLElement, text: string): void => {
      const h = document.createElement('h3');
      h.textContent = text;
      parent.append(h);
    };
    const subHeading = (parent: HTMLElement, text: string): void => {
      const h = document.createElement('h4');
      h.textContent = text;
      parent.append(h);
    };
    const chartDiv = (parent: HTMLElement): HTMLElement => {
      const div = document.createElement('div');
      div.className = 'players__analytics-chart';
      parent.append(div);
      return div;
    };
    const trendSpec = (
      key: string,
      label: string,
      caption: string,
      extract: (aggregate: PlayerMetricsAggregate) => MetricMean,
      format: (value: number) => string,
      options: {
        domain?: readonly [number, number];
        referenceValue?: number;
        thresholdColors?: ThresholdColors;
        color?: string;
      } = {},
    ): TrendSpec => ({
      key,
      label,
      caption,
      render: container => {
        renderPhaseMetricChart(report, container, caption, extract, format, options);
      },
    });
    /** Wrap a stat tile so its own over-time switch opens an inline chart. */
    const statCard = (row: HTMLElement, trend?: TrendSpec): HTMLElement => {
      const wrapper = document.createElement('div');
      wrapper.className = 'players__analytics-metric';
      wrapper.append(row);
      if (trend) {
        row.append(makeTrendToggle(trend));
        const chartWrap = document.createElement('div');
        chartWrap.className = 'players__analytics-trend-chart';
        if (openTrends.has(trend.key)) {
          wrapper.classList.add('players__analytics-metric--trend');
          const title = document.createElement('h4');
          title.className = 'players__analytics-trend-title';
          title.textContent = trend.caption;
          const chart = document.createElement('div');
          chart.className = 'players__analytics-chart';
          trend.render(chart);
          chartWrap.append(title, chart);
        } else {
          chartWrap.hidden = true;
        }
        wrapper.append(chartWrap);
      }
      return wrapper;
    };

    // ---------------------------------------------------- Overall statistics
    const overallSection = addSection('Overall statistics');
    const summary = document.createElement('div');
    summary.className = 'players__analytics-summary';
    const gamesSummary = document.createElement('span');
    gamesSummary.textContent = `Games: ${overall.games}`;
    const winSummary = document.createElement('span');
    winSummary.className = 'players__analytics-summary-win';
    winSummary.textContent = `Win ${fmtPct(overall.winPct)}`;
    const drawSummary = document.createElement('span');
    drawSummary.className = 'players__analytics-summary-draw';
    drawSummary.textContent = `Draw ${fmtPct(overall.drawPct)}`;
    const lossSummary = document.createElement('span');
    lossSummary.className = 'players__analytics-summary-loss';
    lossSummary.textContent = `Loss ${fmtPct(overall.lossPct)}`;
    summary.append(gamesSummary, winSummary, drawSummary, lossSummary);
    overallSection.append(summary);

    if (overall.games > 0) {
      const wdlBar = document.createElement('div');
      wdlBar.className = 'players__analytics-wdl';
      wdlBar.setAttribute('aria-label', 'Win draw loss distribution');
      for (const [className, count] of [
        ['players__analytics-wdl-win', overall.wins],
        ['players__analytics-wdl-draw', overall.draws],
        ['players__analytics-wdl-loss', overall.losses],
      ] as const) {
        if (count <= 0) continue;
        const segment = document.createElement('div');
        segment.className = className;
        segment.style.width = `${(count / overall.games) * 100}%`;
        wdlBar.append(segment);
      }
      overallSection.append(wdlBar);
    }

    const note = document.createElement('p');
    note.className = 'players__analytics-note';
    note.textContent =
      'Note: for accuracy and evaluation statistics only games with analysis are used.';
    overallSection.append(note);

    const overallList = document.createElement('div');
    overallList.className = 'players__analytics-stats';
    const overallConv = overall.conversion;
    overallList.append(
      statCard(
        analyticsRow(
          'Average accuracy',
          fmtMean(overall.accuracy, pctFormat),
          `Mean per-game accuracy (existing Lichess-style weighted-window algorithm) over ${plural(overall.accuracy.n, 'game')} with valid accuracy. ${coverageNote} Sparse evaluations are excluded, never counted as zero.`,
        ),
        trendSpec('overall:accuracy', 'Average accuracy', 'Accuracy over time', aggregate => aggregate.accuracy, pctFormat, {
          domain: [0, 100],
          color: NEUTRAL_COLOR,
        }),
      ),
      statCard(
        analyticsRow(
          'Average relative accuracy',
          fmtMean(overall.relativeAccuracy, pctFormat),
          `Player accuracy as a percentage of opponent accuracy (100% = equal; below 100% means worse than the opponent on average) over ${plural(overall.relativeAccuracy.n, 'game')} where both players have valid accuracy. ${coverageNote}`,
          relativeTone(overall.relativeAccuracy.value),
        ),
        trendSpec(
          'overall:relativeAccuracy',
          'Average relative accuracy',
          'Relative accuracy over time',
          aggregate => aggregate.relativeAccuracy,
          pctFormat,
          { referenceValue: 100, ...thresholdOptions(100) },
        ),
      ),
      statCard(
        analyticsRow(
          'Average volatility',
          fmtVolatility(overall.volatility.overall.value),
          `Mean per-game mean absolute change in estimated winning probability, WP(E)=1/(1+e^-0.00368208E), between consecutive evaluated plies over ${plural(overall.volatility.overall.n, 'game')}; displayed in percentage points. Missing plies are never bridged or treated as zero. ${volatilityNote}`,
        ),
        trendSpec(
          'overall:volatility',
          'Average volatility',
          'Volatility over time',
          aggregate => aggregate.volatility.overall,
          fmtVolatility,
          { color: NEUTRAL_COLOR },
        ),
      ),
      statCard(
        analyticsRow(
          'Volatility effect',
          fmtMean(overall.volatilityResult.overall, signedPpFormat),
          `Multinomial logistic regression of game result (win/draw/loss) on overall WP volatility, adjusted for rating difference when both ratings are available and player colour, over ${plural(overall.volatilityResult.overall.n, 'game')} with known results. Value is the average marginal effect on expected score (win=1, draw=0.5, loss=0) of a +1 percentage-point increase in average volatility, in percentage points; negative means higher volatility is associated with worse results. ${volatilityNote}`,
          signedTone(overall.volatilityResult.overall.value),
        ),
        trendSpec(
          'overall:volatilityResult',
          'Volatility effect',
          'Volatility effect over time',
          aggregate => aggregate.volatilityResult.overall,
          signedPpFormat,
          thresholdOptions(0),
        ),
      ),
      statCard(
        analyticsRow(
          'Average conversion rate',
          fmtPct(overallConv.advantageConversion.percentage),
          `Won ${plural(overallConv.advantageConversion.wins, 'game')} of ${plural(overallConv.advantageConversion.total, 'game')} reaching +${settings.winningThresholdCp} cp for ${settings.advantagePersistencePlies} consecutive evaluated plies (known results only). ${coverageNote} Draws: ${overallConv.advantageConversion.draws}, losses: ${overallConv.advantageConversion.losses}.`,
        ),
        trendSpec(
          'overall:conversion',
          'Average conversion rate',
          'Conversion rate over time',
          aggregate => conversionMean(aggregate.conversion),
          pctFormat,
          { domain: [0, 100], color: NEUTRAL_COLOR },
        ),
      ),
      statCard(
        analyticsRow(
          'Average comeback rate',
          fmtPct(overallConv.comeback.percentage),
          `Drew or won ${plural(overallConv.comeback.wins + overallConv.comeback.draws, 'game')} of ${plural(overallConv.comeback.total, 'game')} falling below ${settings.losingThresholdCp} cp for ${settings.advantagePersistencePlies} consecutive evaluated plies (known results only). ${coverageNote} Wins: ${overallConv.comeback.wins}, draws: ${overallConv.comeback.draws}, losses: ${overallConv.comeback.losses}.`,
        ),
        trendSpec(
          'overall:comeback',
          'Average comeback rate',
          'Comeback rate over time',
          aggregate => comebackMean(aggregate.conversion),
          pctFormat,
          { domain: [0, 100], color: NEUTRAL_COLOR },
        ),
      ),
    );
    overallSection.append(overallList);

    // ------------------------------------------------------------- Opening
    const openingSection = addSection('Opening');
    if (overall.openings.length > 0) {
      const winrateTrend = trendSpec(
        'opening:winrate',
        'Winrate per opening',
        'Winrate per opening over time',
        aggregate => aggregate.accuracy,
        pctFormat,
      );
      const perfHeading = document.createElement('div');
      perfHeading.className = 'players__analytics-chart-heading';
      const perfTitle = document.createElement('h3');
      perfTitle.textContent = 'Opening performance';
      perfHeading.append(perfTitle, makeTrendToggle(winrateTrend));
      openingSection.append(perfHeading);

      const top = overall.openings.slice(0, 10);
      const entries = top.map(opening => ({
        label: opening.family,
        games: opening.games,
        wins: opening.wins,
        draws: opening.draws,
        losses: opening.losses,
      }));
      renderOpeningResultsChart(chartDiv(openingSection), entries, {
        onSelect: index => {
          const opening = top[index];
          if (!opening) return;
          analyticsFilter.openingFamily = opening.family;
          analyticsFilter.openingVariation = null;
          if (analyticsControls) analyticsControls.family.value = opening.family;
          syncVariationOptions();
          void applyAnalytics();
        },
      });

      if (openTrends.has('opening:winrate')) {
        subHeading(openingSection, 'Winrate per opening over time');
        const focusFamily = openingTimeFamily ?? analyticsFilter.openingFamily ?? null;
        const seriesOpenings = focusFamily
          ? overall.openings.filter(opening => opening.family === focusFamily)
          : overall.openings.slice(0, 5);
        renderLineChart(
          chartDiv(openingSection),
          seriesOpenings.map((opening, index) => ({
            label: opening.family,
            color: SERIES_PALETTE[index % SERIES_PALETTE.length],
            points: report.timeSeries.buckets.map(bucket => {
              const group = bucket.aggregate.openings.find(o => o.family === opening.family);
              return {
                label: bucket.label,
                value: group?.winPct,
                n: group?.knownResults ?? 0,
                title: group
                  ? `${bucket.label} · ${opening.family}: ${fmtPct(group.winPct)} (${group.knownResults} known results)`
                  : `${bucket.label} · ${opening.family}: no qualifying games`,
              };
            }),
          })),
          {
            domain: [0, 100],
            referenceValue: 50,
            formatValue: pctFormat,
            ariaLabel: 'Winrate per opening over time',
            emptyText: 'No opening results in this period.',
          },
        );
      }
    }

    const phaseSections: Record<'opening' | 'middlegame' | 'endgame', HTMLElement> = {
      opening: openingSection,
      middlegame: addSection('Middlegame'),
      endgame: addSection('Endgame'),
    };

    const phaseEvalLabel = (phase: 'opening' | 'middlegame' | 'endgame'): string =>
      phase === 'opening'
        ? 'Average eval after opening'
        : `Average eval change (${phase})`;
    const phaseEvalExtract = (
      phase: 'opening' | 'middlegame' | 'endgame',
    ): ((aggregate: PlayerMetricsAggregate) => MetricMean) =>
      phase === 'opening'
        ? aggregate => aggregate.phaseEvaluations.openingExitEval
        : phase === 'middlegame'
          ? aggregate => aggregate.phaseEvaluations.middlegameChange
          : aggregate => aggregate.phaseEvaluations.endgameChange;
    const phaseEvalInfo = (phase: 'opening' | 'middlegame' | 'endgame'): string => {
      const mean = overall.phases[phase].evaluation;
      const label =
        phase === 'opening'
          ? "Evaluation when the opening ends (opening exit) in the player's perspective (pawns; + is better)"
          : `Evaluation change across the ${phase} (end minus start) in the player's perspective (pawns; + is better)`;
      return `${label} over ${plural(mean.n, 'game')}. Phase endpoints must be evaluated. ${coverageNote}`;
    };
    const phaseVolatilityResultInfo = (phase: 'opening' | 'middlegame' | 'endgame'): string => {
      const mean = overall.phases[phase].volatilityResult;
      return `Multinomial logistic regression of game result (win/draw/loss) on ${phase} WP volatility, adjusted for rating difference when both ratings are available and player colour, over ${plural(mean.n, 'game')} with known results. Average marginal effect on expected score (win=1, draw=0.5, loss=0) of a +1 percentage-point increase in average volatility, in percentage points. ${volatilityNote}`;
    };

    for (const phase of ['opening', 'middlegame', 'endgame'] as const) {
      const parent = phaseSections[phase];
      const phaseAggregate = overall.phases[phase];
      const title = capPhase(phase);
      sectionHeading(parent, `${title} metrics`);
      const phaseList = document.createElement('div');
      phaseList.className = 'players__analytics-stats';
      const phaseConv = phaseAggregate.conversion;
      phaseList.append(
        statCard(
          analyticsRow(
            `${phaseEvalLabel(phase)}`,
            fmtMean(phaseAggregate.evaluation, fmtCp),
            phaseEvalInfo(phase),
            signedTone(phaseAggregate.evaluation.value),
          ),
          trendSpec(
            `phase:${phase}:evaluation`,
            phaseEvalLabel(phase),
            `${phaseEvalLabel(phase)} over time`,
            phaseEvalExtract(phase),
            fmtCp,
            thresholdOptions(0),
          ),
        ),
        statCard(
          analyticsRow(
            `Average accuracy (${phase})`,
            fmtMean(phaseAggregate.accuracy, pctFormat),
            `Mean ${phase} accuracy over ${plural(phaseAggregate.accuracy.n, 'game')}. ${coverageNote}`,
          ),
          trendSpec(
            `phase:${phase}:accuracy`,
            `Average accuracy (${phase})`,
            `Average accuracy (${phase}) over time`,
            aggregate => aggregate.phases[phase].accuracy,
            pctFormat,
            { domain: [0, 100], color: NEUTRAL_COLOR },
          ),
        ),
        statCard(
          analyticsRow(
            `Average relative accuracy (${phase})`,
            fmtMean(phaseAggregate.relativeAccuracy, pctFormat),
            `Player ${phase} accuracy as a percentage of opponent accuracy (100% = equal; below 100% means worse) over ${plural(phaseAggregate.relativeAccuracy.n, 'game')}. ${coverageNote}`,
            relativeTone(phaseAggregate.relativeAccuracy.value),
          ),
          trendSpec(
            `phase:${phase}:relativeAccuracy`,
            `Average relative accuracy (${phase})`,
            `Average relative accuracy (${phase}) over time`,
            aggregate => aggregate.phases[phase].relativeAccuracy,
            pctFormat,
            { referenceValue: 100, ...thresholdOptions(100) },
          ),
        ),
        statCard(
          analyticsRow(
            `${title} volatility`,
            fmtVolatility(phaseAggregate.volatility.value),
            `Mean per-game ${phase} mean absolute WP change between consecutive evaluated plies over ${plural(phaseAggregate.volatility.n, 'game')}; displayed in percentage points. ${volatilityNote}`,
          ),
          trendSpec(
            `phase:${phase}:volatility`,
            `${title} volatility`,
            `${title} volatility over time`,
            aggregate => aggregate.phases[phase].volatility,
            fmtVolatility,
            { color: NEUTRAL_COLOR },
          ),
        ),
        statCard(
          analyticsRow(
            `${title} volatility effect`,
            fmtMean(phaseAggregate.volatilityResult, signedPpFormat),
            phaseVolatilityResultInfo(phase),
            signedTone(phaseAggregate.volatilityResult.value),
          ),
          trendSpec(
            `phase:${phase}:volatilityResult`,
            `${title} volatility effect`,
            `${title} volatility effect over time`,
            aggregate => aggregate.phases[phase].volatilityResult,
            signedPpFormat,
            thresholdOptions(0),
          ),
        ),
        statCard(
          analyticsRow(
            `${title} conversion rate`,
            fmtPct(phaseConv.advantageConversion.percentage),
            `Won ${plural(phaseConv.advantageConversion.wins, 'game')} of ${plural(phaseConv.advantageConversion.total, 'game')} reaching +${settings.winningThresholdCp} cp for ${settings.advantagePersistencePlies} consecutive evaluated plies inside the ${phase} (known results only). ${coverageNote} Draws: ${phaseConv.advantageConversion.draws}, losses: ${phaseConv.advantageConversion.losses}.`,
          ),
          trendSpec(
            `phase:${phase}:conversion`,
            `${title} conversion rate`,
            `${title} conversion rate over time`,
            aggregate => conversionMean(aggregate.phases[phase].conversion),
            pctFormat,
            { domain: [0, 100], color: NEUTRAL_COLOR },
          ),
        ),
        statCard(
          analyticsRow(
            `${title} comeback rate`,
            fmtPct(phaseConv.comeback.percentage),
            `Drew or won ${plural(phaseConv.comeback.wins + phaseConv.comeback.draws, 'game')} of ${plural(phaseConv.comeback.total, 'game')} falling below ${settings.losingThresholdCp} cp for ${settings.advantagePersistencePlies} consecutive evaluated plies inside the ${phase} (known results only). ${coverageNote} Wins: ${phaseConv.comeback.wins}, draws: ${phaseConv.comeback.draws}, losses: ${phaseConv.comeback.losses}.`,
          ),
          trendSpec(
            `phase:${phase}:comeback`,
            `${title} comeback rate`,
            `${title} comeback rate over time`,
            aggregate => comebackMean(aggregate.phases[phase].conversion),
            pctFormat,
            { domain: [0, 100], color: NEUTRAL_COLOR },
          ),
        ),
      );
      parent.append(phaseList);
    }

    // Statistics Explorer lives in its own section below the dashboard and
    // reads the same filtered records and resolved settings.
    explorer?.update(report);
  };

  const applyAnalytics = async (): Promise<void> => {
    if (!analyticsEl || !currentPlayer) return;
    const rating = buildRatingFilter();
    if (typeof rating === 'string') {
      if (analyticsControls) analyticsControls.ratingSummary.textContent = rating;
      return;
    }
    const mine = ++analyticsSeq;
    const playerId = currentPlayer.id;
    try {
      const report = await statisticsService.loadForPlayer(playerId, {
        settings: { ...analyticsSettings, engineProfileId: analyticsEngineId },
        filter: { ...analyticsFilter, opponentRating: rating },
        dateRange: analyticsDateRange,
        collectionId: null,
        location: folderLocation(),
        granularity: analyticsGranularity,
      });
      if (mine !== analyticsSeq || currentPlayer?.id !== playerId) return;
      lastAnalyticsReport = report;
      renderAnalyticsReport(report);
    } catch {
      // Analytics are an enhancement of the profile, never a blocker: a
      // backend without the statistics command simply hides the section.
      if (mine === analyticsSeq && analyticsBodyEl) {
        analyticsBodyEl.innerHTML = '';
        analyticsEl.hidden = true;
        explorer?.clear();
      }
    }
  };

  // --------------------------------------------------- metrics reference tab
  const renderMetricsReference = (): void => {
    if (!metricsEl) return;
    metricsEl.innerHTML = '';
    const heading = document.createElement('h2');
    heading.className = 'statistics__metrics-title';
    heading.textContent = 'Metrics reference';
    const intro = document.createElement('p');
    intro.className = 'statistics__metrics-intro';
    intro.textContent =
      'Every metric used by the Statistics dashboard and Statistics Explorer, with its explanation and calculation. Editable parameters apply immediately to the selected player\'s dashboard; the revert button restores a parameter\'s default.';
    metricsEl.append(heading, intro);

    for (const group of METRIC_REFERENCE_GROUPS) {
      const metrics = METRIC_REFERENCES.filter(metric => metric.group === group.id);
      if (metrics.length === 0) continue;
      const groupEl = document.createElement('section');
      groupEl.className = 'statistics-metrics__group';
      groupEl.dataset.metricGroup = group.id;
      const groupTitle = document.createElement('h3');
      groupTitle.textContent = group.label;
      groupEl.append(groupTitle);
      for (const metric of metrics) {
        const card = document.createElement('article');
        card.className = 'statistics-metrics__metric';
        card.dataset.metricId = metric.id;
        const header = document.createElement('div');
        header.className = 'statistics-metrics__header';
        const title = document.createElement('h4');
        title.textContent = metric.label;
        const badge = document.createElement('span');
        badge.className = `statistics-metrics__badge ${
          metric.engineDependent
            ? 'statistics-metrics__badge--engine'
            : 'statistics-metrics__badge--results'
        }`;
        badge.textContent = metric.engineDependent ? 'Engine analysis' : 'Results only';
        header.append(title, badge);
        const description = document.createElement('p');
        description.className = 'statistics-metrics__description';
        description.textContent = metric.description;
        const formulaHost = document.createElement('div');
        renderFormula(formulaHost, metric.formula);
        card.append(header, description, formulaHost);
        if (metric.settings && metric.settings.length > 0) {
          const params = document.createElement('div');
          params.className = 'statistics-metrics__params';
          for (const key of metric.settings) {
            const definition = settingDefinition(key);
            const row = document.createElement('div');
            row.className = 'statistics-metrics__param';
            row.dataset.settingKey = key;
            const label = document.createElement('label');
            const name = document.createElement('span');
            name.textContent = definition.label;
            const input = document.createElement('input');
            input.type = 'number';
            input.className = 'statistics-metrics__input';
            input.dataset.settingKey = key;
            input.step = String(definition.step);
            input.min = String(definition.min);
            input.max = String(definition.max);
            input.value = String(settingInputValue(analyticsSettings, key));
            input.setAttribute('aria-label', definition.label);
            const unit = document.createElement('span');
            unit.className = 'statistics-metrics__unit';
            unit.textContent = definition.unit;
            label.append(name, input, unit);
            const defaultHint = document.createElement('span');
            defaultHint.className = 'statistics-metrics__default';
            defaultHint.textContent = `Default: ${formatSettingDisplay(DEFAULT_STATISTICS_SETTINGS, key)} ${definition.unit}`;
            const revert = document.createElement('button');
            revert.type = 'button';
            revert.className = 'statistics-metrics__revert';
            revert.dataset.revertSetting = key;
            revert.setAttribute('aria-label', `Revert ${definition.label} to default`);
            revert.title = `Revert to default (${formatSettingDisplay(DEFAULT_STATISTICS_SETTINGS, key)} ${definition.unit})`;
            const icon = document.createElement('span');
            icon.className = 'statistics-metrics__revert-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.textContent = '↺';
            revert.append(icon);
            const error = document.createElement('p');
            error.className = 'statistics-metrics__error';
            error.setAttribute('role', 'alert');
            error.textContent = settingErrors[key] ?? '';
            input.addEventListener('change', () => {
              const parsed = parseSettingInput(key, input.value);
              if (parsed.error !== undefined || parsed.value === undefined) {
                settingErrors[key] = parsed.error ?? `${definition.label} is invalid.`;
              } else {
                delete settingErrors[key];
                analyticsSettings = withSettingValue(analyticsSettings, key, parsed.value);
              }
              renderMetricsReference();
              if (!parsed.error) void applyAnalytics();
            });
            revert.addEventListener('click', () => {
              delete settingErrors[key];
              analyticsSettings = withSettingValue(
                analyticsSettings,
                key,
                DEFAULT_STATISTICS_SETTINGS[key],
              );
              renderMetricsReference();
              void applyAnalytics();
            });
            row.append(label, defaultHint, revert, error);
            params.append(row);
          }
          card.append(params);
        }
        groupEl.append(card);
      }
      metricsEl.append(groupEl);
    }
  };

  const setPage = (page: 'dashboard' | 'metrics'): void => {
    if (dashboardEl) dashboardEl.hidden = page !== 'dashboard';
    if (metricsEl) metricsEl.hidden = page !== 'metrics';
    if (page === 'metrics') renderMetricsReference();
  };

  const resetAnalytics = (): void => {
    analyticsSeq += 1;
    analyticsFilter = {};
    analyticsDateRange = {};
    analyticsGranularity = 'year';
    analyticsEngineId = null;
    openTrends.clear();
    lastFilterOptions = [];
    lastAnalyticsReport = null;
    openingTimeFamily = null;
    selectedFolderKeys = [...flattenLeaves(folderTree.roots)];
    folderDropdown?.setKeys(selectedFolderKeys);
    explorer?.reset();
    if (analyticsBodyEl) analyticsBodyEl.innerHTML = '';
    if (analyticsControls) {
      const c = analyticsControls;
      c.period.value = 'all';
      c.dates.hidden = true;
      c.dateFrom.value = '';
      c.dateTo.value = '';
      c.color.value = '';
      c.ratingPreset.value = 'all';
      c.ratingCustom.hidden = true;
      c.ratingOperator.value = 'between';
      c.ratingMin.value = '';
      c.ratingMax.value = '';
      c.family.innerHTML = '<option value="">All openings</option>';
      c.variation.innerHTML = '<option value="">All variations</option>';
      c.variation.disabled = true;
      const variationField = c.variation.closest<HTMLElement>(
        '.players__analytics-variation-field',
      );
      if (variationField) variationField.hidden = true;
      c.engine.value = '';
      c.granularity.value = 'year';
      c.ratingSummary.textContent = '';
    }
    if (analyticsEl) analyticsEl.hidden = true;
  };

  if (analyticsControls) {
    const c = analyticsControls;
    const readDateRange = (): StatisticsDateRange =>
      c.period.value === 'custom'
        ? {
            dateFrom: c.dateFrom.value.trim() || null,
            dateTo: c.dateTo.value.trim() || null,
            includeUndated: false,
          }
        : {};
    c.period.addEventListener('change', () => {
      c.dates.hidden = c.period.value !== 'custom';
      analyticsDateRange = readDateRange();
      void applyAnalytics();
    });
    for (const input of [c.dateFrom, c.dateTo]) {
      input.addEventListener('change', () => {
        analyticsDateRange = readDateRange();
        void applyAnalytics();
      });
    }
    c.color.addEventListener('change', () => {
      analyticsFilter.color = (c.color.value as 'white' | 'black' | '') || null;
      void applyAnalytics();
    });
    c.ratingPreset.addEventListener('change', () => {
      c.ratingCustom.hidden = c.ratingPreset.value !== 'custom';
      void applyAnalytics();
    });
    for (const input of [c.ratingOperator, c.ratingMin, c.ratingMax]) {
      input.addEventListener('change', () => void applyAnalytics());
    }
    c.family.addEventListener('change', () => {
      const family = c.family.value || null;
      analyticsFilter.openingFamily = family;
      analyticsFilter.openingVariation = validVariationForFamily(
        lastFilterOptions,
        family,
        analyticsFilter.openingVariation,
      );
      syncVariationOptions();
      void applyAnalytics();
    });
    c.variation.addEventListener('change', () => {
      analyticsFilter.openingVariation =
        c.variation.value === '__none__' ? '' : c.variation.value || null;
      void applyAnalytics();
    });
    c.engine.addEventListener('change', () => {
      analyticsEngineId = c.engine.value || null;
      void applyAnalytics();
    });
    c.granularity.addEventListener('change', () => {
      analyticsGranularity = c.granularity.value as TimeGranularity;
      void applyAnalytics();
    });
  }

  void loadFolderTree();
  renderMetricsReference();


  // ------------------------------------------------------------ player search

  let suggestions: PlayerWithStats[] = [];
  let activeSuggestion = -1;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchSeq = 0;

  const hideSuggestions = (): void => {
    suggestionsEl.hidden = true;
    suggestionsEl.innerHTML = '';
    suggestions = [];
    activeSuggestion = -1;
  };

  const renderSuggestions = (): void => {
    suggestionsEl.innerHTML = '';
    suggestions.forEach((player, index) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'statistics__suggestion';
      button.dataset.playerId = player.id;
      button.classList.toggle('statistics__suggestion--active', index === activeSuggestion);
      const name = document.createElement('span');
      name.className = 'statistics__suggestion-name';
      name.textContent = player.name;
      const record = document.createElement('span');
      record.className = 'statistics__suggestion-record';
      record.textContent =
        player.totalGames > 0
          ? `${player.totalGames} games · ${player.wins}W ${player.draws}D ${player.losses}L`
          : 'No games';
      button.append(name, record);
      button.addEventListener('click', () => void selectPlayer(player));
      item.append(button);
      suggestionsEl.append(item);
    });
    suggestionsEl.hidden = suggestions.length === 0;
  };

  const runSearch = async (query: string): Promise<void> => {
    const mine = ++searchSeq;
    const trimmed = query.trim();
    if (!trimmed) {
      hideSuggestions();
      return;
    }
    try {
      const result = await api.queryPlayers({ search: trimmed, limit: SUGGESTION_LIMIT, offset: 0 });
      if (mine !== searchSeq) return;
      suggestions = result.items;
      activeSuggestion = suggestions.length > 0 ? 0 : -1;
      renderSuggestions();
    } catch {
      if (mine === searchSeq) hideSuggestions();
    }
  };

  searchInputEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void runSearch(searchInputEl.value), SEARCH_DEBOUNCE_MS);
  });
  searchInputEl.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (suggestions.length === 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      activeSuggestion =
        (activeSuggestion + delta + suggestions.length) % suggestions.length;
      renderSuggestions();
    } else if (event.key === 'Enter') {
      const chosen = suggestions[activeSuggestion] ?? suggestions[0];
      if (chosen) void selectPlayer(chosen);
    } else if (event.key === 'Escape') {
      hideSuggestions();
    }
  });
  document.addEventListener('pointerdown', event => {
    const target = event.target as Element | null;
    if (!target?.closest?.('.statistics__search')) hideSuggestions();
  });

  // ---------------------------------------------------------- advanced toggle

  advancedToggleEl?.addEventListener('click', () => {
    if (!advancedEl) return;
    const opening = advancedEl.hidden;
    advancedEl.hidden = !opening;
    advancedToggleEl.setAttribute('aria-expanded', String(opening));
  });

  const selectPlayer = async (player: { id: string; name: string }): Promise<void> => {
    currentPlayer = player;
    hideSuggestions();
    // The displayed player name is the search input itself.
    searchInputEl.value = player.name;
    playerNameEl.value = player.name;
    emptyEl.hidden = true;
    resetAnalytics();
    await applyAnalytics();
  };

  const refresh = async (): Promise<void> => {
    if (currentPlayer) {
      statisticsService.invalidate(currentPlayer.id);
      await applyAnalytics();
    }
  };

  return { root, refresh, selectPlayer, setPage };
}
