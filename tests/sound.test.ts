// Pure pieces of the sound engine: the SAN/FEN-driven event classification and
// the global gate (lila's throttle(100, play): immediate first call, single
// latest-call-wins trailing call while the delay runs).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSoundGate,
  moveSoundName,
  soundsForMove,
  soundsForSan,
  type SoundName,
} from '../src/sound';

test('quiet and capturing moves pick their primary cue', () => {
  assert.deepEqual(soundsForMove({ san: 'e4' }), ['move']);
  assert.deepEqual(soundsForMove({ san: 'exd5' }), ['capture']);
  assert.equal(moveSoundName({ san: 'Nf3' }), 'move');
  assert.equal(moveSoundName({ san: 'Nxf3' }), 'capture');
});

test('check and checkmate follow the primary cue', () => {
  assert.deepEqual(soundsForMove({ san: 'Qh5+' }), ['move', 'check']);
  assert.deepEqual(soundsForMove({ san: 'Bxf7+' }), ['capture', 'check']);
  assert.deepEqual(soundsForMove({ san: 'Qxf7#' }), ['capture', 'checkmate']);
  assert.deepEqual(soundsForMove({ san: 'Nf3#' }), ['move', 'checkmate']);
});

test('castling and promotion have their own cue', () => {
  assert.deepEqual(soundsForMove({ san: 'O-O' }), ['castling']);
  assert.deepEqual(soundsForMove({ san: '0-0-0' }), ['castling']);
  assert.deepEqual(soundsForMove({ san: 'O-O-O+' }), ['castling', 'check']);
  assert.deepEqual(soundsForMove({ san: 'e8=Q' }), ['promotion']);
  assert.deepEqual(soundsForMove({ san: 'exd8=Q+' }), ['promotion', 'check']);
  // A promotion capture is more specific than the capture it contains.
  assert.equal(moveSoundName({ san: 'exd8=Q' }), 'promotion');
  // Some imported SAN omits '='; the five-character UCI still identifies it.
  assert.equal(moveSoundName({ san: 'e8Q', uci: 'e7e8q' }), 'promotion');
});

test('en passant is recognised from the parent FEN and UCI', () => {
  const fenBefore = 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3';
  assert.deepEqual(soundsForMove({ san: 'exd6', uci: 'e5d6', fenBefore }), ['enPassant']);

  // The same SAN without position context reads as an ordinary capture.
  assert.deepEqual(soundsForSan('exd6'), ['capture']);

  // A pawn capture onto an occupied square is not en passant.
  const occupied = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  assert.deepEqual(soundsForMove({ san: 'exd5', uci: 'e4d5', fenBefore: occupied }), ['capture']);

  // A malformed parent FEN never throws; it falls back to capture.
  assert.deepEqual(
    soundsForMove({ san: 'exd6', uci: 'e5d6', fenBefore: 'not a fen' }),
    ['capture'],
  );
});

test('gate: first call fires immediately, later calls collapse to one trailing latest', () => {
  const played: [SoundName, number][] = [];
  let now = 0;
  const gate = createSoundGate((name, volume) => played.push([name, volume]), 100, () => now);

  gate('move');
  assert.deepEqual(played, [['move', 1]]);

  // requests inside the delay collapse; only the latest survives
  now = 20;
  gate('capture');
  now = 50;
  gate('move', 0.5);
  assert.deepEqual(played, [['move', 1]]);

  // trailing fires at the end of the delay window (80ms remaining when the
  // first inner call queued it) with the latest request
  now = 100;
  return new Promise<void>(resolve => {
    setTimeout(() => {
      assert.deepEqual(played, [
        ['move', 1],
        ['move', 0.5],
      ]);

      // after the window has fully elapsed a fresh call fires immediately
      now = 500;
      gate('capture');
      assert.deepEqual(played[played.length - 1], ['capture', 1]);
      resolve();
    }, 120);
  });
});
