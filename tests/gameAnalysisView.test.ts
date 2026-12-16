import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { buildGameAnalysis, type EvalPoint } from '../src/gameAnalysis';
import { initGameAnalysisView } from '../src/gameAnalysisView';
import { ENGINE_REGISTRY, setConfiguredEngines } from '../src/settings';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
const doc = dom.window.document;
const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;
for (const key of ['document', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent'] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = win[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;

const host = (): HTMLElement => {
  const el = doc.createElement('details');
  el.className = 'game-analysis';
  el.innerHTML = `
    <summary class="game-analysis__head">
      <span class="game-analysis__title">Game Analysis</span>
      <span class="game-analysis__badge" data-source="none">No evals</span>
    </summary>
    <div class="game-analysis__body">
      <div class="game-analysis__controls">
        <button type="button" class="game-analysis__live" aria-pressed="false">
          <span class="game-analysis__live-indicator"></span>
          <span>Live</span>
        </button>
        <span class="game-analysis__engine"></span>
        <select class="game-analysis__analysis"></select>
        <button type="button" class="game-analysis__analyze">Analyze game</button>
        <details class="game-analysis__settings">
          <summary class="game-analysis__settings-toggle">
            <svg class="game-analysis__settings-icon" viewBox="0 0 16 16"><path d="M2.5 4h11" /><path d="M2.5 8h11" /><path d="M2.5 12h11" /></svg>
          </summary>
          <div class="game-analysis__settings-menu">
            <label class="game-analysis__settings-field">Engine
              <select class="game-analysis__profile">
                <option value="">None</option>
              </select>
            </label>
            <label class="game-analysis__settings-field">Time per move
              <select class="game-analysis__movetime"></select>
            </label>
          </div>
        </details>
        <button type="button" class="game-analysis__cancel" hidden>Cancel</button>
        <span class="game-analysis__progress"></span>
      </div>
      <div class="game-analysis__plot">
        <div class="game-analysis__graph"></div>
        <div class="game-analysis__tooltip" hidden></div>
      </div>
      <div class="game-analysis__empty"></div>
      <div class="game-analysis__summary"></div>
    </div>`;
  doc.body.append(el);
  return el;
};

const positions = (): EvalPoint[] => [
  { ply: 0, score: { cp: 15 }, source: 'pgn' },
  { ply: 1, score: { cp: 40 }, source: 'pgn' },
  { ply: 2, score: { cp: -100 }, source: 'pgn' },
  { ply: 3, score: { cp: 25 }, source: 'pgn' },
];

test('graph renders areas, hit targets, and source badge from the central result', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: positions(),
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
      { ply: 3, san: 'Nf3', color: 'white' },
    ],
  });
  view.render(result, 2);

  assert.equal(el.querySelector('.game-analysis__badge')?.textContent, 'PGN evals');
  assert.equal(el.querySelector('.game-analysis__empty')?.hasAttribute('hidden'), true);
  assert.equal(
    el.querySelectorAll('.game-analysis__point').length,
    0,
    'ordinary moves leave no dots',
  );
  assert.equal(
    el.querySelectorAll('.game-analysis__point-hit').length,
    3,
    'every evaluation still has a hover/click target',
  );
  assert.equal(el.querySelectorAll('.game-analysis__area').length, 2);
  assert.ok(el.querySelector('.game-analysis__current'));
  assert.match(el.querySelector<SVGPathElement>('.game-analysis__line')!.getAttribute('d')!, /^M/);
});

test('graph click jumps to the nearest mainline ply', () => {
  const el = host();
  const jumps: number[] = [];
  const view = initGameAnalysisView(el, { onJumpPly: ply => jumps.push(ply) });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: positions(),
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
        { ply: 3, san: 'Nf3', color: 'white' },
      ],
    }),
    0,
  );
  const svg = el.querySelector<SVGSVGElement>('.game-analysis__svg')!;
  svg.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 400, height: 150, right: 400, bottom: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  svg.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: 390 }));
  assert.deepEqual(jumps, [3]);
  svg.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: 8 }));
  assert.deepEqual(jumps, [3, 1]);
});

