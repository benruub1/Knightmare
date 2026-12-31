// Shared hand-built SVG chart primitives for player analytics, following
// the gameAnalysisView graph approach (no charting dependency). Both charts
// treat `undefined` values as gaps — never as zero — and carry sample sizes
// in point/bar tooltips.

const SVG_NS = 'http://www.w3.org/2000/svg';
const WIDTH = 640;
const PAD_LEFT = 44;
const PAD_RIGHT = 12;
const PAD_TOP = 14;
const PAD_BOTTOM = 26;

/** Semantic chart palette shared with the statistics view/CSS. */
export const WIN_COLOR = '#5CAA49';
export const DRAW_COLOR = '#4B7BA3';
export const LOSS_COLOR = '#AA1F1D';
export const OCCURRENCES_COLOR = '#8c867c';
/** Neutral blue used for non-semantic lines/values and threshold-neutral points. */
export const NEUTRAL_COLOR = '#5b9bd5';
/** Series palette for multi-category charts (blue first, then semantic colours). */
export const SERIES_PALETTE = [
  '#5b9bd5',
  '#5CAA49',
  '#d6a84b',
  '#9b7ed6',
  '#4B7BA3',
  '#AA1F1D',
  '#c47f4a',
  '#7a9e7e',
] as const;
export const POSITIVE_COLOR = WIN_COLOR;
export const NEGATIVE_COLOR = LOSS_COLOR;

function svgEl<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string> = {},
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  return element;
}

function emptyNote(container: HTMLElement, text: string): void {
  container.innerHTML = '';
  const note = document.createElement('p');
  note.className = 'players__analytics-chart-empty';
  note.textContent = text;
  container.append(note);
}

function withTitle(element: SVGElement, title: string): void {
  const node = svgEl('title');
  node.textContent = title;
  element.append(node);
}

// --------------------------------------------------------------------- lines

export interface LinePoint {
  label: string;
  value?: number;
  /** Contributing games behind the value (for tooltips). */
  n: number;
  title?: string;
}

export interface LineSeries {
  label: string;
  points: LinePoint[];
  /** Optional explicit stroke; otherwise the built-in palette is used. */
  color?: string;
}

export interface ThresholdColors {
  /** Threshold value separating the two color regions (e.g. 0 or 100). */
  value: number;
  /** Stroke/fill above the threshold. */
  above: string;
  /** Stroke/fill below the threshold. */
  below: string;
  /** Color exactly on the threshold (defaults to NEUTRAL_COLOR). */
  at?: string;
}

export interface LineChartOptions {
  domain?: readonly [number, number];
  /** Optional horizontal reference line (e.g. 100% for relative accuracy). */
  referenceValue?: number;
  /** Color the line (and dots) green above / red below this threshold,
   *  splitting segments exactly where they cross it. */
  thresholdColors?: ThresholdColors;
  formatValue?: (value: number) => string;
  /** Optional dedicated formatter for y-axis ticks. Ticks are always
   *  generated on rounded values; this only controls their wording. */
  formatAxisValue?: (value: number) => string;
  /** Axis titles. */
  xLabel?: string;
  yLabel?: string;
  emptyText?: string;
  ariaLabel?: string;
}

