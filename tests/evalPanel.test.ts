// EvalPanel rendering: score formatting, states, PV rows, hover preview
// board, click-to-play, gauge, settings.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { Chess } from 'chessops/chess';
import { makeBoardFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';

import type { ClientState } from '../src/engineClient';
import { DEFAULT_SETTINGS } from '../src/engineClient';
import {
  EvalPanel,
  nodeTotalText,
  npsText,
  pvMoveDisplays,
  pvSans,
  renderEval,
  setEvalDecimals,
  scoreText,
  winningChances,
} from '../src/evalPanel';
import { setConfiguredEngines } from '../src/settings';
import { resolveQuickSettings } from '../src/engineConfiguration/quickSettings';
import type { EngineOptionSchema } from '../src/engineConfiguration/types';

// --- jsdom environment (must be in place before chessground touches it) ---
// The PV hover preview board creates a real chessground instance; mirror the
// globals setup from board.test.ts so it can run under jsdom.
const dom = new JSDOM('<!doctype html><body></body>', {
  pretendToBeVisual: true,
  url: 'http://localhost/',
});
const doc = dom.window.document;
const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'CustomEvent',
  'getComputedStyle',
  'DOMRect',
] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = win[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
if (!win.devicePixelRatio) Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });

const makePanel = (wrap = false) => {
  const host = doc.createElement('div');
  const gauge = doc.createElement('div');
  let item: HTMLElement | undefined;
  if (wrap) {
    item = doc.createElement('div');
    item.className = 'layout-item';
    item.append(host);
    doc.body.append(item, gauge);
  } else {
    doc.body.append(host, gauge);
  }
  const toggled: boolean[] = [];
  const settings: { key: string; value: number | string }[] = [];
  const quickSettings: { name: string; value: string }[] = [];
  const clicks: string[][] = [];
  const wraps: Set<number>[] = [];
  let retries = 0;
  const panel = new EvalPanel(host, gauge, {
    onToggle: e => toggled.push(e),
    onSetting: (key, value) => settings.push({ key, value }),
    onQuickSetting: (name, value) => quickSettings.push({ name, value }),
    onPvClick: ucis => clicks.push(ucis),
    onLinesWrap: lines => wraps.push(new Set(lines)),
    onRetry: () => {
      retries += 1;
    },
  });
  return {
    host,
    item,
    gauge,
    panel,
    toggled,
    settings,
    quickSettings,
    clicks,
    wraps,
    retryCount: () => retries,
  };
};

const state = (patch: Partial<ClientState>): ClientState => ({
  status: 'off',
  enabled: false,
  // Panel tests need a configured engine so the power switch is interactive.
  settings: { ...DEFAULT_SETTINGS, engineId: 'configured:test-engine' },
  ...patch,
});

const STARTPOS = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// SAN text of a rendered PV row (per-move spans, no move numbers).
const movesText = (row: Element): string =>
  [...row.querySelectorAll('.pv-san')].map(s => s.textContent).join(' ');

const fire = (el: Element, type: string, init?: MouseEventInit): void => {
  el.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
};

test('renderEval: lila formatting (cp → pawns, 1 decimal), clamped ±99', () => {
  assert.equal(renderEval(22), '+0.2');
  assert.equal(renderEval(-7), '-0.1');
  assert.equal(renderEval(0), '0.0');
  assert.equal(renderEval(45), '+0.5');
  assert.equal(renderEval(1234), '+12.3');
  assert.equal(renderEval(99999), '+99.0');
  assert.equal(renderEval(-99999), '-99.0');
});

test('renderEval: the two-decimal preference', () => {
  try {
    setEvalDecimals(2);
    assert.equal(renderEval(22), '+0.22');
    assert.equal(renderEval(-7), '-0.07');
    assert.equal(renderEval(0), '0.00');
    assert.equal(renderEval(1234), '+12.34');
    assert.equal(renderEval(99999), '+99.00');
    assert.equal(renderEval(-99999), '-99.00');
    assert.equal(scoreText({ cp: 5 }), '+0.05');
  } finally {
    // Module state is shared by the whole test process.
    setEvalDecimals(1);
  }
  assert.equal(renderEval(22), '+0.2', 'back to one decimal');
});

test('scoreText: typographic minus, mate format', () => {
  assert.equal(scoreText({ cp: 120 }), '+1.2');
  assert.equal(scoreText({ cp: -30 }), '−0.3');
  assert.equal(scoreText({ cp: 5 }), '+0.1');
  assert.equal(scoreText({ mate: 3 }), '#3');
  assert.equal(scoreText({ mate: -4 }), '−#4');
});

test('npsText mirrors lila kn/s → Mn/s formatting', () => {
  assert.equal(npsText(1_400_000, 1000), '1.4 Mn/s');
  assert.equal(npsText(12_000_000, 1000), '12 Mn/s');
  assert.equal(npsText(150_000, 1000), '150 kn/s');
  assert.equal(npsText(0, 0), '');
});

test('nodeTotalText groups digits of the evaluated position count', () => {
  assert.equal(nodeTotalText(0), '');
  assert.equal(nodeTotalText(999), '999');
  assert.equal(nodeTotalText(12_345_678), '12,345,678');
  assert.equal(nodeTotalText(1_234_567_890), '1,234,567,890');
});

