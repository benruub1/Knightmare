import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  renderBarChart,
  renderLineChart,
  renderOpeningResultsChart,
} from '../src/analysis/svgCharts';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
if (!('document' in globalThis)) {
  (globalThis as Record<string, unknown>).document = dom.window.document;
}
const doc = dom.window.document;

const container = (): HTMLElement => {
  const el = doc.createElement('div');
  doc.body.append(el);
  return el;
};

test('line chart connects across missing points without a dot for the gap', () => {
  const el = container();
  renderLineChart(el, [
    {
      label: 'Accuracy',
      points: [
        { label: '2024-01', value: 80, n: 3 },
        { label: '2024-02', value: 90, n: 2 },
        { label: '2024-03', value: undefined, n: 0 },
        { label: '2024-04', value: 70, n: 4 },
      ],
    },
  ]);
  const polyline = el.querySelector('polyline');
  assert.ok(polyline, 'one line connects every defined point across the gap');
  assert.equal(polyline!.getAttribute('points')?.trim().split(/\s+/).length, 3);
  const circles = [...el.querySelectorAll('circle')];
  assert.equal(circles.length, 3, 'only defined timestamps get dots');
  assert.equal(circles.some(c => c.getAttribute('fill') === 'none'), false);
  const titles = [...el.querySelectorAll('title')].map(t => t.textContent ?? '');
  assert.ok(titles.some(t => t.includes('2024-01') && t.includes('3 games')));
  assert.equal(titles.some(t => t.includes('2024-03')), false);
  el.remove();
});

test('line chart renders a legend for multiple series', () => {
  const el = container();
  renderLineChart(el, [
    { label: 'Conversion', points: [{ label: '2024-01', value: 50, n: 2 }] },
    { label: 'Comeback', points: [{ label: '2024-01', value: 25, n: 4 }] },
  ]);
  assert.match(el.textContent ?? '', /Conversion/);
  assert.match(el.textContent ?? '', /Comeback/);
  el.remove();
});

test('line chart with no defined values shows the empty note', () => {
  const el = container();
  renderLineChart(el, [
    { label: 'X', points: [{ label: '2024-01', value: undefined, n: 0 }] },
  ]);
  assert.match(el.textContent ?? '', /No qualifying measurements/);
  assert.equal(el.querySelectorAll('circle').length, 0);
  el.remove();
});

test('bar chart draws labelled bars and reports clicks by index', () => {
  const el = container();
  const clicked: number[] = [];
  renderBarChart(
    el,
    [
      { label: 'Wins', value: 30, n: 30 },
      { label: 'Draws', value: 10, n: 10 },
      { label: 'Losses', value: 20, n: 20 },
    ],
    { onBarClick: index => clicked.push(index) },
  );
  const rects = [...el.querySelectorAll('rect')];
  assert.equal(rects.length, 3);
  const heights = rects.map(r => Number(r.getAttribute('height')));
  assert.ok(heights[0]! > heights[1]!, 'taller bar for the larger value');
  rects[2]!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(clicked, [2]);
  el.remove();
});

test('horizontal bar chart renders one row per datum', () => {
  const el = container();
  renderBarChart(
    el,
    [
      { label: 'Sicilian Defense', value: 42, n: 42 },
      { label: 'English Opening', value: 7, n: 7 },
    ],
    { horizontal: true },
  );
  assert.equal(el.querySelectorAll('rect').length, 2);
  assert.match(el.textContent ?? '', /Sicilian Defense/);
  el.remove();
});

test('bar chart with only undefined values shows the empty note', () => {
  const el = container();
  renderBarChart(el, [{ label: 'Wins', value: undefined, n: 0 }]);
  assert.match(el.textContent ?? '', /No qualifying measurements/);
  el.remove();
});

