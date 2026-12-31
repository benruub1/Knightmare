// Statistics Explorer UI: a declarative set of controls backed by the
// VariableRegistry, CompatibilityResolver, AggregationEngine,
// ChartConfigBuilder and ChartRenderer. The UI reads available choices from
// the resolver and never hard-codes variable compatibility or calculation
// rules.

import type { NormalizedGameMetrics } from './analysis/playerMetrics';
import type { PlayerStatisticsReport } from './analysis/playerStatisticsService';
import type { StatisticsSettings } from './analysis/statisticsSettings';
import {
  DEFAULT_DATE_GRANULARITY,
  groupByOptionsFor,
  resolveCompatibility,
  type CompatibilityResolution,
  type ExplorerQuery,
} from './analysis/explorer/compatibility';
import { aggregateExplorer } from './analysis/explorer/aggregation';
import { buildExplorerChart } from './analysis/explorer/chartConfig';
import { renderExplorerChart } from './analysis/explorer/chartRenderer';
import {
  activeExplorerFilterCount,
  EMPTY_EXPLORER_FILTERS,
  EXPLORER_FILTER_OPTIONS,
  openingFilterChoices,
  type ExplorerFilters,
} from './analysis/explorer/filters';
import {
  AGGREGATION_LABELS,
  CHART_TYPE_LABELS,
  type AggregationId,
  type ChartType,
} from './analysis/explorer/types';
import { getVariable, variablesForRole } from './analysis/explorer/variables';
import type { TimeGranularity } from './analysis/timeSeries';

export interface StatisticsExplorerController {
  root: HTMLElement;
  /** Re-render from the latest dashboard report (keeps selections). */
  update(report: PlayerStatisticsReport): void;
  /** Clear the Explorer and restore defaults (new player / failure). */
  reset(): void;
  /** Hide and clear the Explorer (reset/failure/no games). */
  clear(): void;
}

interface ExplorerState extends ExplorerQuery {
  filters: ExplorerFilters;
}

const DEFAULT_STATE = (): ExplorerState => ({
  x: 'gameResult',
  y: null,
  groupBy: null,
  chartType: 'bar',
  aggregation: 'count',
  dateGranularity: DEFAULT_DATE_GRANULARITY,
  filters: { ...EMPTY_EXPLORER_FILTERS },
});

const mergeResolutionIntoState = (
  state: ExplorerState,
  resolution: CompatibilityResolution,
): void => {
  if (!resolution.ok) return;
  if (resolution.chartType) state.chartType = resolution.chartType;
  if (resolution.aggregation) state.aggregation = resolution.aggregation;
  if (resolution.dateGranularity) state.dateGranularity = resolution.dateGranularity;
};

