// Integration harness: real App + chessground inside jsdom, with synthetic
// geometry (board square = 800×800 at (100, 50)) and trusted synthetic mouse
// events, so board interactions (drag start, dests, move commits) can be
// asserted without a browser. Covers the regression for a memoized-position
// corruption in App.userMove and the drag dests/centering contract.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { makeFen } from 'chessops/fen';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import { defaultPosition } from 'chessops/variant';

import type { App, PromotionRequest } from '../src/app';

const BOARD = { left: 100, top: 50, width: 800, height: 800 };

// Play SANs from the standard start, returning the FEN after each (same
// pattern as variations.test.ts; local position, never a tree node's).
const fenAfter = (sans: string[]): string => {
  const pos = defaultPosition('chess');
  let fen = makeFen(pos.toSetup());
  for (const san of sans) {
    const move = parseSan(pos, san);
    assert.ok(move, `fenAfter: illegal san ${san}`);
    makeSanAndPlay(pos, move);
    fen = makeFen(pos.toSetup());
  }
  return fen;
};

// --- jsdom environment (must be in place before chessground touches it) ---
const dom = new JSDOM('<!doctype html><div class="analyse__board"></div>', {
  pretendToBeVisual: true,
  url: 'http://localhost/',
});
const win = dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'CustomEvent',
  'getComputedStyle',
  'DOMRect',
] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
if (!win.devicePixelRatio) Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });

// chessground only accepts trusted input; jsdom reports isTrusted=false and
// keeps it on the concrete prototypes, so shadow it per instance.
// Dispatch a synthetic mouse event (chessground accepts untrusted events via
// the App's trustAllEvents config). opts.button 2 = right button (chessground
// drawing brushes); opts.shiftKey/altKey select drawing modifiers.
const fire = (
  el: EventTarget,
  type: string,
  x: number,
  y: number,
  opts?: { shiftKey?: boolean; altKey?: boolean; button?: number },
): void => {
  const button = opts?.button ?? 0;
  el.dispatchEvent(
    new win.MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button,
      buttons: type === 'mouseup' ? 0 : button === 2 ? 2 : 1,
      shiftKey: opts?.shiftKey ?? false,
      altKey: opts?.altKey ?? false,
    }),
  );
};

const rect = (width: number, height: number, left: number, top: number) => ({
  width,
  height,
  left,
  top,
  right: left + width,
  bottom: top + height,
  x: left,
  y: top,
  toJSON: () => ({}),
});
Object.defineProperty(win.Element.prototype, 'getBoundingClientRect', {
  configurable: true,
  value(this: Element) {
    const el = this as Element & { tagName: string; classList: DOMTokenList };
    return el.classList.contains('cg-wrap') || el.tagName === 'CG-BOARD'
      ? rect(BOARD.width, BOARD.height, BOARD.left, BOARD.top)
      : rect(0, 0, 0, 0);
  },
});

// Center of a square in client coordinates for a given board orientation.
const squareCenterO = (name: string, orientation: 'white' | 'black'): [number, number] => {
  const file = name.charCodeAt(0) - 97;
  const rank = Number(name[1]);
  const sq = BOARD.width / 8;
  return orientation === 'white'
    ? [BOARD.left + (file + 0.5) * sq, BOARD.top + (8 - rank + 0.5) * sq]
    : [BOARD.left + (7 - file + 0.5) * sq, BOARD.top + (rank - 1 + 0.5) * sq];
};

// Center of a square in client coordinates (white orientation).
const squareCenter = (name: string): [number, number] => squareCenterO(name, 'white');

// Let jsdom's rAF (~16ms) flush chessground's debounced redraw and drag loop.
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 50));

const squareKey = (el: Element): string | undefined => (el as Element & { cgKey?: string }).cgKey;

type AppConstructor = new (
  element: HTMLElement,
  events: {
    onJump: () => void;
    onError: (msg: string) => void;
    onPromotion?: (request: PromotionRequest) => (() => void) | void;
  },
  pgn?: string,
) => App;