test('opening results chart stacks percentages and scales counts on the right axis', () => {
  const el = container();
  const clicked: number[] = [];
  renderOpeningResultsChart(
    el,
    [
      { label: 'Sicilian Defense', games: 20, wins: 10, draws: 5, losses: 5 },
      { label: 'English Opening', games: 10, wins: 0, draws: 10, losses: 0 },
    ],
    { onSelect: index => clicked.push(index) },
  );
  const titles = [...el.querySelectorAll('title')].map(t => t.textContent ?? '');
  assert.ok(titles.some(t => t.startsWith('Sicilian Defense: 10 wins (50.0%')));
  assert.ok(titles.some(t => t.startsWith('Sicilian Defense: 20 games')));
  // Left axis percentages and right axis counts are both rendered.
  assert.match(el.textContent ?? '', /100%/);
  assert.match(el.textContent ?? '', /20/);
  // Win segment (50% of known) is half the plot height: rect height 73 of 146.
  const winRect = [...el.querySelectorAll('rect')].find(r =>
    (r.querySelector('title')?.textContent ?? '').startsWith('Sicilian Defense: 10 wins'),
  );
  assert.ok(winRect);
  assert.equal(winRect!.getAttribute('height'), '73');
  // English stack is a single draw segment; clicking selects its index.
  const englishRect = [...el.querySelectorAll('rect')].find(r =>
    (r.querySelector('title')?.textContent ?? '').startsWith('English Opening: 10 draws'),
  );
  englishRect!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(clicked, [1]);
  el.remove();
});

test('opening results chart labels all three axes, shows right-axis 60 and puts legend below', async () => {
  const { renderOpeningResultsChart, OCCURRENCES_COLOR } = await import('../src/analysis/svgCharts');
  const el = container();
  renderOpeningResultsChart(el, [
    { label: 'Sicilian Defense', games: 60, wins: 20, draws: 20, losses: 20 },
    { label: 'English Opening', games: 30, wins: 10, draws: 10, losses: 10 },
  ]);
  const texts = [...el.querySelectorAll('text')];
  const textsContent = texts.map(text => text.textContent ?? '');
  assert.ok(textsContent.includes('Game-result'), 'left axis title');
  assert.ok(textsContent.includes('Number of games'), 'right axis title');
  assert.ok(textsContent.includes('Opening-family'), 'x axis title');
  assert.ok(textsContent.includes('60'), 'right-axis maximum count is not clipped to 6');
  const right60 = texts.find(text => text.textContent === '60')!;
  const x = Number(right60.getAttribute('x'));
  const svg = el.querySelector('svg')!;
  const viewBoxWidth = Number((svg.getAttribute('viewBox') ?? '').split(/\s+/)[2]);
  assert.ok(x < viewBoxWidth, `right-axis label x=${x} fits inside viewBox ${viewBoxWidth}`);
  const legend = texts.find(text => text.textContent === 'Games')!;
  const legendY = Number(legend.getAttribute('y'));
  const barMaxY = Math.max(
    ...[...el.querySelectorAll('rect')]
      .filter(rect => Number(rect.getAttribute('height')) !== 11)
      .map(rect => Number(rect.getAttribute('y'))),
  );
  assert.ok(legendY > 200 && legendY > barMaxY + 100, 'legend sits below the plot area');
  // Occurrence (games) bars are grey, no longer blue.
  const gamesBar = [...el.querySelectorAll('rect')].find(rect =>
    (rect.querySelector('title')?.textContent ?? '').startsWith('Sicilian Defense: 60 games'),
  )!;
  assert.equal(gamesBar.getAttribute('fill'), OCCURRENCES_COLOR);
  assert.equal(OCCURRENCES_COLOR, '#8c867c');
  // White percentage labels carry a subtle black outline/glow.
  const percentLabel = [...el.querySelectorAll('text')].find(
    text => text.getAttribute('fill') === '#fff' && /%$/.test(text.textContent ?? ''),
  )!;
  assert.equal(percentLabel.getAttribute('stroke'), '#000');
  assert.equal(percentLabel.getAttribute('paint-order'), 'stroke');
  assert.ok(Number(percentLabel.getAttribute('stroke-width')) > 0);
  assert.ok(Number(percentLabel.getAttribute('stroke-opacity')) < 1);
  el.remove();
});

