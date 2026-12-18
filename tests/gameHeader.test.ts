// Player/result bars attached to the analysis board: names follow their piece
// colour (flipping swaps the bars), tags come only from the active game's PGN.
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { test } from 'node:test';

import {
  combinedGameLabel,
  displayResult,
  gameHeaderData,
  headersWithPlayerNames,
  playerScore,
  renderGamePlayers,
  type BoardOrientation,
  type PgnHeaders,
} from '../src/gameHeader';
import parsePgnToTree from '../src/tree/pgnImport';

const dom = new JSDOM(`<!doctype html><body>
  <div class="analyse__board-row">
    <div class="analyse__board-frame">
      <div class="analyse__player-strip analyse__player-strip--top" hidden></div>
      <div class="analyse__board main-board"></div>
      <div class="analyse__player-strip analyse__player-strip--bottom" hidden></div>
    </div>
  </div>
</body>`, { url: 'http://localhost/' });
(globalThis as Record<string, unknown>).document = dom.window.document;

const frame = dom.window.document.querySelector<HTMLElement>('.analyse__board-frame')!;
const top = frame.querySelector<HTMLElement>('.analyse__player-strip--top')!;
const bottom = frame.querySelector<HTMLElement>('.analyse__player-strip--bottom')!;
const row = frame.closest<HTMLElement>('.analyse__board-row')!;

const headers = (entries: Record<string, string>): PgnHeaders => Object.entries(entries);
const render = (tags: PgnHeaders, orientation: BoardOrientation = 'white'): void => {
  renderGamePlayers(frame, tags, orientation);
};

const samplePgn = [
  '[Event "Test Game"]',
  '[White "Magnus Carlsen"]',
  '[Black "Hikaru Nakamura"]',
  '[WhiteElo "2830"]',
  '[BlackElo "2800"]',
  '[Result "1-0"]',
  '',
  '1. e4 e5 1-0',
].join('\n');

test('complete headers render on the correct side of the board and follow flips', () => {
  render(parsePgnToTree(samplePgn).headers);
  assert.equal(frame.classList.contains('has-players'), true);
  assert.equal(top.hidden, false);
  assert.equal(bottom.hidden, false);
  // White pieces at the bottom: white player's bar is below the board.
  assert.equal(bottom.textContent, '1 | Magnus Carlsen (2830)');
  assert.equal(top.textContent, '0 | Hikaru Nakamura (2800)');
  assert.equal(bottom.querySelector('.player-strip__score--win')?.textContent, '1');
  assert.equal(top.querySelector('.player-strip__score--loss')?.textContent, '0');
  assert.equal(frame.getAttribute('aria-label'), 'Magnus Carlsen (2830) — 1-0 — Hikaru Nakamura (2800)');

  render(parsePgnToTree(samplePgn).headers, 'black');
  assert.equal(top.textContent, '1 | Magnus Carlsen (2830)', 'white player follows the white pieces');
  assert.equal(bottom.textContent, '0 | Hikaru Nakamura (2800)', 'black player follows the black pieces');
});

test('the bars are placed directly around the board element', () => {
  const children = [...frame.children];
  assert.equal(children[0].classList.contains('analyse__player-strip--top'), true);
  assert.equal(children[1].classList.contains('analyse__board'), true);
  assert.equal(children[2].classList.contains('analyse__player-strip--bottom'), true);
  assert.equal(frame.querySelector('.analyse__game-header'), null, 'no separate header above the board');
});

test('names without ratings are shown as-is', () => {
  render(headers({ White: 'Alice', Black: 'Bob', Result: '1-0' }));
  assert.equal(bottom.textContent, '1 | Alice');
  assert.equal(top.textContent, '0 | Bob');
  assert.equal(frame.querySelectorAll('.player-strip__separator').length, 2);
  assert.equal(bottom.querySelector('.player-strip__rating'), null);
});

test('a rating without a name is never shown alone', () => {
  render(headers({ White: 'Alice', WhiteElo: '2450', BlackElo: '2380', Result: '1-0' }));
  assert.equal(bottom.textContent, '1 | Alice (2450)');
  assert.equal(top.hidden, true);
  assert.equal(frame.getAttribute('aria-label'), 'Alice (2450) — 1-0');
});