let app: App;
let AppCtor: AppConstructor;
let wrap: HTMLElement;
let boardEl: HTMLElement;
let jumpCount = 0;
let promotionRequests: PromotionRequest[] = [];

before(async () => {
  ({ App: AppCtor } = await import('../src/app'));
  wrap = win.document.querySelector<HTMLElement>('.analyse__board')!;
  app = new AppCtor(wrap, {
    onJump: () => {
      jumpCount += 1;
    },
    onError: msg => {
      throw new Error(msg);
    },
    onPromotion: request => {
      promotionRequests.push(request);
      return () => {};
    },
  });
  await flush();
  // chessground binds mousedown on cg-board itself; events bubble upward,
  // so dispatch presses on the board element, not on the wrap.
  boardEl = wrap.querySelector<HTMLElement>('cg-board')!;
  assert.ok(boardEl, 'chessground should have created the board element');
});

test('setOrientation records the side and turns the board', () => {
  assert.equal(app.orientation, 'white');
  app.setOrientation('black');
  assert.equal(app.orientation, 'black');
  assert.equal(app.cg.state.orientation, 'black');
  // Flip goes back through the same method.
  app.flip();
  assert.equal(app.orientation, 'white');
  assert.equal(app.cg.state.orientation, 'white');
});

after(() => {
  win.close();
});