test('winningChances: 0cp = 0, large positive → ~1, mate 3 near max', () => {
  assert.ok(Math.abs(winningChances({ cp: 0 })) < 1e-9);
  assert.ok(winningChances({ cp: 1000 }) > 0.9);
  assert.ok(winningChances({ cp: -1000 }) < -0.9);
  assert.ok(winningChances({ mate: 3 }) > 0.95);
  assert.ok(winningChances({ mate: -3 }) < -0.95);
  assert.ok(winningChances({ mate: 0 }, 'b') > 0.95);
  assert.ok(winningChances({ mate: 0 }, 'w') < -0.95);
  assert.ok(winningChances({ mate: 0 }) > 0.95);
});

test('pvSans: converts UCI to SAN from the given fen', () => {
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  assert.deepEqual(pvSans(start, ['e2e4', 'e7e5', 'g1f3', 'b8c6']), ['e4', 'e5', 'Nf3', 'Nc6']);
  // stops cleanly at an illegal or unparseable token instead of throwing
  assert.deepEqual(pvSans(start, ['e2e4', 'garbage']), ['e4']);
  assert.deepEqual(pvSans(start, ['e2e5']), []);
  assert.deepEqual(pvSans('not-a-fen', ['e2e4']), []);
});

test('bar: off state shows toggle off, dash pearl, "Engine off"', () => {
  const { host, panel } = makePanel();
  panel.update(state({}), 'white');
  const sw = host.querySelector<HTMLButtonElement>('.ceval__switch')!;
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(host.querySelector('.ceval__pearl')?.textContent, '–');
  assert.equal(host.querySelector('.ceval__meta')?.textContent, 'Engine off');
  assert.ok(host.querySelector('.pv_box')!.hasAttribute('hidden'), 'pv box visible while off');
});

test('bar: the used engine name sits between evaluation and status', () => {
  setConfiguredEngines([
    { id: 'engine-1', label: 'TestFish 19', executablePath: '/opt/testfish' },
  ]);
  try {
    const { host, panel } = makePanel();
    panel.update(
      state({ enabled: true, settings: { ...DEFAULT_SETTINGS, engineId: 'configured:engine-1' } }),
      'white',
    );
    const name = host.querySelector<HTMLElement>('.ceval__engine-name')!;
    assert.equal(name.hidden, false);
    assert.equal(name.textContent, 'TestFish 19');
    assert.equal(name.title, 'TestFish 19');

    const main = [...host.querySelector('.ceval__row--main')!.children];
    assert.equal(main[2], name, 'the name follows the evaluation pearl');
    assert.equal(main[3]?.className, 'ceval__meta');
  } finally {
    setConfiguredEngines([]);
  }
});

test('long engine names are shortened with an ellipsis', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const engineName = css.match(/\.ceval__engine-name\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(engineName, /max-width:\s*8rem/);
  assert.match(engineName, /overflow:\s*hidden/);
  assert.match(engineName, /text-overflow:\s*ellipsis/);
  assert.match(engineName, /white-space:\s*nowrap/);
});

test('computing: thinking ellipsis then depth meta; pv rows with scores for multiple lines', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      settings: { ...DEFAULT_SETTINGS, engineId: 'configured:test-engine', multipleLines: 2 },
      eval: {
        depth: 14,
        nodes: 1_400_000,
        millis: 1000,
        pvs: [
          { score: { cp: 34 }, moves: ['e2e4', 'e7e5'] },
          { score: { mate: -5 }, moves: ['d2d4'] },
        ],
      },
    }),
    'white',
  );
  assert.equal(host.querySelector('.ceval__pearl')?.textContent, '+0.3');
  assert.equal(host.querySelector('.ceval__meta')?.textContent, '');
  assert.equal(host.querySelector('.ceval__depth')?.textContent, 'Depth 14');
  assert.equal(host.querySelector('.ceval__nodes')?.textContent, '1.4 Mn/s');
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.querySelector('strong')?.textContent, '+0.3');
  assert.equal(movesText(rows[0]!), 'e4 e5');
  assert.equal(rows[1]!.querySelector('strong')?.textContent, '−#5');
});

test('the evaluated node total is off by default and follows the node rate', () => {
  setConfiguredEngines([
    { id: 'engine-1', label: 'TestFish 19', executablePath: '/opt/testfish' },
  ]);
  try {
    const { host, panel } = makePanel();
    panel.update(
      state({
        enabled: true,
        status: 'computing',
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        settings: { ...DEFAULT_SETTINGS, engineId: 'configured:engine-1' },
        eval: {
          depth: 12,
          nodes: 12_345_678,
          millis: 1000,
          pvs: [{ score: { cp: 20 }, moves: ['e2e4'] }],
        },
      }),
      'white',
    );
    const total = host.querySelector<HTMLElement>('.ceval__node-total')!;
    assert.equal(total.textContent, '', 'hidden until the preference is enabled');

    const stats = [...host.querySelector('.ceval__row--stats')!.children];
    assert.equal(stats[1], host.querySelector('.ceval__nodes'), 'nodes come first');
    assert.equal(stats[2], total, 'the total follows the node rate');

    panel.setShowEvaluatedNodes(true);
    assert.equal(total.textContent, 'Nodes 12,345,678', 'the full evaluated position count');
    panel.setShowEvaluatedNodes(false);
    assert.equal(total.textContent, '');
  } finally {
    setConfiguredEngines([]);
  }
});

