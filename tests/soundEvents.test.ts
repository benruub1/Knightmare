// soundEvents.ts: the single list of configurable events and the rules for
// custom audio files. Preferences and Settings → Sound share these values.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_SOUND_VOLUME,
  SOUND_EVENTS,
  SOUND_NAMES,
  defaultSoundVolumes,
  emptyCustomSounds,
  isSoundDataUrl,
  isSupportedSoundFile,
} from '../src/soundEvents';

test('every configurable event has a unique name and label', () => {
  assert.deepEqual(
    SOUND_EVENTS.map(event => event.name),
    ['move', 'capture', 'castling', 'enPassant', 'promotion', 'check', 'checkmate'],
  );
  assert.equal(new Set(SOUND_EVENTS.map(event => event.name)).size, SOUND_EVENTS.length);
  assert.equal(new Set(SOUND_EVENTS.map(event => event.label)).size, SOUND_EVENTS.length);
  assert.deepEqual(SOUND_NAMES, SOUND_EVENTS.map(event => event.name));
});

test('default volumes and custom cues cover every event', () => {
  const volumes = defaultSoundVolumes();
  const custom = emptyCustomSounds();
  for (const name of SOUND_NAMES) {
    assert.equal(volumes[name], DEFAULT_SOUND_VOLUME);
    assert.equal(custom[name], '');
  }
});

test('custom files accept ogg, wav and mp3 case-insensitively', () => {
  for (const file of ['move.ogg', 'capture.WAV', 'check.mp3', 'mate.Mp3']) {
    assert.equal(isSupportedSoundFile(file), true, file);
  }
  for (const file of ['move.flac', 'move.ogg.txt', 'sound', 'move.ogg.exe']) {
    assert.equal(isSupportedSoundFile(file), false, file);
  }
});

test('only data URLs count as persisted custom audio', () => {
  assert.equal(isSoundDataUrl('data:audio/ogg;base64,AAAA'), true);
  assert.equal(isSoundDataUrl('data:application/ogg;base64,AAAA'), true);
  assert.equal(isSoundDataUrl('https://example.com/move.ogg'), false);
  assert.equal(isSoundDataUrl(''), false);
  assert.equal(isSoundDataUrl(42), false);
});
