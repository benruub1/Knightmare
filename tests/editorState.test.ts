// Board-editor rules: FEN import, arbitrary-position tolerance, castling and
// en-passant prerequisites, the Analyze gate, and undo/redo history.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSquare } from 'chessops/util';

import {
  EditorStore,
  analyzeEligibility,
  castlingAvailability,
  eligibleEnPassantTargets,
  emptySnapshot,
  isPawnRankRestricted,
  isValidFenSyntax,
  normalizeSnapshot,
  placementAllowed,
  restrictedPawnSquare,
  snapshotFromFen,
  snapshotToFen,
  startingSnapshot,
} from '../src/editor/editorState';

const square = (name: string) => parseSquare(name)!;

const fenOf = (fen: string): string => snapshotFromFen(fen).fen;

test('FEN syntax: rejects malformed input but keeps the message useful', () => {
  assert.equal(isValidFenSyntax(''), false);
  assert.equal(isValidFenSyntax('not a fen'), false);
  assert.equal(isValidFenSyntax('8/8/8/8/8/8/8/8 w - - 0 1'), true);
  assert.throws(() => snapshotFromFen('8/8/8/8/8/8/8 w - - 0 1'), /Invalid FEN/);
});

test('FEN import normalizes the start position and round-trips it', () => {
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const parsed = snapshotFromFen(start);
  assert.equal(snapshotToFen(parsed.snapshot), start);
  assert.deepEqual(castlingAvailability(parsed.snapshot), {
    K: true,
    Q: true,
    k: true,
    q: true,
  });
});

test('FEN import accepts empty boards and unusual material', () => {
  const empty = fenOf('8/8/8/8/8/8/8/8 w - - 0 1');
  assert.equal(empty, '8/8/8/8/8/8/8/8 w - - 0 1');

  // No kings, extra queens, and a pawn on the first rank are all syntactically
  // fine; only Analyze is gated on a usable king count.
  const odd = snapshotFromFen('P3k3/8/8/8/8/8/8/QQ2K3 w - - 0 1');
  assert.equal(odd.snapshot.board.pieces('white', 'queen').size(), 2);
  assert.equal(odd.snapshot.board.pieces('white', 'king').size(), 1);
  assert.equal(odd.snapshot.board.get(square('a8'))?.role, 'pawn');
});

test('multiple kings import but fail the Analyze gate', () => {
  const parsed = snapshotFromFen('4k3/8/8/8/8/8/8/4K2K w - - 0 1');
  const eligibility = analyzeEligibility(parsed.snapshot);
  assert.equal(eligibility.ok, false);
  assert.match(eligibility.reason ?? '', /white king/i);
});