test('lines = 0 hides the pv box even with eval present', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      settings: { ...DEFAULT_SETTINGS, multipleLines: 0 },
      eval: { depth: 8, nodes: 10, millis: 1, pvs: [{ score: { cp: 12 }, moves: ['e2e4'] }] },
    }),
    'white',
  );
  assert.ok(host.querySelector('.pv_box')!.hasAttribute('hidden'), 'pv box should be hidden');
});

test('lines = 3 renders three pv rows (regression: throttle used to drop lines)', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      settings: { ...DEFAULT_SETTINGS, multipleLines: 3 },
      eval: {
        depth: 12,
        nodes: 100,
        millis: 10,
        pvs: [
          { score: { cp: 30 }, moves: ['e2e4'] },
          { score: { cp: 20 }, moves: ['d2d4'] },
          { score: { cp: 10 }, moves: ['c2c4'] },
        ],
      },
    }),
    'white',
  );
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.querySelector('strong')?.textContent, '+0.3');
  assert.equal(rows[1]!.querySelector('strong')?.textContent, '+0.2');
  assert.equal(rows[2]!.querySelector('strong')?.textContent, '+0.1');
});

test('lines = 1 renders only the first pv row and hides scores', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      eval: {
        depth: 8,
        nodes: 10,
        millis: 1,
        pvs: [
          { score: { cp: 12 }, moves: ['e2e4'] },
          { score: { cp: 5 }, moves: ['d2d4'] },
        ],
      },
    }),
    'white',
  );
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.querySelector('strong'), null);
  assert.equal(movesText(rows[0]!), 'e4');
});

test('single-line eval hides per-line scores', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      eval: { depth: 8, nodes: 10, millis: 1, pvs: [{ score: { cp: 12 }, moves: ['e2e4'] }] },
    }),
    'white',
  );
  const row = host.querySelector('.pv')!;
  assert.equal(row.querySelector('strong'), null);
  assert.equal(movesText(row), 'e4');
});

test('failed state: bang pearl + error meta', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({ enabled: true, status: 'failed', error: 'engine process exited unexpectedly' }),
    'white',
  );
  assert.equal(host.querySelector('.ceval__pearl')?.textContent, '!');
  assert.match(host.querySelector('.ceval__meta')?.textContent ?? '', /exited unexpectedly/);
  assert.ok(host.querySelector('.ceval__meta')!.classList.contains('error'));
});

test('failure offers a Retry action that is hidden while healthy', () => {
  const { host, panel, retryCount } = makePanel();
  const retry = host.querySelector<HTMLButtonElement>('.ceval__retry')!;
  assert.equal(retry.hidden, true, 'no retry button while the engine is healthy');
  panel.update(
    state({
      enabled: true,
      status: 'failed',
      error: 'recovery exhausted',
      failure: { category: 'recovery', message: 'recovery exhausted' },
    }),
    'white',
  );
  assert.equal(retry.hidden, false, 'a failure exposes Retry');
  assert.match(retry.title, /recovery/);
  retry.click();
  assert.equal(retryCount(), 1);

  panel.update(state({ enabled: true, status: 'computing' }), 'white');
  assert.equal(retry.hidden, true, 'the action disappears once the engine recovers');
});

test('recovering state reports a restart, not a generic failure', () => {
  const { host, panel } = makePanel();
  panel.update(state({ enabled: true, status: 'recovering', error: undefined }), 'white');
  assert.match(host.querySelector('.ceval__meta')?.textContent ?? '', /Restarting engine/);
  assert.equal(host.querySelector<HTMLButtonElement>('.ceval__retry')!.hidden, true);
});

test('toggle click reports intent', () => {
  const { host, panel, toggled } = makePanel();
  const sw = host.querySelector<HTMLButtonElement>('.ceval__switch')!;
  sw.click();
  assert.deepEqual(toggled, [true]);
  // the app reflects the new state (engine enable) before the next click
  panel.update(state({ enabled: true, status: 'ready' }), 'white');
  sw.click();
  assert.deepEqual(toggled, [true, false]);
});

test('score column grows for long evals and remains separated from notation', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const strong = css.match(/\.pv strong\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(strong, /width:\s*2\.4rem/, 'fixed score width overflowed long values');
  assert.match(strong, /min-width:/, 'score column should still align across rows');
  assert.match(strong, /text-align:\s*right/);
});

test('preview board escapes panel clipping with fixed positioning', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const board = css.match(/\.pv-board\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(board, /position:\s*fixed/);
  assert.doesNotMatch(board, /position:\s*absolute/);
});

test('the engine header splits into a tall main row and a compact stats row', () => {
  const { host } = makePanel();
  const bar = host.querySelector<HTMLElement>('.ceval')!;
  const rows = [...bar.children].map(child => child.className);
  assert.equal(rows.length, 2);
  assert.match(rows[0] ?? '', /ceval__row--main/);
  assert.match(rows[1] ?? '', /ceval__row--stats/);

  const main = [...bar.children[0]!.children].map(child => child.className);
  assert.equal(main[0], 'ceval__switch');
  assert.equal(main[1], 'ceval__pearl');
  assert.equal(main[2], 'ceval__engine-name');
  assert.equal(main[3], 'ceval__meta');
  assert.equal(main[4], 'ceval__retry');
  assert.match(main[5] ?? '', /ceval__gear/, 'the settings button belongs on the right');

  const stats = [...bar.children[1]!.children].map(child => child.className);
  assert.equal(stats[0], 'ceval__depth');
  assert.equal(stats[1], 'ceval__nodes');
  assert.equal(stats[2], 'ceval__node-total', 'the evaluated total follows the node rate');
  assert.equal(stats[3], 'ceval__progress');
});