/** Round a number to a clean string without floating-point noise. */
function cleanNumber(value: number, decimals = 6): string {
  const rounded = Number(value.toFixed(decimals));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/** Pick a "nice" axis step (1, 2 or 5 times a power of ten). */
function niceStep(range: number, targetTicks = 4): number {
  if (!Number.isFinite(range) || range <= 0) return 1;
  const raw = range / Math.max(1, targetTicks);
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const normalized = raw / magnitude;
  const factor =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return factor * magnitude;
}

/** Rounded tick values covering [min, max]. */
function niceTicks(min: number, max: number, targetTicks = 4): number[] {
  if (!(max > min)) return [min];
  const step = niceStep(max - min, targetTicks);
  const start = Math.ceil(min / step - 1e-9) * step;
  const ticks: number[] = [];
  const limit = Math.floor(max / step + 1e-9);
  for (let index = Math.ceil(start / step - 1e-9); index <= limit; index += 1) {
    const value = index * step;
    if (value >= min - step * 1e-9 && value <= max + step * 1e-9) {
      ticks.push(Number(value.toPrecision(12)));
    }
  }
  if (ticks.length === 0) return [min, max];
  return ticks;
}

function defaultAxisFormatter(
  value: number,
  step: number,
  formatValue?: (value: number) => string,
): string {
  const stepDecimals = (cleanNumber(step, 8).split('.')[1] ?? '').length;
  const decimals = Math.max(0, Math.min(8, stepDecimals));
  const rounded = Number(value.toFixed(decimals));
  if (formatValue) {
    return formatValue(rounded).replace(/\.0+(?=[^\d]|$)/g, '');
  }
  return cleanNumber(rounded, decimals);
}

/**
 * Multi-series line chart. Series are aligned by point index (the caller
 * builds them over one shared label axis). Missing points have no marker and
 * are skipped by the line, which connects the previous and next defined
 * points straight across the gap — starting at the first defined point and
 * ending at the last.
 */
export function renderLineChart(
  container: HTMLElement,
  series: readonly LineSeries[],
  options: LineChartOptions = {},
): void {
  const format = options.formatValue ?? ((value: number) => `${value.toFixed(1)}`);
  const defined = series.flatMap(s => s.points.flatMap(p => (p.value === undefined ? [] : [p.value])));
  if (defined.length === 0) {
    emptyNote(container, options.emptyText ?? 'No qualifying measurements in this period.');
    return;
  }
  const labels = series[0]?.points.map(p => p.label) ?? [];
  const plotLeft = PAD_LEFT + (options.yLabel ? 14 : 0);
  const plotTop = PAD_TOP + 4;
  const plotH = 132;
  const plotBottom = plotTop + plotH;
  const xTickY = plotBottom + 14;
  const xLabelY = plotBottom + (options.xLabel ? 30 : 18);
  const legendRows = series.length > 1 ? Math.ceil(series.length / 3) : 0;
  const legendHeight = legendRows * 14;
  const legendTop = plotBottom + (options.xLabel ? 38 : 26);
  const HEIGHT = legendTop + legendHeight + (legendRows ? 6 : 4);
  const plotW = WIDTH - plotLeft - PAD_RIGHT;

  let [domainMin, domainMax] = options.domain ?? [Math.min(...defined), Math.max(...defined)];
  if (!options.domain) {
    if (options.referenceValue !== undefined) {
      domainMin = Math.min(domainMin, options.referenceValue);
      domainMax = Math.max(domainMax, options.referenceValue);
    }
    if (options.thresholdColors) {
      domainMin = Math.min(domainMin, options.thresholdColors.value);
      domainMax = Math.max(domainMax, options.thresholdColors.value);
    }
    if (domainMin === domainMax) {
      const pad = Math.abs(domainMin) * 0.1 || 1;
      domainMin -= pad;
      domainMax += pad;
    } else {
      const pad = (domainMax - domainMin) * 0.1;
      domainMin -= pad;
      domainMax += pad;
    }
    // Snap auto domains to rounded tick boundaries.
    const step = niceStep(domainMax - domainMin, 4);
    domainMin = Math.floor(domainMin / step) * step;
    domainMax = Math.ceil(domainMax / step) * step;
  }
  if (domainMax <= domainMin) domainMax = domainMin + 1;

  const xAt = (index: number): number =>
    labels.length <= 1 ? plotLeft + plotW / 2 : plotLeft + (index * plotW) / (labels.length - 1);
  const yAt = (value: number): number =>
    plotTop + ((domainMax - value) / (domainMax - domainMin)) * plotH;

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Line chart',
  });

  const ticks = niceTicks(domainMin, domainMax, 4);
  const step = ticks.length > 1 ? Math.abs(ticks[1]! - ticks[0]!) : niceStep(domainMax - domainMin, 4);
  if (options.referenceValue !== undefined || options.thresholdColors) {
    const reference = options.referenceValue ?? options.thresholdColors!.value;
    if (
      reference >= domainMin - 1e-9 &&
      reference <= domainMax + 1e-9 &&
      !ticks.some(tick => Math.abs(tick - reference) < 1e-9)
    ) {
      ticks.push(reference);
      ticks.sort((a, b) => a - b);
    }
  }

  for (const gridValue of ticks) {
    const y = yAt(gridValue);
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(WIDTH - PAD_RIGHT),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.25',
      }),
    );
    const label = svgEl('text', {
      x: String(plotLeft - 6),
      y: String(y + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = options.formatAxisValue
      ? options.formatAxisValue(gridValue)
      : defaultAxisFormatter(gridValue, step, options.formatValue);
    svg.append(label);
  }

  const referenceLine = options.referenceValue ?? options.thresholdColors?.value;
  if (referenceLine !== undefined) {
    const y = yAt(referenceLine);
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(WIDTH - PAD_RIGHT),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.4',
        'stroke-dasharray': '4 3',
      }),
    );
  }

  const strokes = SERIES_PALETTE;
  const thresholdColors = options.thresholdColors;
  const colorForValue = (value: number): string => {
    if (!thresholdColors) return '';
    if (Math.abs(value - thresholdColors.value) < 1e-12) {
      return thresholdColors.at ?? NEUTRAL_COLOR;
    }
    return value > thresholdColors.value ? thresholdColors.above : thresholdColors.below;
  };

  const drawSegment = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    stroke: string,
  ): void => {
    svg.append(
      svgEl('line', {
        x1: String(x1),
        y1: String(y1),
        x2: String(x2),
        y2: String(y2),
        stroke,
        'stroke-width': '2',
        class: 'players__analytics-line',
      }),
    );
  };

  series.forEach((oneSeries, seriesIndex) => {
    const baseStroke =
      oneSeries.color ?? strokes[seriesIndex % strokes.length]!;
    const pointColor = (value: number): string =>
      thresholdColors ? colorForValue(value) : baseStroke;
    const definedPoints = oneSeries.points
      .map((point, index) => ({ point, index }))
      .filter((entry): entry is { point: LinePoint & { value: number }; index: number } =>
        entry.point.value !== undefined,
      );

    if (thresholdColors && !oneSeries.color) {
      for (let i = 1; i < definedPoints.length; i += 1) {
        const a = definedPoints[i - 1]!;
        const b = definedPoints[i]!;
        const x1 = xAt(a.index);
        const y1 = yAt(a.point.value);
        const x2 = xAt(b.index);
        const y2 = yAt(b.point.value);
        const thresholdValue = thresholdColors.value;
        const aSide = a.point.value > thresholdValue ? 1 : a.point.value < thresholdValue ? -1 : 0;
        const bSide = b.point.value > thresholdValue ? 1 : b.point.value < thresholdValue ? -1 : 0;
        if (aSide === bSide) {
          drawSegment(x1, y1, x2, y2, colorForValue(a.point.value));
          continue;
        }
        if (aSide === 0) {
          drawSegment(x1, y1, x2, y2, colorForValue(b.point.value));
          continue;
        }
        if (bSide === 0) {
          drawSegment(x1, y1, x2, y2, colorForValue(a.point.value));
          continue;
        }
        // Strictly opposite sides: split the segment at the threshold.
        const t = (thresholdValue - a.point.value) / (b.point.value - a.point.value);
        const crossX = x1 + (x2 - x1) * t;
        const crossY = yAt(thresholdValue);
        drawSegment(x1, y1, crossX, crossY, colorForValue(a.point.value));
        drawSegment(crossX, crossY, x2, y2, colorForValue(b.point.value));
      }
    } else {
      const run = definedPoints.map(entry => `${xAt(entry.index)},${yAt(entry.point.value)}`);
      if (run.length > 1) {
        svg.append(
          svgEl('polyline', {
            points: run.join(' '),
            fill: 'none',
            stroke: baseStroke,
            'stroke-width': '2',
          }),
        );
      }
    }

    for (const entry of definedPoints) {
      const value = entry.point.value;
      const dot = svgEl('circle', {
        cx: String(xAt(entry.index)),
        cy: String(yAt(value)),
        r: '3.5',
        fill: pointColor(value),
      });
      withTitle(
        dot,
        entry.point.title ??
          `${oneSeries.label} · ${entry.point.label}: ${format(value)} (${entry.point.n} games)`,
      );
      svg.append(dot);
    }
  });

  if (options.yLabel) {
    const text = svgEl('text', {
      x: '12',
      y: String(plotTop + plotH / 2),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
    });
    text.textContent = options.yLabel;
    svg.append(text);
  }

  if (series.length > 1) {
    const columnWidth = plotW / 3;
    series.forEach((oneSeries, index) => {
      const row = Math.floor(index / 3);
      const column = index % 3;
      const color = oneSeries.color ?? strokes[index % strokes.length]!;
      const x = plotLeft + column * columnWidth;
      const y = legendTop + row * 14 + 9;
      svg.append(svgEl('rect', { x: String(x), y: String(y - 5), width: '8', height: '8', fill: color }));
      const text = svgEl('text', {
        x: String(x + 11),
        y: String(y + 2),
        'font-size': '9',
        fill: 'currentColor',
      });
      withTitle(text, oneSeries.label);
      text.append(document.createTextNode(oneSeries.label));
      svg.append(text);
    });
  }

  const labelIndexes = new Set(
    labels.length <= 4
      ? labels.map((_, index) => index)
      : [0, Math.floor((labels.length - 1) / 2), labels.length - 1],
  );
  labels.forEach((label, index) => {
    if (!labelIndexes.has(index)) return;
    const text = svgEl('text', {
      x: String(xAt(index)),
      y: String(xTickY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = label;
    svg.append(text);
  });

  if (options.xLabel) {
    const text = svgEl('text', {
      x: String(plotLeft + plotW / 2),
      y: String(xLabelY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = options.xLabel;
    svg.append(text);
  }

  container.append(svg);
}

// ------------------------------------------------------- opening results

export interface OpeningResultEntry {
  label: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
}

/**
 * Stacked result bars per opening (left axis: win/draw/loss percentage of
 * games) with a grey occurrences bar beside each stack (right axis: game
 * counts). Semantic colours: green wins, blue draws, red losses. Clicking a
 * group fires `onSelect(index)`.
 */
export function renderOpeningResultsChart(
  container: HTMLElement,
  entries: readonly OpeningResultEntry[],
  options: { onSelect?: (index: number) => void; emptyText?: string } = {},
): void {
  if (entries.length === 0) {
    emptyNote(container, options.emptyText ?? 'No opening data in this period.');
    return;
  }
  const plotLeft = 48;
  const plotRight = WIDTH - 54;
  const plotTop = 16;
  const plotH = 146;
  const plotBottom = plotTop + plotH;
  const legendTop = plotBottom + 76;
  const HEIGHT = legendTop + 22;
  const plotW = plotRight - plotLeft;
  const maxGames = Math.max(...entries.map(entry => entry.games), 1);
  const rawCountStep = maxGames / 4;
  const countMagnitude = Math.pow(10, Math.floor(Math.log10(Math.max(rawCountStep, 1))));
  const countNormalized = rawCountStep / countMagnitude;
  const countFactor =
    countNormalized <= 1 ? 1 : countNormalized <= 2 ? 2 : countNormalized <= 2.5 ? 2.5 : countNormalized <= 5 ? 5 : 10;
  const countStep = Math.max(1, Math.round(countFactor * countMagnitude));
  const maxCount = Math.max(1, Math.ceil(maxGames / countStep) * countStep);
  const pct = (part: number, whole: number): number => (whole > 0 ? (part / whole) * 100 : 0);

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': 'Opening results',
  });

  // Axis titles: left game-result share, right game counts, bottom opening.
  const leftTitle = svgEl('text', {
    x: '12',
    y: String(plotTop + plotH / 2),
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'currentColor',
    transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
  });
  leftTitle.textContent = 'Game-result';
  svg.append(leftTitle);
  const rightTitle = svgEl('text', {
    x: String(WIDTH - 8),
    y: String(plotTop + plotH / 2),
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'currentColor',
    transform: `rotate(90 ${WIDTH - 8} ${plotTop + plotH / 2})`,
  });
  rightTitle.textContent = 'Number of games';
  svg.append(rightTitle);
  const xTitle = svgEl('text', {
    x: String(plotLeft + plotW / 2),
    y: String(plotBottom + 64),
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'currentColor',
  });
  xTitle.textContent = 'Opening-family';
  svg.append(xTitle);

  // Gridlines + dual axes (left: %, right: rounded counts).
  for (let count = 0; count <= maxCount + 1e-9; count += countStep) {
    const share = count / maxCount;
    const y = plotBottom - share * plotH;
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(plotRight),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.25',
      }),
    );
    const left = svgEl('text', {
      x: String(plotLeft - 6),
      y: String(y + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    left.textContent = `${Math.round(share * 100)}%`;
    svg.append(left);
    const right = svgEl('text', {
      x: String(plotRight + 6),
      y: String(y + 3),
      'font-size': '10',
      fill: 'currentColor',
    });
    right.textContent = `${Math.round(count)}`;
    svg.append(right);
  }

  const slot = plotW / entries.length;
  const stackW = Math.min(slot * 0.32, 34);
  const greyW = stackW;
  const segments: Array<[keyof OpeningResultEntry, string]> = [
    ['wins', WIN_COLOR],
    ['draws', DRAW_COLOR],
    ['losses', LOSS_COLOR],
  ];
  const segmentNames: Record<string, string> = {
    wins: 'wins',
    draws: 'draws',
    losses: 'losses',
  };

  entries.forEach((entry, index) => {
    const group = svgEl('g', options.onSelect ? { cursor: 'pointer' } : {});
    const slotX = plotLeft + index * slot;
    const stackX = slotX + slot / 2 - stackW - 2;
    const greyX = slotX + slot / 2 + 2;
    // Result shares use all games in the group, so the stack reaches 100%.
    const total = entry.games;

    // Grey occurrences bar (right axis scale).
    const greyH = (entry.games / maxCount) * plotH;
    const greyRect = svgEl('rect', {
      x: String(greyX),
      y: String(plotBottom - greyH),
      width: String(greyW),
      height: String(greyH),
      fill: OCCURRENCES_COLOR,
      opacity: '0.8',
    });
    withTitle(greyRect, `${entry.label}: ${entry.games} games`);
    group.append(greyRect);

    // Stacked result segments: win bottom, then draw, loss.
    let cumulative = 0;
    for (const [field, fill] of segments) {
      const value = (entry[field] as number | undefined) ?? 0;
      const segPct = pct(value, total);
      const segH = (segPct / 100) * plotH;
      if (segH > 0) {
        const y = plotBottom - ((cumulative + segPct) / 100) * plotH;
        const rect = svgEl('rect', {
          x: String(stackX),
          y: String(y),
          width: String(stackW),
          height: String(segH),
          fill,
        });
        withTitle(
          rect,
          `${entry.label}: ${value} ${segmentNames[field]} (${total > 0 ? segPct.toFixed(1) : '0.0'}% of games)`,
        );
        group.append(rect);
        if (segH >= 14 && segPct >= 6) {
          const label = svgEl('text', {
            x: String(stackX + stackW / 2),
            y: String(y + segH / 2 + 3),
            'text-anchor': 'middle',
            'font-size': '8',
            fill: '#fff',
            stroke: '#000',
            'stroke-width': '2',
            'stroke-opacity': '0.55',
            'stroke-linejoin': 'round',
            'paint-order': 'stroke',
            'pointer-events': 'none',
          });
          label.textContent = `${segPct.toFixed(1)}%`;
          group.append(label);
        }
      }
      cumulative += segPct;
    }

    const label = svgEl('text', {
      x: String(slotX + slot / 2),
      y: String(plotBottom + 12),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-30 ${slotX + slot / 2} ${plotBottom + 12})`,
    });
    label.textContent = entry.label;
    group.append(label);

    if (options.onSelect) {
      const handler = options.onSelect;
      group.addEventListener('click', () => handler(index));
    }
    svg.append(group);
  });

  // Legend below the chart.
  const legend: Array<[string, string]> = [
    ['Win', WIN_COLOR],
    ['Draw', DRAW_COLOR],
    ['Loss', LOSS_COLOR],
    ['Games', OCCURRENCES_COLOR],
  ];
  legend.forEach(([label, fill], index) => {
    const x = plotLeft + index * 86;
    svg.append(svgEl('rect', { x: String(x), y: String(legendTop), width: '11', height: '11', fill }));
    const text = svgEl('text', {
      x: String(x + 15),
      y: String(legendTop + 9),
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = label;
    svg.append(text);
  });

  container.append(svg);
}

// --------------------------------------------------------------------- bars

export interface BarDatum {
  label: string;
  value?: number;
  n: number;
  title?: string;
  color?: string;
}

export interface BarChartOptions {
  horizontal?: boolean;
  formatValue?: (value: number) => string;
  onBarClick?: (index: number) => void;
  emptyText?: string;
  ariaLabel?: string;
}

/** Categorical bar chart. Undefined values draw no bar (labelled by the
 *  caller's empty state through tooltips on present bars only). */
export function renderBarChart(
  container: HTMLElement,
  bars: readonly BarDatum[],
  options: BarChartOptions = {},
): void {
  const format = options.formatValue ?? ((value: number) => `${value.toFixed(0)}`);
  const defined = bars.flatMap(b => (b.value === undefined ? [] : [b.value]));
  if (bars.length === 0 || defined.length === 0) {
    emptyNote(container, options.emptyText ?? 'No qualifying measurements in this period.');
    return;
  }
  const maxValue = Math.max(...defined) || 1;
  container.innerHTML = '';

  if (options.horizontal) {
    const rowH = 26;
    const labelW = 170;
    const height = bars.length * rowH + 12;
    const plotW = WIDTH - labelW - PAD_RIGHT - 64;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${WIDTH} ${height}`,
      class: 'players__analytics-chart-svg',
      role: 'img',
      'aria-label': options.ariaLabel ?? 'Bar chart',
    });
    bars.forEach((bar, index) => {
      const y = 6 + index * rowH;
      const group = svgEl('g', options.onBarClick ? { cursor: 'pointer' } : {});
      const label = svgEl('text', {
        x: String(labelW - 8),
        y: String(y + 16),
        'text-anchor': 'end',
        'font-size': '11',
        fill: 'currentColor',
      });
      label.textContent = bar.label;
      group.append(label);
      const barW = bar.value === undefined ? 0 : (bar.value / maxValue) * plotW;
      const rect = svgEl('rect', {
        x: String(labelW),
        y: String(y + 3),
        width: String(Math.max(barW, bar.value === undefined ? 0 : 2)),
        height: '18',
        fill: bar.color ?? 'currentColor',
        opacity: bar.value === undefined ? '0' : '0.8',
      });
      withTitle(rect, bar.title ?? `${bar.label}: ${bar.value === undefined ? '—' : format(bar.value)} (${bar.n} games)`);
      group.append(rect);
      const valueText = svgEl('text', {
        x: String(labelW + barW + 6),
        y: String(y + 16),
        'font-size': '11',
        fill: 'currentColor',
      });
      valueText.textContent = bar.value === undefined ? '—' : format(bar.value);
      group.append(valueText);
      if (options.onBarClick) {
        const handler = options.onBarClick;
        group.addEventListener('click', () => handler(index));
      }
      svg.append(group);
    });
    container.append(svg);
    return;
  }

  const HEIGHT = 180;
  const plotW = WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotH = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const slot = plotW / bars.length;
  const barW = Math.min(slot * 0.6, 64);
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Bar chart',
  });
  bars.forEach((bar, index) => {
    const cx = PAD_LEFT + slot * index + slot / 2;
    const group = svgEl('g', options.onBarClick ? { cursor: 'pointer' } : {});
    if (bar.value !== undefined) {
      const h = (bar.value / maxValue) * plotH;
      const rect = svgEl('rect', {
        x: String(cx - barW / 2),
        y: String(PAD_TOP + plotH - h),
        width: String(barW),
        height: String(h),
        fill: bar.color ?? 'currentColor',
        opacity: '0.8',
      });
      withTitle(rect, bar.title ?? `${bar.label}: ${format(bar.value)} (${bar.n} games)`);
      group.append(rect);
      const valueText = svgEl('text', {
        x: String(cx),
        y: String(PAD_TOP + plotH - h - 4),
        'text-anchor': 'middle',
        'font-size': '10',
        fill: 'currentColor',
      });
      valueText.textContent = format(bar.value);
      group.append(valueText);
    }
    const label = svgEl('text', {
      x: String(cx),
      y: String(HEIGHT - 6),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = bar.label;
    group.append(label);
    if (options.onBarClick) {
      const handler = options.onBarClick;
      group.addEventListener('click', () => handler(index));
    }
    svg.append(group);
  });
  container.append(svg);
}

// ------------------------------------------------------- explorer charts

export interface ChartSeriesDatum {
  label: string;
  color?: string;
  values: (number | undefined)[];
  ns?: number[];
  titles?: string[];
}

export interface GroupedBarOptions {
  xLabel?: string;
  yLabel?: string;
  formatValue?: (value: number) => string;
  formatAxisValue?: (value: number) => string;
  emptyText?: string;
  ariaLabel?: string;
}

/** Bars grouped side by side or stacked (including 100% stacks). Legend sits
 *  below the plot, x categories keep the caller's order. */
export function renderGroupedBarChart(
  container: HTMLElement,
  categories: readonly string[],
  series: readonly ChartSeriesDatum[],
  mode: 'grouped' | 'stacked' | 'stacked100',
  options: GroupedBarOptions = {},
): void {
  const format = options.formatValue ?? ((value: number) => value.toFixed(1));
  const numbers = series.flatMap(one => one.values.flatMap(v => (v === undefined ? [] : [v])));
  if (categories.length === 0 || numbers.length === 0) {
    emptyNote(container, options.emptyText ?? 'No qualifying observations to chart.');
    return;
  }
  const totals = categories.map((_, index) =>
    series.reduce((sum, one) => sum + (one.values[index] ?? 0), 0),
  );
  const maxValue =
    mode === 'stacked100'
      ? 100
      : Math.max(
          ...(mode === 'grouped' ? numbers : totals),
          0.000001,
        );
  const plotLeft = 50 + (options.yLabel ? 14 : 0);
  const plotRight = WIDTH - 14;
  const plotTop = 18;
  const plotH = 150;
  const plotBottom = plotTop + plotH;
  const labelY = plotBottom + 14;
  const xLabelY = plotBottom + 44;
  const legendTop = plotBottom + 52;
  const legendRows = series.length > 1 ? Math.ceil(series.length / 3) : 0;
  const HEIGHT = legendTop + legendRows * 14 + (legendRows ? 10 : 18);
  const plotW = plotRight - plotLeft;
  const step = niceStep(maxValue, 4);
  const top = Math.max(step, Math.ceil(maxValue / step) * step);
  const yAt = (value: number): number => plotBottom - (value / top) * plotH;

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Bar chart',
  });

  for (let tick = 0; tick <= top + 1e-9; tick += step) {
    const y = yAt(tick);
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(plotRight),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.25',
      }),
    );
    const label = svgEl('text', {
      x: String(plotLeft - 6),
      y: String(y + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = options.formatAxisValue
      ? options.formatAxisValue(tick)
      : defaultAxisFormatter(tick, step, options.formatValue);
    svg.append(label);
  }

  if (options.yLabel) {
    const text = svgEl('text', {
      x: '12',
      y: String(plotTop + plotH / 2),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
    });
    text.textContent = options.yLabel;
    svg.append(text);
  }

  const slot = plotW / categories.length;
  const fitWidth = Math.max(8, slot - 6);
  const groupWidth = mode === 'grouped' ? fitWidth : Math.min(fitWidth, 42);
  categories.forEach((category, categoryIndex) => {
    const cx = plotLeft + slot * categoryIndex + slot / 2;
    if (mode === 'grouped') {
      const barWidth = Math.max(1, groupWidth / Math.max(1, series.length));
      let cumulative = 0;
      series.forEach((one, seriesIndex) => {
        const value = one.values[categoryIndex];
        if (value === undefined) return;
        const h = Math.max(0, (Math.max(0, value) / top) * plotH);
        const x = cx - groupWidth / 2 + seriesIndex * barWidth;
        const rect = svgEl('rect', {
          x: String(x),
          y: String(plotBottom - h),
          width: String(Math.max(1, barWidth - 1)),
          height: String(h),
          fill: one.color ?? SERIES_PALETTE[seriesIndex % SERIES_PALETTE.length]!,
          opacity: '0.85',
        });
        const n = one.ns?.[categoryIndex];
        withTitle(
          rect,
          one.titles?.[categoryIndex] ??
            `${category} · ${one.label}: ${format(value)}${n === undefined ? '' : ` (n=${n})`}`,
        );
        svg.append(rect);
        cumulative += value;
      });
      void cumulative;
    } else {
      let cumulative = 0;
      const total = totals[categoryIndex] ?? 0;
      series.forEach((one, seriesIndex) => {
        const raw = one.values[categoryIndex];
        if (raw === undefined || raw <= 0) return;
        const value = mode === 'stacked100' && total > 0 ? (raw / total) * 100 : raw;
        const scaleMax = mode === 'stacked100' ? 100 : top;
        const h = (value / scaleMax) * plotH;
        const y = plotBottom - ((cumulative / scaleMax) * plotH) - h;
        const rect = svgEl('rect', {
          x: String(cx - groupWidth / 2),
          y: String(y),
          width: String(groupWidth),
          height: String(h),
          fill: one.color ?? SERIES_PALETTE[seriesIndex % SERIES_PALETTE.length]!,
          opacity: '0.88',
        });
        const n = one.ns?.[categoryIndex];
        withTitle(
          rect,
          one.titles?.[categoryIndex] ??
            `${category} · ${one.label}: ${format(raw)}${
              mode === 'stacked100' && total > 0 ? ` (${((raw / total) * 100).toFixed(1)}% of ${format(total)})` : ''
            }${n === undefined ? '' : ` (n=${n})`}`,
        );
        svg.append(rect);
        cumulative += value;
      });
    }

    const label = svgEl('text', {
      x: String(cx),
      y: String(labelY),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-25 ${cx} ${labelY})`,
    });
    label.textContent = category;
    withTitle(label, category);
    svg.append(label);
  });

  if (options.xLabel) {
    const text = svgEl('text', {
      x: String(plotLeft + plotW / 2),
      y: String(xLabelY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = options.xLabel;
    svg.append(text);
  }

  if (series.length > 1) {
    const columnWidth = plotW / 3;
    series.forEach((one, index) => {
      const row = Math.floor(index / 3);
      const column = index % 3;
      const x = plotLeft + column * columnWidth;
      const y = legendTop + row * 14 + 9;
      svg.append(
        svgEl('rect', {
          x: String(x),
          y: String(y - 5),
          width: '8',
          height: '8',
          fill: one.color ?? SERIES_PALETTE[index % SERIES_PALETTE.length]!,
        }),
      );
      const text = svgEl('text', {
        x: String(x + 11),
        y: String(y + 2),
        'font-size': '9',
        fill: 'currentColor',
      });
      text.textContent = one.label;
      withTitle(text, one.label);
      svg.append(text);
    });
  }

  container.append(svg);
}

export interface ScatterPoint {
  x: number;
  y: number;
  n?: number;
  title?: string;
}

export interface ScatterSeries {
  label: string;
  color?: string;
  points: readonly ScatterPoint[];
}

export interface ScatterChartOptions {
  xLabel?: string;
  yLabel?: string;
  formatX?: (value: number) => string;
  formatY?: (value: number) => string;
  domainX?: readonly [number, number];
  domainY?: readonly [number, number];
  emptyText?: string;
  ariaLabel?: string;
}

/** Scatter plot: one marker per observation, never connected by lines. */
export function renderScatterChart(
  container: HTMLElement,
  series: readonly ScatterSeries[],
  options: ScatterChartOptions = {},
): void {
  const points = series.flatMap(s => s.points);
  if (points.length === 0) {
    emptyNote(container, options.emptyText ?? 'No qualifying pairs to plot.');
    return;
  }
  const padDomain = (
    values: number[],
    explicit?: readonly [number, number],
  ): [number, number] => {
    if (explicit) return [explicit[0], explicit[1] <= explicit[0] ? explicit[0] + 1 : explicit[1]];
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (min === max) {
      const pad = Math.abs(min) * 0.1 || 1;
      min -= pad;
      max += pad;
    } else {
      const pad = (max - min) * 0.08;
      min -= pad;
      max += pad;
    }
    const step = niceStep(max - min, 4);
    return [Math.floor(min / step) * step, Math.ceil(max / step) * step];
  };
  const [xMin, xMax] = padDomain(points.map(p => p.x), options.domainX);
  const [yMin, yMax] = padDomain(points.map(p => p.y), options.domainY);
  const formatX = options.formatX ?? ((value: number) => String(Number(value.toFixed(2))));
  const formatY = options.formatY ?? ((value: number) => String(Number(value.toFixed(2))));
  const plotLeft = 54 + (options.yLabel ? 14 : 0);
  const plotRight = WIDTH - 18;
  const plotTop = 18;
  const plotH = 190;
  const plotBottom = plotTop + plotH;
  const xLabelY = plotBottom + 42;
  const legendTop = plotBottom + 50;
  const legendRows = series.length > 1 ? Math.ceil(series.length / 3) : 0;
  const HEIGHT = legendTop + legendRows * 14 + (legendRows ? 10 : 18);
  const plotW = plotRight - plotLeft;
  const xAt = (value: number): number => plotLeft + ((value - xMin) / (xMax - xMin)) * plotW;
  const yAt = (value: number): number => plotBottom - ((value - yMin) / (yMax - yMin)) * plotH;

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Scatter plot',
  });
  const yTicks = niceTicks(yMin, yMax, 4);
  const yStep = yTicks.length > 1 ? Math.abs(yTicks[1]! - yTicks[0]!) : niceStep(yMax - yMin, 4);
  for (const tick of yTicks) {
    const y = yAt(tick);
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(plotRight),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.22',
      }),
    );
    const label = svgEl('text', {
      x: String(plotLeft - 6),
      y: String(y + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = defaultAxisFormatter(tick, yStep, options.formatY);
    svg.append(label);
  }
  const xTicks = niceTicks(xMin, xMax, 4);
  const xStep = xTicks.length > 1 ? Math.abs(xTicks[1]! - xTicks[0]!) : niceStep(xMax - xMin, 4);
  for (const tick of xTicks) {
    const x = xAt(tick);
    svg.append(
      svgEl('line', {
        x1: String(x),
        x2: String(x),
        y1: String(plotTop),
        y2: String(plotBottom),
        stroke: 'currentColor',
        opacity: '0.16',
      }),
    );
    const label = svgEl('text', {
      x: String(x),
      y: String(plotBottom + 14),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = defaultAxisFormatter(tick, xStep, options.formatX);
    svg.append(label);
  }
  if (options.yLabel) {
    const text = svgEl('text', {
      x: '12',
      y: String(plotTop + plotH / 2),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
    });
    text.textContent = options.yLabel;
    svg.append(text);
  }
  if (options.xLabel) {
    const text = svgEl('text', {
      x: String(plotLeft + plotW / 2),
      y: String(xLabelY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = options.xLabel;
    svg.append(text);
  }

  series.forEach((one, seriesIndex) => {
    const color = one.color ?? SERIES_PALETTE[seriesIndex % SERIES_PALETTE.length]!;
    one.points.forEach(point => {
      const circle = svgEl('circle', {
        cx: String(xAt(point.x)),
        cy: String(yAt(point.y)),
        r: '3.5',
        fill: color,
        opacity: '0.78',
      });
      withTitle(
        circle,
        point.title ??
          `${one.label}: ${formatX(point.x)}, ${formatY(point.y)}${
            point.n === undefined ? '' : ` (n=${point.n})`
          }`,
      );
      svg.append(circle);
    });
  });

  if (series.length > 1) {
    const columnWidth = plotW / 3;
    series.forEach((one, index) => {
      const row = Math.floor(index / 3);
      const column = index % 3;
      const x = plotLeft + column * columnWidth;
      const y = legendTop + row * 14 + 9;
      svg.append(
        svgEl('rect', {
          x: String(x),
          y: String(y - 5),
          width: '8',
          height: '8',
          fill: one.color ?? SERIES_PALETTE[index % SERIES_PALETTE.length]!,
        }),
      );
      const text = svgEl('text', {
        x: String(x + 11),
        y: String(y + 2),
        'font-size': '9',
        fill: 'currentColor',
      });
      text.textContent = one.label;
      svg.append(text);
    });
  }
  container.append(svg);
  void formatX;
  void formatY;
}

export interface HeatmapCell {
  x: number;
  y: number;
  value: number;
  title?: string;
}

export interface HeatmapOptions {
  xLabel?: string;
  yLabel?: string;
  formatValue?: (value: number) => string;
  emptyText?: string;
  ariaLabel?: string;
}

/** Contingency heatmap with blue intensity and the legend below the grid. */
export function renderHeatmapChart(
  container: HTMLElement,
  xCategories: readonly string[],
  yCategories: readonly string[],
  cells: readonly HeatmapCell[],
  options: HeatmapOptions = {},
): void {
  if (xCategories.length === 0 || yCategories.length === 0 || cells.length === 0) {
    emptyNote(container, options.emptyText ?? 'No qualifying observations to chart.');
    return;
  }
  const values = cells.map(cell => cell.value);
  const max = Math.max(...values, 1);
  const labelW = Math.min(140, Math.max(60, ...yCategories.map(label => label.length * 6.2)));
  const plotLeft = 14 + labelW;
  const plotRight = WIDTH - 14;
  const plotTop = 26;
  const rowH = 26;
  const plotH = yCategories.length * rowH;
  const plotBottom = plotTop + plotH;
  const xLabelY = plotBottom + 44;
  const legendTop = plotBottom + 54;
  const HEIGHT = legendTop + 22;
  const plotW = plotRight - plotLeft;
  const colW = plotW / xCategories.length;
  const format = options.formatValue ?? ((value: number) => String(value));

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Heatmap',
  });
  if (options.yLabel) {
    const text = svgEl('text', {
      x: '12',
      y: String(plotTop + plotH / 2),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
    });
    text.textContent = options.yLabel;
    svg.append(text);
  }
  if (options.xLabel) {
    const text = svgEl('text', {
      x: String(plotLeft + plotW / 2),
      y: String(xLabelY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = options.xLabel;
    svg.append(text);
  }
  yCategories.forEach((label, row) => {
    const text = svgEl('text', {
      x: String(plotLeft - 8),
      y: String(plotTop + row * rowH + rowH / 2 + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = label;
    withTitle(text, label);
    svg.append(text);
  });
  xCategories.forEach((label, col) => {
    const cx = plotLeft + col * colW + colW / 2;
    const text = svgEl('text', {
      x: String(cx),
      y: String(plotBottom + 14),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-25 ${cx} ${plotBottom + 14})`,
    });
    text.textContent = label;
    withTitle(text, label);
    svg.append(text);
  });
  for (const cell of cells) {
    const x = plotLeft + cell.x * colW;
    const y = plotTop + cell.y * rowH;
    const rect = svgEl('rect', {
      x: String(x + 1),
      y: String(y + 1),
      width: String(Math.max(1, colW - 2)),
      height: String(rowH - 2),
      fill: NEUTRAL_COLOR,
      opacity: String(0.16 + 0.74 * (cell.value / max)),
    });
    withTitle(
      rect,
      cell.title ??
        `${yCategories[cell.y]} · ${xCategories[cell.x]}: ${format(cell.value)}`,
    );
    svg.append(rect);
    if (colW >= 28) {
      const text = svgEl('text', {
        x: String(x + colW / 2),
        y: String(y + rowH / 2 + 3),
        'text-anchor': 'middle',
        'font-size': '9',
        fill: 'currentColor',
        'pointer-events': 'none',
      });
      text.textContent = format(cell.value);
      svg.append(text);
    }
  }
  // Legend below the chart: low-to-high intensity swatches.
  const legendLabel = svgEl('text', {
    x: String(plotLeft),
    y: String(legendTop + 9),
    'font-size': '9',
    fill: 'currentColor',
  });
  legendLabel.textContent = 'Count';
  svg.append(legendLabel);
  for (let index = 0; index < 5; index += 1) {
    svg.append(
      svgEl('rect', {
        x: String(plotLeft + 38 + index * 14),
        y: String(legendTop),
        width: '12',
        height: '10',
        fill: NEUTRAL_COLOR,
        opacity: String(0.16 + index * 0.18),
      }),
    );
  }
  const low = svgEl('text', {
    x: String(plotLeft + 114),
    y: String(legendTop + 9),
    'font-size': '9',
    fill: 'currentColor',
  });
  low.textContent = 'Low → High';
  svg.append(low);
  container.append(svg);
}