test('graph plots a first move even when the root eval is missing', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 1, score: { cp: 30 }, source: 'pgn' },
        { ply: 2, score: { cp: 10 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
      ],
    }),
    1,
  );
  assert.equal(el.querySelectorAll('.game-analysis__point').length, 0);
  assert.equal(el.querySelectorAll('.game-analysis__point-hit').length, 2);
  assert.equal(el.querySelector('.game-analysis__empty')?.hasAttribute('hidden'), true);
});


test('tooltip hidden attribute is not overridden by its display rule', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  assert.match(
    css,
    /\.game-analysis__tooltip\[hidden\]\s*\{[^}]*display:\s*none/,
  );
});

test('graph hover maps horizontally across the plot and clears outside it', () => {
  const el = host();
  const jumps: number[] = [];
  const view = initGameAnalysisView(el, { onJumpPly: ply => jumps.push(ply) });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: positions(),
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
        { ply: 3, san: 'Nf3', color: 'white' },
      ],
    }),
    0,
  );
  const svg = el.querySelector<SVGSVGElement>('.game-analysis__svg')!;
  svg.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 400, height: 150, right: 400, bottom: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const tooltip = el.querySelector<HTMLElement>('.game-analysis__tooltip')!;
  const point = el.querySelector<SVGCircleElement>('.game-analysis__point-hit[data-ply="2"]')!;
  const x = Number(point.getAttribute('cx'));

  svg.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 120 }));
  assert.equal(tooltip.hidden, false);
  assert.match(tooltip.textContent!, /e5/);
  assert.ok(point.classList.contains('game-analysis__node--hover'));

  svg.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: x, clientY: 120 }));
  assert.deepEqual(jumps, [2]);

  svg.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 2, clientY: 120 }));
  assert.equal(tooltip.hidden, true);
  assert.equal(point.classList.contains('game-analysis__node--hover'), false);
});

test('engine select uses the normal engine registry and reports changes', () => {
  setConfiguredEngines([
    { id: 'engine-1', label: 'TestFish 19', executablePath: '/opt/testfish' },
    { id: 'engine-2', label: 'OtherFish 3', executablePath: '/opt/otherfish' },
  ]);
  try {
    const el = host();
    const chosen: string[] = [];
    const view = initGameAnalysisView(el, {
      onJumpPly: () => {},
      onEngineChange: engineId => chosen.push(engineId),
    });
    const select = el.querySelector<HTMLSelectElement>('.game-analysis__profile')!;
    assert.deepEqual(
      [...select.options].map(option => option.value),
      ENGINE_REGISTRY.map(def => def.id),
    );
    assert.equal(select.value, ENGINE_REGISTRY[0]!.id);

    select.value = ENGINE_REGISTRY[ENGINE_REGISTRY.length - 1]!.id;
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
    assert.deepEqual(chosen, [ENGINE_REGISTRY[ENGINE_REGISTRY.length - 1]!.id]);

    view.setEngineId(ENGINE_REGISTRY[0]!.id);
    assert.equal(select.value, ENGINE_REGISTRY[0]!.id);
  } finally {
    setConfiguredEngines([]);
  }
});

test('graph shows an honest empty state without evaluations', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [],
      moves: [{ ply: 1, san: 'e4', color: 'white' }],
    }),
    0,
  );
  assert.equal(el.querySelectorAll('.game-analysis__point').length, 0);
  assert.equal(el.querySelector('.game-analysis__empty')?.hasAttribute('hidden'), false);
  assert.match(el.querySelector('.game-analysis__empty')!.textContent!, /No engine evaluations/);
});

test('graph marks classified moves', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 1, score: { cp: -250 }, source: 'pgn' },
        { ply: 2, score: { cp: -250 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
      ],
    }),
    0,
  );
  assert.ok(el.querySelector('.game-analysis__point--blunder'));
});