test('gear opens settings; sliders/select/number changes report new values', () => {
  setConfiguredEngines([
    { id: 'engine-1', label: 'TestFish 19', executablePath: '/opt/testfish' },
  ]);
  try {
    const { host, panel, settings } = makePanel();
    // Pin the hardware bounds so the threads slider offers 3 on every machine
    // (CI runners can report as few as two logical CPUs).
    panel.applyLimits({ logicalCpus: 8, totalRamMb: 16_384 });
    panel.update(state({ enabled: true }), 'white');
    const gear = host.querySelector<HTMLButtonElement>('.ceval__gear')!;
    assert.equal(gear.querySelectorAll('path').length, 3, 'settings uses a hamburger icon');
    assert.equal(gear.querySelector('circle'), null, 'gear/cog detail is gone');
    gear.click();
    const box = host.querySelector<HTMLElement>('.ceval__settings')!;
    assert.equal(box.hidden, false);
    assert.equal(gear.getAttribute('aria-expanded'), 'true');
    // engine select (1), sliders: time/lines/arrows + threads/hash in the
    // quick-settings section (5), number input (1)
    const selects = box.querySelectorAll('select');
    const ranges = box.querySelectorAll('input[type="range"]');
    const nums = box.querySelectorAll('input[type="number"]');
    assert.equal(selects.length, 1);
    assert.equal(ranges.length, 5);
    assert.equal(nums.length, 1);

    // engine select reports its id
    (selects[0] as HTMLSelectElement).value = 'configured:engine-1';
    (selects[0] as HTMLSelectElement).dispatchEvent(new dom.window.Event('change'));

    // Sliders are addressed by data-setting (order: Engine, Analysis, then
    // Engine Quick Settings with Threads/Hash).
    const range = (key: string): HTMLInputElement =>
      box.querySelector<HTMLInputElement>(`input[type="range"][data-setting="${key}"]`)!;

    // time slider: slot index 7 = 20 s
    range('movetimeMs').value = '7';
    range('movetimeMs').dispatchEvent(new dom.window.Event('change'));

    // lines slider → multipleLines = 2
    range('multipleLines').value = '2';
    range('multipleLines').dispatchEvent(new dom.window.Event('change'));

    // arrows slider → multipleArrows = 4
    range('multipleArrows').value = '4';
    range('multipleArrows').dispatchEvent(new dom.window.Event('change'));

    // threads slider → threads = 3
    range('threads').value = '3';
    range('threads').dispatchEvent(new dom.window.Event('change'));

    // hash slider: logarithmic step index 3 → 128 MB (16·2³)
    range('hashMb').value = '3';
    range('hashMb').dispatchEvent(new dom.window.Event('change'));

    // custom seconds number input: 45 → 45000 ms
    (nums[0] as HTMLInputElement).value = '45';
    (nums[0] as HTMLInputElement).dispatchEvent(new dom.window.Event('change'));

    assert.deepEqual(settings, [
      { key: 'engineId', value: 'configured:engine-1' },
      { key: 'movetimeMs', value: 20000 },
      { key: 'multipleLines', value: 2 },
      { key: 'multipleArrows', value: 4 },
      { key: 'threads', value: 3 },
      { key: 'hashMb', value: 128 },
      { key: 'movetimeMs', value: 45000 },
    ]);
  } finally {
    setConfiguredEngines([]);
  }
});

