// Section 1: PGN stays synchronized with the move tree — model-level
// contracts backing the live textarea sync (single source of truth).
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseUci } from 'chessops';
import { makeFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';

import { completeNode } from '../src/tree/node';
import { makeTree } from '../src/tree/tree';
import parsePgnToTree from '../src/tree/pgnImport';
import { renderFullPgn } from '../src/tree/pgnExport';
import type { TreeNode } from '../src/tree/types';

const exportOf = (root: TreeNode, initialFen: FEN, variant: VariantKey): string =>
  renderFullPgn(root, initialFen, variant);

// Mirror of App.userMove's node construction, exercised without the DOM.
const playMoveAt = (
  root: TreeNode,
  variant: VariantKey,
  path: string,
  uci: string,
): string | undefined => {
  const tree = makeTree(root);
  const at = tree.nodeAtPath(path);
  // clone: node.pos() memoizes a shared Position; makeSanAndPlay mutates it
  const pos = at.pos().unwrap(
    p => p.clone(),
    () => undefined,
  );
  if (!pos) return undefined;
  const move = parseUci(uci);
  if (!move) return undefined;
  const san = makeSanAndPlay(pos, move);
  const fen = makeFen(pos.toSetup());
  const newNode = completeNode(variant)({ ply: at.ply + 1, san, fen, uci, children: [] });
  return tree.addNode(newNode, path);
};

test('playing a main-line move extends the exported PGN immediately', () => {
  const game = parsePgnToTree('1. e4 e5 *');
  const before = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(before, '1. e4 e5 *');

  // walk to the end (path for e5)
  const e4 = game.root.children[0];
  const e5 = e4.children[0];
  const endPath = e4.id + e5.id;

  const newPath = playMoveAt(game.root, game.variant, endPath, 'g1f3');
  assert.ok(newPath, 'move should be added');
  const after = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(after, '1. e4 e5 2. Nf3 *');
});

test('playing a move at a branch point creates a variation in the export', () => {
  const game = parsePgnToTree('1. e4 e5 2. Nf3 Nc6 *');
  const before = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(before, '1. e4 e5 2. Nf3 Nc6 *');

  const tree = makeTree(game.root);
  const afterE4 = tree.nodeAtPath(game.root.children[0].id); // after 1. e4
  const newPath = playMoveAt(game.root, game.variant, game.root.children[0].id, 'c7c5');
  assert.ok(newPath, 'alternative should be added');
  const after = exportOf(game.root, game.initialFen, game.variant);
  // variations render right after the move they replace, PGN-style
  assert.match(after, /^1\. e4 e5 \(1\.\.\. c5\)/, `variation missing: ${after}`);
  assert.match(after, /2\. Nf3 Nc6 \*$/, `main line disturbed: ${after}`);
  assert.equal(afterE4.children[0].uci, 'e7e5');
});

test('navigating between existing positions does not alter the export', () => {
  const game = parsePgnToTree(
    '1. e4 e5 (1... c5 2. Nf3 (2. d4 cxd4)) 2. Nf3 Nc6 3. Bb5 *',
  );
  const before = exportOf(game.root, game.initialFen, game.variant);

  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1]; // sideline of 1... e5
  const varNf3 = c5.children[0]; // 2. Nf3 inside the variation
  const varD4 = c5.children[1]; // (2. d4 …) is an alternative to 2. Nf3
  const paths = [
    '',
    e4.id,
    e4.id + e4.children[0].id,
    e4.id + c5.id,
    e4.id + c5.id + varNf3.id,
    e4.id + c5.id + varD4.id + varD4.children[0].id,
  ];
  for (const p of paths) {
    const node = tree.nodeAtPath(p);
    assert.equal(tree.longestValidPath(p), p, `path ${p} should be valid`);
    assert.ok(node.fen.length > 0, `path ${p} should resolve to a node`);
  }
  const after = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(after, before, 'navigation must not change the exported PGN');
});

test('branch switching resolves the right position without touching siblings', () => {
  const game = parsePgnToTree('1. e4 e5 (1... c5 2. Nf3) 2. Nf3 Nc6 *');
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];
  const c5 = e4.children[1];

  const mainFen = tree.nodeAtPath(e4.id + e4.children[0].id).fen;
  const varFen = tree.nodeAtPath(e4.id + c5.id).fen;
  assert.notEqual(mainFen, varFen);
  // distinct middlegame structures: …e5 vs …c5
  assert.match(mainFen, /4p3/);
  assert.match(varFen, /2p5/);
  // switching back and forth yields the same FENs and same export
  const exportBefore = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(tree.nodeAtPath(e4.id + e4.children[0].id).fen, mainFen);
  assert.equal(tree.nodeAtPath(e4.id + c5.id).fen, varFen);
  assert.equal(exportOf(game.root, game.initialFen, game.variant), exportBefore);
});

test('comments survive an export → re-import round trip', () => {
  const pgn = `[Event "Sample"]

1. e4 { king pawn } e5 { replies } (1... c5 { sicilian } 2. Nf3 { knight }) 2. Nf3 *`;
  const first = parsePgnToTree(pgn);
  const exported = exportOf(first.root, first.initialFen, first.variant);

  assert.match(exported, /e4 \{ king pawn \}/, exported);
  assert.match(exported, /e5 \{ replies \}/, exported);
  assert.match(exported, /c5 \{ sicilian \}/, exported);
  assert.match(exported, /Nf3 \{ knight \}/, exported);
  // variation structure preserved alongside comments
  assert.match(exported, /\(1\.\.\. c5 \{ sicilian \} 2\. Nf3 \{ knight \}\)/, exported);

  const second = parsePgnToTree(exported);
  const reexported = exportOf(second.root, second.initialFen, second.variant);
  assert.equal(reexported, exported, 'comment round trip must be stable');
  assert.equal(first.variant, second.variant);
  assert.equal(first.initialFen, second.initialFen);
});

test('a comment between two main-line moves round trips', () => {
  const pgn = '1. e4 { hello } e5 2. Nf3 *';
  const first = parsePgnToTree(pgn);
  const exported = exportOf(first.root, first.initialFen, first.variant);
  assert.equal(exported, '1. e4 { hello } e5 2. Nf3 *');
  const second = parsePgnToTree(exported);
  assert.equal(exportOf(second.root, second.initialFen, second.variant), exported);
});

test('comment editing via setCommentAt is reflected in the export', () => {
  const game = parsePgnToTree('1. e4 e5 *');
  const tree = makeTree(game.root);
  const e4 = game.root.children[0];

  tree.setCommentAt({ id: 'x', by: 'me', text: 'a label' }, e4.id);
  let out = exportOf(game.root, game.initialFen, game.variant);
  assert.match(out, /e4 \{ a label \}/, out);

  tree.updateAt(e4.id, n => n.comments![0]!.text = 'edited');
  out = exportOf(game.root, game.initialFen, game.variant);
  assert.match(out, /e4 \{ edited \}/, out);

  // clearing the comment removes it from the export
  tree.setCommentAt({ id: 'x', by: 'me', text: '' }, e4.id);
  out = exportOf(game.root, game.initialFen, game.variant);
  assert.equal(out, '1. e4 e5 *');
});

test('an illegal game setup fails without producing a partial result', () => {
  // chessops silently drops tokens whose SAN does not fit the position, so
  // the load-failure path is a broken setup (FEN header), which must throw —
  // App.setPgn catches it and leaves the previous tree in place.
  assert.throws(() => parsePgnToTree('[FEN "8/8/8/8/8/8/8/8"] 1. e4 *'));
});
