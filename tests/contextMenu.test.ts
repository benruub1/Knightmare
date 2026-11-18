// Integration harness: real App + move list + context menu inside jsdom.
// Covers the right-click menu's predicates and actions (lila's
// treeView/contextMenu port): promote / make main line, raw PGN copy,
// delete with the >5-move warning, comment editing, glyph toggling, and the
// close rules (outside click, Escape, right-click never closes).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { App } from '../src/app';

const TEST_PGN = '1. e4 e5 (1... c5 2. Nf3 (2. d4 d5 (2... e5)) d6) 2. Nf3 Nc6 *';

// --- jsdom environment (must be in place before the app touches it) ---
const dom = new JSDOM('<!doctype html><div class="analyse__board"></div><div class="moves"></div>', {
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
  'KeyboardEvent',
  'getComputedStyle',
  'DOMRect',
] as const) {
  if (!(key in globalThis))
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
if (!win.devicePixelRatio) Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });

// Async clipboard stub (bare `navigator` resolves here in Node). Tests may
// swap `clipboard` to simulate a denied write.
const copied: string[] = [];
const navStub = {
  clipboard: {
    writeText: (text: string): Promise<void> => {
      copied.push(text);
      return Promise.resolve();
    },
  },
};
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navStub });

// --- harness ---

type AppConstructor = new (
  element: HTMLElement,
  events: { onJump: () => void; onError: (msg: string) => void },
  pgn?: string,
) => App;

let app: App;
let AppCtor: AppConstructor;
let renderMoveList: (el: HTMLElement, app: App) => void;
let movesEl: HTMLElement;

const errors: string[] = [];

before(async () => {
  ({ App: AppCtor } = await import('../src/app'));
  ({ renderMoveList } = await import('../src/movelist'));
  movesEl = win.document.querySelector<HTMLElement>('.moves')!;
  app = new AppCtor(win.document.querySelector<HTMLElement>('.analyse__board')!, {
    onJump: () => {
      if (app) renderMoveList(movesEl, app);
    },
    onError: msg => {
      errors.push(msg);
    },
  });
});

after(() => {
  win.close();
});

beforeEach(() => {
  errors.length = 0;
  copied.length = 0;
  navStub.clipboard = {
    writeText: (text: string): Promise<void> => {
      copied.push(text);
      return Promise.resolve();
    },
  };
  // dismiss a menu left open by the previous test (document click listener)
  if (win.document.getElementById('move-cm')) {
    win.document.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 0 }));
  }
  assert.ok(app.setPgn(TEST_PGN), 'test PGN must parse');
  assert.equal(win.document.getElementById('move-cm'), null, 'menu starts closed');
  assert.equal(win.document.querySelector('.cm-overlay'), null, 'no dialog starts open');
  assert.deepEqual(errors, []);
});

const mainMove = (san: string): HTMLElement => {
  const el = [...movesEl.querySelectorAll<HTMLElement>('.line:not(.variation) move')].find(m =>
    m.textContent!.startsWith(san),
  );
  assert.ok(el, `mainline move ${san}`);
  return el;
};

const varyMove = (san: string): HTMLElement => {
  const el = [...movesEl.querySelectorAll<HTMLElement>('.line.variation move')].find(m =>
    m.textContent!.startsWith(san),
  );
  assert.ok(el, `variation move ${san}`);
  return el;
};

const menuEl = (): HTMLElement | null => win.document.getElementById('move-cm');

const openMenuOn = (el: HTMLElement, x = 300, y = 250): HTMLElement => {
  el.dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
  );
  const menu = menuEl();
  assert.ok(menu, 'context menu must open');
  return menu;
};

const click = (el: Element): void => {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
};

const itemLabels = (): string[] =>
  [...(menuEl()?.querySelectorAll<HTMLElement>('.cm-item') ?? [])].map(b => b.textContent ?? '');

const clickItem = (label: string): void => {
  const menu = menuEl();
  assert.ok(menu, 'menu must be open');
  const btn = [...menu.querySelectorAll<HTMLElement>('.cm-item')].find(
    b => b.textContent === label,
  );
  assert.ok(btn, `menu item "${label}" (have: ${itemLabels().join(' | ')})`);
  click(btn);
};

