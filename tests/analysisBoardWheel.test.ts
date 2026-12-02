// Analysis board wheel navigation: lila-style stepwise scrolling over the
// board. Uses a real App (chessground in jsdom) so variation navigation and
// the side effects of a jump are exercised through the same path as arrows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { App } from '../src/app';
import { bindBoardWheel, stepwiseScroll } from '../src/analysisBoardWheel';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
const win = dom.window;
const doc = win.document;

for (const key of [
  'document', 'HTMLElement', 'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent',
  'getComputedStyle', 'DOMRect', 'WheelEvent',
] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = win[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = doc;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
if (!win.devicePixelRatio) Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });
Object.defineProperty(win.Element.prototype, 'getBoundingClientRect', {
  configurable: true,
  value: () => ({ width: 800, height: 800, left: 0, top: 0, right: 800, bottom: 800, x: 0, y: 0, toJSON: () => ({}) }),
});

const boardHost = (): HTMLElement => {
  const host = doc.createElement('div');
  host.className = 'analyse__board';
  const board = doc.createElement('cg-board');
  host.append(board);
  doc.body.append(host);
  return host;
};

const wheel = (target: EventTarget, deltaY: number, ctrlKey = false): WheelEvent => {
  const event = new win.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, deltaMode: 0, ctrlKey });
  target.dispatchEvent(event);
  return event;
};

const navigation = () => {
  const steps: string[] = [];
  return {
    steps,
    next: () => steps.push('next'),
    prev: () => steps.push('prev'),
  };
};

test('wheel down advances one move, wheel up goes back one', () => {
  const host = boardHost();
  const nav = navigation();
  bindBoardWheel(host, nav);
  const board = host.querySelector('cg-board')!;

  const down = wheel(board, 120);
  assert.equal(down.defaultPrevented, true, 'handled wheel does not scroll the page');
  wheel(board, -120);
  assert.deepEqual(nav.steps, ['next', 'prev']);
  host.remove();
});

test('trackpad deltas accumulate; ctrl-wheel and non-board targets keep scrolling', () => {
  const host = boardHost();
  const nav = navigation();
  bindBoardWheel(host, nav);
  const board = host.querySelector('cg-board')!;

  for (let i = 0; i < 2; i += 1) assert.equal(wheel(board, 4).defaultPrevented, true);
  assert.deepEqual(nav.steps, [], 'tiny deltas do not step yet');
  wheel(board, 4);
  assert.deepEqual(nav.steps, ['next'], 'one step once the threshold is crossed');

  const zoom = wheel(board, 120, true);
  assert.equal(zoom.defaultPrevented, false, 'ctrl-wheel is left alone');
  assert.deepEqual(nav.steps, ['next']);

  const overlay = doc.createElement('div');
  overlay.className = 'promotion-selection';
  host.append(overlay);
  const overOverlay = wheel(overlay, 120);
  assert.equal(overOverlay.defaultPrevented, false, 'non-board elements scroll normally');
  assert.deepEqual(nav.steps, ['next']);

  const outside = wheel(doc.body, 120);
  assert.equal(outside.defaultPrevented, false, 'scrolling outside the board is untouched');
  assert.deepEqual(nav.steps, ['next']);
  host.remove();
});

test('binding twice does not register a duplicate wheel listener', () => {
  const host = boardHost();
  const nav = navigation();
  bindBoardWheel(host, nav);
  bindBoardWheel(host, nav);
  wheel(host.querySelector('cg-board')!, 120);
  assert.deepEqual(nav.steps, ['next'], 'one event, one step');
  assert.equal(host.dataset.boardWheelBound, 'true');
  host.remove();
});

test('wheel navigation follows the current path inside a variation', () => {
  const host = boardHost();
  const pgn = '[Event "Variation"]\n[White "A"]\n[Black "B"]\n[Result "*"]\n\n1. e4 e5 (1... c5 2. Nf3) 2. Nf3 Nc6 *';
  let jumps = 0;
  const app = new App(host, { onJump: () => { jumps += 1; }, onError: () => {} }, pgn);
  bindBoardWheel(host, { next: () => app.next(), prev: () => app.prev() });

  // Enter the sideline after 1. e4: children[1] is 1... c5.
  const afterE4 = app.tree.nodeAtPath('').children[0];
  const variation = afterE4.children[1];
  assert.ok(variation, 'the PGN has a sideline');
  const variationPath = afterE4.id + variation.id;

  app.jump(variationPath as typeof app.path);
  assert.equal(app.path, variationPath, 'the variation node is selected');
  assert.equal(app.node.san, 'c5');
  const jumpsBefore = jumps;
  wheel(host.querySelector('cg-board')!, 120);
  assert.notEqual(app.path, variationPath, 'wheel down advanced inside the variation');
  assert.equal(app.node.san, 'Nf3', 'the sideline continuation was used, not the mainline');
  assert.equal(jumps, jumpsBefore + 1, 'navigation went through the normal jump path');

  wheel(host.querySelector('cg-board')!, -120);
  assert.equal(app.path, variationPath, 'wheel up returns to the selected variation node');
});

test('board mouse interactions are unaffected by the wheel listener', () => {
  const host = boardHost();
  const nav = navigation();
  bindBoardWheel(host, nav);
  const board = host.querySelector('cg-board')!;
  const events: string[] = [];
  for (const type of ['mousedown', 'mouseup', 'click']) {
    board.addEventListener(type, () => events.push(type));
  }
  board.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  board.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
  board.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(events, ['mousedown', 'mouseup', 'click']);
  assert.deepEqual(nav.steps, [], 'mouse interaction is not treated as navigation');
  host.remove();
});

test('stepwiseScroll uses one step per gesture crossing', () => {
  const nav = navigation();
  const onWheel = stepwiseScroll(
    event => (event.deltaY > 0 ? nav.next() : nav.prev()),
    () => false,
  );
  onWheel(new win.WheelEvent('wheel', { deltaY: 6, deltaMode: 0, cancelable: true }));
  onWheel(new win.WheelEvent('wheel', { deltaY: 6, deltaMode: 0, cancelable: true }));
  assert.deepEqual(nav.steps, ['next']);
  // Line-mode wheel events (Firefox) step once per notch.
  onWheel(new win.WheelEvent('wheel', { deltaY: -3, deltaMode: 1, cancelable: true }));
  assert.deepEqual(nav.steps, ['next', 'prev']);
});
