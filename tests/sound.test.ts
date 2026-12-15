// Pure pieces of the sound engine: the SAN-driven move/capture cue and the
// global gate (lila's throttle(100, play): immediate first call, single
// latest-call-wins trailing call while the delay runs).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSoundGate, soundsForSan, type SoundName } from '../src/sound';

test('soundsForSan chooses move or capture and ignores check/mate suffixes', () => {
  assert.deepEqual(soundsForSan('e4'), ['move']);
  assert.deepEqual(soundsForSan('exd5'), ['capture']);
  assert.deepEqual(soundsForSan('Qh5+'), ['move']);
  assert.deepEqual(soundsForSan('Bxf7+'), ['capture']);
  assert.deepEqual(soundsForSan('Qxf7#'), ['capture']);
  assert.deepEqual(soundsForSan('Nf3#'), ['move']);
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
