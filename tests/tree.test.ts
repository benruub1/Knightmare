import assert from 'node:assert/strict';
import { test } from 'node:test';

import parsePgnToTree from '../src/tree/pgnImport';
import { makeTree } from '../src/tree/tree';
import * as treePath from '../src/tree/path';
import { completeNode } from '../src/tree/node';

test('parses a simple mainline into a tree', () => {
  const { root, initialFen, variant } = parsePgnToTree('1. e4 e5 2. Nf3 *');
  assert.equal(variant, 'standard');
  assert.equal(initialFen, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.equal(root.ply, 0);
  assert.equal(root.children.length, 1);
  const e4 = root.children[0];
  assert.equal(e4.san, 'e4');
  assert.equal(e4.uci, 'e2e4');
  assert.equal(e4.ply, 1);
  assert.equal(e4.children[0].san, 'e5');
  assert.equal(e4.children[0].children[0].san, 'Nf3');
});

test('root node exposes computed dests, check, and fen', () => {
  const { root } = parsePgnToTree('1. e4 *');
  assert.ok(root.dests().get('e2')?.includes('e4'));
  assert.equal(root.check(), false);
  assert.equal(root.children[0].fen, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
});

test('variations become siblings of the mainline child', () => {
  const { root } = parsePgnToTree('1. e4 e5 (1... c5) 2. Nf3 *');
  const e4 = root.children[0];
  assert.equal(e4.children[0].san, 'e5');
  assert.equal(e4.children[1].san, 'c5');
  // "(1... c5)" closes before 2. Nf3, so the variation has no children
  assert.equal(e4.children[1].children.length, 0);
  assert.equal(e4.children[0].children[0].san, 'Nf3');
});

test('multi-move variations nest under the variation node', () => {
  const { root } = parsePgnToTree('1. e4 e5 (1... c5 2. Nf3 d6) 2. Nf3 Nc6 *');
  const e4 = root.children[0];
  const c5 = e4.children[1];
  assert.equal(c5.san, 'c5');
  assert.equal(c5.children[0].san, 'Nf3');
  assert.equal(c5.children[0].children[0].san, 'd6');
  // mainline resumes after the variation: 2. Nf3 Nc6 continues from e5
  assert.equal(e4.children[0].children[0].san, 'Nf3');
  assert.equal(e4.children[0].children[0].children[0].san, 'Nc6');
});

test('path navigation via makeTree', () => {
  const { root } = parsePgnToTree('1. e4 e5 2. Nf3 Nc6 *');
  const tree = makeTree(root);
  const e4 = root.children[0];
  const path = e4.id + e4.children[0].id;
  assert.ok(tree.pathExists(path));
  assert.equal(tree.nodeAtPath(path).san, 'e5');
  assert.ok(!tree.pathExists(path + 'zz'));
  assert.ok(tree.pathIsMainline(path));
  assert.equal(tree.longestValidPath(path + 'ab'), path);
  assert.deepEqual(
    tree.getNodeList(path).map(n => n.san),
    [undefined, 'e4', 'e5'],
  );
});

test('addNode appends a played move and returns the new path', () => {
  const { root } = parsePgnToTree('1. e4 *');
  const tree = makeTree(root);
  const newNode = completeNode('standard')({
    ply: 2,
    san: 'e5',
    fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    uci: 'e7e5',
    children: [],
  });
  const newPath = tree.addNode(newNode, root.children[0].id);
  assert.equal(newPath, root.children[0].id + newNode.id);
  assert.equal(tree.nodeAtPath(newPath!).san, 'e5');
  assert.equal(root.children[0].children[0].san, 'e5');
});

test('variations become siblings when adding to a node with mainline children', () => {
  const { root } = parsePgnToTree('1. e4 e5 *');
  const tree = makeTree(root);
  const e4 = root.children[0];
  const c5 = completeNode('standard')({
    ply: 2,
    san: 'c5',
    fen: 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
    uci: 'c7c5',
    children: [],
  });
  const newPath = tree.addNode(c5, e4.id);
  assert.equal(e4.children[1].san, 'c5');
  assert.ok(newPath);
  assert.ok(!tree.pathIsMainline(newPath!));
});

test('path helpers', () => {
  assert.equal(treePath.size('abcd'), 2);
  assert.equal(treePath.head('abcd'), 'ab');
  assert.equal(treePath.tail('abcd'), 'cd');
  assert.equal(treePath.init('abcd'), 'ab');
  assert.equal(treePath.last('abcd'), 'cd');
  assert.ok(treePath.contains('abcdef', 'ab'));
  assert.equal(treePath.intersection('abcdef', 'abxy'), 'ab');
});
