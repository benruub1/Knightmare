import assert from 'node:assert/strict';
import { test } from 'node:test';

import { makeFen } from 'chessops/fen';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import { defaultPosition } from 'chessops/variant';

import parsePgnToTree from '../src/tree/pgnImport';
import { renderFullPgn } from '../src/tree/pgnExport';
import { makeTree, type TreeWrapper } from '../src/tree/tree';
import { mainlineNodeList } from '../src/tree/ops';
import type { TreeNode, TreePath } from '../src/tree/types';

const REGRESSION_PGN = `[Event "Knightmare Variation Test"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. d4 exd4 4. Bc4 (4. Nxd4)) a6
4. Ba4 Nf6 5. O-O Be7 (5... Nxe4) 6. Re1 b5
7. Bb3 d6 8. c3 O-O *`;

// Play a list of SANs from the standard start, returning the FEN after each.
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

const childBySan = (node: TreeNode, san: string): TreeNode => {
  const child = node.children.find(c => c.san === san);
  assert.ok(
    child,
    `expected child ${san} under ${node.san ?? 'root'}, got [${node.children.map(c => c.san).join(', ')}]`,
  );
  return child;
};

const pathOf = (nodes: TreeNode[]): TreePath => nodes.map(n => n.id).join('');

const mainlineSans = (root: TreeNode): (string | undefined)[] =>
  mainlineNodeList(root).slice(1).map(n => n.san);

test('supplied regression pgn: nested variation is an alternative to 4. Bc4', () => {
  const { root } = parsePgnToTree(REGRESSION_PGN);
  const e4 = childBySan(root, 'e4');
  const e5 = childBySan(e4, 'e5');
  const nf3 = childBySan(e5, 'Nf3');
  const nc6 = childBySan(nf3, 'Nc6');

  // 3. d4 is a sideline of 3. Bb5
  assert.deepEqual(nc6.children.map(c => c.san), ['Bb5', 'd4']);
  const d4 = nc6.children[1];
  const exd4 = childBySan(d4, 'exd4');

  // 4. Nxd4 is a sideline of 4. Bc4, inside the 3. d4 sideline
  assert.deepEqual(exd4.children.map(c => c.san), ['Bc4', 'Nxd4']);

  // the main line continues from Bb5, never through the sideline
  const bb5 = nc6.children[0];
  assert.equal(childBySan(bb5, 'a6').san, 'a6');
  assert.deepEqual(
    mainlineSans(root),
    ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6', 'c3', 'O-O'],
  );

  // 5... Nxe4 is a sideline of 5... Be7 (i.e. of O-O)
  const oo = childBySan(childBySan(childBySan(bb5, 'a6'), 'Ba4'), 'Nf6').children[0];
  assert.equal(oo.san, 'O-O');
  assert.deepEqual(oo.children.map(c => c.san), ['Be7', 'Nxe4']);
});

