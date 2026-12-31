// ChartRenderer: the only Explorer module that touches SVG primitives. It
// renders a ChartConfig built by ChartConfigBuilder through the existing
// dependency-free charts in svgCharts.ts.

import {
  renderBoxPlotChart,
  renderGroupedBarChart,
  renderHeatmapChart,
  renderLineChart,
  renderScatterChart,
} from '../svgCharts';
import type { ExplorerChartConfig } from './chartConfig';

export function renderExplorerChart(
  container: HTMLElement,
  config: ExplorerChartConfig,
): void {
  if (config.message) {
    container.innerHTML = '';
    const state = document.createElement('div');
    state.className = `statistics-explorer__state statistics-explorer__state--${config.message.code}`;
    state.setAttribute('role', config.message.code === 'empty' ? 'status' : 'note');
    const message = document.createElement('p');
    message.className = 'statistics-explorer__state-message';
    message.textContent = config.message.message;
    state.append(message);
    if (config.message.suggestions.length > 0) {
      const suggestions = document.createElement('ul');
      suggestions.className = 'statistics-explorer__state-suggestions';
      for (const suggestion of config.message.suggestions) {
        const item = document.createElement('li');
        item.textContent = suggestion;
        suggestions.append(item);
      }
      state.append(suggestions);
    }
    container.append(state);
    return;
  }

  const emptyText = 'No qualifying observations to chart.';
  switch (config.chartType) {
    case 'line':
    case 'proportionLine':
      renderLineChart(container, config.lines, {
        ...(config.domain ? { domain: config.domain } : {}),
        xLabel: config.xLabel,
        yLabel: config.yLabel,
        formatValue: config.formatValue,
        formatAxisValue: config.formatAxisValue,
        ariaLabel: config.ariaLabel,
        emptyText,
      });
      return;
    case 'bar':
    case 'histogram':
      renderGroupedBarChart(
        container,
        config.categories,
        config.groupedSeries,
        'grouped',
        {
          xLabel: config.xLabel,
          yLabel: config.yLabel,
          formatValue: config.formatValue,
          formatAxisValue: config.formatAxisValue,
          ariaLabel: config.ariaLabel,
          emptyText,
        },
      );
      return;
    case 'stackedBar':
    case 'stacked100':
      renderGroupedBarChart(
        container,
        config.categories,
        config.groupedSeries,
        config.chartType === 'stacked100' ? 'stacked100' : 'stacked',
        {
          xLabel: config.xLabel,
          yLabel: config.yLabel,
          formatValue: config.formatValue,
          formatAxisValue: config.formatAxisValue,
          ariaLabel: config.ariaLabel,
          emptyText,
        },
      );
      return;
    case 'scatter':
      renderScatterChart(container, config.scatterSeries, {
        xLabel: config.xLabel,
        yLabel: config.yLabel,
        ...(config.formatXAxis ? { formatX: config.formatXAxis } : {}),
        ...(config.formatYAxis ? { formatY: config.formatYAxis } : {}),
        ...(config.domainX ? { domainX: config.domainX } : {}),
        ...(config.domainY ? { domainY: config.domainY } : {}),
        ariaLabel: config.ariaLabel,
        emptyText,
      });
      return;
    case 'heatmap':
      if (!config.heatmap) {
        renderHeatmapChart(container, [], [], [], { emptyText, ariaLabel: config.ariaLabel });
        return;
      }
      renderHeatmapChart(
        container,
        config.heatmap.xCategories,
        config.heatmap.yCategories,
        config.heatmap.cells,
        {
          xLabel: config.xLabel,
          yLabel: config.yLabel,
          formatValue: config.formatValue,
          ariaLabel: config.ariaLabel,
          emptyText,
        },
      );
      return;
    case 'box':
      renderBoxPlotChart(container, config.categories, config.boxes, {
        xLabel: config.xLabel,
        yLabel: config.yLabel,
        formatValue: config.formatValue,
        formatAxisValue: config.formatAxisValue,
        ...(config.domain ? { domain: config.domain } : {}),
        ariaLabel: config.ariaLabel,
        emptyText: 'Not enough observations for a box plot.',
      });
      return;
  }
}
