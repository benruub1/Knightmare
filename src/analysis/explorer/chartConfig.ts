// ChartConfigBuilder: translates a resolved query plus aggregated data into
// renderer-independent chart configuration: axis titles/units, percentage
// formatting, domains, accessible labels, tooltips and sample sizes. The
// renderer below knows nothing about statistics variables.

import type {
  ChartSeriesDatum,
  LineSeries,
  ScatterSeries,
  BoxSeries,
  HeatmapCell,
} from '../svgCharts';
import type { ExplorerResult } from './aggregation';
import { observationUnit } from './aggregation';
import type { CompatibilityResolution } from './compatibility';
import type { ExplorerMessage } from './types';
import { CHART_TYPE_LABELS } from './types';
import type { VariableDefinition } from './variables';

export interface ExplorerChartConfig {
  chartType: ExplorerResult['chartType'];
  message?: ExplorerMessage;
  ariaLabel: string;
  xLabel: string;
  yLabel: string;
  formatValue: (value: number) => string;
  formatAxisValue: (value: number) => string;
  formatXAxis?: (value: number) => string;
  formatYAxis?: (value: number) => string;
  domain?: readonly [number, number];
  domainX?: readonly [number, number];
  domainY?: readonly [number, number];
  categories: string[];
  groupedSeries: ChartSeriesDatum[];
  lines: LineSeries[];
  scatterSeries: ScatterSeries[];
  boxes: BoxSeries[];
  heatmap: {
    xCategories: string[];
    yCategories: string[];
    cells: HeatmapCell[];
  } | null;
  summary: string;
  notes: string[];
}

const countFormat = (value: number): string => String(Math.round(value));
const countAxisFormat = (value: number): string =>
  String(Number(value.toFixed(0)));
const percentValue = (value: number): string => `${value.toFixed(1)}%`;
const percentAxis = (value: number): string =>
  `${Number(value.toFixed(1)).toString()}%`;

const axisLabelFor = (variable: VariableDefinition): string => {
  switch (variable.displayFormat) {
    case 'text':
      return variable.name;
    case 'percentage':
      return `${variable.name} (%)`;
    case 'proportion-percentage':
    case 'signed-percentage-points':
      return `${variable.name} (pp)`;
    case 'elo':
      return `${variable.name} (Elo)`;
    default:
      return variable.name;
  }
};

const dateAxisLabel = (granularity: string): string => `Date (${granularity})`;

function summaryLine(result: ExplorerResult): string {
  const unit = observationUnit(result.observationLevel);
  const parts = [
    `${result.observationCount} ${result.observationCount === 1 ? unit.singular : unit.plural}`,
  ];
  if (result.missingCount > 0) {
    parts.push(`${result.missingCount} excluded for missing/unavailable values`);
  }
  if (result.recordsWithoutMoveData > 0) {
    parts.push(`${result.recordsWithoutMoveData} games without replay data excluded`);
  }
  return parts.join(' · ');
}

function groupedTooltips(
  result: ExplorerResult,
  formatValue: (value: number) => string,
  singleSeries: boolean,
): ChartSeriesDatum[] {
  return result.groupedSeries.map(series => ({
    label: series.label,
    values: series.values,
    ns: series.ns,
    titles: series.values.map((value, index) => {
      const category = result.categories[index] ?? '';
      const prefix = singleSeries ? category : `${category} · ${series.label}`;
      const detail = series.details?.[index];
      const suffix = detail ? `; ${detail}` : '';
      if (value === undefined) {
        return `${prefix}: no qualifying observation${detail ? ` (${detail})` : ''}`;
      }
      return `${prefix}: ${formatValue(value)} (n=${series.ns[index] ?? 0}${suffix})`;
    }),
  }));
}

