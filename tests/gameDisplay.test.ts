// Participant labels: online games lead with the account username, OTB games
// with the person's name. The original PGN name is only a fallback.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  participantLabel,
  participantLabels,
  participantNameLabel,
} from '../src/gameDisplay';

const row = (overrides = {}) => ({
  whiteName: 'chess_master',
  blackName: 'Opponent',
  whitePlayerName: 'Klaas de Vries',
  blackPlayerName: null,
  whiteAccountName: 'chess_master',
  blackAccountName: null,
  sourcePlatform: 'lichess',
  ...overrides,
});

test('an online participant shows the username first and the person second', () => {
  assert.equal(participantLabel(row(), 'white'), 'chess_master (Klaas de Vries)');
});

test('an OTB participant shows the person name unchanged', () => {
  const otb = row({
    whiteName: 'K. de Vries',
    whitePlayerName: 'Klaas de Vries',
    whiteAccountName: null,
    sourcePlatform: null,
  });
  assert.equal(participantLabel(otb, 'white'), 'Klaas de Vries');
});

test('an online game without a linked account falls back safely', () => {
  const unlinked = row({ whitePlayerName: 'Klaas de Vries', whiteAccountName: null });
  assert.equal(
    participantLabel(unlinked, 'white'),
    'chess_master',
    'never the canonical name alone',
  );
  const unassigned = row({ whitePlayerName: null, whiteAccountName: null });
  assert.equal(participantLabel(unassigned, 'white'), 'chess_master');
});

test('an account with no player name still displays', () => {
  assert.equal(participantLabel(row({ whitePlayerName: null }), 'white'), 'chess_master');
});

test('identical account and player names are not repeated', () => {
  assert.equal(
    participantLabel(row({ whitePlayerName: 'chess_master' }), 'white'),
    'chess_master',
  );
});

test('both sides are labelled independently', () => {
  const game = row({
    blackName: 'magnus',
    blackPlayerName: 'Magnus Carlsen',
    blackAccountName: 'magnus',
    sourcePlatform: 'chesscom',
  });
  assert.deepEqual(participantLabels(game), {
    white: 'chess_master (Klaas de Vries)',
    black: 'magnus (Magnus Carlsen)',
  });
});

test('the opened game and the library render the identical participant string', () => {
  const library = participantLabels(
    row({ whiteName: 'chess_master', whitePlayerName: 'Klaas de Vries', whiteAccountName: 'chess_master' }),
  ).white;
  // The opened game feeds the same per-side helper from GameParticipant data.
  const opened = participantNameLabel({
    original: 'chess_master',
    player: 'Klaas de Vries',
    account: 'chess_master',
    online: true,
  });
  assert.equal(library, 'chess_master (Klaas de Vries)');
  assert.equal(opened, library);
});

test('a participant from another platform shows its own username', () => {
  assert.equal(
    participantNameLabel({
      original: 'master_cc',
      player: 'Klaas de Vries',
      account: 'master_cc',
      online: true,
    }),
    'master_cc (Klaas de Vries)',
  );
});
