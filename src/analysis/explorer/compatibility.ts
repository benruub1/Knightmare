// CompatibilityResolver: derives valid observation levels, aggregation
// choices and chart families from VariableRegistry metadata. The UI never
// hard-codes pairings; it renders whatever this resolver authorises and shows
// the returned explanation for unsupported combinations.

import type { TimeGranularity } from '../timeSeries';
import { getVariable, variablesForRole, type VariableDefinition } from './variables';
import {
  AGGREGATION_LABELS,
  CHART_TYPE_LABELS,
  type AggregationId,
  type ChartType,
  type DataType,
  type ExplorerMessage,
  type ObservationLevel,
} from './types';

export interface ExplorerQuery {
  x?: string | null;
  y?: string | null;
  groupBy?: string | null;
  aggregation?: AggregationId;
  chartType?: ChartType;
  dateGranularity?: TimeGranularity;
}

export type VariableKind = 'categorical' | 'ordinal' | 'numeric' | 'temporal' | 'aggregate';

export interface CompatibilityResolution {
  ok: boolean;
  error?: ExplorerMessage;
  x?: VariableDefinition;
  y?: VariableDefinition | null;
  groupBy?: VariableDefinition | null;
  observationLevel?: ObservationLevel;
  availableChartTypes: ChartType[];
  availableAggregations: AggregationId[];
  defaultChartType?: ChartType;
  defaultAggregation?: AggregationId;
  /** Effective choices after validation/normalisation. */
  chartType?: ChartType;
  aggregation?: AggregationId;
  /** Whether the aggregation selector changes a meaningful computation. */
  aggregationRelevant: boolean;
  dateGranularityRelevant: boolean;
  dateGranularity: TimeGranularity;
  notes: string[];
}

const LEVEL_PRIORITY: readonly ObservationLevel[] = ['game', 'move', 'position', 'player'];
const CATEGORICAL: ReadonlySet<DataType> = new Set(['categorical', 'ordinal']);
const NUMERIC_AGGREGATIONS: readonly AggregationId[] = ['average', 'median', 'count', 'sum'];
export const DEFAULT_DATE_GRANULARITY: TimeGranularity = 'year';

const kindOf = (variable: VariableDefinition): VariableKind => {
  if (variable.observationLevels.length === 1 && variable.observationLevels[0] === 'aggregate') {
    return 'aggregate';
  }
  return variable.dataType;
};

const isCategorical = (kind: VariableKind): boolean =>
  kind === 'categorical' || kind === 'ordinal';

const isAggregateVariable = (variable: VariableDefinition): boolean =>
  kindOf(variable) === 'aggregate';

const commonLevel = (
  variables: readonly VariableDefinition[],
): ObservationLevel | undefined => {
  const shared = LEVEL_PRIORITY.filter(level =>
    variables.every(variable => variable.observationLevels.includes(level)),
  );
  return shared[0];
};

const levelList = (levels: readonly ObservationLevel[]): string => {
  if (levels.includes('aggregate')) return 'aggregated';
  return levels.join(' or ');
};

const includesCategory = (variable: VariableDefinition): boolean =>
  CATEGORICAL.has(variable.dataType);

function unsupported(
  message: string,
  suggestions: readonly string[],
  base: Partial<CompatibilityResolution> = {},
): CompatibilityResolution {
  return {
    ok: false,
    error: { code: 'unsupported', message, suggestions },
    availableChartTypes: [],
    availableAggregations: [],
    aggregationRelevant: false,
    dateGranularityRelevant: false,
    dateGranularity: base.dateGranularity ?? DEFAULT_DATE_GRANULARITY,
    notes: [],
    ...base,
  };
}

const chartLabel = (chartType: ChartType): string => CHART_TYPE_LABELS[chartType];
const aggregationLabel = (aggregation: AggregationId): string =>
  AGGREGATION_LABELS[aggregation];