export function initStatisticsExplorer(container: HTMLElement): StatisticsExplorerController {
  let state = DEFAULT_STATE();
  let resolution: CompatibilityResolution = resolveCompatibility(state);
  mergeResolutionIntoState(state, resolution);
  let records: NormalizedGameMetrics[] = [];
  let settings: StatisticsSettings | null = null;
  let lastChartOptions: ChartType[] = resolution.availableChartTypes;
  let lastAggregationOptions: AggregationId[] = resolution.availableAggregations;

  container.innerHTML = '';
  container.hidden = true;
  if (container.tagName === 'DETAILS') (container as HTMLDetailsElement).open = true;

  const head = document.createElement('summary');
  head.className = 'statistics-explorer__head';
  const title = document.createElement('h2');
  title.textContent = 'Statistics Explorer';
  const chevron = document.createElement('span');
  chevron.className = 'statistics-explorer__chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▼';
  head.append(title, chevron);
  const intro = document.createElement('p');
  intro.className = 'statistics-explorer__intro';
  intro.textContent =
    'Build your own view from the same normalized game records. Choose X, an optional Y and Group by; only compatible observation levels, aggregations and chart types are offered.';
  const body = document.createElement('div');
  body.className = 'statistics-explorer__body';

  const controls = document.createElement('div');
  controls.className = 'statistics-explorer__controls';

  const makeField = (labelText: string, select: HTMLSelectElement, className: string): HTMLElement => {
    const label = document.createElement('label');
    label.className = 'statistics-explorer__field';
    const span = document.createElement('span');
    span.textContent = labelText;
    select.classList.add(className);
    label.append(span, select);
    return label;
  };

  const xSelect = document.createElement('select');
  xSelect.setAttribute('aria-label', 'X variable');
  const ySelect = document.createElement('select');
  ySelect.setAttribute('aria-label', 'Y variable');
  const groupSelect = document.createElement('select');
  groupSelect.setAttribute('aria-label', 'Group by variable');
  const chartSelect = document.createElement('select');
  chartSelect.setAttribute('aria-label', 'Chart type');
  const aggregationSelect = document.createElement('select');
  aggregationSelect.setAttribute('aria-label', 'Aggregation');
  const granularitySelect = document.createElement('select');
  granularitySelect.setAttribute('aria-label', 'Date granularity');
  const granularityField = makeField('Date granularity', granularitySelect, 'statistics-explorer__granularity');
  granularityField.hidden = true;

  controls.append(
    makeField('X axis', xSelect, 'statistics-explorer__x'),
    makeField('Y axis', ySelect, 'statistics-explorer__y'),
    makeField('Group by', groupSelect, 'statistics-explorer__group'),
    makeField('Chart type', chartSelect, 'statistics-explorer__chart-type'),
    makeField('Aggregation', aggregationSelect, 'statistics-explorer__aggregation'),
    granularityField,
  );

  const filtersDetails = document.createElement('details');
  filtersDetails.className = 'statistics-explorer__filters';
  const filtersSummary = document.createElement('summary');
  const filterColour = document.createElement('select');
  filterColour.className = 'statistics-explorer__filter-color';
  filterColour.setAttribute('aria-label', 'Filter by colour');
  const filterOutcome = document.createElement('select');
  filterOutcome.className = 'statistics-explorer__filter-outcome';
  filterOutcome.setAttribute('aria-label', 'Filter by result');
  const filterOpening = document.createElement('select');
  filterOpening.className = 'statistics-explorer__filter-opening';
  filterOpening.setAttribute('aria-label', 'Filter by opening family');
  const filtersBody = document.createElement('div');
  filtersBody.className = 'statistics-explorer__filters-body';
  const clearFilters = document.createElement('button');
  clearFilters.type = 'button';
  clearFilters.className = 'statistics-explorer__clear-filters';
  clearFilters.textContent = 'Clear Explorer filters';
  filtersBody.append(
    makeField('Colour', filterColour, 'statistics-explorer__filter-field'),
    makeField('Result', filterOutcome, 'statistics-explorer__filter-field'),
    makeField('Opening family', filterOpening, 'statistics-explorer__filter-field'),
    clearFilters,
  );
  filtersDetails.append(filtersSummary, filtersBody);

  const meta = document.createElement('div');
  meta.className = 'statistics-explorer__meta';
  const summaryEl = document.createElement('p');
  summaryEl.className = 'statistics-explorer__summary';
  summaryEl.setAttribute('role', 'status');
  const notesEl = document.createElement('div');
  notesEl.className = 'statistics-explorer__notes';
  meta.append(summaryEl, notesEl);

  const chartEl = document.createElement('div');
  chartEl.className = 'statistics-explorer__chart players__analytics-chart';

  body.append(intro, controls, filtersDetails, meta, chartEl);
  container.append(head, body);

  const option = (value: string, label: string): HTMLOptionElement => {
    const element = document.createElement('option');
    element.value = value;
    element.textContent = label;
    return element;
  };

  const groupsFor = (ids: readonly ChartType[]): ChartType[] => {
    const order: ChartType[] = [
      'bar',
      'line',
      'scatter',
      'box',
      'stackedBar',
      'stacked100',
      'heatmap',
      'histogram',
      'proportionLine',
    ];
    return order.filter(id => ids.includes(id));
  };

  const populateVariableSelect = (
    select: HTMLSelectElement,
    role: 'x' | 'y',
    includeNone: boolean,
    current: string | null | undefined,
  ): void => {
    select.innerHTML = '';
    if (includeNone) select.append(option('', 'None (single-variable distribution)'));
    for (const variable of variablesForRole(role)) {
      const suffix =
        variable.status === 'model-derived'
          ? ' (model-derived)'
          : variable.status === 'derived'
            ? ' (derived)'
            : '';
      select.append(option(variable.id, `${variable.name}${suffix}`));
    }
    select.value = current ?? '';
  };

  const syncControls = (): void => {
    populateVariableSelect(xSelect, 'x', false, resolution.ok ? resolution.x?.id : state.x);
    populateVariableSelect(ySelect, 'y', true, state.y ?? '');

    groupSelect.innerHTML = '';
    groupSelect.append(option('', 'None'));
    const groupOptions = groupByOptionsFor(state.x, state.y);
    for (const variable of groupOptions) groupSelect.append(option(variable.id, variable.name));
    const validGroup = groupOptions.some(variable => variable.id === state.groupBy);
    if (!validGroup) state.groupBy = null;
    groupSelect.value = state.groupBy ?? '';
    groupSelect.disabled = groupOptions.length === 0;

    const chartOptions = resolution.ok ? groupsFor(resolution.availableChartTypes) : groupsFor(lastChartOptions);
    if (chartOptions.length > 0) lastChartOptions = chartOptions;
    chartSelect.innerHTML = '';
    for (const chartType of chartOptions) {
      chartSelect.append(option(chartType, CHART_TYPE_LABELS[chartType]));
    }
    chartSelect.value = resolution.ok
      ? (resolution.chartType ?? chartOptions[0] ?? 'bar')
      : (state.chartType ?? chartOptions[0] ?? 'bar');
    if (!chartOptions.some(chartType => chartType === chartSelect.value) && chartOptions[0]) {
      chartSelect.value = chartOptions[0];
    }
    chartSelect.disabled = !resolution.ok || chartOptions.length <= 1;

    const aggOptions = resolution.ok
      ? resolution.availableAggregations
      : lastAggregationOptions;
    if (aggOptions.length > 0) lastAggregationOptions = [...aggOptions];
    aggregationSelect.innerHTML = '';
    for (const aggregation of aggOptions) {
      aggregationSelect.append(option(aggregation, AGGREGATION_LABELS[aggregation]));
    }
    aggregationSelect.value = resolution.ok
      ? (resolution.aggregation ?? aggOptions[0] ?? 'count')
      : (state.aggregation ?? aggOptions[0] ?? 'count');
    if (!aggOptions.some(aggregation => aggregation === aggregationSelect.value) && aggOptions[0]) {
      aggregationSelect.value = aggOptions[0];
    }
    aggregationSelect.disabled =
      !resolution.ok || !resolution.aggregationRelevant || aggOptions.length <= 1;

    granularityField.hidden = !resolution.ok || !resolution.dateGranularityRelevant;
    granularitySelect.innerHTML = '';
    for (const value of ['day', 'week', 'month', 'year'] as const) {
      granularitySelect.append(
        option(value, value.charAt(0).toUpperCase() + value.slice(1)),
      );
    }
    granularitySelect.value = resolution.dateGranularity;

    // Optional filters.
    filterColour.innerHTML = '';
    for (const choice of EXPLORER_FILTER_OPTIONS.colour) {
      filterColour.append(option(choice.value, choice.label));
    }
    filterColour.value = state.filters.color;
    filterOutcome.innerHTML = '';
    for (const choice of EXPLORER_FILTER_OPTIONS.outcome) {
      filterOutcome.append(option(choice.value, choice.label));
    }
    filterOutcome.value = state.filters.outcome;
    const openingChoices = openingFilterChoices(records);
    filterOpening.innerHTML = '';
    for (const choice of openingChoices) {
      filterOpening.append(option(choice.value, choice.label));
    }
    if (!openingChoices.some(choice => choice.value === state.filters.openingFamily)) {
      state.filters.openingFamily = '';
    }
    filterOpening.value = state.filters.openingFamily;
    const activeFilters = activeExplorerFilterCount(state.filters);
    filtersSummary.textContent =
      activeFilters > 0 ? `Filters (${activeFilters} active)` : 'Filters (optional)';
    clearFilters.disabled = activeFilters === 0;
  };

  const renderOutput = (): void => {
    if (!settings) {
      chartEl.innerHTML = '';
      summaryEl.textContent = '';
      notesEl.innerHTML = '';
      return;
    }
    const result = aggregateExplorer(records, settings, resolution, state.filters);
    const config = buildExplorerChart(result, resolution);
    summaryEl.textContent = config.message ? '' : config.summary;
    notesEl.innerHTML = '';
    const notes = new Set<string>(config.notes);
    if (resolution.ok && resolution.x && resolution.y) {
      notes.add(
        resolution.observationLevel === 'move' || resolution.observationLevel === 'position'
          ? `Observation level: per ${resolution.observationLevel}; game-level and move-level observations are never mixed.`
          : 'Observation level: per game.',
      );
    }
    const variable = resolution.ok ? resolution.y ?? resolution.x : getVariable(state.x);
    if (variable?.specialCalculation && variable.id !== 'gameResult') {
      notes.add(variable.specialCalculation);
    }
    if (notes.size > 0) {
      const list = document.createElement('ul');
      list.className = 'statistics-explorer__notes-list';
      for (const note of notes) {
        const item = document.createElement('li');
        item.textContent = note;
        list.append(item);
      }
      notesEl.append(list);
    }
    renderExplorerChart(chartEl, config);
  };

  const resolveKeepingBest = (options: { resetChart?: boolean; resetAggregation?: boolean; clearInvalidGroup?: boolean } = {}): void => {
    if (options.clearInvalidGroup) {
      const options = groupByOptionsFor(state.x, state.y);
      if (!options.some(variable => variable.id === state.groupBy)) state.groupBy = null;
    }
    if (options.resetChart) state.chartType = undefined;
    if (options.resetAggregation) state.aggregation = undefined;
    let next = resolveCompatibility(state);
    if (!next.ok && state.chartType) {
      next = resolveCompatibility({ ...state, chartType: undefined, aggregation: undefined });
      if (next.ok) {
        // Preserve the user's chart only if it is still valid; otherwise fall
        // back to the resolver's default for the new variable pairing.
        const originalChart = state.chartType;
        const withOriginal = resolveCompatibility({ ...state, chartType: originalChart, aggregation: undefined });
        if (withOriginal.ok) next = withOriginal;
      }
    }
    resolution = next;
    if (resolution.ok) {
      state.chartType = resolution.chartType;
      state.aggregation = resolution.aggregation;
    }
    syncControls();
    renderOutput();
  };

  xSelect.addEventListener('change', () => {
    state.x = xSelect.value;
    state.groupBy = null;
    resolveKeepingBest({ resetChart: true, resetAggregation: true });
  });
  ySelect.addEventListener('change', () => {
    state.y = ySelect.value || null;
    resolveKeepingBest({ resetChart: true, resetAggregation: true, clearInvalidGroup: true });
  });
  groupSelect.addEventListener('change', () => {
    state.groupBy = groupSelect.value || null;
    resolveKeepingBest();
  });
  chartSelect.addEventListener('change', () => {
    state.chartType = chartSelect.value as ChartType;
    if (state.aggregation) {
      const probe = resolveCompatibility({ ...state, aggregation: state.aggregation });
      if (!probe.ok) state.aggregation = undefined;
    }
    const next = resolveCompatibility(state);
    resolution = next;
    if (resolution.ok) {
      state.chartType = resolution.chartType;
      state.aggregation = resolution.aggregation;
    }
    syncControls();
    renderOutput();
  });
  aggregationSelect.addEventListener('change', () => {
    state.aggregation = aggregationSelect.value as AggregationId;
    resolution = resolveCompatibility(state);
    syncControls();
    renderOutput();
  });
  granularitySelect.addEventListener('change', () => {
    state.dateGranularity = granularitySelect.value as TimeGranularity;
    resolution = resolveCompatibility(state);
    syncControls();
    renderOutput();
  });
  filterColour.addEventListener('change', () => {
    state.filters = { ...state.filters, color: filterColour.value as ExplorerFilters['color'] };
    syncControls();
    renderOutput();
  });
  filterOutcome.addEventListener('change', () => {
    state.filters = { ...state.filters, outcome: filterOutcome.value as ExplorerFilters['outcome'] };
    syncControls();
    renderOutput();
  });
  filterOpening.addEventListener('change', () => {
    state.filters = { ...state.filters, openingFamily: filterOpening.value };
    syncControls();
    renderOutput();
  });
  clearFilters.addEventListener('click', () => {
    state.filters = { ...EMPTY_EXPLORER_FILTERS };
    syncControls();
    renderOutput();
  });

  return {
    root: container,
    update(nextReport: PlayerStatisticsReport): void {
      records = nextReport.games;
      settings = nextReport.settings;
      resolution = resolveCompatibility(state);
      mergeResolutionIntoState(state, resolution);
      // Keep the last valid display choices when the current combination is
      // unsupported (for example after changing X to an incompatible pair).
      if (resolution.ok) {
        lastChartOptions = resolution.availableChartTypes;
        lastAggregationOptions = resolution.availableAggregations;
      }
      container.hidden = false;
      syncControls();
      renderOutput();
    },
    reset(): void {
      state = { ...DEFAULT_STATE(), filters: { ...EMPTY_EXPLORER_FILTERS } };
      resolution = resolveCompatibility(state);
      mergeResolutionIntoState(state, resolution);
      lastChartOptions = resolution.availableChartTypes;
      lastAggregationOptions = resolution.availableAggregations;
      records = [];
      settings = null;
      container.hidden = true;
      syncControls();
      summaryEl.textContent = '';
      notesEl.innerHTML = '';
      chartEl.innerHTML = '';
    },
    clear(): void {
      records = [];
      settings = null;
      container.hidden = true;
      summaryEl.textContent = '';
      notesEl.innerHTML = '';
      chartEl.innerHTML = '';
    },
  };
}
