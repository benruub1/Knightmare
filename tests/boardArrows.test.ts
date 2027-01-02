import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  combineArrowLayers,
  explorerArrows,
  explorerLineWidth,
  openingTheoryArrows,
  loadArrowLayers,
  saveArrowLayers,
  DEFAULT_ARROW_LAYERS,
} from '../src/boardArrows';

test('explorerArrows: every continuation becomes a paleGreen arrow', () => {
  const shapes = explorerArrows([
    { uci: 'e2e4' },
    { uci: 'd2d4' },
    { uci: 'e7e8q' },
  ]);
  assert.deepEqual(
    shapes.map(shape => `${shape.orig}${shape.dest}:${shape.brush}`),
    ['e2e4:paleGreen', 'd2d4:paleGreen', 'e7e8:paleGreen'],
  );
});

test('explorerArrows: width follows the game count, colour never changes', () => {
  const shapes = explorerArrows([
    { uci: 'e2e4', games: 100 },
    { uci: 'd2d4', games: 50 },
    { uci: 'g1f3', games: 10 },
    { uci: 'b1c3', games: 1 },
  ]);
  assert.deepEqual(
    shapes.map(shape => shape.modifiers?.lineWidth),
    [12, 7, 3, 2],
    'the most frequent move is widest; rarer moves shrink like engine secondaries',
  );
  assert.ok(shapes.every(shape => shape.brush === 'paleGreen'), 'smaller arrows keep the same colour');
  assert.equal(explorerLineWidth(100, 100), 12);
  assert.equal(explorerLineWidth(50, 100), 7);
  assert.equal(explorerLineWidth(1, 100), 2);
  assert.equal(explorerLineWidth(0, 0), 12);
});

test('explorerArrows: skips malformed UCI and duplicate endpoints', () => {
  const shapes = explorerArrows([
    { uci: 'garbage' },
    { uci: 'e2e4' },
    { uci: 'e2e4' },
    { uci: 'e2e4q' },
  ]);
  assert.deepEqual(
    shapes.map(shape => `${shape.orig}${shape.dest}`),
    ['e2e4'],
  );
});

test('opening theory is an empty layer placeholder', () => {
  assert.deepEqual(openingTheoryArrows(), []);
});

test('combineArrowLayers: toggles are independent and paint order is theory, explorer, engine', () => {
  const engine = [{ orig: 'e2', dest: 'e4', brush: 'paleBlue' }] as const;
  const explorer = [{ orig: 'd2', dest: 'd4', brush: 'paleGreen' }] as const;
  const theory = [{ orig: 'g1', dest: 'f3', brush: 'paleYellow' }] as const;

  // Chessground paints in array order: theory first (bottom), then
  // explorer, then engine (top) — always, regardless of arrival order.
  assert.deepEqual(
    combineArrowLayers({ engine: true, explorer: true, theory: true }, engine, explorer, theory).map(
      shape => shape.orig,
    ),
    ['g1', 'd2', 'e2'],
  );
  assert.deepEqual(
    combineArrowLayers({ engine: false, explorer: true, theory: false }, engine, explorer, theory).map(
      shape => shape.orig,
    ),
    ['d2'],
  );
  assert.deepEqual(
    combineArrowLayers({ engine: true, explorer: false, theory: true }, engine, explorer, theory).map(
      shape => shape.orig,
    ),
    ['g1', 'e2'],
  );
  assert.deepEqual({ ...DEFAULT_ARROW_LAYERS }, { engine: true, explorer: true, theory: false });
});

test('combineArrowLayers: overlapping arrows all stay, stacked theory, explorer, engine', () => {
  const engine = [{ orig: 'e2', dest: 'e4', brush: 'paleBlue' }] as const;
  const explorer = [
    { orig: 'e2', dest: 'e4', brush: 'paleGreen' },
    { orig: 'd2', dest: 'd4', brush: 'paleGreen' },
  ] as const;
  const theory = [
    { orig: 'e2', dest: 'e4', brush: 'paleYellow' },
    { orig: 'd2', dest: 'd4', brush: 'paleYellow' },
  ] as const;
  const combined = combineArrowLayers(
    { engine: true, explorer: true, theory: true },
    engine,
    explorer,
    theory,
  );
  assert.deepEqual(
    combined.map(shape => `${shape.orig}${shape.dest}:${shape.brush}`),
    [
      'e2e4:paleYellow',
      'd2d4:paleYellow',
      'e2e4:paleGreen',
      'd2d4:paleGreen',
      'e2e4:paleBlue',
    ],
    'underlying arrows remain visible through the transparent layers above them',
  );
});

test('arrow layer toggles persist and restore per layer', () => {
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  assert.deepEqual(loadArrowLayers(store), DEFAULT_ARROW_LAYERS, 'defaults when nothing is stored');

  saveArrowLayers(store, { engine: true, explorer: false, theory: true });
  assert.deepEqual(loadArrowLayers(store), { engine: true, explorer: false, theory: true });

  // Invalid values fall back per layer instead of dropping the whole selection.
  data.set('analysis.arrow-layers', '{"engine":false,"explorer":"yes","theory":true}');
  assert.deepEqual(loadArrowLayers(store), { engine: false, explorer: true, theory: true });
  data.set('analysis.arrow-layers', 'not json');
  assert.deepEqual(loadArrowLayers(store), DEFAULT_ARROW_LAYERS);
});