test('summary shows accuracy, ACPL, and classification counts from the same result', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 1, score: { cp: -250 }, source: 'pgn' },
        { ply: 2, score: { cp: -250 }, source: 'pgn' },
        { ply: 3, score: { cp: 20 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
        { ply: 3, san: 'Nf3', color: 'white' },
      ],
    }),
    0,
  );
  const rows = el.querySelectorAll('.game-analysis__player');
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.querySelector('.game-analysis__accuracy')!.textContent!, /^\d+\.\d$/);
  assert.match(rows[0]!.querySelector('.game-analysis__acpl')!.textContent!, /^ACPL \d+$/);
  const counts = rows[0]!.querySelectorAll<HTMLButtonElement>('.game-analysis__count');
  assert.deepEqual(
    [...counts].map(button => button.textContent),
    ['?! 0', '? 0', '?? 1'],
  );
  assert.equal(counts[0]!.disabled, true);
  assert.equal(counts[2]!.disabled, false);
  // The bottom status row is gone: the header badge carries the source.
  assert.equal(el.querySelector('.game-analysis__note'), null);
  assert.match(el.querySelector('.game-analysis__badge')!.textContent!, /PGN evals/);
});

test('summary prefers the game player names over White and Black', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      names: { white: 'Magnus Carlsen', black: 'Hikaru Nakamura' },
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 1, score: { cp: 20 }, source: 'pgn' },
        { ply: 2, score: { cp: -40 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
      ],
    }),
    0,
  );
  const rows = el.querySelectorAll('.game-analysis__player-name');
  assert.deepEqual(
    [...rows].map(row => row.textContent),
    ['Magnus Carlsen', 'Hikaru Nakamura'],
  );
});

test('graph tooltip shows only move, evaluation, depth, and mistake type', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 1, score: { cp: -250 }, depth: 12, source: 'pgn' },
      ],
      moves: [{ ply: 1, san: 'Qf4', color: 'white' }],
    }),
    0,
  );
  const graph = el.querySelector<HTMLElement>('.game-analysis__graph')!;
  const svg = el.querySelector<SVGSVGElement>('.game-analysis__svg')!;
  svg.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 400, height: 150, right: 400, bottom: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const dot = el.querySelector<SVGCircleElement>('.game-analysis__point[data-ply="1"]')!;
  dot.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 80, clientY: 30 }));
  const tooltip = el.querySelector<HTMLElement>('.game-analysis__tooltip')!;
  assert.equal(tooltip.hidden, false);
  assert.equal(tooltip.querySelector('strong')!.textContent, '1. Qf4 (blunder)');
  assert.equal(tooltip.querySelector('span')!.textContent, '−2.5 · depth 12');
  assert.doesNotMatch(tooltip.textContent!, /accepted|provisional|running|not analysed/i);

  assert.ok(dot.classList.contains('game-analysis__node--hover'));

  graph.dispatchEvent(new win.MouseEvent('mouseleave'));
  assert.equal(tooltip.hidden, true);
  assert.equal(dot.classList.contains('game-analysis__node--hover'), false);

  dot.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 80, clientY: 30 }));
  assert.equal(tooltip.hidden, false);
  assert.ok(dot.classList.contains('game-analysis__node--hover'));

  graph.dispatchEvent(new win.MouseEvent('pointerleave'));
  assert.equal(tooltip.hidden, true);
  assert.equal(dot.classList.contains('game-analysis__node--hover'), false);
});