function validateAggregationForVariable(
  variable: VariableDefinition,
  aggregation: AggregationId,
  effectiveAvailable: readonly AggregationId[],
  chartType: ChartType,
): CompatibilityResolution | null {
  if (effectiveAvailable.includes(aggregation)) return null;
  let message: string;
  if (variable.id === 'gameResult' && aggregation !== 'count') {
    message =
      'Game result is a categorical outcome: averaging it is invalid unless an explicit numeric outcome score (win = 1, draw = 0.5, loss = 0) is selected.';
  } else if (variable.id === 'rating' && aggregation === 'sum') {
    message = 'Summing ratings is not meaningful; use Average or Median instead.';
  } else if (
    (variable.id === 'conversion' || variable.id === 'comeback') &&
    aggregation !== 'rate'
  ) {
    message = `${variable.name} must be recomputed from its underlying counts within each group; averaging percentages is not valid.`;
  } else if (variable.id === 'volatilityEffect' && aggregation !== 'model') {
    message =
      'Volatility effect is regression-derived: it is re-estimated within each group and cannot be averaged or summed.';
  } else if (chartType === 'box' && aggregation !== 'none') {
    message = 'Box plots show the distribution of raw observations and do not apply a summary aggregation.';
  } else if (
    (chartType === 'stackedBar' || chartType === 'stacked100' || chartType === 'heatmap') &&
    aggregation !== 'count'
  ) {
    message = 'Stacked categorical distributions and heatmaps count observations; another aggregation is not defined.';
  } else if (chartType === 'scatter' && aggregation !== 'none') {
    message = 'Scatter plots place one point per observation and never aggregate the values.';
  } else {
    message = `${aggregationLabel(aggregation)} is not valid for ${variable.name} in a ${chartLabel(chartType)}.`;
  }
  return unsupported(message, [
    `Use ${effectiveAvailable.map(aggregationLabel).join(' or ')} instead.`,
    'Choose a compatible chart type to see its supported aggregations.',
  ]);
}