const dialog = (): HTMLElement => {
  const el = win.document.querySelector<HTMLElement>('.cm-overlay');
  assert.ok(el, 'dialog must be open');
  return el;
};

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

const e4Path = (): string => {
  const path = mainMove('e4').dataset.path;
  assert.ok(path);
  return path;
};

// --------------------------------------------------------------------------

test('right-click on a mainline move opens the position-aware menu', () => {
  const menu = openMenuOn(mainMove('e4'));
  assert.equal(menu.querySelector('.title')!.textContent, '1. e4');
  const labels = itemLabels();
  assert.ok(!labels.includes('Promote variation'), 'mainline moves cannot be promoted');
  assert.ok(!labels.includes('Make main line'), 'already the main line');
  assert.ok(labels.includes('Comment on this move'));
  assert.ok(labels.includes('Annotate with glyphs'));
  assert.ok(labels.includes('Copy main line PGN'));
  assert.ok(labels.includes('Delete from here'));
  assert.ok(
    menu.querySelector<HTMLElement>('.cm-glyphs')!.hidden,
    'glyph grid starts collapsed',
  );
  assert.equal(app.path, '', 'opening the menu must not navigate');
});

test('right-click on the first sideline offers make-main-line but not promote', () => {
  const menu = openMenuOn(varyMove('c5'));
  assert.equal(menu.querySelector('.title')!.textContent, '1... c5');
  const labels = itemLabels();
  assert.ok(!labels.includes('Promote variation'), 'already the head of its sideline');
  assert.ok(labels.includes('Make main line'));
  assert.ok(labels.includes('Copy variation PGN'));
  assert.ok(labels.includes('Delete from here'));
});

test('promote variation swaps the branch up one level', () => {
  openMenuOn(varyMove('d4'));
  const labels = itemLabels();
  assert.ok(labels.includes('Promote variation'));
  assert.ok(labels.includes('Make main line'));

  clickItem('Promote variation');
  assert.equal(menuEl(), null, 'action closes the menu');
  const pgn = app.exportPgn();
  assert.match(pgn, /1\.\.\. c5 2\. d4/, `d4 now leads the c5 branch: ${pgn}`);
  assert.ok(!/1\.\.\. c5 2\. Nf3/.test(pgn), 'Nf3 is demoted to a sub-line');
  assert.ok(pgn.includes('2. Nf3 Nc6'), 'main line untouched');
  assert.deepEqual(errors, []);
});

test('make main line promotes the whole chain to the top', () => {
  openMenuOn(varyMove('d4'));
  clickItem('Make main line');
  assert.equal(menuEl(), null);
  const pgn = app.exportPgn();
  assert.match(pgn, /^1\. e4 c5 /, `c5 is the new main line: ${pgn}`);
  assert.ok(pgn.includes('(1... e5 2. Nf3 Nc6)'), 'the old main line is now the sideline');
  assert.ok(!pgn.includes('1. e4 e5'), 'e5 no longer follows e4 on the main line');
  assert.match(pgn, /2\. d4/, 'd4 rides the promoted chain');
  assert.deepEqual(errors, []);
});

test('copy variation PGN copies the raw chain with sub-variations', () => {
  openMenuOn(varyMove('d4'));
  clickItem('Copy variation PGN');
  assert.deepEqual(copied, ['1. e4 c5 2. d4 d5 (2... e5)']);
  assert.equal(menuEl(), null);
  assert.equal(win.document.querySelector('.cm-overlay'), null, 'no fallback dialog on success');
});

test('copy main line PGN copies the full line raw, without variations', () => {
  openMenuOn(mainMove('e4'));
  clickItem('Copy main line PGN');
  assert.deepEqual(copied, ['1. e4 e5 2. Nf3 Nc6']);
  assert.equal(menuEl(), null);
});