test('mistake indicators are enabled, coloured, and active independently per player', () => {
  const el = host();
  const clicked: { judgement: string; color: string }[] = [];
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onNavigateMistake: (judgement, color) => clicked.push({ judgement, color }),
  });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 1, score: { cp: -250 }, source: 'pgn' },
        { ply: 2, score: { cp: -90 }, source: 'pgn' },
        { ply: 3, score: { cp: -400 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
        { ply: 3, san: 'Nf3', color: 'white' },
      ],
    }),
    0,
  );

  const byPlayer = (color: string, judgement: string): HTMLButtonElement =>
    el.querySelector<HTMLButtonElement>(
      `.game-analysis__count[data-color="${color}"][data-judgement="${judgement}"]`,
    )!;

  assert.equal(byPlayer('white', 'blunder').disabled, false);
  assert.equal(byPlayer('black', 'blunder').disabled, true);
  assert.equal(byPlayer('white', 'mistake').disabled, true);
  assert.equal(byPlayer('black', 'mistake').disabled, false);
  assert.equal(byPlayer('white', 'inaccuracy').disabled, true);
  assert.equal(byPlayer('black', 'inaccuracy').disabled, true);
  assert.ok(byPlayer('white', 'blunder').classList.contains('game-analysis__count--blunder'));
  assert.ok(byPlayer('black', 'mistake').classList.contains('game-analysis__count--mistake'));

  byPlayer('white', 'blunder').click();
  assert.equal(byPlayer('white', 'blunder').getAttribute('aria-pressed'), 'true');
  assert.equal(byPlayer('black', 'mistake').getAttribute('aria-pressed'), 'false');

  byPlayer('black', 'mistake').click();
  assert.equal(byPlayer('white', 'blunder').getAttribute('aria-pressed'), 'false');
  assert.equal(byPlayer('black', 'mistake').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(clicked, [
    { judgement: 'blunder', color: 'white' },
    { judgement: 'mistake', color: 'black' },
  ]);
});

test('inaccuracy indicators are independently clickable for both players', () => {
  const el = host();
  const clicked: { judgement: string; color: string }[] = [];
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onNavigateMistake: (judgement, color) => clicked.push({ judgement, color }),
  });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 50 }, source: 'pgn' },
        { ply: 1, score: { cp: -50 }, source: 'pgn' },
        { ply: 2, score: { cp: 50 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
      ],
    }),
    0,
  );

  const white = el.querySelector<HTMLButtonElement>(
    '.game-analysis__count[data-color="white"][data-judgement="inaccuracy"]',
  )!;
  const black = el.querySelector<HTMLButtonElement>(
    '.game-analysis__count[data-color="black"][data-judgement="inaccuracy"]',
  )!;
  assert.equal(white.disabled, false);
  assert.equal(black.disabled, false);
  white.click();
  black.click();
  assert.deepEqual(clicked, [
    { judgement: 'inaccuracy', color: 'white' },
    { judgement: 'inaccuracy', color: 'black' },
  ]);
});

test('move list renders analysis classifications without mutating the tree', async () => {
  const { default: parsePgnToTree } = await import('../src/tree/pgnImport');
  const { makeTree } = await import('../src/tree/tree');
  const { renderMoveList } = await import('../src/movelist');
  const { root } = parsePgnToTree('1. e4 e5 2. Nf3 *');
  const tree = makeTree(root);
  const app = { tree, path: '', userJump: () => {}, userToggleCollapse: () => {} } as unknown as Parameters<typeof renderMoveList>[1];
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 15 }, source: 'pgn' },
      { ply: 1, score: { cp: -250 }, source: 'pgn' },
      { ply: 2, score: { cp: -250 }, source: 'pgn' },
      { ply: 3, score: { cp: 20 }, source: 'pgn' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
      { ply: 3, san: 'Nf3', color: 'white' },
    ],
  });
  const container = doc.createElement('div');
  renderMoveList(container, app, result);
  const annotation = container.querySelector('.move-annotation--blunder');
  assert.equal(annotation?.textContent, '??');
  assert.equal(tree.root.children[0]!.comments?.length, undefined);
  assert.equal(tree.root.children[0]!.glyphs?.length, undefined);
});


test('analyze controls call back with the selected time and expose progress', () => {
  const el = host();
  let analysed = 0;
  let cancelled = 0;
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onAnalyze: movetimeMs => {
      analysed = movetimeMs;
    },
    onCancel: () => {
      cancelled += 1;
    },
  });
  const analyze = el.querySelector<HTMLButtonElement>('.game-analysis__analyze')!;
  const cancel = el.querySelector<HTMLButtonElement>('.game-analysis__cancel')!;
  const time = el.querySelector<HTMLSelectElement>('.game-analysis__movetime')!;
  const progress = el.querySelector<HTMLElement>('.game-analysis__progress')!;

  assert.equal(time.value, '8000', 'the default when nothing is stored');
  assert.deepEqual([...time.options].map(option => option.value), [
    '2000', '4000', '6000', '8000', '10000', '12000', '15000', '20000', '30000',
  ]);
  time.value = '30000';
  analyze.click();
  assert.equal(analysed, 30000);

  view.setRunning(true);
  assert.equal(analyze.hidden, true);
  assert.equal(cancel.hidden, false);
  assert.equal(time.disabled, true);
  view.setProgress(3, 12);
  assert.equal(progress.textContent, '3/12');
  cancel.click();
  assert.equal(cancelled, 1);

  view.setRunning(false);
  assert.equal(analyze.hidden, false);
  assert.equal(cancel.hidden, true);
});