export function resolveCompatibility(query: ExplorerQuery): CompatibilityResolution {
  const dateGranularity = query.dateGranularity ?? DEFAULT_DATE_GRANULARITY;
  const x = getVariable(query.x);
  if (!x) {
    return unsupported('Choose an X variable to start exploring.', [
      'Pick a variable such as Date, Colour or Game phase.',
    ], { dateGranularity });
  }
  if (!x.roles.includes('x')) {
    return unsupported(`${x.name} is an aggregate result and can only be used as the Y variable.`, [
      'Choose a game- or move-level variable for X.',
      'Use Conversion rate, Comeback rate or Volatility effect as Y.',
    ], { dateGranularity });
  }

  const yVariable = query.y ? getVariable(query.y) : null;
  if (query.y && !yVariable) {
    return unsupported('The selected Y variable does not exist.', [
      'Choose another Y variable or None for a single-variable distribution.',
    ], { dateGranularity });
  }
  if (yVariable && !yVariable.roles.includes('y')) {
    return unsupported(`${yVariable.name} cannot be used as a Y variable.`, [
      'Dates are used on the X axis; choose a numeric or categorical Y variable.',
    ], { dateGranularity });
  }
  if (yVariable && yVariable.id === x.id) {
    return unsupported('X and Y must be different variables.', [
      'Remove Y for a single-variable distribution, or choose a different Y.',
    ], { dateGranularity });
  }

  const groupCandidate = query.groupBy ? getVariable(query.groupBy) : null;
  if (query.groupBy && !groupCandidate) {
    return unsupported('The selected Group by variable does not exist.', [
      'Choose another Group by variable or None.',
    ], { dateGranularity });
  }
  if (groupCandidate) {
    if (!groupCandidate.roles.includes('groupBy') || !includesCategory(groupCandidate)) {
      return unsupported(`${groupCandidate.name} cannot group observations.`, [
        'Group by requires a categorical or ordered categorical variable (for example Colour or Rating difference).',
      ], { dateGranularity });
    }
    if (groupCandidate.id === x.id || groupCandidate.id === yVariable?.id) {
      return unsupported('Group by must be different from X and Y.', [
        'Choose another categorical variable, or leave Group by as None.',
      ], { dateGranularity });
    }
  }

  const base: CompatibilityResolution = {
    ok: true,
    x,
    y: yVariable,
    groupBy: groupCandidate ?? null,
    availableChartTypes: [],
    availableAggregations: [],
    aggregationRelevant: false,
    dateGranularityRelevant: false,
    dateGranularity,
    notes: [],
  };

  // Single-variable distribution.
  if (!yVariable) {
    if (groupCandidate) {
      return unsupported('Group by requires a Y variable.', [
        'Choose a Y variable to compare groups, or set Group by to None for a distribution.',
      ], { ...base, ok: false });
    }
    const level =
      LEVEL_PRIORITY.find(candidate => x.observationLevels.includes(candidate)) ?? undefined;
    if (!level) {
      return unsupported(`${x.name} has no plottable observation level.`, ['Choose another X variable.'], {
        ...base,
        ok: false,
      });
    }
    const xKind = kindOf(x);
    const chartTypes: ChartType[] =
      xKind === 'numeric'
        ? ['histogram']
        : xKind === 'temporal'
          ? ['line', 'bar']
          : ['bar'];
    const defaultChartType = chartTypes[0]!;
    if (query.aggregation && query.aggregation !== 'count') {
      return unsupported(
        `${x.name} as a single-variable distribution counts observations; ${aggregationLabel(query.aggregation)} is not defined without a numeric Y.`,
        ['Leave Aggregation as Count observations.', 'Choose a numeric Y variable to aggregate values.'],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: ['count'],
          defaultChartType,
          defaultAggregation: 'count',
          dateGranularityRelevant: xKind === 'temporal',
        },
      );
    }
    if (query.chartType && !chartTypes.includes(query.chartType)) {
      return unsupported(
        `${chartLabel(query.chartType)} is not available for the distribution of ${x.name}.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: ['count'],
          defaultChartType,
          defaultAggregation: 'count',
          dateGranularityRelevant: xKind === 'temporal',
        },
      );
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations: ['count'],
      defaultChartType,
      defaultAggregation: 'count',
      chartType: query.chartType ?? defaultChartType,
      aggregation: 'count',
      dateGranularityRelevant: xKind === 'temporal',
      notes:
        xKind === 'numeric'
          ? ['A histogram bins individual numeric observations; empty bins are real zero counts.']
          : xKind === 'temporal'
            ? ['Counts observations in chronological date buckets; undated observations are excluded.']
            : [],
    };
  }

  const yKind = kindOf(yVariable);
  const xKind = kindOf(x);

  // Aggregate / model-derived Y variables.
  if (yKind === 'aggregate') {
    if (!x.observationLevels.includes('game')) {
      return unsupported(
        `${yVariable.name} is computed from game-level counts or regression, but ${x.name} is only available at the ${levelList(x.observationLevels)} level.`,
        [
          'Choose a game-level variable such as Colour, Date, Rating difference or Castling side.',
          'Use Accuracy or Volatility instead if you need move-level grouping.',
        ],
        { ...base, ok: false },
      );
    }
    if (!includesCategory(x) && xKind !== 'temporal') {
      return unsupported(
        `${yVariable.name} is an aggregated statistic; X must be categorical or temporal, not ${x.name}.`,
        [
          'Choose a categorical X (for example Colour or Rating difference) or Date.',
          'Use a raw numeric Y such as Accuracy for scatter plots against numeric X.',
        ],
        { ...base, ok: false },
      );
    }
    if (groupCandidate) {
      if (!groupCandidate.observationLevels.includes('game')) {
        return unsupported(
          `${groupCandidate.name} is not available per game, so it cannot group ${yVariable.name}.`,
          ['Choose a game-level categorical Group by variable such as Colour.'],
          { ...base, ok: false },
        );
      }
      if (groupCandidate.id === 'gameResult') {
        return unsupported(
          `Game result cannot group ${yVariable.name} because the rate/model is already defined from game outcomes.`,
          ['Use Colour, Date, Rating difference or Castling side instead.'],
          { ...base, ok: false },
        );
      }
    }
    if (x.id === 'gameResult') {
      return unsupported(
        `${yVariable.name} cannot be grouped by Game result: slicing by the outcome makes the rate/model degenerate (conversion would be 100%/0% and the outcome is the regression response).`,
        ['Use Colour, Date, Rating difference or Castling side for X.'],
        { ...base, ok: false },
      );
    }
    const chartTypes: ChartType[] =
      xKind === 'temporal' ? ['line', 'bar'] : ['bar'];
    const defaultChartType = chartTypes[0]!;
    const availableAggregations = [...yVariable.availableAggregations];
    const defaultAggregation = availableAggregations[0]!;
    if (query.chartType && !chartTypes.includes(query.chartType)) {
      return unsupported(
        `${chartLabel(query.chartType)} is not available for ${yVariable.name}.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`],
        {
          ...base,
          ok: false,
          observationLevel: 'game',
          availableChartTypes: chartTypes,
          availableAggregations,
          defaultChartType,
          defaultAggregation,
          dateGranularityRelevant: xKind === 'temporal',
        },
      );
    }
    if (query.aggregation && query.aggregation !== defaultAggregation) {
      const invalid = validateAggregationForVariable(
        yVariable,
        query.aggregation,
        availableAggregations,
        query.chartType ?? defaultChartType,
      );
      return {
        ...(invalid ?? unsupported('Invalid aggregation.', [])),
        observationLevel: 'game',
        availableChartTypes: chartTypes,
        availableAggregations,
        defaultChartType,
        defaultAggregation,
        dateGranularityRelevant: xKind === 'temporal',
      };
    }
    return {
      ...base,
      observationLevel: 'game',
      availableChartTypes: chartTypes,
      availableAggregations,
      defaultChartType,
      defaultAggregation,
      chartType: query.chartType ?? defaultChartType,
      aggregation: defaultAggregation,
      aggregationRelevant: true,
      dateGranularityRelevant: xKind === 'temporal',
      notes: [
        ...(yVariable.specialCalculation ? [yVariable.specialCalculation] : []),
        ...(query.chartType === 'line' || xKind === 'temporal'
          ? ['Each date bucket re-estimates/recomputes the statistic independently; buckets are never averaged together.']
          : []),
      ],
    };
  }

  // General variables need a shared observation level across every role.
  if (!groupCandidate && isCategorical(yKind) && isCategorical(xKind)) {
    // two categorical variables are fine without grouping
  }
  if (groupCandidate && isCategorical(xKind) && isCategorical(yKind)) {
    return unsupported(
      'Group by is not available when both X and Y are categorical: that would require three categorical dimensions at once.',
      [
        'Use a numeric Y (for example Accuracy) to compare groups, or set Group by to None.',
      ],
      { ...base, ok: false },
    );
  }
  if (groupCandidate && xKind === 'temporal' && isCategorical(yKind)) {
    return unsupported(
      'Group by is not available when X is Date and Y is categorical: choose a numeric Y for multiple series over time.',
      ['Use a numeric Y (for example Accuracy or Game moves) to draw one line per group.'],
      { ...base, ok: false },
    );
  }

  const roleVariables: VariableDefinition[] = [x, yVariable];
  if (groupCandidate) roleVariables.push(groupCandidate);
  const level = commonLevel(roleVariables);
  if (!level) {
    const needs = roleVariables
      .map(variable => `${variable.name} (${levelList(variable.observationLevels)})`)
      .join(', ');
    const suggestions = [
      'Use variables with a shared observation level; game-level and move-level observations are never mixed silently.',
    ];
    if (roleVariables.some(variable => variable.id === 'pieceMoved')) {
      suggestions.push(
        'Piece moved is move-level: pair it with move-level Accuracy and a move-level Group by such as Colour, or keep it as a single-variable frequency distribution.',
      );
    }
    if (roleVariables.some(variable => variable.id === 'gamePhase')) {
      suggestions.push(
        'Game phase is move-level: pair it with move-level Accuracy and Colour, or use Date/Colour for game-level metrics.',
      );
    }
    return unsupported(
      `No shared observation level: ${needs}.`,
      suggestions,
      { ...base, ok: false },
    );
  }

  if (level !== 'game' && (level === 'move' || level === 'position')) {
    base.notes.push(
      `Observation level: per ${level} (one observation per player ${level}); game-level metrics are not mixed in.`,
    );
  }
  if ((x.id === 'accuracy' || yVariable.id === 'accuracy') && level === 'move') {
    base.notes.push(
      'Accuracy is evaluated per player move for this combination, not as a per-game accuracy.',
    );
  }

  // Numeric X + numeric Y -> scatter.
  if (xKind === 'numeric' && yKind === 'numeric') {
    if (query.aggregation && query.aggregation !== 'none') {
      return unsupported(
        `Scatter plots place one point per observation; ${aggregationLabel(query.aggregation)} is not meaningful for ${x.name} × ${yVariable.name}.`,
        [
          'Use Scatter plot with raw observations (no aggregation).',
          'Choose a categorical or Date X to aggregate a numeric Y.',
        ],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: ['scatter'],
          availableAggregations: ['none'],
          defaultChartType: 'scatter',
          defaultAggregation: 'none',
        },
      );
    }
    if (query.chartType && query.chartType !== 'scatter') {
      return unsupported(
        `${chartLabel(query.chartType)} is not available for two numeric variables; use a scatter plot with one point per observation.`,
        ['Choose Scatter plot.', 'Use a categorical X for grouped bars or box plots.'],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: ['scatter'],
          availableAggregations: ['none'],
          defaultChartType: 'scatter',
          defaultAggregation: 'none',
        },
      );
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: ['scatter'],
      availableAggregations: ['none'],
      defaultChartType: 'scatter',
      defaultAggregation: 'none',
      chartType: 'scatter',
      aggregation: 'none',
      notes: [
        ...base.notes,
        'Scatter plots place one point per observation and never connect points with a line.',
      ],
    };
  }

  // Normalise xKind/yKind: ordinal categories behave like categorical axes.
  const xCat = isCategorical(xKind);
  const yCat = isCategorical(yKind);

  if (yKind === 'numeric' && xCat) {
    const chartTypes: ChartType[] = ['bar', 'box'];
    const defaultChartType: ChartType = 'bar';
    const chartType = query.chartType ?? defaultChartType;
    if (!chartTypes.includes(chartType)) {
      return unsupported(
        `${chartLabel(chartType)} is not available for ${x.name} × ${yVariable.name}.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`, 'Choose Date X for a time line or scatter for numeric X.'],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: [...yVariable.availableAggregations],
          defaultChartType,
          defaultAggregation: yVariable.availableAggregations[0],
        },
      );
    }
    const aggregation = chartType === 'box' ? 'none' : (query.aggregation ?? 'average');
    const availableAggregations: AggregationId[] =
      chartType === 'box' ? ['none'] : [...yVariable.availableAggregations];
    if (chartType !== 'box') {
      const invalid = validateAggregationForVariable(
        yVariable,
        aggregation,
        availableAggregations,
        chartType,
      );
      if (invalid) {
        return {
          ...invalid,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations,
          defaultChartType,
          defaultAggregation: 'average',
        };
      }
    } else if (query.aggregation && query.aggregation !== 'none' && query.aggregation !== 'average') {
      const invalid = validateAggregationForVariable(
        yVariable,
        query.aggregation,
        availableAggregations,
        chartType,
      );
      if (invalid) return invalid;
    }
    const effectiveAggregation = chartType === 'box' ? 'none' : aggregation;
    if (chartType === 'box' && query.aggregation && query.aggregation !== 'none' && query.aggregation !== 'average') {
      // Rejected above; average is a harmless leftover from bar mode.
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations,
      defaultChartType,
      defaultAggregation: 'average',
      chartType,
      aggregation: effectiveAggregation,
      aggregationRelevant: chartType === 'bar',
      dateGranularityRelevant: false,
      notes: [
        ...base.notes,
        ...(chartType === 'box'
          ? ['Box plots show the five-number summary of raw observations per category (at least 3 observations per box).']
          : ['Bars show the selected aggregation of valid observations; missing values are excluded and counted.']),
      ],
    };
  }

  if (yKind === 'numeric' && xKind === 'temporal') {
    const chartTypes: ChartType[] = ['line', 'bar'];
    const defaultChartType: ChartType = 'line';
    const chartType = query.chartType ?? defaultChartType;
    if (!chartTypes.includes(chartType)) {
      return unsupported(
        `${chartLabel(chartType)} is not available for Date × ${yVariable.name}.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: [...yVariable.availableAggregations],
          defaultChartType,
          defaultAggregation: 'average',
          dateGranularityRelevant: true,
        },
      );
    }
    const aggregation = query.aggregation ?? 'average';
    const availableAggregations = [...yVariable.availableAggregations];
    const invalid = validateAggregationForVariable(
      yVariable,
      aggregation,
      availableAggregations,
      chartType,
    );
    if (invalid) {
      return {
        ...invalid,
        observationLevel: level,
        availableChartTypes: chartTypes,
        availableAggregations,
        defaultChartType,
        defaultAggregation: 'average',
        dateGranularityRelevant: true,
      };
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations,
      defaultChartType,
      defaultAggregation: 'average',
      chartType,
      aggregation,
      aggregationRelevant: true,
      dateGranularityRelevant: true,
      notes: [
        ...base.notes,
        ...(groupCandidate
          ? [`One series per ${groupCandidate.name} value; missing group values are excluded.`]
          : []),
        `Date buckets are chronological and use ${dateGranularity} granularity; undated observations are excluded.`,
      ],
    };
  }

  if (xCat && yCat) {
    const chartTypes: ChartType[] = ['stackedBar', 'stacked100', 'heatmap'];
    const defaultChartType: ChartType = 'stackedBar';
    const chartType = query.chartType ?? defaultChartType;
    if (!chartTypes.includes(chartType)) {
      return unsupported(
        `${chartLabel(chartType)} is not available for two categorical variables.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: ['count'],
          defaultChartType,
          defaultAggregation: 'count',
        },
      );
    }
    if (query.aggregation && query.aggregation !== 'count') {
      const invalid = validateAggregationForVariable(
        yVariable,
        query.aggregation,
        ['count'],
        chartType,
      );
      if (invalid) return invalid;
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations: ['count'],
      defaultChartType,
      defaultAggregation: 'count',
      chartType,
      aggregation: 'count',
      aggregationRelevant: false,
      notes: [
        ...base.notes,
        'Cell values are observation counts; natural category order is preserved.',
      ],
    };
  }

  if (xKind === 'temporal' && yCat) {
    const chartTypes: ChartType[] = ['stackedBar', 'stacked100', 'proportionLine'];
    const defaultChartType: ChartType = 'stackedBar';
    const chartType = query.chartType ?? defaultChartType;
    if (!chartTypes.includes(chartType)) {
      return unsupported(
        `${chartLabel(chartType)} is not available for Date × ${yVariable.name}.`,
        [`Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: ['count'],
          defaultChartType,
          defaultAggregation: 'count',
          dateGranularityRelevant: true,
        },
      );
    }
    if (query.aggregation && query.aggregation !== 'count') {
      const invalid = validateAggregationForVariable(
        yVariable,
        query.aggregation,
        ['count'],
        chartType,
      );
      if (invalid) return invalid;
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations: ['count'],
      defaultChartType,
      defaultAggregation: 'count',
      chartType,
      aggregation: 'count',
      aggregationRelevant: false,
      dateGranularityRelevant: true,
      notes: [
        ...base.notes,
        'Chronological date buckets hold counts by category; proportion lines show each category’s share of the bucket.',
      ],
    };
  }

  if (xKind === 'numeric' && yCat) {
    const chartTypes: ChartType[] = groupCandidate
      ? ['bar', 'box']
      : ['box', 'bar', 'stackedBar', 'stacked100', 'heatmap'];
    const defaultChartType: ChartType = groupCandidate ? 'bar' : 'box';
    const chartType = query.chartType ?? defaultChartType;
    if (!chartTypes.includes(chartType)) {
      return unsupported(
        `${chartLabel(chartType)} is not available for ${x.name} × ${yVariable.name}${groupCandidate ? ` grouped by ${groupCandidate.name}` : ''}.`,
        [
          `Available chart types: ${chartTypes.map(chartLabel).join(', ')}.`,
          ...(groupCandidate && (chartType === 'stackedBar' || chartType === 'stacked100' || chartType === 'heatmap')
            ? ['Set Group by to None to use binned categorical distributions.']
            : []),
        ],
        {
          ...base,
          ok: false,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations: [...x.availableAggregations],
          defaultChartType,
          defaultAggregation: 'average',
        },
      );
    }
    const usesAggregation = chartType === 'bar';
    const availableAggregations: AggregationId[] = usesAggregation
      ? [...x.availableAggregations]
      : chartType === 'box'
        ? ['none']
        : ['count'];
    const defaultAggregation: AggregationId = usesAggregation
      ? 'average'
      : availableAggregations[0]!;
    const aggregation = usesAggregation
      ? (query.aggregation ?? 'average')
      : chartType === 'box'
        ? 'none'
        : 'count';
    if (usesAggregation) {
      const invalid = validateAggregationForVariable(
        x,
        aggregation,
        availableAggregations,
        chartType,
      );
      if (invalid) {
        return {
          ...invalid,
          observationLevel: level,
          availableChartTypes: chartTypes,
          availableAggregations,
          defaultChartType,
          defaultAggregation,
        };
      }
    } else if (query.aggregation && query.aggregation !== aggregation && !(chartType === 'box' && query.aggregation === 'average')) {
      const invalid = validateAggregationForVariable(
        x,
        query.aggregation,
        availableAggregations,
        chartType,
      );
      if (invalid) return invalid;
    }
    return {
      ...base,
      observationLevel: level,
      availableChartTypes: chartTypes,
      availableAggregations,
      defaultChartType,
      defaultAggregation,
      chartType,
      aggregation,
      aggregationRelevant: usesAggregation,
      notes: [
        ...base.notes,
        ...(chartType === 'box'
          ? [`Box plots show the distribution of ${x.name} across ${yVariable.name} categories (at least 3 observations per box).`]
          : chartType === 'bar'
            ? [`Bars show the selected aggregation of ${x.name} across ${yVariable.name} categories${groupCandidate ? `, split by ${groupCandidate.name}` : ''}.`]
            : ['Numeric X is split into automatic bins; cells count observations by category.']),
      ],
    };
  }

  return unsupported('This variable combination is not supported.', [
    'Try a categorical, date or numeric X with a numeric Y, or two categorical variables.',
  ], { ...base, ok: false });
}

