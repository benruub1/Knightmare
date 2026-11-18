// engineArrows.ts: PV→arrow mapping, lila's paleBlue/paleGrey styling,
// dedupe by endpoints, and stale-by-default fen guard.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ClientState } from '../src/engineClient';
import { DEFAULT_SETTINGS } from '../src/engineClient';
import { engineArrows, povDiff, secondaryLineWidth } from '../src/engineArrows';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const state = (patch: Partial<ClientState>): ClientState => ({
  status: 'computing',
  enabled: true,
  settings: { ...DEFAULT_SETTINGS },
  fen: START_FEN,
  eval: {
    depth: 10,
    nodes: 1000,
    millis: 10,
    pvs: [
      { score: { cp: 40 }, moves: ['e2e4', 'e7e5'] },
      { score: { cp: 35 }, moves: ['d2d4', 'd7d5'] },
      { score: { cp: -20 }, moves: ['f2f3'] },
    ],
  },
  ...patch,
});

test('povDiff: white better by 0.2×2 → 0.2; black perspective flips sign', () => {
  // winningChances(cp=400)≈+0.74, winningChances(cp=0)=0 → diff≈0.37
  const d = povDiff('w', { cp: 400 }, { cp: 0 });
  assert.ok(d > 0.2 && d < 0.4, `expected ~0.37, got ${d}`);
  // reversed order gives negative
  assert.ok(povDiff('w', { cp: 0 }, { cp: 400 }) < 0);
  // black to move: from black's view, higher white-CP is WORSE for black
  const dB = povDiff('b', { cp: 400 }, { cp: 0 });
  assert.ok(dB < 0, `expected negative for black POV, got ${dB}`);
});

test('secondaryLineWidth: lila formula, clamped 2..12', () => {
  assert.equal(secondaryLineWidth(0), 12); // tie → full width
  assert.equal(secondaryLineWidth(0.1), 7); // round(12 - 5) = 7
  assert.equal(secondaryLineWidth(0.2), 2); // round(12 - 10) = 2
  assert.equal(secondaryLineWidth(0.5), 2); // clamped low
  assert.equal(secondaryLineWidth(-0.5), 12); // clamped high
});

test('engineArrows: best move gets paleBlue, secondaries paleGrey with width', () => {
  const shapes = engineArrows(state({ settings: { ...DEFAULT_SETTINGS, multipleArrows: 3 } }), START_FEN);
  assert.equal(shapes.length, 3);
  // best: paleBlue, no modifiers
  assert.equal(shapes[0]!.orig, 'e2');
  assert.equal(shapes[0]!.dest, 'e4');
  assert.equal(shapes[0]!.brush, 'paleBlue');
  assert.equal(shapes[0]!.modifiers, undefined);
  // second: paleGrey, width from lila formula
  assert.equal(shapes[1]!.brush, 'paleGrey');
  const shift1 = povDiff('w', { cp: 40 }, { cp: 35 });
  assert.equal(shapes[1]!.modifiers?.lineWidth, secondaryLineWidth(shift1));
  // third: paleGrey
  assert.equal(shapes[2]!.brush, 'paleGrey');
});

test('engineArrows: count = 0 → no arrows; count clips to available pvs', () => {
  assert.equal(engineArrows(state({ settings: { ...DEFAULT_SETTINGS, multipleArrows: 0 } }), START_FEN).length, 0);
  assert.equal(engineArrows(state({ settings: { ...DEFAULT_SETTINGS, multipleArrows: 5 } }), START_FEN).length, 3);
});

test('engineArrows: dedupes pvs sharing the same first move (top wins)', () => {
  const s = state({
    settings: { ...DEFAULT_SETTINGS, multipleArrows: 3 },
    eval: {
      depth: 10,
      nodes: 100,
      millis: 1,
      pvs: [
        { score: { cp: 40 }, moves: ['e2e4'] },
        { score: { cp: 38 }, moves: ['e2e4'] }, // same endpoint as top — skip
        { score: { cp: 20 }, moves: ['d2d4'] },
      ],
    },
  });
  const shapes = engineArrows(s, START_FEN);
  assert.equal(shapes.length, 2);
  assert.deepEqual(shapes.map(x => `${x.orig}${x.dest}`), ['e2e4', 'd2d4']);
});

test('engineArrows: stale-by-default — fen mismatch, disabled, or missing eval → no arrows', () => {
  const otherFen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  assert.equal(engineArrows(state({ settings: { ...DEFAULT_SETTINGS, multipleArrows: 3 } }), otherFen).length, 0);
  assert.equal(engineArrows(state({ enabled: false, settings: { ...DEFAULT_SETTINGS, multipleArrows: 3 } }), START_FEN).length, 0);
  assert.equal(engineArrows(state({ eval: undefined }), START_FEN).length, 0);
  assert.equal(engineArrows(state({ fen: undefined }), START_FEN).length, 0);
});

test('engineArrows: black to move flips povDiff sign for secondary widths', () => {
  const blackFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1';
  const s = state({
    fen: blackFen,
    settings: { ...DEFAULT_SETTINGS, multipleArrows: 2 },
    eval: {
      depth: 10,
      nodes: 100,
      millis: 1,
      pvs: [
        { score: { cp: 40 }, moves: ['e7e5'] },
        { score: { cp: 35 }, moves: ['d7d5'] },
      ],
    },
  });
  const shapes = engineArrows(s, blackFen);
  assert.equal(shapes.length, 2);
  const shift = povDiff('b', { cp: 40 }, { cp: 35 }); // negative for black POV
  assert.ok(shift < 0);
  // negative shift → width > 12 → clamped to 12
  assert.equal(shapes[1]!.modifiers?.lineWidth, 12);
});

test('engineArrows: invalid/non-uci first move is skipped', () => {
  const s = state({
    settings: { ...DEFAULT_SETTINGS, multipleArrows: 2 },
    eval: {
      depth: 10,
      nodes: 100,
      millis: 1,
      pvs: [
        { score: { cp: 40 }, moves: ['garbage'] },
        { score: { cp: 35 }, moves: ['d2d4'] },
      ],
    },
  });
  const shapes = engineArrows(s, START_FEN);
  assert.equal(shapes.length, 1);
  assert.equal(shapes[0]!.brush, 'paleGrey'); // promoted to "second" slot
});
