// Shared Explorer vocabulary. Keeping these small types separate lets the
// registry, resolver, aggregation engine and chart builder depend on one
// another in a single direction without circular imports.

export type DataType = 'categorical' | 'ordinal' | 'numeric' | 'temporal';

export type ObservationLevel = 'game' | 'move' | 'position' | 'player' | 'aggregate';

export type MeasurementStatus = 'measurable' | 'derived' | 'model-derived';

export type VariableRole = 'x' | 'y' | 'groupBy';

export type AggregationId =
  | 'average'
  | 'median'
  | 'count'
  | 'sum'
  | 'rate'
  | 'model'
  | 'none';

export type ChartType =
  | 'bar'
  | 'line'
  | 'scatter'
  | 'box'
  | 'stackedBar'
  | 'stacked100'
  | 'heatmap'
  | 'histogram'
  | 'proportionLine';

export const CHART_TYPE_LABELS: Readonly<Record<ChartType, string>> = {
  bar: 'Bar chart',
  line: 'Line chart',
  scatter: 'Scatter plot',
  box: 'Box plot',
  stackedBar: 'Stacked bars',
  stacked100: '100% stacked bars',
  heatmap: 'Heatmap',
  histogram: 'Histogram',
  proportionLine: 'Proportion lines',
};

export const AGGREGATION_LABELS: Readonly<Record<AggregationId, string>> = {
  average: 'Average',
  median: 'Median',
  count: 'Count observations',
  sum: 'Sum',
  rate: 'Rate from underlying counts',
  model: 'Regression estimate (re-estimated per group)',
  none: 'Raw observations (no aggregation)',
};

export interface ExplorerMessage {
  code: 'empty' | 'insufficient' | 'unsupported';
  message: string;
  suggestions: readonly string[];
}
