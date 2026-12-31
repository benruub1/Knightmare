// VariableRegistry: one declarative description of every quantity the
// Statistics Explorer can plot. Compatibility, aggregation and chart rules
// read this metadata instead of hard-coding variable knowledge in the UI.

import type {
  AggregationId,
  ChartType,
  DataType,
  MeasurementStatus,
  ObservationLevel,
  VariableRole,
} from './types';

export type DisplayFormat =
  | 'text'
  | 'integer'
  | 'decimal'
  | 'elo'
  | 'percentage'
  | 'proportion-percentage'
  | 'signed-percentage-points';

export interface VariableDefinition {
  id: string;
  /** Registry display name. */
  name: string;
  description: string;
  dataType: DataType;
  displayFormat: DisplayFormat;
  /** Display unit, e.g. `%`, `pp`, `Elo`, `moves`. */
  unit: string;
  /** Observation levels at which this variable has a well-defined value. */
  observationLevels: readonly ObservationLevel[];
  /** Whether the value is directly recorded, engine/statistics-derived, or
   *  produced by a fitted model. */
  status: MeasurementStatus;
  roles: readonly VariableRole[];
  /** Aggregations that are statistically meaningful for this variable. */
  availableAggregations: readonly AggregationId[];
  /** Chart families this variable can participate in (resolver narrows the
   *  concrete combination for a chosen X/Y/Group-by). */
  supportedChartTypes: readonly ChartType[];
  /** Human-readable note about a special calculation or restriction. */
  specialCalculation?: string;
  /** Natural category order (e.g. ordered rating-difference bands). */
  categoryOrder?: readonly string[];
  formatValue: (value: number) => string;
  formatAxisValue: (value: number) => string;
}

const fixed1 = (value: number): string => value.toFixed(1);
const whole = (value: number): string => Math.round(value).toFixed(0);

const formatPercentage = (value: number): string => `${fixed1(value)}%`;
const formatPercentageAxis = (value: number): string =>
  `${Number(value.toFixed(1)).toString()}%`;
const formatProportionPercentage = (value: number): string =>
  `${(value * 100).toFixed(1)} pp`;
const formatProportionPercentageAxis = (value: number): string =>
  `${Number((value * 100).toFixed(1)).toString()} pp`;
const formatSignedPp = (value: number): string =>
  `${value > 0 ? '+' : ''}${value.toFixed(1)} pp`;
const formatSignedPpAxis = (value: number): string =>
  `${value > 0 ? '+' : ''}${Number(value.toFixed(1)).toString()} pp`;

export const RATING_DIFFERENCE_CATEGORIES = [
  'Much lower',
  'Lower',
  'Similar',
  'Higher',
  'Much higher',
] as const;

