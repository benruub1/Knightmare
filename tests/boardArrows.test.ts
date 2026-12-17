import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  combineArrowLayers,
  explorerArrows,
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

test('combineArrowLayers: toggles are independent and order is stable', () => {
  const engine = [{ orig: 'e2', dest: 'e4', brush: 'paleBlue' }] as const;
  const explorer = [{ orig: 'd2', dest: 'd4', brush: 'paleGreen' }] as const;
  const theory = [{ orig: 'g1', dest: 'f3', brush: 'yellow' }] as const;

  assert.deepEqual(
    combineArrowLayers({ engine: true, explorer: true, theory: true }, engine, explorer, theory).map(
      shape => shape.orig,
    ),
    ['e2', 'd2', 'g1'],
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
    ['e2', 'g1'],
  );
  assert.deepEqual({ ...DEFAULT_ARROW_LAYERS }, { engine: true, explorer: true, theory: false });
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