export function buildExplorerChart(
  result: ExplorerResult,
  resolution: CompatibilityResolution,
): ExplorerChartConfig {
  const x = resolution.x;
  const y = resolution.y ?? null;
  const group = resolution.groupBy ?? null;
  const unit = observationUnit(result.observationLevel);
  const numericX = x?.dataType === 'numeric';
  const temporalX = x?.dataType === 'temporal';
  const ySpecial = y?.id === 'conversion' || y?.id === 'comeback' || y?.id === 'volatilityEffect';
  const yCountAggregation = Boolean(
    y &&
      y.dataType === 'numeric' &&
      !ySpecial &&
      resolution.aggregation === 'count',
  );
  const xNumericLabel = x ? axisLabelFor(x) : 'X';
  const yNumericLabel = y ? axisLabelFor(y) : 'Y';
  const countLabel = `Number of ${unit.plural}`;
  const aggregationTitle = resolution.aggregation && resolution.aggregation !== 'none'
    ? `${resolution.aggregation.charAt(0).toUpperCase()}${resolution.aggregation.slice(1)}`
    : '';

  let formatValue = countFormat;
  let formatAxisValue = countAxisFormat;
  let formatXAxis: ((value: number) => string) | undefined;
  let formatYAxis: ((value: number) => string) | undefined;
  let domain: readonly [number, number] | undefined;
  let domainX: readonly [number, number] | undefined;
  let domainY: readonly [number, number] | undefined;
  let xLabel = x?.name ?? 'X';
  let yLabel = countLabel;

  const yIsCategory = y?.dataType === 'categorical' || y?.dataType === 'ordinal';
  const numericXBarCount = numericX && yIsCategory && result.chartType === 'bar' && result.aggregation === 'count';
  const isCountChart =
    !y ||
    result.chartType === 'stackedBar' ||
    result.chartType === 'stacked100' ||
    result.chartType === 'heatmap' ||
    result.chartType === 'proportionLine' ||
    numericXBarCount ||
    yCountAggregation;

  // Percentage scale for proportion lines, conversion/comeback, and bounded
  // percentage metrics. Volatility stays on its own pp scale.
  if (result.chartType === 'proportionLine') {
    formatValue = percentValue;
    formatAxisValue = percentAxis;
    domain = [0, 100];
  } else if (y && y.displayFormat === 'percentage' && !isCountChart) {
    formatValue = y.formatValue;
    formatAxisValue = y.formatAxisValue;
    domain = [0, 100];
  } else if (y && !isCountChart) {
    formatValue = y.formatValue;
    formatAxisValue = y.formatAxisValue;
  }

  if (result.chartType === 'scatter' && x && y) {
    formatValue = y.formatValue;
    formatXAxis = x.formatAxisValue;
    formatYAxis = y.formatAxisValue;
    xLabel = xNumericLabel;
    yLabel = yNumericLabel;
    if (x.displayFormat === 'percentage') domainX = [0, 100];
    if (y.displayFormat === 'percentage') domainY = [0, 100];
    formatAxisValue = y.formatAxisValue;
  } else if (!y) {
    if (x && x.dataType === 'numeric') {
      xLabel = xNumericLabel;
      yLabel = countLabel;
    } else if (temporalX) {
      xLabel = dateAxisLabel(resolution.dateGranularity);
      yLabel = countLabel;
    } else {
      xLabel = x?.name ?? 'X';
      yLabel = countLabel;
    }
  } else if (temporalX) {
    xLabel = dateAxisLabel(resolution.dateGranularity);
    if (ySpecial || result.chartType === 'proportionLine') {
      yLabel = result.chartType === 'proportionLine' ? `Share of ${unit.plural} (%)` : yNumericLabel;
    } else if (y.dataType === 'numeric') {
      yLabel = yNumericLabel;
    } else {
      yLabel = `Number of ${unit.plural}`;
    }
  } else if (numericX && (y.dataType === 'categorical' || y.dataType === 'ordinal')) {
    if (result.chartType === 'stackedBar' || result.chartType === 'stacked100') {
      xLabel = `${x!.name} bin`;
      yLabel = `Number of ${unit.plural}`;
    } else if (result.chartType === 'heatmap') {
      xLabel = `${x!.name} bin`;
      yLabel = y.name;
      formatValue = countFormat;
      formatAxisValue = countAxisFormat;
    } else {
      xLabel = y.name;
      yLabel =
        result.chartType === 'box'
          ? xNumericLabel
          : result.aggregation === 'count'
            ? `Number of ${x!.name} observations`
            : `${aggregationTitle} ${xNumericLabel}`.trim();
      if (result.chartType === 'box') {
        formatValue = x!.formatValue;
        formatAxisValue = x!.formatAxisValue;
        if (x!.displayFormat === 'percentage') domain = [0, 100];
      } else if (result.aggregation === 'count') {
        formatValue = countFormat;
        formatAxisValue = countAxisFormat;
      } else {
        formatValue = x!.formatValue;
        formatAxisValue = x!.formatAxisValue;
        if (x!.displayFormat === 'percentage') domain = [0, 100];
      }
    }
  } else if (x && (x.dataType === 'categorical' || x.dataType === 'ordinal')) {
    if (y.dataType === 'categorical' || y.dataType === 'ordinal') {
      xLabel = x.name;
      yLabel = result.chartType === 'heatmap' ? y.name : `Number of ${unit.plural}`;
    } else {
      xLabel = x.name;
      yLabel = result.chartType === 'box' ? yNumericLabel : `${aggregationTitle} ${yNumericLabel}`.trim();
      if (result.chartType === 'box') {
        formatValue = y.formatValue;
        formatAxisValue = y.formatAxisValue;
        if (y.displayFormat === 'percentage') domain = [0, 100];
      } else if (ySpecial) {
        formatValue = y.formatValue;
        formatAxisValue = y.formatAxisValue;
        if (y.id === 'conversion' || y.id === 'comeback') domain = [0, 100];
      } else {
        formatValue = y.formatValue;
        formatAxisValue = y.formatAxisValue;
      }
    }
  } else if (x && y) {
    xLabel = xNumericLabel;
    yLabel = yNumericLabel;
  }

  if (yCountAggregation) {
    formatValue = countFormat;
    formatAxisValue = countAxisFormat;
    domain = undefined;
    yLabel = `${y!.name} (count)`;
  }
  if (result.chartType === 'stacked100') {
    formatValue = countFormat;
    formatAxisValue = percentAxis;
    domain = undefined;
    yLabel = `Share of ${unit.plural} (%)`;
  }

  const ariaLabel = `${CHART_TYPE_LABELS[result.chartType]}: ${
    y ? `${y.name} by ${x?.name ?? 'X'}` : (x?.name ?? 'Distribution')
  }${group ? `, grouped by ${group.name}` : ''}`;

  const singleSeries = result.groupedSeries.length === 1 && !group;
  const groupedSeries = groupedTooltips(result, formatValue, singleSeries);
  const lines: LineSeries[] = result.groupedSeries.map(series => ({
    label: series.label,
    points: result.categories.map((label, pointIndex) => {
      const value = series.values[pointIndex];
      const detail = series.details?.[pointIndex];
      const title =
        value === undefined
          ? `${label}${singleSeries ? '' : ` · ${series.label}`}: no qualifying observation${detail ? ` (${detail})` : ''}`
          : `${label}${singleSeries ? '' : ` · ${series.label}`}: ${formatValue(value)} (n=${series.ns[pointIndex] ?? 0}${detail ? `; ${detail}` : ''})`;
      return { label, value, n: series.ns[pointIndex] ?? 0, title };
    }),
  }));

  const scatterSeries: ScatterSeries[] = result.scatterSeries.map(series => ({
    label: series.label,
    points: series.points.map(point => {
      const context = (point as { context?: string }).context;
      const seriesPrefix = series.label && series.label !== y?.name ? `${series.label} · ` : '';
      const title = `${seriesPrefix}${x?.name ?? 'X'}: ${
        x ? x.formatValue(point.x) : point.x
      }, ${y?.name ?? 'Y'}: ${y ? y.formatValue(point.y) : point.y}${context ? ` · ${context}` : ''}`;
      return { x: point.x, y: point.y, n: 1, title };
    }),
  }));

  const boxes: BoxSeries[] = result.boxes.map(series => ({
    label: series.label,
    boxes: series.boxes.map(box =>
      box
        ? {
            min: box.min,
            q1: box.q1,
            median: box.median,
            q3: box.q3,
            max: box.max,
            n: box.n,
          }
        : undefined,
    ),
  }));

  const heatmap = result.heatmap
    ? {
        xCategories: result.heatmap.xCategories,
        yCategories: result.heatmap.yCategories,
        cells: result.heatmap.cells.map(cell => {
          const yCategory = result.heatmap!.yCategories[cell.y] ?? '';
          const xCategory = result.heatmap!.xCategories[cell.x] ?? '';
          return {
            x: cell.x,
            y: cell.y,
            value: cell.value,
            title: `${yCategory} · ${xCategory}: ${cell.value} ${
              cell.value === 1 ? unit.singular : unit.plural
            }`,
          };
        }),
      }
    : null;

  return {
    chartType: result.chartType,
    ...(result.message ? { message: result.message } : {}),
    ariaLabel,
    xLabel,
    yLabel,
    formatValue,
    formatAxisValue,
    ...(formatXAxis ? { formatXAxis } : {}),
    ...(formatYAxis ? { formatYAxis } : {}),
    ...(domain ? { domain } : {}),
    ...(domainX ? { domainX } : {}),
    ...(domainY ? { domainY } : {}),
    categories: result.categories,
    groupedSeries,
    lines,
    scatterSeries,
    boxes,
    heatmap,
    summary: summaryLine(result),
    notes: result.notes,
  };
}
