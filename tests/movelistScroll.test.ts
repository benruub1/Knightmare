// Move-list scrolling: follow new moves when the user is already at the
// bottom, and reveal a selected move when the view has been scrolled up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { renderMoveList } from '../src/movelist';
import parsePgnToTree from '../src/tree/pgnImport';
import type { TreeNode } from '../src/tree/types';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
const doc = dom.window.document;
const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;
for (const key of ['document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent'] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = win[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;

const scrolled: { path: string | undefined; options: unknown }[] = [];
(win.HTMLElement.prototype as unknown as {
  scrollIntoView: (options?: unknown) => void;
}).scrollIntoView = function (this: HTMLElement, options?: unknown) {
  scrolled.push({ path: this.dataset.path, options });
};

const parsed = parsePgnToTree('1. e4 e5 (1... c5) 2. Nf3 Nc6 *');
const root = parsed.root;

const pathTo = (target: TreeNode): string => {
  const walk = (node: TreeNode, path: string): string | undefined => {
    if (node === target) return path;
    for (const child of node.children) {
      const found = walk(child, path + child.id);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return walk(root, '')!;
};

const lastMainline = (): TreeNode => {
  let node = root;
  while (node.children[0]) node = node.children[0];
  return node;
};

const makeEl = (scrollHeight: number, clientHeight: number, scrollTop: number): HTMLElement => {
  const el = doc.createElement('div');
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  el.scrollTop = scrollTop;
  doc.body.append(el);
  return el;
};

const appFor = (path: string) =>
  ({
    tree: { root },
    path,
    userJump: () => {},
    userToggleCollapse: () => {},
  }) as unknown as Parameters<typeof renderMoveList>[1];

test('move list sticks to the bottom when new moves arrive', () => {
  scrolled.length = 0;
  const el = makeEl(120, 40, 80);
  renderMoveList(el, appFor(pathTo(lastMainline())));
  assert.equal(el.scrollTop, 120);
});

test('move list reveals a selected mainline move after scrolling up', () => {
  scrolled.length = 0;
  const path = pathTo(lastMainline());
  const el = makeEl(300, 100, 0);
  renderMoveList(el, appFor(path));
  assert.deepEqual(scrolled, [{ path, options: { block: 'nearest' } }]);
});

test('move list reveals a selected sideline move after scrolling up', () => {
  scrolled.length = 0;
  const e4 = root.children[0]!;
  const sideline = e4.children[1]!;
  const path = pathTo(sideline);
  const el = makeEl(300, 100, 20);
  renderMoveList(el, appFor(path));
  assert.deepEqual(scrolled, [{ path, options: { block: 'nearest' } }]);
});

test('move list preserves manual scroll during a non-navigational re-render', () => {
  scrolled.length = 0;
  const path = pathTo(root.children[0]!.children[0]!);
  const el = makeEl(300, 100, 0);
  renderMoveList(el, appFor(path));
  scrolled.length = 0;
  el.scrollTop = 37;
  renderMoveList(el, appFor(path));
  assert.equal(el.scrollTop, 37);
  assert.deepEqual(scrolled, []);
});