test('the engine profile label sits between Live and Analyze', () => {
  setConfiguredEngines([
    { id: 'engine-a', label: 'Stockfish 19', executablePath: '/opt/sf19' },
    { id: 'engine-b', label: 'Lc0', executablePath: '/opt/lc0' },
  ]);
  try {
    const el = host();
    const view = initGameAnalysisView(el, { onJumpPly: () => {} });
    const label = el.querySelector<HTMLElement>('.game-analysis__engine')!;
    const selector = el.querySelector<HTMLElement>('.game-analysis__analysis')!;
    assert.equal(label.previousElementSibling?.className, 'game-analysis__live');
    assert.equal(selector.nextElementSibling?.className, 'game-analysis__analyze');
    assert.equal(label.nextElementSibling, selector, 'the selector sits between Live and Analyze');
    view.setEngineId('configured:engine-b');
    assert.equal(label.textContent, 'Analysis: Lc0');
    assert.equal(label.title, 'Analysis: Lc0');
  } finally {
    setConfiguredEngines([]);
  }
});

test('the analysis selector lists stored analyses and reports the choice', () => {
  const el = host();
  const changes: string[] = [];
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onAnalysisChange: id => changes.push(id),
  });
  const select = el.querySelector<HTMLSelectElement>('.game-analysis__analysis')!;
  const label = el.querySelector<HTMLElement>('.game-analysis__engine')!;

  view.setAnalysisOptions(
    [
      { id: 'analysis-a', label: 'Stockfish 19 · 8 s' },
      { id: 'analysis-b', label: 'Leela Chess Zero · 4 s' },
      { id: 'analysis-c', label: 'Stockfish 19 · 8 s #2' },
    ],
    'analysis-b',
  );
  assert.deepEqual(
    [...select.options].map(option => [option.value, option.textContent]),
    [
      ['', 'Live / working'],
      ['analysis-a', 'Stockfish 19 · 8 s'],
      ['analysis-b', 'Leela Chess Zero · 4 s'],
      ['analysis-c', 'Stockfish 19 · 8 s #2'],
    ],
    'same-engine analyses stay individually distinguishable',
  );
  assert.equal(select.value, 'analysis-b');
  assert.equal(
    label.textContent,
    'Analysis: Leela Chess Zero · 4 s',
    'the label names the displayed profile',
  );

  select.value = 'analysis-a';
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.deepEqual(changes, ['analysis-a']);

  select.value = '';
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.deepEqual(changes, ['analysis-a', ''], 'working analysis is selectable');
});

test('the time per half-move is restored from the last used value', () => {
  const el = host();
  initGameAnalysisView(el, { onJumpPly: () => {}, initialTimeMs: 15000 });
  const time = el.querySelector<HTMLSelectElement>('.game-analysis__movetime')!;
  assert.equal(time.value, '15000');

  // An unknown stored value falls back to the default instead of an empty select.
  const other = host();
  initGameAnalysisView(other, { onJumpPly: () => {}, initialTimeMs: 1234 });
  assert.equal(other.querySelector<HTMLSelectElement>('.game-analysis__movetime')!.value, '8000');
});