test('castling rights survive import only while king and rook remain', () => {
  const parsed = snapshotFromFen('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
  assert.deepEqual(castlingAvailability(parsed.snapshot), {
    K: true,
    Q: true,
    k: true,
    q: true,
  });

  const missingRook = snapshotFromFen('r3k2r/8/8/8/8/8/8/R3K3 w KQkq - 0 1');
  assert.equal(missingRook.snapshot.castling.Q, true);
  assert.equal(missingRook.snapshot.castling.K, false);
  assert.match(snapshotToFen(missingRook.snapshot), / w Qkq /);

  const noKings = snapshotFromFen('8/8/8/8/8/8/8/8 w KQkq - 0 1');
  assert.deepEqual(castlingAvailability(noKings.snapshot), {
    K: false,
    Q: false,
    k: false,
    q: false,
  });
});

test('castling cannot be enabled without the original king and rook', () => {
  const store = new EditorStore(emptySnapshot());
  assert.equal(store.setCastling('K', true), false);
  assert.equal(store.snapshot.castling.K, false);

  store.place(square('e1'), { color: 'white', role: 'king' });
  assert.equal(store.setCastling('K', true), false, 'rook is still missing');
  store.place(square('h1'), { color: 'white', role: 'rook' });
  assert.equal(store.setCastling('K', true), true);
  assert.equal(store.snapshot.castling.K, true);

  store.remove(square('h1'));
  assert.equal(store.snapshot.castling.K, false, 'losing the rook disables the right');
});

test('en-passant targets need a double-pushed pawn, a capturer, and empty squares', () => {
  const ready = snapshotFromFen('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
  assert.deepEqual(eligibleEnPassantTargets(ready.snapshot), [square('d6')]);
  assert.equal(ready.snapshot.epSquare, square('d6'));

  const blocked = snapshotFromFen('4k3/8/3N4/3pP3/8/8/8/4K3 w - - 0 1');
  assert.deepEqual(eligibleEnPassantTargets(blocked.snapshot), []);

  const noCapturer = snapshotFromFen('4k3/8/8/3p4/8/8/8/4K3 w - - 0 1');
  assert.deepEqual(eligibleEnPassantTargets(noCapturer.snapshot), []);

  const blackToMove = snapshotFromFen('4k3/8/8/8/3pP3/8/8/4K3 b - - 0 1');
  assert.deepEqual(eligibleEnPassantTargets(blackToMove.snapshot), [square('e3')]);
});

test('an ineligible en-passant square is dropped on import and rejected by the store', () => {
  const parsed = snapshotFromFen('4k3/8/8/3p4/8/8/8/4K3 w - d6 0 1');
  assert.equal(parsed.snapshot.epSquare, undefined);
  assert.doesNotMatch(parsed.fen, / d6 /);

  const store = new EditorStore(snapshotFromFen('4k3/8/8/3pP3/8/8/8/4K3 w - - 0 1').snapshot);
  assert.equal(store.setEnPassant(square('d3')), false);
  assert.equal(store.setEnPassant(square('d6')), true);
  assert.equal(store.snapshot.epSquare, square('d6'));
});

test('Analyze needs exactly one king per side and no check on the side that moved', () => {
  assert.equal(analyzeEligibility(startingSnapshot()).ok, true);

  const noBlackKing = snapshotFromFen('8/8/8/8/8/8/8/4K3 w - - 0 1');
  assert.match(analyzeEligibility(noBlackKing.snapshot).reason ?? '', /black king/i);

  const doubleWhiteKing = snapshotFromFen('4k3/8/8/8/8/8/8/3K1K2 w - - 0 1');
  assert.match(analyzeEligibility(doubleWhiteKing.snapshot).reason ?? '', /white king/i);

  // Black to move, but White (the side that just moved) is in check from a1.
  const illegalCheck = snapshotFromFen('4k3/8/8/8/8/8/8/r3K3 b - - 0 1');
  const eligibility = analyzeEligibility(illegalCheck.snapshot);
  assert.equal(eligibility.ok, false);
  assert.match(eligibility.reason ?? '', /in check/i);

  // The same position with White to move is accepted: the gate only checks the
  // side that just moved, not legal-move availability.
  const whiteToMove = snapshotFromFen('4k3/8/8/8/8/8/8/r3K3 w - - 0 1');
  assert.equal(analyzeEligibility(whiteToMove.snapshot).ok, true);
});

test('metadata is clamped to sane ranges', () => {
  const snapshot = normalizeSnapshot({
    ...emptySnapshot(),
    halfmoves: -5,
    fullmoves: 0,
  });
  assert.equal(snapshot.halfmoves, 0);
  assert.equal(snapshot.fullmoves, 1);

  const high = normalizeSnapshot({
    ...emptySnapshot(),
    halfmoves: 1_000_000,
    fullmoves: 50_000,
  });
  assert.equal(high.halfmoves, 9999);
  assert.equal(high.fullmoves, 9999);
});

test('undo and redo cover placement, metadata, import, start, and clear', () => {
  const store = new EditorStore(emptySnapshot());
  const e1 = square('e1');
  const d1 = square('d1');

  store.place(e1, { color: 'white', role: 'king' });
  store.place(d1, { color: 'white', role: 'queen' });
  store.setTurn('black');
  store.setHalfmoves(7);

  assert.equal(store.canUndo, true);
  assert.equal(store.snapshot.board.get(d1)?.role, 'queen');

  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.halfmoves, 0, 'halfmove change undone');
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.turn, 'white');
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.board.get(d1), undefined);
  assert.equal(store.snapshot.board.get(e1)?.role, 'king');

  assert.equal(store.redo(), true);
  assert.equal(store.snapshot.board.get(d1)?.role, 'queen');
  assert.equal(store.undo(), true);
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.board.get(e1), undefined);

  store.startPosition();
  assert.equal(store.snapshot.board.pieces('white', 'pawn').size(), 8);
  store.clearBoard();
  assert.equal(store.snapshot.board.occupied.isEmpty(), true);
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.board.pieces('white', 'pawn').size(), 8);
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.board.get(e1), undefined);

  store.importFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1');
  assert.equal(store.snapshot.board.pieces('black', 'king').size(), 1);
  assert.equal(store.undo(), true);
  assert.equal(store.snapshot.board.occupied.isEmpty(), true);
});

test('a fresh edit after undo clears the redo branch', () => {
  const store = new EditorStore(emptySnapshot());
  store.place(square('e1'), { color: 'white', role: 'king' });
  store.undo();
  assert.equal(store.canRedo, true);
  store.place(square('d1'), { color: 'white', role: 'queen' });
  assert.equal(store.canRedo, false);
  assert.equal(store.snapshot.board.get(square('d1'))?.role, 'queen');
});

test('undo/redo snapshots are copies, not aliases of live state', () => {
  const store = new EditorStore(emptySnapshot());
  store.place(square('e1'), { color: 'white', role: 'king' });
  const captured = store.snapshot;
  store.remove(square('e1'));
  assert.equal(captured.board.get(square('e1'))?.role, 'king');
  assert.equal(store.snapshot.board.get(square('e1')), undefined);
});