test('clipboard failure falls back to a selectable text dialog', async () => {
  navStub.clipboard = {
    writeText: (): Promise<void> => Promise.reject(new Error('denied')),
  };
  openMenuOn(mainMove('e4'));
  clickItem('Copy main line PGN');
  await tick();
  const overlay = dialog();
  const input = overlay.querySelector('textarea')!;
  assert.equal(input.value, '1. e4 e5 2. Nf3 Nc6');
  assert.ok(input.readOnly);
  click([...overlay.querySelectorAll('.cm-btn')].find(b => b.textContent === 'Close')!);
  assert.equal(win.document.querySelector('.cm-overlay'), null);
});

test('comment dialog edits, folds, and clears comments', async () => {
  const commentElOf = (): HTMLElement | null =>
    mainMove('e4').parentElement!.querySelector('comment');
  const saveBtn = (overlay: HTMLElement): HTMLElement =>
    [...overlay.querySelectorAll<HTMLElement>('.cm-btn')].find(b => b.textContent === 'Save')!;
  const cancelBtn = (overlay: HTMLElement): HTMLElement =>
    [...overlay.querySelectorAll<HTMLElement>('.cm-btn')].find(b => b.textContent === 'Cancel')!;

  // add
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  assert.equal(menuEl(), null, 'menu closes before the dialog opens');
  let overlay = dialog();
  let ta = overlay.querySelector('textarea')!;
  assert.equal(ta.value, '', 'fresh comment starts empty');
  ta.value = 'a note';
  click(saveBtn(overlay));
  await tick();
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  let node = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(node.comments?.map(c => c.text), ['a note']);
  assert.equal(commentElOf()!.textContent, 'a note');
  assert.ok(app.exportPgn().includes('a note'));

  // edit: prefilled with the existing text
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  overlay = dialog();
  ta = overlay.querySelector('textarea')!;
  assert.equal(ta.value, 'a note');
  ta.value = 'updated';
  click(saveBtn(overlay));
  await tick();
  node = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(node.comments?.map(c => c.text), ['updated']);

  // save folds multiple seeded comments into the single dialog text
  app.tree.setCommentAt({ id: 'x1', by: 'a', text: 'one' }, e4Path());
  app.tree.setCommentAt({ id: 'x2', by: 'b', text: 'two' }, e4Path());
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  overlay = dialog();
  ta = overlay.querySelector('textarea')!;
  assert.equal(ta.value, 'updated\none\ntwo');
  click(saveBtn(overlay));
  await tick();
  node = app.tree.nodeAtPath(e4Path());
  assert.equal(node.comments!.length, 1, 'save folds the field into one comment');
  assert.equal(node.comments![0].text, 'updated\none\ntwo');

  // cancel leaves the comment untouched
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  overlay = dialog();
  ta = overlay.querySelector('textarea')!;
  ta.value = 'discarded';
  click(cancelBtn(overlay));
  await tick();
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  node = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(node.comments?.map(c => c.text), ['updated\none\ntwo']);

  // Escape cancels too
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  dialog();
  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  node = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(node.comments?.map(c => c.text), ['updated\none\ntwo']);

  // empty save clears every comment
  openMenuOn(mainMove('e4'));
  clickItem('Comment on this move');
  overlay = dialog();
  ta = overlay.querySelector('textarea')!;
  ta.value = '';
  click(saveBtn(overlay));
  await tick();
  node = app.tree.nodeAtPath(e4Path());
  assert.equal(node.comments, undefined);
  assert.equal(commentElOf(), null);
  assert.deepEqual(errors, []);
});

test('glyph grid toggles annotations without closing or navigating', () => {
  openMenuOn(mainMove('e4'));
  clickItem('Annotate with glyphs');
  const menu = menuEl()!;
  const grid = menu.querySelector<HTMLElement>('.cm-glyphs')!;
  assert.equal(grid.hidden, false, 'toggle opens the grid');
  assert.ok(
    menu.querySelector('.cm-glyph-toggle')!.classList.contains('active'),
    'toggle item stays highlighted',
  );

  click(grid.querySelector('[data-glyph="1"]')!);
  assert.ok(menuEl(), 'glyph click keeps the menu open');
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  const node = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(node.glyphs?.map(g => g.id), [1]);
  const glyph = mainMove('e4').querySelector('glyph')!;
  assert.equal(glyph.textContent, '!');
  assert.equal(glyph.className, 'good');
  assert.ok(app.exportPgn().includes('$1'));
  assert.equal(app.path, '', 'glyphs never play moves');

  click(grid.querySelector('[data-glyph="1"]')!);
  assert.deepEqual(app.tree.nodeAtPath(e4Path()).glyphs, [], 'clicking again clears the glyph');
  assert.equal(mainMove('e4').querySelector('glyph'), null);
  assert.ok(!app.exportPgn().includes('$1'));
  assert.deepEqual(errors, []);
});

