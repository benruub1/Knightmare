// Accuracy-over-time chart: a thin wrapper over the shared SVG line chart,
// keeping the historical 0–100% domain and tooltip wording.

import { NEUTRAL_COLOR, renderLineChart } from './svgCharts';
import type { TimeSeriesResult } from './timeSeries';

export function renderAccuracyChart(container: HTMLElement, series: TimeSeriesResult): void {
  renderLineChart(
    container,
    [
      {
        label: 'Accuracy',
        color: NEUTRAL_COLOR,
        points: series.buckets.map(bucket => {
          const { accuracy } = bucket.aggregate;
          return {
            label: bucket.label,
            value: accuracy.value,
            n: accuracy.n,
            title:
              accuracy.value === undefined
                ? `${bucket.label}: no qualifying accuracy (${accuracy.n} games)`
                : `${bucket.label}: ${accuracy.value.toFixed(1)}% (${accuracy.n} games)`,
          };
        }),
      },
    ],
    {
      domain: [0, 100],
      formatValue: value => `${value.toFixed(0)}%`,
      emptyText: 'No qualifying accuracy measurements in this period.',
      ariaLabel: 'Accuracy over time',
    },
  );
}
