// M1b model-level annotation tests: %cal/%csl directives <-> node shapes,
// comment directive stripping, NAG <-> glyph conversion, and multi-game
// isolation — without the jsdom board (see board.test.ts for gestures).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import parsePgnToTree, { parsePgnGames } from '../src/tree/pgnImport';
import { renderFullPgn } from '../src/tree/pgnExport';
import { displayComment } from '../src/movelist';
import type { TreeNode } from '../src/tree/types';

const exportOf = (root: TreeNode, initialFen: FEN, variant: VariantKey, headers?: Array<[string, string]>): string =>
  renderFullPgn(root, initialFen, variant, headers);

test('a %cal arrow becomes a two-square shape with its brush color', () => {
  const { root } = parsePgnToTree('1. e4 { [%cal Ge2e4] } *');
  const e4 = root.children[0]!;
  assert.deepEqual(e4.shapes, [{ orig: 'e2', dest: 'e4', brush: 'green' }]);
  assert.equal(e4.comments, undefined, 'shape-only comment must not leave an empty text entry');
});

test('multiple arrows and all four colors parse', () => {
  const { root } = parsePgnToTree('1. e4 { [%cal Ge2e4,Rd7d5,Yg1f3,Ba2a3] } *');
  assert.deepEqual(root.children[0]!.shapes, [
    { orig: 'e2', dest: 'e4', brush: 'green' },
    { orig: 'd7', dest: 'd5', brush: 'red' },
    { orig: 'g1', dest: 'f3', brush: 'yellow' },
    { orig: 'a2', dest: 'a3', brush: 'blue' },
  ]);
});

test('%csl circles become single-square shapes; mixed with text', () => {
  const { root } = parsePgnToTree('1. e4 { king fork [%csl Ge2,Rd8] } *');
  const e4 = root.children[0]!;
  assert.deepEqual(e4.shapes, [
    { orig: 'e2', brush: 'green' },
    { orig: 'd8', brush: 'red' },
  ]);
  assert.deepEqual(e4.comments?.map(c => c.text), ['king fork']);
});

test('a comment before a variation move attaches to that variation node', () => {
  const { root } = parsePgnToTree('1. e4 e5 ( { [%csl Rc5] } 1... c5 ) 2. Nf3 *');
  const e4 = root.children[0]!;
  const c5 = e4.children[1]!;
  assert.equal(c5.san, 'c5');
  assert.deepEqual(c5.shapes, [{ orig: 'c5', brush: 'red' }]);
  assert.equal(c5.comments, undefined, 'leading comment text is empty after stripping');
  assert.equal(e4.children[0]!.san, 'e5', 'mainline child stays first');
});

test('a game-leading comment attaches to the root', () => {
  const { root } = parsePgnToTree('{ opening note } 1. e4 *');
  assert.deepEqual(root.comments?.map(c => c.text), ['opening note']);
});

test('unknown directives and %eval stay in the comment text', () => {
  const { root } = parsePgnToTree('1. e4 { [%eval #+0.3] nice } *');
  const e4 = root.children[0]!;
  assert.equal(e4.comments?.[0]?.text, '[%eval #+0.3] nice');
  assert.equal(e4.shapes, undefined);

  const malformed = parsePgnToTree('1. e4 { [%cal Ze2e4] } *');
  assert.equal(malformed.root.children[0]!.shapes, undefined, 'Z is not a brush color');
  assert.equal(malformed.root.children[0]!.comments?.[0]?.text, '[%cal Ze2e4]');
});

test('engine eval directives are hidden from the move tree but kept in PGN', () => {
  assert.equal(displayComment('[%eval 0.18]'), '', 'eval-only comments disappear');
  assert.equal(displayComment('nice move [%eval #+0.3]'), 'nice move');
  assert.equal(displayComment('[%eval -1.2] sharp'), 'sharp');

  const parsed = parsePgnToTree('1. e4 { [%eval 0.18] e4 note } *');
  assert.equal(parsed.root.children[0]!.comments?.[0]?.text, '[%eval 0.18] e4 note');
  const exported = renderFullPgn(parsed.root, parsed.initialFen, 'standard', parsed.headers);
  assert.ok(exported.includes('[%eval 0.18] e4 note'), 'export retains engine eval');
});