test('delete below the threshold removes silently', () => {
  openMenuOn(mainMove('e5')); // subtree: e5-Nf3-Nc6 = 3 moves
  clickItem('Delete from here');
  assert.equal(win.document.querySelector('.cm-overlay'), null, 'no prompt for a small subtree');
  const e4 = app.tree.nodeAtPath(e4Path());
  assert.deepEqual(e4.children.map(c => c.san), ['c5']);
  assert.equal(app.path, '', 'path stays at the root');
  assert.deepEqual(errors, []);
});

test('delete above the threshold warns with counts and honours cancel/confirm', async () => {
  app.setComment(e4Path(), 'note'); // subtree becomes 10 moves + 1 comment
  openMenuOn(mainMove('e4'));
  clickItem('Delete from here');
  let overlay = dialog();
  assert.equal(
    overlay.querySelector('p')!.textContent,
    'Delete 10 moves and 1 comment?',
    'warning counts the whole subtree',
  );
  click([...overlay.querySelectorAll('.cm-btn')].find(b => b.textContent === 'Cancel')!);
  await tick();
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  assert.equal(app.tree.root.children.length, 1, 'cancel keeps the subtree');

  openMenuOn(mainMove('e4'));
  clickItem('Delete from here');
  overlay = dialog();
  click([...overlay.querySelectorAll('.cm-btn')].find(b => b.textContent === 'Delete')!);
  await tick();
  assert.equal(win.document.querySelector('.cm-overlay'), null);
  assert.equal(app.tree.root.children.length, 0, 'confirm drops the subtree');
  assert.deepEqual(errors, []);
});

test('menu close rules: outside click and Escape close, right-click does not', () => {
  openMenuOn(mainMove('e4'));
  // lila ignores right-button clicks when deciding to dismiss
  win.document.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 2 }));
  assert.ok(menuEl(), 'right-button click never closes the menu');

  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menuEl(), null, 'Escape closes the menu');

  openMenuOn(mainMove('e4'));
  win.document.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true, button: 0 }));
  assert.equal(menuEl(), null, 'outside click closes the menu');

  // a second right-click replaces the menu instead of stacking it
  openMenuOn(mainMove('e4'));
  openMenuOn(varyMove('c5'));
  assert.equal(
    [...win.document.querySelectorAll('#move-cm')].length,
    1,
    'exactly one menu instance',
  );
});

test('menu positioning flips away from the viewport edges', () => {
  const proto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get: () => 200 });
  Object.defineProperty(proto, 'offsetHeight', { configurable: true, get: () => 200 });
  try {
    // jsdom viewport is 1024×768; (1000, 700) is too close to both edges
    openMenuOn(mainMove('e4'), 1000, 700);
    const menu = menuEl()!;
    assert.equal(menu.style.left, '820px', 'flipped left = windowWidth - (width + 4)');
    assert.equal(menu.style.top, '564px', 'flipped top = windowHeight - (height + 4)');
  } finally {
    delete proto.offsetWidth;
    delete proto.offsetHeight;
  }

  openMenuOn(mainMove('e4'), 300, 250);
  const menu = menuEl()!;
  assert.equal(menu.style.left, '300px');
  assert.equal(menu.style.top, '250px');
});

test('pointerup only jumps for the left button', () => {
  const e4 = mainMove('e4');
  e4.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true, button: 0 }));
  assert.equal(app.path, e4.dataset.path, 'left button jumps to the move');

  mainMove('e5').dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true, button: 2 }));
  assert.equal(app.path, e4.dataset.path, 'right-button release must not jump');
});
