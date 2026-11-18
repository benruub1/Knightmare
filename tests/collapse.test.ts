// Section 2: collapsible sidelines — display-only collapse state, independent
// nested control, auto-reveal on navigation, and PGN/structure invariance.
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeTree } from '../src/tree/tree';
import * as ops from '../src/tree/ops';
import parsePgnToTree from '../src/tree/pgnImport';
import { renderFullPgn } from '../src/tree/pgnExport';
import { renderMoveList } from '../src/movelist';
import type { TreeNode } from '../src/tree/types';

const DEEP_PGN = '1. e4 e5 (1... c5 2. Nf3 (2. d4 d5 (2... e5)) d6) 2. Nf3 Nc6 *';

const exportOf = (root: TreeNode, initialFen: FEN, variant: VariantKey): string =>
  renderFullPgn(root, initialFen, variant);

// ---- minimal fake DOM, sufficient for movelist rendering ----

class FakeNode {
  childNodes: FakeNode[] = [];
  attrs: Record<string, string> = {};
  constructor(
    public nodeName: string,
    public text = '',
  ) {}
  get childElementCount(): number {
    return this.childNodes.filter(n => n.nodeName !== '#text').length;
  }
  appendChild<T extends FakeNode>(c: T): T {
    this.childNodes.push(c);
    return c;
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
}

class FakeEl extends FakeNode {
  classes = new Set<string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Array<(e: Record<string, unknown>) => void>> = {};
  _text = '';
  innerHTML = '';
  classList = {
    add: (...cs: string[]) => cs.forEach(c => this.classes.add(c)),
    contains: (c: string) => this.classes.has(c),
  };
  get className(): string {
    return [...this.classes].join(' ');
  }
  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean));
  }
  get textContent(): string {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
  }
  addEventListener(type: string, fn: (e: Record<string, unknown>) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
}

class FakeText extends FakeNode {
  constructor(text: string) {
    super('#text', text);
  }
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => new FakeEl(tag),
  createTextNode: (text: string) => new FakeText(text),
};

// ---- harness ----

const walk = (node: FakeNode, fn: (n: FakeNode) => void): void => {
  fn(node);
  node.childNodes.forEach(c => walk(c, fn));
};

const fakeApp = (tree: ReturnType<typeof makeTree>) => {
  const app = {
    tree,
    path: '',
    userJump: (p: string) => {
      app.path = p;
    },
    userToggleCollapse: (p: string) => {
      tree.updateAt(p, n => {
        n.collapsed = !n.collapsed;
      });
    },
  };
  return app as unknown as Parameters<typeof renderMoveList>[1];
};

const render = (app: Parameters<typeof renderMoveList>[1]): FakeEl => {
  const el = new FakeEl('div');
  renderMoveList(el as unknown as HTMLElement, app);
  return el;
};

const textOf = (node: FakeNode): string => {
  if (node.nodeName === '#text') return node.text;
  const own =
    node.nodeName === 'move' || node.nodeName === 'index'
      ? (node as FakeEl).textContent
      : node.nodeName === 'span'
        ? (node as FakeEl).textContent
        : '';
  return own + node.childNodes.map(textOf).join('');
};

const movesIn = (el: FakeEl): string[] => {
  const out: string[] = [];
  walk(el, n => {
    if (n.nodeName === 'move') out.push((n as FakeEl).textContent);
  });
  return out;
};

const disclosesIn = (el: FakeEl): FakeEl[] => {
  const out: FakeEl[] = [];
  walk(el, n => {
    if (n.nodeName === 'span' && (n as FakeEl).classes.has('disclose')) out.push(n as FakeEl);
  });
  return out;
};

test('collapsing never changes the exported PGN or the tree structure', () => {
  const game = parsePgnToTree(DEEP_PGN);
  const before = exportOf(game.root, game.initialFen, game.variant);
  const countBefore = countNodes(game.root);

  const e4 = game.root.children[0];
  const c5 = e4.children[1];
  const d4 = c5.children[1];
  c5.collapsed = true;
  d4.collapsed = true;

  assert.equal(exportOf(game.root, game.initialFen, game.variant), before, 'export must be unchanged');
  assert.equal(countNodes(game.root), countBefore, 'node count must be unchanged');
  // flags do not leak into export/structure checks
  assert.equal(c5.children.length, 2);
  assert.equal(d4.children.length, 2);
});