test('dynamic quick settings render supported generic options only', () => {
  const { host, panel, settings, quickSettings } = makePanel();
  panel.update(state({ enabled: true }), 'white');

  const lc0Schema: EngineOptionSchema = {
    path: '/opt/lc0',
    name: 'Lc0 v0.34.0',
    author: 'LCZero',
    version: '0.34.0',
    savedValues: { MinibatchSize: '512' },
    activeValues: {},
    options: [
      { name: 'Threads', type: 'spin', default: 0, min: 0, max: 128 },
      { name: 'NNCacheSize', type: 'spin', default: 2000000, min: 0, max: 999999999 },
      { name: 'MultiPV', type: 'spin', default: 1, min: 1, max: 500 },
      { name: 'MinibatchSize', type: 'spin', default: 0, min: 0, max: 1024 },
      { name: 'RamLimitMb', type: 'spin', default: 0, min: 0, max: 100_000_000 },
      { name: 'Backend', type: 'combo', default: 'eigen', vars: ['eigen', 'cuda'] },
    ],
  };
  const limits = { logicalCpus: 16, totalRamMb: 16384, gpuMemoryMb: null };
  panel.applyLimits(limits);
  const resolved = resolveQuickSettings(lc0Schema, limits);
  panel.setQuickSettings(resolved.entries, {
    threads: resolved.threadsSupported,
    hash: resolved.hashSupported,
  });

  const section = host.querySelector<HTMLElement>('[data-quick-settings]')!;
  assert.equal(section.hidden, false);
  assert.deepEqual(
    [...section.querySelectorAll<HTMLElement>('[data-quick-setting]')].map(
      row => row.dataset.quickSetting,
    ),
    ['nnCache', 'minibatch'],
    'Lc0 categorical rows are NNCacheSize and MinibatchSize',
  );
  // Threads keeps its slider; Lc0's RamLimitMb backs the Hash slot and is
  // bounded by the lower of the engine max (100000000) and RAM (16384).
  const threadsSlider = section.querySelector<HTMLInputElement>('input[data-setting="threads"]')!;
  assert.equal(threadsSlider.type, 'range');
  const hashSlider = section.querySelector<HTMLInputElement>('input[data-setting="hashMb"]')!;
  const hashRow = hashSlider.closest<HTMLElement>('.ceval__setting')!;
  assert.equal(hashRow.hidden, false);
  assert.equal(hashRow.querySelector('.ceval__label')?.textContent, 'RamLimitMb');
  assert.equal(hashSlider.max, '11', '0 plus powers of two through 16384');
  hashSlider.value = '0';
  hashSlider.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(settings[settings.length - 1], { key: 'hashMb', value: 0 });
  hashSlider.value = hashSlider.max;
  hashSlider.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(settings[settings.length - 1], { key: 'hashMb', value: 16384 });

  const lowerEngine = resolveQuickSettings(
    {
      ...lc0Schema,
      options: lc0Schema.options.map(option =>
        option.name === 'RamLimitMb' && option.type === 'spin'
          ? { ...option, max: 4096 }
          : option,
      ),
    },
    { logicalCpus: 16, totalRamMb: 16384, gpuMemoryMb: null },
  );
  panel.setQuickSettings(lowerEngine.entries, {
    threads: lowerEngine.threadsSupported,
    hash: lowerEngine.hashSupported,
  });
  hashSlider.value = hashSlider.max;
  hashSlider.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(settings[settings.length - 1], { key: 'hashMb', value: 4096 });

  // Categorical control: saved 512 selects the "Very large" preset and shows
  // in the typable box.
  const minibatchRow = section.querySelector<HTMLElement>('[data-quick-setting="minibatch"]')!;
  const minibatchSelect = minibatchRow.querySelector<HTMLSelectElement>('select')!;
  const minibatch = minibatchRow.querySelector<HTMLInputElement>('input.ceval__num')!;
  assert.deepEqual(
    [...minibatchSelect.options].map(option => option.value),
    ['0', '64', '128', '256', '512', '__custom__'],
  );
  assert.equal(minibatchSelect.value, '512');
  assert.equal(minibatch.value, '512');

  // Choosing a preset fills the box and emits the value.
  minibatchSelect.value = '128';
  minibatchSelect.dispatchEvent(new dom.window.Event('change'));
  assert.equal(minibatch.value, '128');
  assert.deepEqual(quickSettings, [{ name: 'MinibatchSize', value: '128' }]);

  // Typing a non-preset value selects Custom live, then commits on change.
  minibatch.value = '999';
  minibatch.dispatchEvent(new dom.window.Event('input'));
  assert.equal(minibatchSelect.value, '__custom__');
  minibatch.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(quickSettings, [
    { name: 'MinibatchSize', value: '128' },
    { name: 'MinibatchSize', value: '999' },
  ]);

  // NNCacheSize defaults to its Medium preset (2,000,000).
  const nnSelect = section
    .querySelector<HTMLSelectElement>('[data-quick-setting="nnCache"] select')!;
  assert.equal(nnSelect.value, '2000000');

  panel.setQuickSettings([], { threads: true, hash: true });
  const threadsRowAfter = threadsSlider.closest<HTMLElement>('.ceval__setting')!;
  assert.equal(threadsRowAfter.hidden, false, 'sliders stay when supported');
});

test('no configured engine: switch disabled and the header says so', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({ settings: { ...DEFAULT_SETTINGS, engineId: '' } }),
    'white',
  );
  const sw = host.querySelector<HTMLButtonElement>('.ceval__switch')!;
  assert.equal(sw.disabled, true);
  assert.equal(host.querySelector('.ceval__meta')?.textContent, 'No engine configured');
  assert.equal(host.querySelector('.ceval__depth')?.textContent, '');
  assert.equal(host.querySelector('.ceval__nodes')?.textContent, '');
});

test('engine state pushes do not snap the search-time slider while dragging', () => {
  const { host, panel, settings } = makePanel();
  panel.update(state({ enabled: true }), 'white');
  host.querySelector<HTMLButtonElement>('.ceval__gear')!.click();
  const range = host.querySelector<HTMLInputElement>('input[data-setting="movetimeMs"]')!;

  range.value = '7'; // 20 s
  fire(range, 'pointerdown');
  // An info update carrying the still-committed 8 s value arrives mid-drag.
  panel.update(state({ enabled: true }), 'white');
  assert.equal(range.value, '7', 'the thumb keeps the slot the user is dragging to');

  fire(range, 'pointerup');
  panel.update(state({ enabled: true }), 'white');
  assert.equal(range.value, '3', 'the committed state wins once the drag ends');

  range.value = '7';
  range.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(settings.at(-1), { key: 'movetimeMs', value: 20_000 });
});

test('settings lift the engine layout item above sibling components', () => {
  const { host, item } = makePanel(true);
  assert.ok(item);
  const gear = host.querySelector<HTMLButtonElement>('.ceval__gear')!;
  gear.click();
  assert.equal(item!.classList.contains('layout-item--overlay'), true);
  gear.click();
  assert.equal(item!.classList.contains('layout-item--overlay'), false);
});

