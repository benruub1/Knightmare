// Live and the engine switch are independent controls: Live decides whether
// engine output reaches the shared graph, while the switch owns the engine
// lifecycle. These source-level assertions guard the wiring in main.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(`${process.cwd()}/src/main.ts`, 'utf8');

const block = (start: string, end: string): string => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing block start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing block end after ${start}`);
  return source.slice(from, to);
};

test('toggling Live never enables or disables the engine', () => {
  const setLive = block('const setLiveEnabled =', '\n};');
  assert.doesNotMatch(setLive, /engine\.(enable|disable)\(/);
  assert.match(setLive, /adoptLiveState|analyseCurrent/);
});

test('the engine switch owns engine lifecycle and persists its state', () => {
  const toggle = block('onToggle(enabled) {', '\n  },');
  assert.match(toggle, /localStorage\.setItem/);
  assert.match(toggle, /engine\.enable\(\)/);
  assert.match(toggle, /engine\.disable\(\)/);
});

test('live checkpoints are ignored while Live is off', () => {
  const handler = block('function handleLiveEngineState', '\n}');
  assert.match(handler, /if \(!app \|\| !liveEnabled\) return;/);
});

test('full-game analysis does not toggle the engine as a side effect', () => {
  const finish = block('const finishGameAnalysis =', '\n};');
  assert.doesNotMatch(finish, /engine\.(enable|disable)\(/);
  assert.match(finish, /engine\.getState\(\)\.enabled/);
});

test('board navigation auto-analyses whenever the engine itself is on', () => {
  const redraw = block('const redraw = (): void => {', '\n};');
  assert.match(redraw, /engine\.getState\(\)\.enabled/);
  assert.doesNotMatch(redraw, /liveEnabled && !pipelineRunning/);
});
