// Opening identification against the distributed Lichess chess-openings data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';

import {
  buildOpeningIndex,
  identifyOpening,
  parseOpeningTsv,
  type OpeningMatch,
} from '../src/openings';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
let index: Map<string, OpeningMatch>;

before(() => {
  const text = ['a', 'b', 'c', 'd', 'e']
    .map(file => readFileSync(`${process.cwd()}/assets/openings/${file}.tsv`, 'utf8'))
    .join('\n');
  const entries = parseOpeningTsv(text);
  assert.ok(entries.length > 3000, `the whole dataset parses (${entries.length})`);
  index = buildOpeningIndex(entries);
});

test('the Ruy Lopez is identified by its moves', () => {
  const match = identifyOpening(index, START_FEN, [
    'e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5',
  ]);
  assert.equal(match?.eco, 'C60');
  assert.match(match?.name ?? '', /Ruy Lopez/);
  assert.equal(match?.ply, 5);
});

test('transpositions match the same opening as the canonical order', () => {
  // 1.Nf3 d5 2.g3 reaches the same position as 1.g3 d5 2.Nf3.
  const a = identifyOpening(index, START_FEN, ['g1f3', 'd7d5', 'g2g3']);
  const b = identifyOpening(index, START_FEN, ['g2g3', 'd7d5', 'g1f3']);
  assert.ok(a);
  assert.deepEqual(a, b);
});

test('the most specific variation wins as the game progresses', () => {
  const base = identifyOpening(index, START_FEN, ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5']);
  const deeper = identifyOpening(index, START_FEN, [
    'e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6',
  ]);
  assert.ok(base && deeper);
  assert.ok(deeper.ply >= base.ply);
  assert.match(deeper.name, /Ruy Lopez/);
});

test('beyond opening theory the last recognized opening is retained', () => {
  const prefix = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6', 'b5a4', 'g8f6', 'e1g1', 'f8e7'];
  const known = identifyOpening(index, START_FEN, prefix)!;
  const shuffled = [...prefix, 'g1h1', 'e8f8', 'h1g1', 'f8e8', 'g1h1', 'e8f8'];
  const beyond = identifyOpening(index, START_FEN, shuffled)!;
  assert.equal(beyond.name, known.name, 'the last recognized opening is kept');
  assert.equal(beyond.ply, known.ply, 'the reported ply stays the one of the match');
});

test('undoing moves recalculates to the earlier opening', () => {
  const early = identifyOpening(index, START_FEN, ['e2e4']);
  const late = identifyOpening(index, START_FEN, ['e2e4', 'e7e5', 'g1f3']);
  assert.ok(early && late);
  const undone = identifyOpening(index, START_FEN, ['e2e4']);
  assert.deepEqual(undone, early);
  assert.notDeepEqual(late, early);
});

test('a custom starting position never matches opening theory', () => {
  assert.equal(
    identifyOpening(index, '4k3/8/8/8/8/8/8/4K3 w - - 0 1', ['e1e2']),
    undefined,
  );
  assert.equal(identifyOpening(index, START_FEN, []), undefined);
});