test('custom seconds input: invalid values revert to effective, valid ones apply', () => {
  const { host, panel, settings } = makePanel();
  // start with 8000 ms (default)
  panel.update(state({ enabled: true }), 'white');
  const gear = host.querySelector<HTMLButtonElement>('.ceval__gear')!;
  gear.click();
  const box = host.querySelector<HTMLElement>('.ceval__settings')!;
  const num = box.querySelector<HTMLInputElement>('input[type="number"]')!;
  const valueSpan = box.querySelector<HTMLElement>('[data-value="movetimeMs"]')!;
  // invalid input: revert, no onSetting
  num.value = '0';
  num.dispatchEvent(new dom.window.Event('change'));
  assert.equal(num.value, '8');
  assert.equal(valueSpan.textContent, '8 s');
  // valid custom input
  num.value = '45';
  num.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(settings, [{ key: 'movetimeMs', value: 45000 }]);
  assert.equal(valueSpan.textContent, '45 s');
});

test('gauge: fill height from white winning chance, reverse on black view', () => {
  const { gauge, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      eval: { depth: 5, nodes: 1, millis: 1, pvs: [{ score: { cp: 0 }, moves: ['e2e4'] }] },
    }),
    'white',
  );
  assert.equal(gauge.querySelector<HTMLElement>('.eval-gauge__fill')!.style.height, '50%');
  assert.equal(gauge.querySelectorAll('.tick').length, 7);
  assert.ok(gauge.querySelector('.tick.zero'), 'zero tick missing');
  assert.equal(gauge.classList.contains('empty'), false);
  assert.equal(gauge.classList.contains('reverse'), false);

  panel.update(
    state({
      enabled: true,
      status: 'computing',
      eval: {
        depth: 5,
        nodes: 1,
        millis: 1,
        pvs: [{ score: { cp: -800 }, moves: ['e2e4'] }],
      },
    }),
    'black',
  );
  const fill = gauge.querySelector<HTMLElement>('.eval-gauge__fill')!;
  const h = parseFloat(fill.style.height);
  assert.ok(h < 10, `expected tiny white fill for -8.0, got ${h}%`);
  assert.ok(gauge.classList.contains('reverse'));

  panel.update(state({}), 'white');
  assert.ok(gauge.classList.contains('empty'), 'no-eval gauge should be empty/dim');
});

test('applyLimits re-bounds threads/hash sliders and re-syncs open settings', () => {
  const { host, panel } = makePanel();
  panel.update(state({ enabled: true }), 'white');
  const gear = host.querySelector<HTMLButtonElement>('.ceval__gear')!;
  gear.click();
  const box = host.querySelector<HTMLElement>('.ceval__settings')!;
  const threads = box.querySelector<HTMLInputElement>('input[type="range"][data-setting="threads"]')!;
  const hash = box.querySelector<HTMLInputElement>('input[type="range"][data-setting="hashMb"]')!;

  // detected hardware: 4 logical CPUs, 2 GB RAM → hash cap 512 (6 log steps)
  panel.applyLimits({ logicalCpus: 4, totalRamMb: 2048 });
  assert.equal(threads.max, '4');
  assert.equal(hash.max, '5');
  assert.equal(threads.value, '2'); // default threads within new max
  assert.equal(hash.value, '0'); // default hash 16 → step 0
  assert.equal(box.querySelector('[data-value="hashMb"]')?.textContent, '16');
});

test('pvMoveDisplays: SAN + board fen + move numbers per move', () => {
  const displays = pvMoveDisplays(STARTPOS, ['e2e4', 'e7e5', 'g1f3']);
  assert.equal(displays.length, 3);
  assert.deepEqual(
    displays.map(d => d.san),
    ['e4', 'e5', 'Nf3'],
  );
  assert.deepEqual(
    displays.map(d => d.uci),
    ['e2e4', 'e7e5', 'g1f3'],
  );
  assert.equal(displays[0]!.moveNumber, '1.');
  assert.equal(displays[1]!.moveNumber, undefined); // black's first move gets "N..." only when i===0
  assert.equal(displays[2]!.moveNumber, '2.'); // white's move in move 2
  // board-only fen after e4: black to move is irrelevant for chessground
  assert.ok(displays[0]!.boardFen.startsWith('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR'));
  // garbage stops the walk cleanly
  assert.equal(pvMoveDisplays(STARTPOS, ['e2e4', 'garbage']).length, 1);
  assert.equal(pvMoveDisplays('not-a-fen', ['e2e4']).length, 0);
});

test('pv lines render per-move spans with data-board and move numbers', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: STARTPOS,
      settings: { ...DEFAULT_SETTINGS, multipleLines: 2 },
      eval: {
        depth: 12,
        nodes: 100,
        millis: 10,
        pvs: [
          { score: { cp: 30 }, moves: ['e2e4', 'e7e5'] },
          { score: { cp: 20 }, moves: ['d2d4'] },
        ],
      },
    }),
    'white',
  );
  const box = host.querySelector('.pv_box')!;
  assert.equal(box.getAttribute('data-fen'), STARTPOS);
  const rows = [...box.querySelectorAll('.pv')];
  assert.equal(rows[0]!.getAttribute('data-uci'), 'e2e4');
  const sans = [...rows[0]!.querySelectorAll<HTMLElement>('.pv-san')];
  assert.equal(sans.length, 2);
  assert.equal(sans[0]!.dataset.moveIndex, '0');
  assert.equal(sans[0]!.dataset.board, `${displaysBoard(STARTPOS, 'e2e4')}|e2e4`);
  assert.equal(sans[1]!.dataset.moveIndex, '1');
  assert.equal(rows[0]!.querySelector('.pv__num')?.textContent, '1.');
});