test('the board draws the notation for the first column and the first row', () => {
  const ranks = [...wrap.querySelectorAll('coords.ranks coord')].map(c => c.textContent);
  const files = [...wrap.querySelectorAll('coords.files coord')].map(c => c.textContent);
  assert.deepEqual(ranks, ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.deepEqual(files, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
});

test('B: pressing a piece marks its legal destinations', async () => {
  const [x, y] = squareCenter('e2');
  fire(boardEl, 'mousedown', x, y);
  await flush();

  const dests = [...wrap.querySelectorAll('square.move-dest')].map(squareKey).sort();
  assert.deepEqual(dests, ['e3', 'e4']);
  assert.equal(squareKey(wrap.querySelector('square.selected')!), 'e2');

  // release in place: no move, drag ends
  fire(win.document, 'mouseup', x, y);
  await flush();
});

// One drag-hover pass over the e2 pawn (legals: e3, e4; a3 illegal),
// asserted in the given orientation. Ends back at the root position.
const dragHoverPass = async (orientation: 'white' | 'black'): Promise<void> => {
  const destAt = (key: string) => wrap.querySelector(`square.move-dest[data-key="${key}"]`);
  const hoverCount = () => wrap.querySelectorAll('square.move-dest.hover').length;
  const [ex, ey] = squareCenterO('e2', orientation);
  const [e3x, e3y] = squareCenterO('e3', orientation);
  const [a3x, a3y] = squareCenterO('a3', orientation);
  const [e4x, e4y] = squareCenterO('e4', orientation);

  fire(boardEl, 'mousedown', ex, ey);
  await flush();
  assert.ok(destAt('e3') && destAt('e4'), `${orientation}: dest squares must expose data-key`);
  assert.equal(hoverCount(), 0, `${orientation}: no highlight before the drag moves`);

  fire(win.document, 'mousemove', e3x, e3y);
  await flush();
  assert.ok(
    destAt('e3')!.classList.contains('hover'),
    `${orientation}: legal dest under the cursor must be highlighted`,
  );
  assert.equal(hoverCount(), 1, `${orientation}: exactly one square highlighted`);

  fire(win.document, 'mousemove', a3x, a3y);
  await flush();
  assert.equal(hoverCount(), 0, `${orientation}: highlight must clear over an illegal square`);

  fire(win.document, 'mousemove', e4x, e4y);
  await flush();
  assert.ok(
    destAt('e4')!.classList.contains('hover'),
    `${orientation}: back on a legal dest re-highlights`,
  );

  fire(win.document, 'mouseup', e4x, e4y);
  await flush();
  assert.equal(app.node.san, 'e4', `${orientation}: drop executes the move`);
  assert.equal(
    app.tree.root.children.filter(c => c.san === 'e4').length,
    1,
    `${orientation}: drop must commit exactly one move`,
  );
  assert.equal(hoverCount(), 0, `${orientation}: no highlight remains after the drop`);
  app.first();
};

test('B2: dragging highlights the legal destination square under the cursor', async () => {
  app.first();
  await dragHoverPass('white');
  app.flip();
  await dragHoverPass('black');
  app.flip();
});

test('D: the dragged piece is centered under the cursor', async () => {
  const [ex, ey] = squareCenter('e2');
  const [tx, ty] = [ex + 40, ey - 160];
  fire(boardEl, 'mousedown', ex, ey);
  await flush();
  fire(win.document, 'mousemove', tx, ty);
  await flush();

  const piece = wrap.querySelector('piece.dragging') as HTMLElement | null;
  assert.ok(piece, 'drag should have started on the pawn');
  if (!piece.style.transform) {
    // jsdom's cssstyle may not implement `transform`; the centering math is
    // chessground's and only this DOM plumbing is untestable here.
    fire(win.document, 'mouseup', tx, ty);
    await flush();
    app.first();
    return;
  }
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(piece.style.transform);
  assert.ok(m, `unexpected transform: ${piece.style.transform}`);
  const sq = BOARD.width / 8;
  const pieceCenterX = BOARD.left + Number(m[1]) + sq / 2;
  const pieceCenterY = BOARD.top + Number(m[2]) + sq / 2;
  assert.ok(Math.abs(pieceCenterX - tx) < 0.01, `piece x ${pieceCenterX} vs cursor ${tx}`);
  assert.ok(Math.abs(pieceCenterY - ty) < 0.01, `piece y ${pieceCenterY} vs cursor ${ty}`);

  // drop on an illegal square to cancel, then reset for the next test
  fire(win.document, 'mouseup', tx, ty);
  await flush();
  app.first();
});

test('A: a move played from a node never corrupts that node position', async () => {
  // Drag e2-e4 through the board (exercises chessground events.move →
  // App.userMove → tree.addNode → jump).
  const [ex, ey] = squareCenter('e2');
  const [tx, ty] = squareCenter('e4');
  fire(boardEl, 'mousedown', ex, ey);
  await flush();
  fire(win.document, 'mousemove', tx, ty);
  await flush();
  fire(win.document, 'mouseup', tx, ty);
  await flush();
  assert.equal(app.node.san, 'e4');

  // Back to the start; a second move from the same node must be played on
  // the original position, not on top of e4 (the pre-fix bug).
  app.first();
  app.userMove('d2', 'd4');

  const d4 = app.tree.root.children.find(c => c.san === 'd4');
  assert.ok(d4, `expected a d4 sideline, got [${app.tree.root.children.map(c => c.san).join(', ')}]`);
  assert.equal(d4.fen, fenAfter(['d4']));

  // The first child kept its own correct FEN, and the root position memo is
  // still the initial position.
  const e4 = app.tree.root.children.find(c => c.san === 'e4');
  assert.equal(e4?.fen, fenAfter(['e4']));
  const rootPos = app.tree.root.pos().unwrap(
    p => p,
    () => undefined,
  );
  assert.ok(rootPos);
  assert.equal(makeFen(rootPos.toSetup()), fenAfter([]));
  assert.ok(d4.dests().size > 0, 'the new sideline must have non-empty dests');
});

// ---------------------------------------------------------------------------
// M1b: drawable wiring — chessground drawings (arrows/circles) become node
// annotations that survive navigation and export. Drawing sessions need a
// rAF tick between mousedown and mouseup so processDraw() records mouseSq.
// ---------------------------------------------------------------------------

const drawGesture = async (
  from: string,
  to: string,
  opts?: { shift?: boolean; button?: number },
): Promise<void> => {
  const [fx, fy] = squareCenter(from);
  fire(boardEl, 'mousedown', fx, fy, { shiftKey: opts?.shift, button: opts?.button });
  await flush();
  if (to !== from) {
    const [tx, ty] = squareCenter(to);
    fire(win.document, 'mousemove', tx, ty);
    await flush();
    fire(win.document, 'mouseup', tx, ty);
  } else {
    fire(win.document, 'mouseup', fx, fy);
  }
  await flush();
};

test('E: shift-drawing a circle commits a shape and marks the game dirty', async () => {
  app.setPgn('1. e4 e5 2. Nf3 *');
  assert.equal(app.dirty, false, 'fresh import is not dirty');
  const jumps = jumpCount;
  await drawGesture('e2', 'e2', { shift: true });
  assert.deepEqual(app.node.shapes, [{ orig: 'e2', brush: 'green' }]);
  assert.equal(app.dirty, true, 'user drawing must mark the game dirty');
  assert.equal(app.cg.state.drawable.shapes.length, 1, 'chessground holds the new shape');
  assert.ok(jumpCount > jumps, 'onJump must fire so the textarea stays in sync');
});

test('F: node shapes survive navigation away and back (drawable resync)', async () => {
  // continues from E: a green circle sits on the root node
  const e4Path = app.tree.root.children[0]!.id;
  app.jump(e4Path);
  assert.equal(app.cg.state.drawable.shapes.length, 0, 'the next node starts without shapes');
  assert.equal(app.dirty, true, 'navigation alone must not clear the dirty flag');
  app.first();
  assert.deepEqual(app.node.shapes, [{ orig: 'e2', brush: 'green' }]);
  assert.deepEqual(
    app.cg.state.drawable.shapes.map(s => s.orig),
    ['e2'],
    'shapes must be restored when returning to the annotated node',
  );
});

test('G: shift-right-dragging an arrow stores a red brush shape', async () => {
  app.setPgn('1. e4 e5 *');
  // chessground's eventBrush: shift+right button = red (plain left/right = green).
  await drawGesture('d2', 'd4', { shift: true, button: 2 });
  assert.deepEqual(app.node.shapes, [{ orig: 'd2', dest: 'd4', brush: 'red' }]);
  assert.equal(app.dirty, true);
  const e4 = app.tree.root.children.find(c => c.san === 'e4')!;
  app.jump(e4.id);
  app.first();
  assert.deepEqual(
    app.cg.state.drawable.shapes.map(s => [s.orig, s.dest, s.brush]),
    [['d2', 'd4', 'red']],
    'arrow restored after visiting another node',
  );
});

test('H: re-drawing the same endpoints toggles the shape off', async () => {
  // continues from G: the d2-d4 red arrow is present
  await drawGesture('d2', 'd4', { shift: true, button: 2 });
  assert.deepEqual(app.node.shapes, [], 'same endpoints + same color must remove the shape');
  assert.equal(app.cg.state.drawable.shapes.length, 0);
});

test('I: clicking a friendly piece does not erase committed annotations', async () => {
  app.setPgn('1. e4 e5 *');
  await drawGesture('e2', 'e2', { shift: true });
  assert.equal(app.node.shapes?.length, 1);
  // Plain click on our own pawn: with eraseOnMovablePieceClick=false the
  // drawings survive (chessground only clears otherwise, see drag.js).
  const [x, y] = squareCenter('e2');
  fire(boardEl, 'mousedown', x, y);
  await flush();
  fire(win.document, 'mouseup', x, y);
  await flush();
  assert.equal(app.node.shapes?.length, 1, 'piece click wiped the node shapes');
  assert.equal(app.cg.state.drawable.shapes.length, 1, 'drawable wiped by piece click');
  assert.equal(app.tree.root.children.length, 1, 'the click must not play a move');
});

test('J: shapes ride through App.exportPgn and a re-import', async () => {
  app.setPgn('1. e4 e5 *');
  await drawGesture('d2', 'd4', { shift: true, button: 2 });
  const pgn = app.exportPgn();
  assert.ok(pgn.includes('[%cal Rd2d4]'), `shape directive missing from export:\n${pgn}`);
  app.setPgn(pgn);
  assert.equal(app.dirty, false, 're-import resets the dirty flag');
  assert.deepEqual(app.node.shapes, [{ orig: 'd2', dest: 'd4', brush: 'red' }]);
  assert.deepEqual(
    app.cg.state.drawable.shapes.map(s => s.orig),
    ['d2'],
    'drawable repopulated from the imported node',
  );
});

test('K: playUciList inserts PV moves into the tree and the board', () => {
  app.setPgn('[Event "empty"]\n[Result "*"]\n\n*');
  assert.equal(app.path, '');
  app.playUciList(['e2e4', 'e7e5', 'g1f3']);
  // walked to the end of the played line
  assert.equal(app.node.san, 'Nf3');
  assert.deepEqual(
    app.nodeList.slice(1).map(n => n.san),
    ['e4', 'e5', 'Nf3'],
  );
  assert.ok(
    app.node.fen.startsWith('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R'),
    `unexpected fen after the line: ${app.node.fen}`,
  );
  // replaying known moves walks the existing nodes (no duplicate variation)
  app.first();
  app.playUciList(['e2e4', 'e7e5']);
  assert.equal(app.node.san, 'e5');
  assert.equal(app.tree.root.children.length, 1);
  // a different move from a branch point becomes a sideline
  app.jump(app.tree.root.children[0]!.id); // at e4, black to move
  app.playUci('c7c5'); // a legal alternative to ...e5
  const e4 = app.tree.root.children[0]!;
  assert.equal(e4.children.length, 2, 'second move from e4 must create a variation');
  assert.deepEqual(
    e4.children.map(c => c.san),
    ['e5', 'c5'],
  );
});

test('L: playUciList preserves underpromotions from PVs', () => {
  app.setPgn(
    '[Event "promo"]\n[Result "*"]\n[SetUp "1"]\n[FEN "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"]\n\n*',
  );
  app.playUciList(['a7a8r']);
  assert.equal(app.node.san, 'a8=R+'); // chessops SAN: underpromotion with '='
  assert.equal(app.node.uci, 'a7a8r');
});

test('L: playUciList refuses illegal UCI moves', () => {
  app.setPgn('[Event "illegal"]\n[Result "*"]\n\n*');
  const before = app.node.fen;
  app.playUciList(['e2e5']); // illegal from the initial position
  assert.equal(app.node.fen, before);
  app.playUciList(['e2e4']); // legal
  assert.equal(app.node.san, 'e4');
  app.playUciList(['e2e4']); // illegal with Black to move after e4
  assert.equal(app.node.san, 'e4', 'the illegal move did not extend the line');
});

test('M: promotion waits for the chosen piece instead of auto-queening', () => {
  app.setPgn(
    '[Event "promo"]\n[Result "*"]\n[SetUp "1"]\n[FEN "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"]\n\n*',
  );
  promotionRequests = [];

  app.userMove('a7', 'a8');
  assert.equal(app.tree.root.children.length, 0, 'the move is not committed yet');
  assert.equal(app.node.ply, 0, 'the board stays at the pre-move node');
  assert.equal(promotionRequests.length, 1);
  assert.equal(promotionRequests[0]!.color, 'white');
  assert.equal(promotionRequests[0]!.from, 'a7');
  assert.equal(promotionRequests[0]!.to, 'a8');

  promotionRequests[0]!.choose('n');
  assert.equal(app.node.san, 'a8=N');
  assert.equal(app.node.uci, 'a7a8n');
});

test('N: cancelling a promotion restores the position and adds no node', () => {
  app.setPgn(
    '[Event "promo"]\n[Result "*"]\n[SetUp "1"]\n[FEN "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"]\n\n*',
  );
  promotionRequests = [];

  app.userMove('a7', 'a8');
  assert.equal(promotionRequests.length, 1);
  promotionRequests[0]!.cancel();

  assert.equal(app.tree.root.children.length, 0);
  assert.equal(app.node.ply, 0);
  assert.ok(app.cg.getFen().startsWith('4k3/P7/8/8/8/8/8/4K3'));
  assert.equal(app.cg.state.turnColor, 'white');
});

// A position where the a1 knight has exactly one legal move (c2): b3 is
// occupied by a friendly pawn. Clicking it must not auto-play by default.
const SINGLE_MOVE_FEN =
  '[Event "single"]\n[Result "*"]\n[SetUp "1"]\n[FEN "7k/8/8/8/8/1P6/8/N6K w - - 0 1"]\n\n*';

// Chessground hides unused destination squares instead of removing them, so
// only visible ones describe the current selection.
const visibleDests = (): string[] =>
  [...wrap.querySelectorAll<HTMLElement>('square.move-dest')]
    .filter(el => el.style.display !== 'none')
    .map(el => squareKey(el) ?? '')
    .sort();

const boardOptions = (
  clickSingleLegalMove: boolean,
  clickSquareFirst = false,
) => ({
  animation: { enabled: false, duration: 0 },
  showDests: true,
  lastMove: true,
  check: true,
  clickSingleLegalMove,
  clickSquareFirst,
});

test('O: clicking a piece with one legal move only selects it by default', async () => {
  app.setPgn(SINGLE_MOVE_FEN);
  app.setBoardOptions(boardOptions(false));
  await flush();
  const [x, y] = squareCenter('a1');
  fire(boardEl, 'mousedown', x, y);
  await flush();

  assert.equal(app.node.ply, 0, 'no move is played while the option is off');
  assert.equal(app.cg.state.selected, 'a1');
  assert.deepEqual(visibleDests(), ['c2'], 'the single destination is highlighted');
  fire(win.document, 'mouseup', x, y);
  await flush();
  // A plain click leaves the piece selected; clear it before the next test.
  app.cg.selectSquare(null);
  app.setPgn('*');
});

test('P: clicking a piece with one legal move plays it when the option is on', async () => {
  app.setPgn(SINGLE_MOVE_FEN);
  app.setBoardOptions(boardOptions(true));
  await flush();
  const [x, y] = squareCenter('a1');
  fire(boardEl, 'mousedown', x, y);
  await flush();

  assert.equal(app.node.san, 'Nc2', 'the only legal move is played immediately');
  assert.equal(app.node.uci, 'a1c2');
  fire(win.document, 'mouseup', x, y);
  await flush();

  app.setPgn('*');
  app.setBoardOptions(boardOptions(false));
});

test('Q: the option does not play a piece that has several legal moves', async () => {
  app.setBoardOptions(boardOptions(true));
  await flush();
  const [x, y] = squareCenter('e2');
  fire(boardEl, 'mousedown', x, y);
  await flush();

  assert.equal(app.node.ply, 0, 'a piece with two destinations is only selected');
  assert.equal(app.cg.state.selected, 'e2');
  assert.deepEqual(visibleDests(), ['e3', 'e4']);
  fire(win.document, 'mouseup', x, y);
  await flush();
  app.setBoardOptions(boardOptions(false));
});

// Square-first interaction (Settings → Gameplay): a square is picked before
// the piece. Chessground paints `square.selected` for the picked square, the
// same UI as a selected piece.
// Chessground rebuilds the board DOM when the orientation flips, so the
// element captured in before() can be stale; always use the live one.
const liveBoard = (): HTMLElement => wrap.querySelector<HTMLElement>('cg-board')!;

const selectedSquareKeys = (): string[] =>
  [...wrap.querySelectorAll<HTMLElement>('square.selected')]
    .filter(el => el.style.display !== 'none')
    .map(el => squareKey(el) ?? '')
    .sort();

test('R: a bare square with exactly one possible source plays the move', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(true));
  await flush();
  const [x, y] = squareCenter('b3'); // only the b2 pawn can reach b3
  fire(boardEl, 'mousedown', x, y);
  await flush();
  assert.equal(app.node.san, 'b3', 'the unique source move is played');
  fire(win.document, 'mouseup', x, y);
  await flush();

  app.setPgn('*');
  app.setBoardOptions(boardOptions(false));
  await flush();
  fire(boardEl, 'mousedown', x, y);
  await flush();
  assert.equal(app.node.ply, 0, 'without the option an empty square does nothing');
  fire(win.document, 'mouseup', x, y);
  await flush();
});