test('every branch node has the correct FEN and ply', () => {
  const { root } = parsePgnToTree(REGRESSION_PGN);
  const e4 = childBySan(root, 'e4');
  const nc6 = childBySan(childBySan(childBySan(e4, 'e5'), 'Nf3'), 'Nc6');
  const d4 = nc6.children[1];
  const exd4 = childBySan(d4, 'exd4');
  const bc4 = exd4.children[0];
  const nxd4 = exd4.children[1];

  assert.equal(d4.ply, 5);
  assert.equal(exd4.ply, 6);
  assert.equal(bc4.ply, 7);
  assert.equal(nxd4.ply, 7);

  assert.equal(d4.fen, fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'd4']));
  assert.equal(exd4.fen, fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4']));
  assert.equal(bc4.fen, fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Bc4']));
  assert.equal(nxd4.fen, fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4']));

  const bb5 = childBySan(nc6, 'Bb5');
  const a6 = childBySan(bb5, 'a6');
  const ba4 = childBySan(a6, 'Ba4');
  const nf6 = childBySan(ba4, 'Nf6');
  const oo = nf6.children[0];
  assert.equal(oo.san, 'O-O');
  const nxe4 = oo.children[1];
  assert.equal(nxe4.san, 'Nxe4');
  assert.equal(
    nxe4.fen,
    fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Nxe4']),
  );
});

test('every branch node has a valid, navigable path', () => {
  const { root } = parsePgnToTree(REGRESSION_PGN);
  const tree = makeTree(root);
  const e4 = childBySan(root, 'e4');
  const e5 = childBySan(e4, 'e5');
  const nf3 = childBySan(e5, 'Nf3');
  const nc6 = childBySan(nf3, 'Nc6');
  const d4 = nc6.children[1];
  const exd4 = childBySan(d4, 'exd4');
  const nxd4 = exd4.children[1];
  const bb5 = childBySan(nc6, 'Bb5');
  const a6 = childBySan(bb5, 'a6');
  const ba4 = childBySan(a6, 'Ba4');
  const nf6 = childBySan(ba4, 'Nf6');
  const oo = nf6.children[0];
  assert.equal(oo.san, 'O-O');
  const nxe4 = oo.children[1];

  const checkPath = (nodes: TreeNode[], expectedSan: string, isMainline: boolean): void => {
    const path = pathOf(nodes);
    assert.ok(tree.pathExists(path), `path for ${expectedSan} should exist`);
    assert.equal(tree.longestValidPath(path), path, `path for ${expectedSan} should be fully valid`);
    assert.equal(tree.nodeAtPath(path).san, expectedSan);
    assert.equal(tree.pathIsMainline(path), isMainline, `mainline flag for ${expectedSan}`);
  };

  checkPath([root, e4, e5, nf3, nc6], 'Nc6', true);
  checkPath([root, e4, e5, nf3, nc6, d4], 'd4', false);
  checkPath([root, e4, e5, nf3, nc6, d4, exd4], 'exd4', false);
  checkPath([root, e4, e5, nf3, nc6, d4, exd4, nxd4], 'Nxd4', false);
  checkPath([root, e4, e5, nf3, nc6, bb5, a6, ba4, nf6, oo, nxe4], 'Nxe4', false);
});

test('pgn export and re-import preserve the nested variation', () => {
  const first = parsePgnToTree(REGRESSION_PGN);
  const exported = renderFullPgn(first.root, first.initialFen, first.variant);
  assert.ok(exported.includes('(3. d4 exd4 4. Bc4 (4. Nxd4))'), `export missing nested variation: ${exported}`);

  const second = parsePgnToTree(exported);
  const nc6 = childBySan(childBySan(childBySan(childBySan(second.root, 'e4'), 'e5'), 'Nf3'), 'Nc6');
  assert.deepEqual(nc6.children.map(c => c.san), ['Bb5', 'd4']);
  const exd4 = childBySan(nc6.children[1], 'exd4');
  assert.deepEqual(exd4.children.map(c => c.san), ['Bc4', 'Nxd4']);

  // export is stable across a second round-trip
  const reexported = renderFullPgn(second.root, second.initialFen, second.variant);
  assert.equal(reexported, exported);
});

test('deeply nested variations attach at the correct branch points', () => {
  const pgn = '1. e4 e5 (1... c5 2. Nf3 (2. d4 d5 (2... e5)) d6) 2. Nf3 Nc6 *';
  const { root, initialFen, variant } = parsePgnToTree(pgn);
  const e4 = childBySan(root, 'e4');
  const e5 = e4.children[0];
  const c5 = e4.children[1];
  assert.equal(e5.san, 'e5');
  assert.equal(c5.san, 'c5');

  // inside the c5 sideline: 2. Nf3 with nested 2. d4, then d6 continues Nf3
  assert.deepEqual(c5.children.map(c => c.san), ['Nf3', 'd4']);
  const nf3 = c5.children[0];
  const d4 = c5.children[1];
  assert.deepEqual(nf3.children.map(c => c.san), ['d6']);
  assert.deepEqual(d4.children.map(c => c.san), ['d5', 'e5']);

  // third level: 2... e5 is a sideline OF 2... d5, i.e. a second child of d4
  const d5 = d4.children[0];
  assert.deepEqual(d5.children.map(c => c.san), []);
  assert.equal(d4.children[1].san, 'e5');

  // FENs at each branch point
  assert.equal(d4.fen, fenAfter(['e4', 'c5', 'd4']));
  assert.equal(d5.fen, fenAfter(['e4', 'c5', 'd4', 'd5']));
  assert.equal(d4.children[1].fen, fenAfter(['e4', 'c5', 'd4', 'e5']));
  assert.equal(nf3.fen, fenAfter(['e4', 'c5', 'Nf3']));
  assert.equal(childBySan(nf3, 'd6').fen, fenAfter(['e4', 'c5', 'Nf3', 'd6']));

  // the game main line is untouched
  assert.deepEqual(mainlineSans(root), ['e4', 'e5', 'Nf3', 'Nc6']);

  // paths navigate into the third level
  const tree = makeTree(root);
  const deepPath = pathOf([root, e4, c5, d4, d5]);
  assert.equal(tree.longestValidPath(deepPath), deepPath);
  assert.equal(tree.nodeAtPath(deepPath).san, 'd5');
  assert.ok(!tree.pathIsMainline(deepPath));

  // round-trip keeps the three levels
  const exported = renderFullPgn(root, initialFen, variant);
  const again = parsePgnToTree(exported);
  const c5again = childBySan(childBySan(again.root, 'e4'), 'c5');
  assert.deepEqual(c5again.children.map(c => c.san), ['Nf3', 'd4']);
  assert.deepEqual(c5again.children[1].children.map(c => c.san), ['d5', 'e5']);
});

test('tree wrapper helpers see sideline nodes', () => {
  const { root } = parsePgnToTree(REGRESSION_PGN);
  const tree: TreeWrapper = makeTree(root);
  const e4 = childBySan(root, 'e4');
  const e5 = childBySan(e4, 'e5');
  const nf3 = childBySan(e5, 'Nf3');
  const nc6 = childBySan(nf3, 'Nc6');
  const d4 = nc6.children[1];
  const d4Path = pathOf([root, e4, e5, nf3, nc6, d4]);
  assert.ok(tree.pathExists(d4Path));
  assert.equal(tree.nodeAtPath(d4Path).san, 'd4');
  const nodes = tree.getNodeList(d4Path);
  assert.deepEqual(nodes.map(n => n.san), [undefined, 'e4', 'e5', 'Nf3', 'Nc6', 'd4']);
});