// board-only fen after playing `uci` from `fen` (test-side mirror of the
// panel's walker, via chessops directly)
function displaysBoard(fen: string, uci: string): string {
  const pos = parseFen(fen).chain(setup => Chess.fromSetup(setup)).unwrap(p => p);
  makeSanAndPlay(pos, parseUci(uci)!);
  return makeBoardFen(pos.board);
}

test('clicking a pv move plays the line up to and including it', () => {
  const { host, panel, clicks } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: STARTPOS,
      eval: {
        depth: 12,
        nodes: 100,
        millis: 10,
        pvs: [{ score: { cp: 30 }, moves: ['e2e4', 'e7e5', 'g1f3'] }],
      },
    }),
    'white',
  );
  const sans = [...host.querySelectorAll<HTMLElement>('.pv-san')];
  assert.equal(sans.length, 3);
  fire(sans[1]!, 'click');
  assert.deepEqual(clicks, [['e2e4', 'e7e5']]);
  fire(sans[2]!, 'click');
  assert.deepEqual(clicks, [['e2e4', 'e7e5'], ['e2e4', 'e7e5', 'g1f3']]);
});

test('hovering a pv move shows the preview board; leaving hides it', () => {
  const { host, panel } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: STARTPOS,
      eval: {
        depth: 12,
        nodes: 100,
        millis: 10,
        pvs: [{ score: { cp: 30 }, moves: ['e2e4', 'e7e5'] }],
      },
    }),
    'white',
  );
  const box = host.querySelector('.pv_box')!;
  assert.equal(box.querySelector('.pv-board'), null, 'preview hidden before hover');
  const sans = [...host.querySelectorAll<HTMLElement>('.pv-san')];
  fire(sans[0]!, 'mouseover');
  const board = box.querySelector<HTMLElement>('.pv-board');
  assert.ok(board, 'preview board should appear on hover');
  assert.equal(board!.hidden, false);
  assert.ok(board!.querySelector('cg-board'), 'chessground board should be rendered');
  assert.ok(board!.style.left.endsWith('px'), 'overlay is positioned explicitly');
  assert.ok(board!.style.top.endsWith('px'), 'overlay is clamped vertically');
  assert.ok(board!.style.width.endsWith('px'), 'overlay size is clamped to the viewport');
  // stepping to the next move keeps the same board element (reconfigured)
  fire(sans[1]!, 'mouseover');
  assert.equal(box.querySelector('.pv-board'), board);
  // leaving the box hides the preview
  fire(box, 'mouseleave');
  assert.equal(board!.hidden, true);
  // hovering again and leaving the preview itself also hides it
  fire(sans[0]!, 'mouseover');
  assert.equal(board!.hidden, false);
  fire(board!, 'mouseleave');
  assert.equal(board!.hidden, true);
});

test('wheel steps the hovered preview through the line', () => {
  const { host, panel, clicks } = makePanel();
  panel.update(
    state({
      enabled: true,
      status: 'computing',
      fen: STARTPOS,
      eval: {
        depth: 12,
        nodes: 100,
        millis: 10,
        pvs: [{ score: { cp: 30 }, moves: ['e2e4', 'e7e5', 'g1f3'] }],
      },
    }),
    'white',
  );
  const box = host.querySelector('.pv_box')!;
  const sans = [...host.querySelectorAll<HTMLElement>('.pv-san')];
  fire(sans[0]!, 'mouseover'); // hover index 0
  box.dispatchEvent(new win.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
  // wheel advanced to move 1; clicking now plays through move 1
  fire(sans[1]!, 'click');
  assert.deepEqual(clicks, [['e2e4', 'e7e5']]);
});

test('engine re-render under a resting cursor keeps the preview alive', () => {
  const { host, panel } = makePanel();
  const evalState = (cp: number): Partial<ClientState> => ({
    enabled: true,
    status: 'computing',
    fen: STARTPOS,
    eval: {
      depth: 12,
      nodes: 100,
      millis: 10,
      pvs: [{ score: { cp }, moves: ['e2e4', 'e7e5'] }],
    },
  });
  panel.update(state(evalState(30)), 'white');
  const box = host.querySelector('.pv_box')!;
  const sans = [...host.querySelectorAll<HTMLElement>('.pv-san')];
  fire(sans[1]!, 'mouseover'); // hover move 1
  const board = box.querySelector<HTMLElement>('.pv-board');
  assert.ok(board && !board.hidden);
  // engine pushes a new eval → rows rebuilt; preview must survive
  panel.update(state(evalState(35)), 'white');
  const boardAfter = box.querySelector<HTMLElement>('.pv-board');
  assert.equal(boardAfter, board, 'preview element should survive re-render');
  assert.equal(boardAfter!.hidden, false);
});

// --- wrap toggle (lila pv-wrap-toggle): 1-row default, expandable lines ---

const pvState = (movesPerLine: string[][]): Partial<ClientState> => ({
  enabled: true,
  status: 'computing',
  fen: STARTPOS,
  settings: { ...DEFAULT_SETTINGS, multipleLines: movesPerLine.length },
  eval: {
    depth: 12,
    nodes: 100,
    millis: 10,
    pvs: movesPerLine.map((moves, i) => ({ score: { cp: 30 - i * 10 }, moves })),
  },
});

test('pv lines are collapsed to one row by default with a wrap toggle', () => {
  const { host, panel } = makePanel();
  panel.update(state(pvState([['e2e4', 'e7e5'], ['d2d4', 'd7d5']])), 'white');
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.classList.contains('pv--nowrap'), 'line should start collapsed');
    assert.ok(row.querySelector('.pv-wrap-toggle'), 'collapsed line still shows the toggle');
  }
});

