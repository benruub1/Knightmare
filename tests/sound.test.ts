// Pure pieces of the sound engine: the SAN-driven layering rule and the
// global gate (lila's throttle(100, play): immediate first call, single
// latest-call-wins trailing call while the delay runs).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSoundGate, soundsForSan, type SoundName } from '../src/sound';

test('soundsForSan follows the lila rule (capture on x, mate/check layered)', () => {
  assert.deepEqual(soundsForSan('e4'), ['move']);
  assert.deepEqual(soundsForSan('exd5'), ['capture']);
  assert.deepEqual(soundsForSan('Qh5+'), ['move', 'check']);
  assert.deepEqual(soundsForSan('Bxf7+'), ['capture', 'check']);
  assert.deepEqual(soundsForSan('Qxf7#'), ['capture', 'checkmate']);
  assert.deepEqual(soundsForSan('Nf3#'), ['move', 'checkmate']);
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
  gate('check', 0.5);
  assert.deepEqual(played, [['move', 1]]);

  // trailing fires at the end of the delay window (80ms remaining when the
  // first inner call queued it) with the latest request
  now = 100;
  return new Promise<void>(resolve => {
    setTimeout(() => {
      assert.deepEqual(played, [
        ['move', 1],
        ['check', 0.5],
      ]);

      // after the window has fully elapsed a fresh call fires immediately
      now = 500;
      gate('capture');
      assert.deepEqual(played[played.length - 1], ['capture', 1]);
      resolve();
    }, 120);
  });
});