/** Group-by variables that can legally be combined with the given X/Y. */
export function groupByOptionsFor(
  xId: string | null | undefined,
  yId: string | null | undefined,
): VariableDefinition[] {
  const x = getVariable(xId);
  const y = getVariable(yId);
  if (!x || !y) return [];
  const yKind = kindOf(y);
  if (!y.roles.includes('y')) return [];
  if (isAggregateVariable(y)) {
    if (!x.observationLevels.includes('game') || x.id === 'gameResult') return [];
    return variablesForRole('groupBy').filter(
      group =>
        group.id !== x.id &&
        group.id !== y.id &&
        group.id !== 'gameResult' &&
        group.observationLevels.includes('game'),
    );
  }
  const xKind = kindOf(x);
  const xCat = isCategorical(xKind);
  const yCat = isCategorical(yKind);
  if (xCat && yCat) return [];
  if (xKind === 'temporal' && yCat) return [];
  return variablesForRole('groupBy').filter(group => {
    if (group.id === x.id || group.id === y.id) return false;
    return commonLevel([x, y, group]) !== undefined;
  });
}

export function numericAggregationsFor(variable: VariableDefinition): AggregationId[] {
  return variable.availableAggregations.filter(aggregation =>
    NUMERIC_AGGREGATIONS.includes(aggregation),
  );
}