test('shapes and comments round trip through export and re-import', () => {
  const pgn = '1. e4 { check this [%cal Ge2e4,Rd7d5] } e5 { [%csl Rc5] } *';
  const first = parsePgnToTree(pgn);
  const exported = exportOf(first.root, first.initialFen, first.variant, first.headers);
  assert.ok(exported.includes('[%cal Ge2e4,Rd7d5]'), exported);
  assert.ok(exported.includes('[%csl Rc5]'), exported);

  const second = parsePgnToTree(exported);
  assert.deepEqual(second.root.children[0]!.shapes, first.root.children[0]!.shapes);
  assert.deepEqual(second.root.children[0]!.children[0]!.shapes, first.root.children[0]!.children[0]!.shapes);
  assert.deepEqual(
    second.root.children[0]!.comments?.map(c => c.text),
    ['check this'],
  );
  assert.deepEqual(second.root.children[0]!.children[0]!.comments, undefined);
});

test('root-level shapes round trip via the game-start comment', () => {
  const first = parsePgnToTree('{ [%csl Ge2] } 1. e4 *');
  assert.deepEqual(first.root.shapes, [{ orig: 'e2', brush: 'green' }]);
  const exported = exportOf(first.root, first.initialFen, first.variant, first.headers);
  const second = parsePgnToTree(exported);
  assert.deepEqual(second.root.shapes, [{ orig: 'e2', brush: 'green' }]);
});

test('nags convert to catalog glyphs and back; unknown nags survive', () => {
  const { root } = parsePgnToTree('1. e4! e5?? 2. Nf3 $20 *');
  const e4 = root.children[0]!;
  assert.deepEqual(e4.glyphs, [{ id: 1, name: 'Good move', symbol: '!' }]);
  assert.deepEqual(e4.children[0]!.glyphs, [{ id: 4, name: 'Blunder', symbol: '??' }]);
  assert.deepEqual(e4.children[0]!.children[0]!.glyphs, [{ id: 20, name: 'NAG 20', symbol: '$20' }]);

  const first = parsePgnToTree('1. e4! e5?? 2. Nf3 $20 *');
  const exported = exportOf(first.root, first.initialFen, first.variant);
  assert.ok(exported.includes('$1'), exported);
  assert.ok(exported.includes('$4'), exported);
  assert.ok(exported.includes('$20'), exported);
  const second = parsePgnToTree(exported);
  assert.deepEqual(
    second.root.children[0]!.glyphs?.map(g => g.id),
    first.root.children[0]!.glyphs?.map(g => g.id),
  );
  assert.deepEqual(
    second.root.children[0]!.children[0]!.children[0]!.glyphs?.map(g => g.id),
    [20],
  );
});

test('headers pass through the export verbatim and in order', () => {
  const pgn = '[Event "Test Cup"]\n[Site "Somewhere"]\n[Round "3"]\n\n1. e4 *';
  const game = parsePgnGames(pgn);
  assert.equal(game.length, 1);
  assert.ok(game[0].ok);
  if (!game[0].ok) return;
  const out = exportOf(
    game[0].game.root,
    game[0].game.initialFen,
    game[0].game.variant,
    game[0].game.headers,
  );
  assert.deepEqual(
    [...out.matchAll(/^\[(\w+) "(.*)"\]$/gm)].map(m => [m[1], m[2]]),
    [
      ['Event', 'Test Cup'],
      ['Site', 'Somewhere'],
      ['Round', '3'],
    ],
  );
  assert.ok(out.endsWith('*'), out);
});