test('no player metadata hides both bars and restores the board', () => {
  render(headers({ Event: 'Sample', Result: '*' }));
  assert.equal(top.hidden, true);
  assert.equal(bottom.hidden, true);
  assert.equal(frame.classList.contains('has-players'), false);
  assert.equal(row.classList.contains('has-players'), false);
  assert.equal(frame.hasAttribute('aria-label'), false);
  assert.equal(gameHeaderData(headers({ Result: '*' })), null);
});

test('each player sees half the result: 1 green, 0 red, 1/2 grey, * none', () => {
  assert.deepEqual(playerScore('1-0', 'white'), { text: '1', kind: 'win' });
  assert.deepEqual(playerScore('1-0', 'black'), { text: '0', kind: 'loss' });
  assert.deepEqual(playerScore('0-1', 'white'), { text: '0', kind: 'loss' });
  assert.deepEqual(playerScore('0-1', 'black'), { text: '1', kind: 'win' });
  assert.deepEqual(playerScore('1/2-1/2', 'white'), { text: '1/2', kind: 'draw' });
  assert.deepEqual(playerScore('1/2-1/2', 'black'), { text: '1/2', kind: 'draw' });
  assert.equal(playerScore('*', 'white'), undefined);

  for (const result of ['1-0', '0-1', '1/2-1/2', '*']) {
    assert.equal(displayResult(result), result);
    render(headers({ White: 'A', Black: 'B', Result: result }));
    const whiteScore = bottom.querySelector('.player-strip__score')?.textContent ?? '';
    const blackScore = top.querySelector('.player-strip__score')?.textContent ?? '';
    assert.deepEqual([whiteScore, blackScore], [
      playerScore(result, 'white')?.text ?? '',
      playerScore(result, 'black')?.text ?? '',
    ]);
    if (result === '*') {
      assert.equal(bottom.textContent, 'A', 'unfinished games show no score or separator');
    }
  }
});

test('switching games replaces the bars, and a FEN load clears them', () => {
  render(headers({ White: 'First', Black: 'Other', Result: '1-0' }));
  assert.match(bottom.textContent ?? '', /First/);
  render(headers({ White: 'Second', Black: 'Player', Result: '0-1' }));
  assert.match(bottom.textContent ?? '', /Second/);
  assert.doesNotMatch(bottom.textContent ?? '', /First/);
  render(headers({ FEN: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', SetUp: '1' }));
  assert.equal(top.hidden, true);
  assert.equal(bottom.hidden, true);
});

test('a multi-game PGN shows only the loaded game, never the other one', () => {
  const pgn = [
    '[White "First Player"]', '[Black "Opponent"]', '[WhiteElo "2400"]', '[Result "1-0"]', '',
    '1. e4 e5 1-0', '',
    '[White "Second Player"]', '[Black "Someone Else"]', '[Result "0-1"]', '',
    '1. d4 d5 0-1',
  ].join('\n');
  render(parsePgnToTree(pgn).headers);
  assert.match(frame.getAttribute('aria-label') ?? '', /First Player/);
  assert.doesNotMatch(frame.getAttribute('aria-label') ?? '', /Second Player/);
});

test('a single library game PGN shows its own metadata', () => {
  const pgn = '[White "Library White"]\n[Black "Library Black"]\n[BlackElo "1999"]\n[Result "1/2-1/2"]\n\n1. Nf3 Nf6 1/2-1/2';
  render(parsePgnToTree(pgn).headers);
  assert.equal(combinedGameLabel(gameHeaderData(parsePgnToTree(pgn).headers)!), 'Library White — 1/2-1/2 — Library Black (1999)');
  assert.equal(bottom.textContent, '1/2 | Library White');
  assert.equal(top.textContent, '1/2 | Library Black (1999)');
  assert.ok(bottom.querySelector('.player-strip__score--draw'));
  assert.ok(top.querySelector('.player-strip__score--draw'));
});

test('a linked player name replaces the PGN name for display only', () => {
  const headers: PgnHeaders = [
    ['White', 'chess_master'],
    ['Black', 'Opponent'],
    ['Result', '1-0'],
  ];
  assert.deepEqual(headersWithPlayerNames(headers, { white: 'Klaas de Vries' }), [
    ['White', 'Klaas de Vries'],
    ['Black', 'Opponent'],
    ['Result', '1-0'],
  ]);
  assert.deepEqual(headersWithPlayerNames(headers, {}), headers, 'nothing linked, nothing changes');
  assert.deepEqual(
    headersWithPlayerNames(headers, { white: '  ', black: null }),
    headers,
    'blank names are ignored',
  );
});