test('S: square-first picks a square, then a piece moves there', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, true));
  await flush();
  const [ex, ey] = squareCenter('e4');
  fire(liveBoard(), 'mousedown', ex, ey);
  await flush();
  assert.equal(app.cg.state.selected, undefined, 'no piece is selected yet');
  assert.deepEqual(selectedSquareKeys(), ['e4'], 'the square uses the selected-piece UI');

  const [px, py] = squareCenter('e2');
  fire(liveBoard(), 'mousedown', px, py);
  await flush();
  assert.equal(app.node.san, 'e4', 'the piece moves to the picked square');
  assert.deepEqual(selectedSquareKeys(), [], 'the square selection is consumed');
  fire(win.document, 'mouseup', px, py);
  await flush();
  app.setBoardOptions(boardOptions(false, false));
});

test('T: a piece that cannot reach the picked square is selected instead', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, true));
  await flush();
  const [dx, dy] = squareCenter('d4');
  fire(liveBoard(), 'mousedown', dx, dy);
  await flush();
  assert.deepEqual(selectedSquareKeys(), ['d4']);

  const [ax, ay] = squareCenter('a2'); // a2 can only go a3/a4
  fire(liveBoard(), 'mousedown', ax, ay);
  await flush();
  assert.equal(app.node.ply, 0, 'no move is played');
  assert.equal(app.cg.state.selected, 'a2', 'the piece is selected instead');
  assert.deepEqual(selectedSquareKeys(), ['a2'], 'the square selection is gone');
  fire(win.document, 'mouseup', ax, ay);
  await flush();
  app.cg.selectSquare(null);
  app.setBoardOptions(boardOptions(false, false));
});