test('pawns may not be placed on rank 1 or 8', () => {
  const store = new EditorStore(emptySnapshot());
  assert.equal(store.place(square('e2'), { color: 'white', role: 'pawn' }), true);
  assert.equal(store.place(square('e1'), { color: 'white', role: 'pawn' }), false);
  assert.equal(store.place(square('e8'), { color: 'black', role: 'pawn' }), false);
  assert.equal(store.snapshot.board.get(square('e1')), undefined);
  assert.equal(store.snapshot.board.get(square('e8')), undefined);

  // The rule does not apply to any other role, in either colour.
  for (const role of ['king', 'queen', 'rook', 'bishop', 'knight', 'pawn'] as const) {
    assert.equal(
      placementAllowed(square('a1'), { color: 'white', role }),
      role !== 'pawn',
      `${role} on a1`,
    );
    assert.equal(
      placementAllowed(square('h8'), { color: 'black', role }),
      role !== 'pawn',
      `${role} on h8`,
    );
  }
  assert.equal(placementAllowed(square('a2'), { color: 'white', role: 'pawn' }), true);
  assert.equal(placementAllowed(square('h7'), { color: 'black', role: 'pawn' }), true);
  assert.equal(isPawnRankRestricted(square('a1')), true);
  assert.equal(isPawnRankRestricted(square('d8')), true);
  assert.equal(isPawnRankRestricted(square('d2')), false);
});

test('dragging or moving a pawn onto rank 1 or 8 is rejected by the store', () => {
  const store = new EditorStore(emptySnapshot());
  const e7 = square('e7');
  store.place(e7, { color: 'white', role: 'pawn' });

  assert.equal(store.move(e7, square('e8')), false, 'pawn cannot promote-rank');
  assert.equal(store.snapshot.board.get(e7)?.role, 'pawn', 'the pawn stays put');
  assert.equal(store.snapshot.board.get(square('e8')), undefined);
  assert.equal(store.move(e7, square('e2')), true);
  assert.equal(store.snapshot.board.get(square('e2'))?.role, 'pawn');

  // A non-pawn may still be moved to the back ranks.
  const a2 = square('a2');
  store.place(a2, { color: 'white', role: 'rook' });
  assert.equal(store.move(a2, square('a1')), true);
});

test('syncBoard rejects a whole board containing an illegal pawn', () => {
  const store = new EditorStore(emptySnapshot());
  store.place(square('d4'), { color: 'white', role: 'knight' });
  const before = store.fen;

  const illegal = emptySnapshot().board;
  illegal.set(square('a8'), { color: 'black', role: 'pawn' });
  illegal.set(square('h1'), { color: 'white', role: 'pawn' });
  assert.equal(store.syncBoard(illegal), false);
  assert.equal(store.fen, before, 'the last valid position is preserved');
  const restricted = restrictedPawnSquare(illegal);
  assert.ok(
    restricted === square('a8') || restricted === square('h1'),
    'one of the illegal pawns is reported',
  );

  const legal = emptySnapshot().board;
  legal.set(square('a7'), { color: 'black', role: 'pawn' });
  legal.set(square('h2'), { color: 'white', role: 'pawn' });
  assert.equal(store.syncBoard(legal), true);
  assert.equal(restrictedPawnSquare(store.snapshot.board), undefined);
});

test('FEN import remains permissive for historical positions', () => {
  const parsed = snapshotFromFen('P3k3/8/8/8/8/8/8/4K3 w - - 0 1');
  assert.equal(parsed.snapshot.board.get(square('a8'))?.role, 'pawn');
  const store = new EditorStore(emptySnapshot());
  assert.equal(store.importFen('P3k3/8/8/8/8/8/8/4K3 w - - 0 1'), true);
  assert.equal(store.snapshot.board.get(square('a8'))?.role, 'pawn');
});

test('a restricted pawn from an imported FEN does not freeze later edits', () => {
  const store = new EditorStore(emptySnapshot());
  store.importFen('p3k3/8/8/8/8/8/8/4K3 w - - 0 1');

  // The imported pawn on a8 stays put; adding an unrelated piece is fine.
  const moved = store.snapshot.board.clone();
  moved.set(square('d5'), { color: 'white', role: 'knight' });
  assert.equal(store.syncBoard(moved), true);
  assert.equal(store.snapshot.board.get(square('a8'))?.role, 'pawn');

  // But a second restricted pawn introduced by an edit is still rejected.
  const introduced = moved.clone();
  introduced.set(square('h8'), { color: 'white', role: 'pawn' });
  assert.equal(store.syncBoard(introduced), false);
  assert.equal(store.snapshot.board.get(square('h8')), undefined);
});

test('orientation, selection, and piece-box settings are session UI state', () => {
  const store = new EditorStore(emptySnapshot());
  assert.equal(store.orientation, 'white');
  store.flip();
  assert.equal(store.orientation, 'black');
  store.flip();
  assert.equal(store.orientation, 'white');

  store.select({ color: 'black', role: 'knight' });
  assert.deepEqual(store.selected, { color: 'black', role: 'knight' });
  store.deselect();
  assert.equal(store.selected, undefined);

  assert.equal(store.swapPieceBoxes, true);
  store.setSwapPieceBoxes(false);
  assert.equal(store.swapPieceBoxes, false);
});
