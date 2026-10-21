import assert from 'node:assert/strict';
import { test } from 'node:test';

import parsePgnToTree, { renderPgnError } from '../src/tree/pgnImport';
import { renderFullPgn, renderNodesTxt } from '../src/tree/pgnExport';

test('round-trips a simple pgn', () => {
  const input = '1. e4 e5 2. Nf3 Nc6 *';
  const { root, initialFen, variant } = parsePgnToTree(input);
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(out.includes('1. e4 e5 2. Nf3 Nc6'));
});

test('renders variations in parentheses', () => {
  const { root, initialFen, variant } = parsePgnToTree('1. e4 e5 (1... c5) 2. Nf3 *');
  const out = renderFullPgn(root, initialFen, variant);
  assert.match(out, /1\. e4 e5 \(1\.\.\. c5\)/);
  assert.ok(out.includes('2. Nf3'));
});

test('renders a non-standard starting position as a FEN tag', () => {
  const { root, initialFen, variant } = parsePgnToTree('[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 *');
  assert.equal(variant, 'standard');
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(out.includes('[FEN "'));
  assert.ok(out.includes('1... e5'));
});

test('initial fen omitted from tags for the standard start', () => {
  const { root, initialFen, variant } = parsePgnToTree('1. e4 *');
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(!out.includes('[FEN'));
});

test('renderNodesTxt skips empty trees', () => {
  assert.equal(renderNodesTxt({ id: '', ply: 0, fen: '', children: [] }, true), '');
});

test('renderPgnError falls back to the raw message', () => {
  assert.equal(renderPgnError(), 'PGN error: ');
  assert.ok(renderPgnError('some parse failure').includes('some parse failure'));
});

test('illegal move throws a descriptive error', () => {
  assert.throws(() => parsePgnToTree('1. e5 *'), /Can't play e5/);
});