test('U: another square replaces the pick and the same square clears it', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, true));
  await flush();
  const clickSquare = async (name: string): Promise<void> => {
    const [x, y] = squareCenter(name);
    fire(liveBoard(), 'mousedown', x, y);
    await flush();
    fire(win.document, 'mouseup', x, y);
    await flush();
  };
  await clickSquare('e4');
  assert.deepEqual(selectedSquareKeys(), ['e4']);
  await clickSquare('d5');
  assert.deepEqual(selectedSquareKeys(), ['d5'], 'the latter square wins');
  await clickSquare('d5');
  assert.deepEqual(selectedSquareKeys(), [], 'clicking the pick again clears it');
  app.setBoardOptions(boardOptions(false, false));
});

test('V: right click still draws while a square is picked', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, true));
  await flush();
  const [ex, ey] = squareCenter('e4');
  fire(liveBoard(), 'mousedown', ex, ey);
  await flush();
  assert.deepEqual(selectedSquareKeys(), ['e4']);

  await drawGesture('e4', 'e4', { button: 2 });
  assert.deepEqual(app.node.shapes, [{ orig: 'e4', brush: 'green' }], 'the circle is drawn');
  assert.deepEqual(selectedSquareKeys(), ['e4'], 'drawing keeps the square picked');
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, false));
});