test('line chart puts axis titles and the series legend below the plot', async () => {
  const { renderLineChart } = await import('../src/analysis/svgCharts');
  const el = container();
  renderLineChart(
    el,
    [
      {
        label: 'White',
        points: [
          { label: '2023', value: 70, n: 2 },
          { label: '2024', value: 80, n: 2 },
        ],
      },
      {
        label: 'Black',
        points: [
          { label: '2023', value: 60, n: 3 },
          { label: '2024', value: 70, n: 3 },
        ],
      },
    ],
    {
      xLabel: 'Date (year)',
      yLabel: 'Average Accuracy (%)',
      domain: [0, 100],
      formatValue: value => `${value.toFixed(1)}%`,
    },
  );
  const texts = [...el.querySelectorAll('text')];
  const content = texts.map(text => text.textContent ?? '');
  assert.ok(content.includes('Date (year)'));
  assert.ok(content.includes('Average Accuracy (%)'));
  const legend = texts.find(text => text.textContent?.includes('White'))!;
  assert.ok(Number(legend.getAttribute('y')) > 170, 'legend below plot bottom');
  const polyline = el.querySelector('polyline')!;
  assert.equal(polyline.getAttribute('stroke'), '#5b9bd5', 'first neutral series is blue');
  el.remove();
});

test('scatter, heatmap, grouped bar and box plot primitives render accessible tooltips and empty states', async () => {
  const {
    renderScatterChart,
    renderGroupedBarChart,
    renderHeatmapChart,
    renderBoxPlotChart,
  } = await import('../src/analysis/svgCharts');

  const scatter = container();
  renderScatterChart(scatter, [
    { label: 'Games', points: [{ x: 80, y: 0.05, n: 1, title: 'Accuracy: 80.0%, Volatility: 5.0%' }] },
  ], { xLabel: 'Accuracy (%)', yLabel: 'Volatility (%)' });
  assert.equal(scatter.querySelectorAll('circle').length, 1);
  assert.equal(scatter.querySelectorAll('polyline').length, 0, 'scatter never connects points');
  assert.match(scatter.textContent ?? '', /Accuracy \(%\)/);
  scatter.remove();

  const grouped = container();
  renderGroupedBarChart(
    grouped,
    ['Opening', 'Middlegame'],
    [
      { label: 'White', values: [70, 90], ns: [2, 1] },
      { label: 'Black', values: [60, 60], ns: [2, 2] },
    ],
    'stacked100',
    { xLabel: 'Game phase', yLabel: 'Share of moves (%)', formatAxisValue: value => `${value}%` },
  );
  assert.equal(grouped.querySelectorAll('rect').length >= 4, true);
  assert.match(grouped.textContent ?? '', /Share of moves \(%\)/);
  assert.match(grouped.textContent ?? '', /100%/);
  const groupedTexts = [...grouped.querySelectorAll('text')];
  const whiteLegend = groupedTexts.find(text => text.textContent?.includes('White'))!;
  assert.ok(Number(whiteLegend.getAttribute('y')) > 170, 'grouped legend below bars');
  grouped.remove();

  const heat = container();
  renderHeatmapChart(
    heat,
    ['White', 'Black'],
    ['Win', 'Loss'],
    [{ x: 0, y: 0, value: 3, title: 'Win · White: 3 games' }],
    { xLabel: 'Colour', yLabel: 'Game result', formatValue: value => `${value} games` },
  );
  assert.ok([...heat.querySelectorAll('title')].some(title => title.textContent?.includes('3 games')));
  assert.match(heat.textContent ?? '', /Low → High/);
  heat.remove();

  const box = container();
  renderBoxPlotChart(
    box,
    ['Pawn'],
    [{ label: 'White', boxes: [{ min: 60, q1: 65, median: 70, q3: 80, max: 90, n: 4 }] }],
    { xLabel: 'Piece moved', yLabel: 'Accuracy (%)', formatValue: value => `${value.toFixed(1)}%` },
  );
  assert.ok([...box.querySelectorAll('title')].some(title => /median 70\.0%/.test(title.textContent ?? '')));
  assert.ok([...box.querySelectorAll('title')].some(title => /n=4/.test(title.textContent ?? '')));
  box.remove();

  const emptyScatter = container();
  renderScatterChart(emptyScatter, [], { emptyText: 'No pairs to plot.' });
  assert.match(emptyScatter.textContent ?? '', /No pairs to plot/);
  emptyScatter.remove();

  const emptyGrouped = container();
  renderGroupedBarChart(emptyGrouped, [], [], 'stacked', { emptyText: 'No moves to chart.' });
  assert.match(emptyGrouped.textContent ?? '', /No moves to chart/);
  emptyGrouped.remove();
});