test('clicking the wrap toggle expands the line and reports the new set', () => {
  const { host, panel, wraps, clicks } = makePanel();
  panel.update(state(pvState([['e2e4', 'e7e5'], ['d2d4', 'd7d5']])), 'white');
  const rows = [...host.querySelectorAll<HTMLElement>('.pv')];
  // hover a move first: a toggle click must not also play the line
  fire(rows[0]!.querySelector('.pv-san')!, 'mouseover');
  fire(rows[0]!.querySelector('.pv-wrap-toggle')!, 'click');
  assert.equal(rows[0]!.classList.contains('pv--nowrap'), false, 'line expands');
  assert.equal(rows[1]!.classList.contains('pv--nowrap'), true, 'other lines stay collapsed');
  assert.equal(wraps.length, 1);
  assert.deepEqual([...wraps[0]!], [0]);
  assert.deepEqual(clicks, [], 'toggle click must not play moves');
  // second click collapses it again
  fire(rows[0]!.querySelector('.pv-wrap-toggle')!, 'click');
  assert.ok(rows[0]!.classList.contains('pv--nowrap'));
  assert.deepEqual([...wraps[1]!], []);
});

test('expanded lines stay expanded across engine re-renders', () => {
  const { host, panel } = makePanel();
  panel.update(state(pvState([['e2e4', 'e7e5'], ['d2d4', 'd7d5']])), 'white');
  fire(host.querySelectorAll<HTMLElement>('.pv')[0]!.querySelector('.pv-wrap-toggle')!, 'click');
  // new evals / played moves rebuild the rows; expansion must survive
  panel.update(state(pvState([['e2e4', 'c7c5'], ['d2d4', 'e7e6']])), 'white');
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows[0]!.classList.contains('pv--nowrap'), false);
  assert.equal(rows[1]!.classList.contains('pv--nowrap'), true);
});

test('setExpandedLines installs persisted expansion (restart path)', () => {
  const { host, panel } = makePanel();
  panel.setExpandedLines(new Set([1]));
  panel.update(state(pvState([['e2e4', 'e7e5'], ['d2d4', 'd7d5'], ['c2c4', 'c7c5']])), 'white');
  const rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows[0]!.classList.contains('pv--nowrap'), true);
  assert.equal(rows[1]!.classList.contains('pv--nowrap'), false);
  assert.equal(rows[2]!.classList.contains('pv--nowrap'), true);
});

test('layout-editor template shows five expanded lines and restores live state', () => {
  const { host, panel, wraps } = makePanel();
  panel.setExpandedLines(new Set([1]));
  panel.update(state(pvState([['e2e4', 'e7e5'], ['d2d4', 'd7d5']])), 'white');

  panel.setTemplate(true);
  let rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 5, 'the maximum five PV rows are shown');
  for (const row of rows) {
    assert.equal(
      row.classList.contains('pv--nowrap'),
      false,
      'every template row is expanded (worst-case height)',
    );
  }
  assert.deepEqual(wraps, [], 'the template never persists a line-count change');

  // A running engine keeps updating; the template stays put meanwhile.
  panel.update(state(pvState([['d2d4']])), 'white');
  rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 5, 'live updates do not shrink the template while editing');

  panel.setTemplate(false);
  rows = [...host.querySelectorAll('.pv')];
  assert.equal(rows.length, 1, 'the live snapshot is restored on exit');
  assert.equal(rows[0]!.classList.contains('pv--nowrap'), true);
});

test('refreshEngines rebuilds the engine select after configured engines change', () => {
  const { host, panel } = makePanel();
  const select = host.querySelector<HTMLSelectElement>('select[data-setting="engineId"]')!;
  assert.ok(select);
  assert.deepEqual([...select.options].map(option => option.value), ['']);
  assert.equal(select.options[0]!.textContent, 'No engine configured');
  assert.equal(select.options[0]!.disabled, true);
  try {
    setConfiguredEngines([
      {
        id: 'engine-1',
        label: 'TestFish 19',
        executablePath: '/opt/testfish',
        detectedVersion: '19',
      },
    ]);
    panel.refreshEngines();
    assert.deepEqual(
      [...select.options].map(option => option.value),
      ['configured:engine-1'],
    );
    assert.equal(select.options[0]!.textContent, 'TestFish 19');
  } finally {
    setConfiguredEngines([]);
    panel.refreshEngines();
  }
  assert.deepEqual(
    [...select.options].map(option => option.value),
    [''],
  );
});