test('a complete result keeps analyze available for deeper reruns', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  const analyze = el.querySelector<HTMLButtonElement>('.game-analysis__analyze')!;
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 15 }, source: 'pgn' },
      { ply: 1, score: { cp: 40 }, source: 'pgn' },
    ],
    moves: [{ ply: 1, san: 'e4', color: 'white' }],
  });
  view.render(result, 1);
  assert.equal(analyze.disabled, false);
  view.setAnalyzeAvailability(false, 'no profile');
  assert.equal(analyze.disabled, true);
  view.render({ ...result, status: 'partial' }, 1);
  assert.equal(analyze.disabled, true);
  view.setAnalyzeAvailability(true);
  assert.equal(analyze.disabled, false);
});

test('graph renders neutral clickable question marks for missing positions only', () => {
  const el = host();
  const jumps: number[] = [];
  const view = initGameAnalysisView(el, { onJumpPly: ply => jumps.push(ply) });
  view.render(
    buildGameAnalysis({
      startPly: 0,
      startColor: 'white',
      positions: [
        { ply: 0, score: { cp: 15 }, source: 'pgn' },
        { ply: 2, score: { cp: 10 }, source: 'pgn' },
      ],
      moves: [
        { ply: 1, san: 'e4', color: 'white' },
        { ply: 2, san: 'e5', color: 'black' },
        { ply: 3, san: 'Nf3', color: 'white' },
      ],
    }),
    0,
    [
      { ply: 1, state: 'missing' },
      { ply: 2, state: 'accepted' },
      { ply: 3, state: 'missing' },
    ],
  );
  const pending = el.querySelectorAll('.game-analysis__pending');
  assert.equal(pending.length, 2);
  assert.ok([...pending].every(marker => marker.firstChild?.textContent === '?'));
  assert.ok([...pending].every(marker => marker.classList.contains('game-analysis__pending--missing')));
  const first = pending[0] as SVGTextElement;
  first.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(jumps, [1]);
});

test('graph marks provisional and running states without downgrading the point', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 15 }, source: 'pgn' },
      { ply: 1, score: { cp: -250 }, source: 'pgn' },
      { ply: 2, score: { cp: 250 }, source: 'pgn' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
    ],
  });
  view.render(result, 1, [
    { ply: 1, state: 'accepted' },
    { ply: 2, state: 'provisional' },
  ]);
  assert.ok(el.querySelector('.game-analysis__point--accepted'));
  assert.ok(el.querySelector('.game-analysis__point--provisional'));
  view.setGraphVisible(false);
  assert.equal(el.querySelector<HTMLElement>('.game-analysis__graph')!.hidden, true);
  view.setGraphVisible(true);
  assert.equal(el.querySelector<HTMLElement>('.game-analysis__graph')!.hidden, false);
});


test('analysis configuration lives in a compact settings menu', () => {
  const el = host();
  initGameAnalysisView(el, { onJumpPly: () => {} });
  const settings = el.querySelector<HTMLDetailsElement>('.game-analysis__settings')!;
  assert.equal(settings.open, false);
  assert.ok(settings.querySelector('.game-analysis__profile'));
  assert.ok(settings.querySelector('.game-analysis__movetime'));
  const menu = settings.querySelector('.game-analysis__settings-menu')!;
  assert.equal(menu.children[0]!.querySelector('.game-analysis__profile') !== null, true);
  assert.equal(menu.children[1]!.querySelector('.game-analysis__movetime') !== null, true);
  assert.equal(
    settings.querySelectorAll('.game-analysis__settings-icon path').length,
    3,
    'the settings button uses a three-line icon',
  );
  assert.equal(
    el.querySelector('.game-analysis__controls > .game-analysis__movetime'),
    null,
  );
});

test('settings menu opens under its button and dismisses on an outside click', () => {
  const el = host();
  initGameAnalysisView(el, { onJumpPly: () => {} });
  const settings = el.querySelector<HTMLDetailsElement>('.game-analysis__settings')!;
  settings.open = true;

  settings
    .querySelector('.game-analysis__settings-menu')!
    .dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(settings.open, true, 'clicks inside the menu keep it open');

  doc.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(settings.open, false, 'a click elsewhere closes the menu');
});

