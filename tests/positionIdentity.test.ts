import assert from 'node:assert/strict';
import { test } from 'node:test';

import { positionKeyFromFen, samePosition } from '../src/analysis/positionIdentity';

test('position identity ignores halfmove and fullmove clocks', () => {
  const a = positionKeyFromFen('8/8/8/8/8/4k3/4P3/4K3 w - - 0 42');
  const b = positionKeyFromFen('8/8/8/8/8/4k3/4P3/4K3 w - - 17 99');
  assert.equal(a, b);
  assert.equal(samePosition(a, b), true);
});

test('position identity includes placement, side to move, castling, and en passant', () => {
  const base = positionKeyFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.notEqual(base, positionKeyFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1'));
  assert.notEqual(base, positionKeyFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w Kkq - 0 1'));
  assert.notEqual(base, positionKeyFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq e3 0 1'));
  assert.notEqual(base, positionKeyFromFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1'));
});

test('castling rights are canonicalized independent of FEN field order', () => {
  const a = positionKeyFromFen('8/8/8/8/8/8/8/4K2R w Kq - 0 1');
  const b = positionKeyFromFen('8/8/8/8/8/8/8/4K2R w qK - 0 1');
  assert.equal(a, b);
});

test('invalid FENs are rejected rather than producing unstable keys', () => {
  assert.throws(() => positionKeyFromFen('not a fen'));
  assert.throws(() => positionKeyFromFen('8/8/8/8/8/8/8/4K3 x - - 0 1'));
});