const countNodes = (n: TreeNode): number => 1 + n.children.reduce((a, c) => a + countNodes(c), 0);

test('expanded variation renders its full body; collapsed renders compact form', () => {
  const game = parsePgnToTree(DEEP_PGN);
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1];
  const d4 = c5.children[1];

  // expanded: full nested content visible
  let el = render(fakeApp(tree));
  let text = textOf(el);
  assert.match(text, /\(1\.\.\.c5 2\.Nf3/);
  assert.match(text, /\(2\.d4 d5/);
  assert.match(text, /\(2\.\.\.e5\)/);
  assert.equal(disclosesIn(el).length, 2, 'two collapsible variation lines');

  // collapse the inner sideline only (2. d4 …)
  d4.collapsed = true;
  el = render(fakeApp(tree));
  text = textOf(el);
  assert.match(text, /2\.d4… \+1\)/, `compact form missing: ${text}`);
  assert.ok(!text.includes('d5'), 'hidden body must not render');
  assert.ok(!text.includes('e5)'), 'nested body inside collapsed line must not render');
  // outer line untouched by inner collapse
  assert.match(text, /\(1\.\.\.c5 2\.Nf3/, 'outer variation must stay expanded');
  // unrelated mainline and other sideline intact
  assert.ok(movesIn(el).includes('Nc6'));
  assert.match(text, /5/); // sanity

  // collapse the outer sideline too
  c5.collapsed = true;
  el = render(fakeApp(tree));
  text = textOf(el);
  assert.match(text, /1\.\.\.c5… \+2\)/, `outer compact form missing: ${text}`);
  assert.ok(!text.includes('Nf3') || movesIn(el).indexOf('Nf3') === movesIn(el).lastIndexOf('Nf3'),
    'Nf3 only from mainline after outer collapse');
  // inner flag survived the outer collapse (independent state)
  assert.equal(d4.collapsed, true);
});

test('disclosure control toggles a variation via the app hook', () => {
  const game = parsePgnToTree(DEEP_PGN);
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1];

  const app = fakeApp(tree);
  let el = render(app);
  const btns = disclosesIn(el);
  assert.equal(btns.length, 2);
  assert.equal(btns[0]!.textContent, '▾');
  const click = (btn: FakeEl): void =>
    btn.listeners['pointerup']![0]!({ preventDefault() {}, stopPropagation() {} });

  click(btns[0]!);
  assert.equal(c5.collapsed, true, 'click must collapse the first variation');

  el = render(app);
  assert.match(textOf(el), /1\.\.\.c5… \+2\)/);
  const btns2 = disclosesIn(el);
  assert.equal(btns2[0]!.textContent, '▸');

  click(btns2[0]!);
  assert.equal(c5.collapsed, false, 'second click must expand it back');
  el = render(app);
  assert.match(textOf(el), /\(1\.\.\.c5 2\.Nf3/);
});

test('collapse state does not move the current selection or position', () => {
  const game = parsePgnToTree(DEEP_PGN);
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1];

  const app = fakeApp(tree);
  app.userJump(e4.id + c5.id);
  const pathBefore = app.path;
  const fenBefore = tree.nodeAtPath(e4.id + c5.id).fen;

  app.userToggleCollapse(e4.id + c5.id);
  assert.equal(app.path, pathBefore, 'selection must not change');
  assert.equal(tree.nodeAtPath(e4.id + c5.id).fen, fenBefore, 'position must not change');
  assert.equal(c5.collapsed, true);
});

test('revealCollapsed clears hidden nodes along the path but not the final node', () => {
  const game = parsePgnToTree(DEEP_PGN);
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1];
  const nf3 = c5.children[0];
  const d6 = nf3.children[0];

  c5.collapsed = true;
  nf3.collapsed = true;
  d6.collapsed = true; // last node of the path: allowed to stay collapsed

  const nodes = tree.getNodeList(e4.id + c5.id + nf3.id + d6.id);
  ops.revealCollapsed(nodes);
  assert.equal(c5.collapsed, false, 'collapsed ancestor on path must reveal');
  assert.equal(nf3.collapsed, false, 'collapsed middle node must reveal');
  assert.equal(d6.collapsed, true, 'final node keeps its flag (hides what follows)');

  // reveal is display-only: export untouched
  const exported = exportOf(game.root, game.initialFen, game.variant);
  ops.revealCollapsed(nodes);
  assert.equal(exportOf(game.root, game.initialFen, game.variant), exported);
});