test('settings menu is positioned relative to its own button', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const settings = css.match(/\.game-analysis__settings\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(settings, /position:\s*relative/);
  const menu = css.match(/\.game-analysis__settings-menu\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(menu, /position:\s*absolute/);
  assert.match(menu, /left:\s*0/);
  assert.match(menu, /right:\s*auto/);
});

test('settings controls use a hamburger icon with no text label', () => {
  const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
  const summary = html.match(
    /<summary class="game-analysis__settings-toggle"[^>]*>([\s\S]*?)<\/summary>/,
  )?.[1];
  assert.ok(summary, 'settings toggle markup missing');
  assert.equal(
    summary!.match(/<path\b/g)?.length,
    3,
    'the settings toggle uses a three-line icon',
  );
  assert.doesNotMatch(summary!, />\s*Settings\s*</, 'visible Settings label should be removed');
});

test('mistake count underline is hover-only and ?! is consistently yellow', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const active = css.match(/\.game-analysis__count--active\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(
    active,
    /text-decoration/,
    'active category must not keep a permanent underline',
  );
  const inaccuracy = css.match(/\.tview2 glyph\.inaccuracy\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(inaccuracy, /color:\s*#d8b44a/i, '?! glyph should use the yellow inaccuracy colour');
});

test('live control is off by default and reports toggle changes', () => {
  const el = host();
  const changes: boolean[] = [];
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onLiveChange: enabled => changes.push(enabled),
  });
  const live = el.querySelector<HTMLButtonElement>('.game-analysis__live')!;
  assert.equal(live.getAttribute('aria-pressed'), 'false');
  assert.equal(live.classList.contains('game-analysis__live--on'), false);

  live.click();
  assert.equal(live.getAttribute('aria-pressed'), 'true');
  assert.equal(live.classList.contains('game-analysis__live--on'), true);
  live.click();
  assert.equal(live.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(changes, [true, false]);

  view.setLiveEnabled(true);
  assert.equal(live.getAttribute('aria-pressed'), 'true');
});

test('variation selection keeps the graph marker on the mainline branch point', () => {
  const el = host();
  const view = initGameAnalysisView(el, { onJumpPly: () => {} });
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 15 }, source: 'pgn' },
      { ply: 1, score: { cp: 20 }, source: 'pgn' },
      { ply: 2, score: { cp: -40 }, source: 'pgn' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
    ],
  });

  view.render(result, 6, [], { mainline: false, ply: 1 });
  const variation = el.querySelector('.game-analysis__current')!;
  assert.ok(variation.classList.contains('game-analysis__current--variation'));
  const point = el.querySelector<SVGCircleElement>('[data-ply="1"]')!;
  assert.equal(variation.getAttribute('x1'), point.getAttribute('cx'));

  view.render(result, 2, [], { mainline: true, ply: 2 });
  const mainline = el.querySelector('.game-analysis__current')!;
  assert.equal(mainline.classList.contains('game-analysis__current--variation'), false);
  const mainlinePoint = el.querySelector<SVGCircleElement>('[data-ply="2"]')!;
  assert.equal(mainline.getAttribute('x1'), mainlinePoint.getAttribute('cx'));
});

test('refreshEngines exposes configured engines and preserves the selection', () => {
  const el = host();
  const changes: string[] = [];
  const view = initGameAnalysisView(el, {
    onJumpPly: () => {},
    onEngineChange: id => changes.push(id),
  });
  const select = el.querySelector<HTMLSelectElement>('.game-analysis__profile')!;
  try {
    setConfiguredEngines([
      {
        id: 'engine-1',
        label: 'TestFish 19',
        executablePath: '/opt/testfish',
        detectedVersion: '19',
      },
    ]);
    view.refreshEngines();
    assert.deepEqual(
      [...select.options].map(option => option.value),
      ['configured:engine-1'],
    );
    select.value = 'configured:engine-1';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.deepEqual(changes, ['configured:engine-1']);
    view.setEngineId('configured:engine-1');
    view.refreshEngines();
    assert.equal(
      select.value,
      'configured:engine-1',
      'a still-present selection survives a refresh',
    );
  } finally {
    setConfiguredEngines([]);
    view.refreshEngines();
  }
  assert.deepEqual(
    [...select.options].map(option => option.value),
    [''],
  );
});