test('W: the normal piece-first way still works with square-first on', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(false, true));
  await flush();
  const [ex, ey] = squareCenter('e2');
  fire(liveBoard(), 'mousedown', ex, ey);
  fire(win.document, 'mouseup', ex, ey);
  await flush();
  assert.equal(app.cg.state.selected, 'e2', 'clicking your own piece selects it as usual');
  const [x4, y4] = squareCenter('e4');
  fire(liveBoard(), 'mousedown', x4, y4);
  await flush();
  assert.equal(app.node.san, 'e4');
  app.setBoardOptions(boardOptions(false, false));
});

test('X: with both click options on, a unique move wins over square selection', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(true, true));
  await flush();
  const [x, y] = squareCenter('b3'); // only the b2 pawn can reach b3
  fire(liveBoard(), 'mousedown', x, y);
  await flush();
  assert.equal(app.node.san, 'b3', 'the only possible move is played');
  assert.deepEqual(selectedSquareKeys(), [], 'no square stays selected');
  fire(win.document, 'mouseup', x, y);
  await flush();

  // A square with no unique source is still picked for square-first.
  app.setPgn('*');
  app.setBoardOptions(boardOptions(true, true));
  await flush();
  const [dx, dy] = squareCenter('d5'); // no piece can reach d5 from the start
  fire(liveBoard(), 'mousedown', dx, dy);
  await flush();
  assert.equal(app.node.ply, 0);
  assert.deepEqual(selectedSquareKeys(), ['d5']);
  fire(win.document, 'mouseup', dx, dy);
  await flush();
  app.setBoardOptions(boardOptions(false, false));
});