export const VARIABLE_REGISTRY: readonly VariableDefinition[] = [
  {
    id: 'gameResult',
    name: 'Game result',
    description: 'Final result of the game from the analysed player’s perspective.',
    dataType: 'categorical',
    displayFormat: 'text',
    unit: 'result',
    observationLevels: ['game'],
    status: 'measurable',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap'],
    specialCalculation:
      'Categorical outcome: only counts are defined. Averaging game results is invalid unless an explicit numeric outcome score (win=1, draw=0.5, loss=0) is chosen.',
    categoryOrder: ['Win', 'Draw', 'Loss'],
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'pieceMoved',
    name: 'Piece moved',
    description: 'Chess piece that made the player’s move.',
    dataType: 'categorical',
    displayFormat: 'text',
    unit: 'piece',
    observationLevels: ['move'],
    status: 'measurable',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap', 'box'],
    specialCalculation: 'Defined only for individual moves; not a game-level attribute.',
    categoryOrder: ['Pawn', 'Knight', 'Bishop', 'Rook', 'Queen', 'King'],
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'gameMoves',
    name: 'Game moves',
    description: 'Number of moves played by the analysed player in the game.',
    dataType: 'numeric',
    displayFormat: 'integer',
    unit: 'player moves',
    observationLevels: ['game'],
    status: 'measurable',
    roles: ['x', 'y'],
    availableAggregations: ['average', 'median', 'count'],
    supportedChartTypes: ['bar', 'line', 'scatter', 'box', 'histogram'],
    specialCalculation:
      'Recorded once per game; averages/medians summarize game length, while Count counts games. Summing is not offered as a default summary.',
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'accuracy',
    name: 'Accuracy',
    description: 'Engine-derived move or game accuracy (0–100%).',
    dataType: 'numeric',
    displayFormat: 'percentage',
    unit: '%',
    observationLevels: ['game', 'move'],
    status: 'derived',
    roles: ['x', 'y'],
    availableAggregations: ['average', 'median', 'count'],
    supportedChartTypes: ['bar', 'line', 'scatter', 'box', 'histogram'],
    specialCalculation:
      'Games must strictly exceed the minimum evaluation coverage; at move level each player move is one observation with its own accuracy. Game-level and move-level observations are never mixed.',
    formatValue: formatPercentage,
    formatAxisValue: formatPercentageAxis,
  },
  {
    id: 'volatility',
    name: 'Volatility',
    description:
      'Mean absolute change in estimated winning probability between consecutive evaluated plies in the game (percentage points).',
    dataType: 'numeric',
    displayFormat: 'proportion-percentage',
    unit: 'pp',
    observationLevels: ['game'],
    status: 'derived',
    roles: ['x', 'y'],
    availableAggregations: ['average', 'median', 'count'],
    supportedChartTypes: ['bar', 'line', 'scatter', 'box', 'histogram'],
    specialCalculation:
      'Games must strictly exceed the minimum volatility coverage; missing plies break the chain and are never bridged.',
    formatValue: formatProportionPercentage,
    formatAxisValue: formatProportionPercentageAxis,
  },
  {
    id: 'volatilityEffect',
    name: 'Volatility effect',
    description:
      'Multinomial logistic-regression average marginal effect of a +1 pp volatility increase on expected game score (percentage points).',
    dataType: 'numeric',
    displayFormat: 'signed-percentage-points',
    unit: 'pp',
    observationLevels: ['aggregate'],
    status: 'model-derived',
    roles: ['y'],
    availableAggregations: ['model'],
    supportedChartTypes: ['bar', 'line'],
    specialCalculation:
      'Regression-derived: re-estimated within each group from game-level observations (never averaged across observations or groups). Small groups may not be estimable.',
    formatValue: formatSignedPp,
    formatAxisValue: formatSignedPpAxis,
  },
  {
    id: 'conversion',
    name: 'Conversion rate',
    description:
      'Share of games reaching a winning advantage (threshold + persistence) that were won.',
    dataType: 'numeric',
    displayFormat: 'percentage',
    unit: '%',
    observationLevels: ['aggregate'],
    status: 'derived',
    roles: ['y'],
    availableAggregations: ['rate'],
    supportedChartTypes: ['bar', 'line'],
    specialCalculation:
      'Recomputed from wins and games reaching the advantage threshold within every group; individual or group percentages are never averaged.',
    formatValue: formatPercentage,
    formatAxisValue: formatPercentageAxis,
  },
  {
    id: 'comeback',
    name: 'Comeback rate',
    description:
      'Share of games reaching a significant disadvantage (threshold + persistence) that were drawn or won.',
    dataType: 'numeric',
    displayFormat: 'percentage',
    unit: '%',
    observationLevels: ['aggregate'],
    status: 'derived',
    roles: ['y'],
    availableAggregations: ['rate'],
    supportedChartTypes: ['bar', 'line'],
    specialCalculation:
      'Recomputed from drawn-or-won counts and games reaching the disadvantage threshold within every group; individual or group percentages are never averaged.',
    formatValue: formatPercentage,
    formatAxisValue: formatPercentageAxis,
  },
  {
    id: 'rating',
    name: 'Rating',
    description: 'The analysed player’s recorded rating in the game.',
    dataType: 'numeric',
    displayFormat: 'elo',
    unit: 'Elo',
    observationLevels: ['game', 'player'],
    status: 'measurable',
    roles: ['x', 'y'],
    availableAggregations: ['average', 'median', 'count'],
    supportedChartTypes: ['bar', 'line', 'scatter', 'box', 'histogram'],
    specialCalculation:
      'A rating is a point-in-time attribute. Summing ratings is invalid; averages/medians describe groups.',
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'ratingDifference',
    name: 'Rating difference',
    description:
      'Opponent rating minus player rating, grouped into ordered bands from much lower to much higher.',
    dataType: 'ordinal',
    displayFormat: 'text',
    unit: 'category',
    observationLevels: ['game'],
    status: 'derived',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap', 'box'],
    specialCalculation:
      'Natural category order is preserved: Much lower → Lower → Similar → Higher → Much higher.',
    categoryOrder: RATING_DIFFERENCE_CATEGORIES,
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'gamePhase',
    name: 'Game phase',
    description: 'Detected game phase (opening, middlegame or endgame) of the move/position.',
    dataType: 'categorical',
    displayFormat: 'text',
    unit: 'phase',
    observationLevels: ['move', 'position'],
    status: 'derived',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap', 'box'],
    specialCalculation:
      'Available per move/position; combining it with a game-level measure requires an explicitly shared observation level.',
    categoryOrder: ['Opening', 'Middlegame', 'Endgame'],
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'date',
    name: 'Date',
    description: 'PGN game date, bucketed chronologically at the chosen granularity.',
    dataType: 'temporal',
    displayFormat: 'text',
    unit: 'date',
    observationLevels: ['game'],
    status: 'measurable',
    roles: ['x'],
    availableAggregations: ['count'],
    supportedChartTypes: [
      'line',
      'bar',
      'stackedBar',
      'stacked100',
      'proportionLine',
    ],
    specialCalculation:
      'Partial or unknown dates are only bucketed at granularities their recorded precision supports; unknown dates are excluded, never coerced into a fake period.',
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'colour',
    name: 'Colour',
    description: 'Player colour (White or Black).',
    dataType: 'categorical',
    displayFormat: 'text',
    unit: 'colour',
    observationLevels: ['game', 'move', 'player'],
    status: 'measurable',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap', 'box'],
    specialCalculation:
      'Fixed per game (White or Black) and also reusable as a move-level grouping because every move inherits its game colour.',
    categoryOrder: ['White', 'Black'],
    formatValue: whole,
    formatAxisValue: whole,
  },
  {
    id: 'castlingSide',
    name: 'Castling side',
    description: 'Side on which the player castled in the game (or no castling).',
    dataType: 'categorical',
    displayFormat: 'text',
    unit: 'side',
    observationLevels: ['game', 'player'],
    status: 'measurable',
    roles: ['x', 'y', 'groupBy'],
    availableAggregations: ['count'],
    supportedChartTypes: ['bar', 'stackedBar', 'stacked100', 'heatmap', 'box'],
    specialCalculation:
      'Derived from the replayed mainline; games without a replay are excluded rather than assumed not to castle.',
    categoryOrder: ['Kingside', 'Queenside', 'Both sides', 'No castling'],
    formatValue: whole,
    formatAxisValue: whole,
  },
];

const byId = new Map(VARIABLE_REGISTRY.map(variable => [variable.id, variable]));

export function getVariable(id: string | null | undefined): VariableDefinition | undefined {
  return id ? byId.get(id) : undefined;
}

export function requireVariable(id: string): VariableDefinition {
  const variable = byId.get(id);
  if (!variable) throw new Error(`Unknown Explorer variable: ${id}`);
  return variable;
}

export function variablesForRole(role: VariableRole): readonly VariableDefinition[] {
  return VARIABLE_REGISTRY.filter(variable => variable.roles.includes(role));
}

export interface AggregationMetadata {
  id: AggregationId;
  label: string;
  /** Whether this aggregation is a statistical summary of observations. */
  applicableTo: readonly DataType[];
}