export interface BoxStats {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  n: number;
}

export interface BoxSeries {
  label: string;
  color?: string;
  boxes: (BoxStats | undefined)[];
}

export interface BoxPlotOptions {
  xLabel?: string;
  yLabel?: string;
  formatValue?: (value: number) => string;
  formatAxisValue?: (value: number) => string;
  domain?: readonly [number, number];
  emptyText?: string;
  ariaLabel?: string;
}

/** Box-and-whisker plot (one box per category/series combination) with
 *  five-number tooltips; no invented outliers beyond the observed min/max. */
export function renderBoxPlotChart(
  container: HTMLElement,
  categories: readonly string[],
  series: readonly BoxSeries[],
  options: BoxPlotOptions = {},
): void {
  const boxes = series.flatMap(one => one.boxes.filter((box): box is BoxStats => box !== undefined));
  if (categories.length === 0 || boxes.length === 0) {
    emptyNote(container, options.emptyText ?? 'Not enough observations for a box plot.');
    return;
  }
  const format = options.formatValue ?? ((value: number) => value.toFixed(1));
  const rawMin = options.domain?.[0] ?? Math.min(...boxes.map(box => box.min));
  const rawMax = options.domain?.[1] ?? Math.max(...boxes.map(box => box.max));
  let domainMin = rawMin;
  let domainMax = rawMax;
  if (!options.domain) {
    if (domainMin === domainMax) {
      const pad = Math.abs(domainMin) * 0.1 || 1;
      domainMin -= pad;
      domainMax += pad;
    } else {
      const pad = (domainMax - domainMin) * 0.08;
      domainMin -= pad;
      domainMax += pad;
    }
    const step = niceStep(domainMax - domainMin, 4);
    domainMin = Math.floor(domainMin / step) * step;
    domainMax = Math.ceil(domainMax / step) * step;
  }
  if (domainMax <= domainMin) domainMax = domainMin + 1;
  const plotLeft = 50 + (options.yLabel ? 14 : 0);
  const plotRight = WIDTH - 14;
  const plotTop = 18;
  const plotH = 170;
  const plotBottom = plotTop + plotH;
  const xLabelY = plotBottom + 44;
  const legendTop = plotBottom + 52;
  const legendRows = series.length > 1 ? Math.ceil(series.length / 3) : 0;
  const HEIGHT = legendTop + legendRows * 14 + (legendRows ? 10 : 18);
  const plotW = plotRight - plotLeft;
  const yAt = (value: number): number =>
    plotTop + ((domainMax - value) / (domainMax - domainMin)) * plotH;
  const step = niceStep(domainMax - domainMin, 4);

  container.innerHTML = '';
  const svg = svgEl('svg', {
    viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
    class: 'players__analytics-chart-svg',
    role: 'img',
    'aria-label': options.ariaLabel ?? 'Box plot',
  });
  for (const tick of niceTicks(domainMin, domainMax, 4)) {
    const y = yAt(tick);
    svg.append(
      svgEl('line', {
        x1: String(plotLeft),
        x2: String(plotRight),
        y1: String(y),
        y2: String(y),
        stroke: 'currentColor',
        opacity: '0.22',
      }),
    );
    const label = svgEl('text', {
      x: String(plotLeft - 6),
      y: String(y + 3),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
    });
    label.textContent = options.formatAxisValue
      ? options.formatAxisValue(tick)
      : defaultAxisFormatter(tick, step, options.formatValue);
    svg.append(label);
  }
  if (options.yLabel) {
    const text = svgEl('text', {
      x: '12',
      y: String(plotTop + plotH / 2),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-90 12 ${plotTop + plotH / 2})`,
    });
    text.textContent = options.yLabel;
    svg.append(text);
  }
  if (options.xLabel) {
    const text = svgEl('text', {
      x: String(plotLeft + plotW / 2),
      y: String(xLabelY),
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'currentColor',
    });
    text.textContent = options.xLabel;
    svg.append(text);
  }
  const slot = plotW / categories.length;
  const groupWidth = Math.min(slot * 0.7, 72);
  categories.forEach((category, categoryIndex) => {
    const cx = plotLeft + slot * categoryIndex + slot / 2;
    series.forEach((one, seriesIndex) => {
      const box = one.boxes[categoryIndex];
      if (!box) return;
      const boxW = Math.max(6, groupWidth / Math.max(1, series.length) - 4);
      const boxX =
        cx - groupWidth / 2 + seriesIndex * (groupWidth / Math.max(1, series.length)) +
        (groupWidth / Math.max(1, series.length) - boxW) / 2;
      const color = one.color ?? SERIES_PALETTE[seriesIndex % SERIES_PALETTE.length]!;
      const group = svgEl('g');
      const yMax = yAt(box.max);
      const yQ3 = yAt(box.q3);
      const yMed = yAt(box.median);
      const yQ1 = yAt(box.q1);
      const yMin = yAt(box.min);
      const title = `${category} · ${one.label}: median ${format(box.median)}, Q1 ${format(box.q1)}, Q3 ${format(box.q3)}, range ${format(box.min)}–${format(box.max)} (n=${box.n})`;
      withTitle(group, title);
      const whisker = svgEl('line', {
        x1: String(boxX + boxW / 2),
        x2: String(boxX + boxW / 2),
        y1: String(yMax),
        y2: String(yMin),
        stroke: color,
        'stroke-width': '1.5',
      });
      group.append(whisker);
      group.append(
        svgEl('line', {
          x1: String(boxX + boxW * 0.2),
          x2: String(boxX + boxW * 0.8),
          y1: String(yMax),
          y2: String(yMax),
          stroke: color,
          'stroke-width': '1.5',
        }),
      );
      group.append(
        svgEl('line', {
          x1: String(boxX + boxW * 0.2),
          x2: String(boxX + boxW * 0.8),
          y1: String(yMin),
          y2: String(yMin),
          stroke: color,
          'stroke-width': '1.5',
        }),
      );
      group.append(
        svgEl('rect', {
          x: String(boxX),
          y: String(Math.min(yQ1, yQ3)),
          width: String(boxW),
          height: String(Math.max(2, Math.abs(yQ1 - yQ3))),
          fill: color,
          opacity: '0.28',
          stroke: color,
          'stroke-width': '1.5',
        }),
      );
      group.append(
        svgEl('line', {
          x1: String(boxX),
          x2: String(boxX + boxW),
          y1: String(yMed),
          y2: String(yMed),
          stroke: color,
          'stroke-width': '2',
        }),
      );
      svg.append(group);
    });
    const label = svgEl('text', {
      x: String(cx),
      y: String(plotBottom + 14),
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'currentColor',
      transform: `rotate(-25 ${cx} ${plotBottom + 14})`,
    });
    label.textContent = category;
    withTitle(label, category);
    svg.append(label);
  });
  if (series.length > 1) {
    const columnWidth = plotW / 3;
    series.forEach((one, index) => {
      const row = Math.floor(index / 3);
      const column = index % 3;
      const x = plotLeft + column * columnWidth;
      const y = legendTop + row * 14 + 9;
      svg.append(
        svgEl('rect', {
          x: String(x),
          y: String(y - 5),
          width: '8',
          height: '8',
          fill: one.color ?? SERIES_PALETTE[index % SERIES_PALETTE.length]!,
        }),
      );
      const text = svgEl('text', {
        x: String(x + 11),
        y: String(y + 2),
        'font-size': '9',
        fill: 'currentColor',
      });
      text.textContent = one.label;
      svg.append(text);
    });
  }
  container.append(svg);
}