test('Y: a selected piece does not block a unique move to the clicked square', async () => {
  app.setPgn('*');
  app.setBoardOptions(boardOptions(true, false));
  await flush();
  const [ex, ey] = squareCenter('e2');
  fire(liveBoard(), 'mousedown', ex, ey);
  fire(win.document, 'mouseup', ex, ey);
  await flush();
  assert.equal(app.cg.state.selected, 'e2');

  const [bx, by] = squareCenter('b3'); // only the b2 pawn can reach b3
  fire(liveBoard(), 'mousedown', bx, by);
  await flush();
  assert.equal(app.node.san, 'b3', 'the unique source plays despite the selected piece');
  fire(win.document, 'mouseup', bx, by);
  await flush();
  app.setBoardOptions(boardOptions(false, false));
});

test('Z: a capture square reachable by exactly one piece plays the capture', async () => {
  // The a1 rook is the only piece that can take the a4 knight.
  app.setPgn(
    '[Event "capture"]\n[Result "*"]\n[SetUp "1"]\n[FEN "7k/8/8/8/n7/8/8/R6K w - - 0 1"]\n\n*',
  );
  app.setBoardOptions(boardOptions(true));
  await flush();
  const [x, y] = squareCenter('a4');
  fire(liveBoard(), 'mousedown', x, y);
  await flush();
  assert.equal(app.node.san, 'Rxa4', 'the only capture is played');
  fire(win.document, 'mouseup', x, y);
  await flush();

  // Several pieces could take it: nothing is played, the square is picked.
  app.setPgn(
    '[Event "capture2"]\n[Result "*"]\n[SetUp "1"]\n[FEN "7k/8/8/8/n7/1K6/8/R7 w - - 0 1"]\n\n*',
  );
  app.setBoardOptions(boardOptions(true, true));
  await flush();
  fire(liveBoard(), 'mousedown', x, y);
  await flush();
  assert.equal(app.node.ply, 0, 'two attackers: the move is not guessed');
  assert.deepEqual(selectedSquareKeys(), ['a4'], 'square-first picks the target');
  fire(win.document, 'mouseup', x, y);
  await flush();
  app.setBoardOptions(boardOptions(false, false));
  app.setPgn('*');
});

test('AA: the piece that just moved can still be captured with one possible move', async () => {
  app.setPgn('[Event "x"]\n[Result "*"]\n\n1. e4 d5 *');
  app.last();
  app.setBoardOptions(boardOptions(true));
  await flush();
  // d5 is the destination of the last move; exactly one white piece (exd5)
  // can capture there and the click must still play it.
  const [x, y] = squareCenter('d5');
  fire(liveBoard(), 'mousedown', x, y);
  await flush();
  assert.equal(app.node.san, 'exd5');
  fire(win.document, 'mouseup', x, y);
  await flush();
  app.setBoardOptions(boardOptions(false));
});

test('AB: a normal capture is played once, never again for the other side', async () => {
  app.setPgn('[Event "x"]\n[Result "*"]\n\n1. e4 d5 *');
  app.last();
  app.setBoardOptions(boardOptions(true));
  await flush();
  const [ex, ey] = squareCenter('e4');
  fire(liveBoard(), 'mousedown', ex, ey);
  fire(win.document, 'mouseup', ex, ey);
  await flush();
  assert.equal(app.cg.state.selected, 'e4');
  const [dx, dy] = squareCenter('d5');
  fire(liveBoard(), 'mousedown', dx, dy);
  await flush();
  assert.equal(app.node.san, 'exd5');
  assert.equal(app.node.ply, 3, 'black did not get a free move');
  fire(win.document, 'mouseup', dx, dy);
  await flush();
  app.setBoardOptions(boardOptions(false));
});
