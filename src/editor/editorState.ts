// Board-editor position state and rules.
//
// The editor deliberately separates four concepts:
//   - FEN syntax validity (chessops parseFen)
//   - structural position validity (kings, castling prerequisites, EP)
//   - engine analyzability (the editor's Analyze gate)
//   - legal game position (never required by the editor)
//
// Positions with no kings, multiple kings, extra queens, pawns on unusual
// ranks, etc. are accepted as long as the FEN itself parses. Analyze has its
// own, much narrower gate (see analyzeEligibility).

import { attacks } from 'chessops/attacks';
import { Board, boardEquals } from 'chessops/board';
import { makeFen, parseFen } from 'chessops/fen';
import { SquareSet } from 'chessops/squareSet';
import type { Color, Piece, Role, Square } from 'chessops/types';
import {
  makeSquare,
  opposite,
  parseSquare,
  squareFile,
  squareFromCoords,
  squareRank,
} from 'chessops/util';

export type CastlingRight = 'K' | 'Q' | 'k' | 'q';
export const CASTLING_RIGHTS: readonly CastlingRight[] = ['K', 'Q', 'k', 'q'];

export interface CastlingFlags {
  K: boolean;
  Q: boolean;
  k: boolean;
  q: boolean;
}

export interface SelectedPiece {
  color: Color;
  role: Role;
}

export interface EditorSnapshot {
  board: Board;
  turn: Color;
  castling: CastlingFlags;
  epSquare: Square | undefined;
  halfmoves: number;
  fullmoves: number;
}

export interface AnalyzeEligibility {
  ok: boolean;
  reason?: string;
}

export interface EditorShape {
  orig: Square;
  dest?: Square;
  brush?: string;
}

const CASTLING_GEOMETRY: Record<
  CastlingRight,
  { color: Color; king: Square; rook: Square; label: string }
> = {
  K: { color: 'white', king: parseSquare('e1')!, rook: parseSquare('h1')!, label: 'White kingside (K)' },
  Q: { color: 'white', king: parseSquare('e1')!, rook: parseSquare('a1')!, label: 'White queenside (Q)' },
  k: { color: 'black', king: parseSquare('e8')!, rook: parseSquare('h8')!, label: 'Black kingside (k)' },
  q: { color: 'black', king: parseSquare('e8')!, rook: parseSquare('a8')!, label: 'Black queenside (q)' },
};

export const castlingLabel = (right: CastlingRight): string => CASTLING_GEOMETRY[right].label;

export const emptyCastling = (): CastlingFlags => ({ K: false, Q: false, k: false, q: false });
export const fullCastling = (): CastlingFlags => ({ K: true, Q: true, k: true, q: true });

const isPiece = (piece: Piece | undefined, color: Color, role: Role): boolean =>
  piece?.color === color && piece.role === role;

/**
 * Pawns may not stand on their promotion rank. The rule applies to both
 * colours and is enforced by the store, so a drag, a click placement and any
 * other caller can never leave the board in an illegal state. FEN import is
 * deliberately exempt: pasted positions still keep their historical data.
 */
export const isPawnRankRestricted = (square: Square): boolean => {
  const rank = squareRank(square);
  return rank === 0 || rank === 7;
};

export const placementAllowed = (square: Square, piece: SelectedPiece): boolean =>
  piece.role !== 'pawn' || !isPawnRankRestricted(square);

/** First pawn found on rank 1 or 8, or undefined when the board is clean. */
export const restrictedPawnSquare = (board: Board): Square | undefined => {
  for (const [square, piece] of board) {
    if (piece.role === 'pawn' && isPawnRankRestricted(square)) return square;
  }
  return undefined;
};

/**
 * A restricted pawn that `next` has and `previous` did not. FEN import keeps
 * arbitrary positions (including pawns on rank 1/8), so edits to such a
 * position must not be blocked by the pawn that was already there. Only a
 * newly introduced one is illegal.
 */
export const introducedRestrictedPawn = (
  previous: Board,
  next: Board,
): Square | undefined => {
  for (const [square, piece] of next) {
    if (piece.role !== 'pawn' || !isPawnRankRestricted(square)) continue;
    const before = previous.get(square);
    if (before?.color === piece.color && before.role === piece.role) continue;
    return square;
  }
  return undefined;
};

/** Deep copy a snapshot so history and callers never share a mutable board. */
export const cloneSnapshot = (snapshot: EditorSnapshot): EditorSnapshot => ({
  board: snapshot.board.clone(),
  turn: snapshot.turn,
  castling: { ...snapshot.castling },
  epSquare: snapshot.epSquare,
  halfmoves: snapshot.halfmoves,
  fullmoves: snapshot.fullmoves,
});

export const emptySnapshot = (): EditorSnapshot => ({
  board: Board.empty(),
  turn: 'white',
  castling: emptyCastling(),
  epSquare: undefined,
  halfmoves: 0,
  fullmoves: 1,
});

export const startingSnapshot = (): EditorSnapshot => ({
  board: Board.default(),
  turn: 'white',
  castling: fullCastling(),
  epSquare: undefined,
  halfmoves: 0,
  fullmoves: 1,
});

/** True when the required king and rook occupy their original squares. */
export const castlingAvailable = (snapshot: EditorSnapshot, right: CastlingRight): boolean => {
  const geometry = CASTLING_GEOMETRY[right];
  return (
    isPiece(snapshot.board.get(geometry.king), geometry.color, 'king') &&
    isPiece(snapshot.board.get(geometry.rook), geometry.color, 'rook')
  );
};

export const castlingAvailability = (snapshot: EditorSnapshot): CastlingFlags => ({
  K: castlingAvailable(snapshot, 'K'),
  Q: castlingAvailable(snapshot, 'Q'),
  k: castlingAvailable(snapshot, 'k'),
  q: castlingAvailable(snapshot, 'q'),
});

/**
 * Eligible en-passant targets for the current side to move. This mirrors
 * Lichess's editor rule: the capturing side needs a pawn adjacent to the
 * double-pushed pawn, and both squares on the pushed pawn's file behind it
 * must be empty. Only one target can ever be chosen by the UI.
 */
export const eligibleEnPassantTargets = (snapshot: EditorSnapshot): Square[] => {
  const { board, turn } = snapshot;
  const targets: Square[] = [];
  const has = (file: number, rank: number, color: Color, role: Role): boolean =>
    file >= 0 && file < 8 && isPiece(board.get(squareFromCoords(file, rank)!), color, role);
  const empty = (file: number, rank: number): boolean =>
    file >= 0 && file < 8 && !board.has(squareFromCoords(file, rank)!);

  if (turn === 'white') {
    // Black pawn on rank 5 (index 4), white pawn adjacent on the same rank,
    // and ranks 6/7 empty on the black pawn's file.
    for (let file = 0; file < 8; file++) {
      if (!has(file, 4, 'black', 'pawn')) continue;
      const adjacent = has(file - 1, 4, 'white', 'pawn') || has(file + 1, 4, 'white', 'pawn');
      if (adjacent && empty(file, 5) && empty(file, 6)) {
        targets.push(squareFromCoords(file, 5)!);
      }
    }
  } else {
    // White pawn on rank 4 (index 3), black pawn adjacent, ranks 2/3 empty.
    for (let file = 0; file < 8; file++) {
      if (!has(file, 3, 'white', 'pawn')) continue;
      const adjacent = has(file - 1, 3, 'black', 'pawn') || has(file + 1, 3, 'black', 'pawn');
      if (adjacent && empty(file, 2) && empty(file, 1)) {
        targets.push(squareFromCoords(file, 2)!);
      }
    }
  }
  return targets;
};

/** Whether the given color's king (any of them) is attacked. */
export const isKingInCheck = (board: Board, color: Color): boolean => {
  const kings = board.pieces(color, 'king');
  if (kings.isEmpty()) return false;
  const enemy = opposite(color);
  for (const [square, piece] of board) {
    if (piece.color !== enemy) continue;
    if (attacks(piece, square, board.occupied).intersects(kings)) return true;
  }
  return false;
};

/**
 * The editor's Analyze gate. It intentionally does not use legal-move
 * validation. Exactly one king per side is required, and the side that just
 * moved (the side not to move) must not be in check.
 */
export const analyzeEligibility = (snapshot: EditorSnapshot): AnalyzeEligibility => {
  const whiteKings = snapshot.board.pieces('white', 'king').size();
  const blackKings = snapshot.board.pieces('black', 'king').size();
  if (whiteKings !== 1) {
    return { ok: false, reason: 'Analysis needs exactly one white king.' };
  }
  if (blackKings !== 1) {
    return { ok: false, reason: 'Analysis needs exactly one black king.' };
  }
  if (isKingInCheck(snapshot.board, opposite(snapshot.turn))) {
    return { ok: false, reason: 'The side that just moved is in check.' };
  }
  return { ok: true };
};

/** Normalize editor metadata after a board/turn change. */
export const normalizeSnapshot = (snapshot: EditorSnapshot): EditorSnapshot => {
  const next = cloneSnapshot(snapshot);
  const available = castlingAvailability(next);
  for (const right of CASTLING_RIGHTS) {
    if (!available[right]) next.castling[right] = false;
  }
  if (next.epSquare !== undefined && !eligibleEnPassantTargets(next).includes(next.epSquare)) {
    next.epSquare = undefined;
  }
  next.halfmoves = Math.max(0, Math.min(9999, Math.trunc(next.halfmoves) || 0));
  next.fullmoves = Math.max(1, Math.min(9999, Math.trunc(next.fullmoves) || 1));
  return next;
};

export const snapshotsEqual = (left: EditorSnapshot, right: EditorSnapshot): boolean =>
  left.turn === right.turn &&
  left.epSquare === right.epSquare &&
  left.halfmoves === right.halfmoves &&
  left.fullmoves === right.fullmoves &&
  CASTLING_RIGHTS.every(flag => left.castling[flag] === right.castling[flag]) &&
  boardEquals(left.board, right.board);

const toSetup = (snapshot: EditorSnapshot) => {
  let castlingRights = SquareSet.empty();
  for (const right of CASTLING_RIGHTS) {
    if (snapshot.castling[right]) {
      castlingRights = castlingRights.with(CASTLING_GEOMETRY[right].rook);
    }
  }
  return {
    board: snapshot.board.clone(),
    pockets: undefined,
    turn: snapshot.turn,
    castlingRights,
    epSquare: snapshot.epSquare,
    remainingChecks: undefined,
    halfmoves: snapshot.halfmoves,
    fullmoves: snapshot.fullmoves,
  };
};

export const snapshotToFen = (snapshot: EditorSnapshot): string => makeFen(toSetup(snapshot));

export interface ParsedEditorFen {
  snapshot: EditorSnapshot;
  fen: string;
}

/**
 * Parse a FEN into editor state. Only syntax is enforced; unreachable
 * positions are accepted. Castling rights are kept only when their required
 * pieces are present, and an ineligible EP target is dropped.
 */
export const snapshotFromFen = (fen: string): ParsedEditorFen => {
  const parsed = parseFen(fen.trim());
  if (parsed.isErr) {
    throw new Error(`Invalid FEN: ${parsed.error.message}`);
  }
  const setup = parsed.value;
  const castling: CastlingFlags = {
    K: setup.castlingRights.has(CASTLING_GEOMETRY.K.rook),
    Q: setup.castlingRights.has(CASTLING_GEOMETRY.Q.rook),
    k: setup.castlingRights.has(CASTLING_GEOMETRY.k.rook),
    q: setup.castlingRights.has(CASTLING_GEOMETRY.q.rook),
  };
  const snapshot = normalizeSnapshot({
    board: setup.board.clone(),
    turn: setup.turn,
    castling,
    epSquare: setup.epSquare,
    halfmoves: setup.halfmoves,
    fullmoves: setup.fullmoves,
  });
  return { snapshot, fen: snapshotToFen(snapshot) };
};

export const isValidFenSyntax = (fen: string): boolean => parseFen(fen.trim()).isOk;

/** Undo/redo history. Snapshots are cloned on both sides of the boundary. */
export class EditorHistory {
  private past: EditorSnapshot[] = [];
  private future: EditorSnapshot[] = [];

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  push(snapshot: EditorSnapshot): void {
    this.past.push(cloneSnapshot(snapshot));
    this.future = [];
  }

  undo(current: EditorSnapshot): EditorSnapshot | undefined {
    const previous = this.past.pop();
    if (!previous) return undefined;
    this.future.push(cloneSnapshot(current));
    return cloneSnapshot(previous);
  }

  redo(current: EditorSnapshot): EditorSnapshot | undefined {
    const next = this.future.pop();
    if (!next) return undefined;
    this.past.push(cloneSnapshot(current));
    return cloneSnapshot(next);
  }

  clear(): void {
    this.past = [];
    this.future = [];
  }
}

/**
 * In-memory editor store. It is intentionally not persisted: the working
 * position survives navigation within the running app but a fresh launch
 * starts empty.
 */
export class EditorStore {
  private current: EditorSnapshot;
  private readonly history = new EditorHistory();
  private readonly listeners = new Set<() => void>();
  orientation: Color = 'white';
  selected: SelectedPiece | undefined;
  swapPieceBoxes = true;
  shapes: EditorShape[] = [];

  constructor(initial: EditorSnapshot = emptySnapshot()) {
    this.current = normalizeSnapshot(initial);
  }

  get snapshot(): EditorSnapshot {
    return cloneSnapshot(this.current);
  }

  get fen(): string {
    return snapshotToFen(this.current);
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private commit(next: EditorSnapshot): boolean {
    const normalized = normalizeSnapshot(next);
    if (snapshotsEqual(this.current, normalized)) return false;
    this.history.push(this.current);
    this.current = normalized;
    this.notify();
    return true;
  }

  place(square: Square, piece: SelectedPiece): boolean {
    if (!placementAllowed(square, piece)) return false;
    const board = this.current.board.clone();
    board.set(square, { color: piece.color, role: piece.role });
    return this.commit({ ...cloneSnapshot(this.current), board });
  }

  remove(square: Square): boolean {
    if (!this.current.board.has(square)) return false;
    const board = this.current.board.clone();
    board.take(square);
    return this.commit({ ...cloneSnapshot(this.current), board });
  }

  move(from: Square, to: Square): boolean {
    const piece = this.current.board.get(from);
    if (!piece) return false;
    if (!placementAllowed(to, piece)) return false;
    const board = this.current.board.clone();
    board.take(from);
    board.set(to, piece);
    return this.commit({ ...cloneSnapshot(this.current), board });
  }

  /** Apply a board produced by Chessground's free-move editor. */
  syncBoard(board: Board): boolean {
    // Free dragging can target rank 1/8. Reject the whole board instead of
    // silently deleting the pawn, so the caller can restore the last valid
    // position and show feedback. A restricted pawn carried over from an
    // imported FEN is allowed to stay put; only a new one is illegal.
    if (introducedRestrictedPawn(this.current.board, board) !== undefined) return false;
    return this.commit({ ...cloneSnapshot(this.current), board: board.clone() });
  }

  setTurn(turn: Color): boolean {
    return this.commit({ ...cloneSnapshot(this.current), turn });
  }

  setCastling(right: CastlingRight, enabled: boolean): boolean {
    if (enabled && !castlingAvailable(this.current, right)) return false;
    const castling = { ...this.current.castling, [right]: enabled };
    return this.commit({ ...cloneSnapshot(this.current), castling });
  }

  setEnPassant(square: Square | undefined): boolean {
    if (square !== undefined && !eligibleEnPassantTargets(this.current).includes(square)) {
      return false;
    }
    return this.commit({ ...cloneSnapshot(this.current), epSquare: square });
  }

  setHalfmoves(value: number): boolean {
    return this.commit({ ...cloneSnapshot(this.current), halfmoves: value });
  }

  setFullmoves(value: number): boolean {
    return this.commit({ ...cloneSnapshot(this.current), fullmoves: value });
  }

  importFen(fen: string): boolean {
    const parsed = snapshotFromFen(fen);
    return this.commit(parsed.snapshot);
  }

  startPosition(): boolean {
    return this.commit(startingSnapshot());
  }

  clearBoard(): boolean {
    return this.commit(emptySnapshot());
  }

  undo(): boolean {
    const previous = this.history.undo(this.current);
    if (!previous) return false;
    this.current = normalizeSnapshot(previous);
    this.notify();
    return true;
  }

  redo(): boolean {
    const next = this.history.redo(this.current);
    if (!next) return false;
    this.current = normalizeSnapshot(next);
    this.notify();
    return true;
  }

  flip(): void {
    this.orientation = opposite(this.orientation);
    this.notify();
  }

  select(piece: SelectedPiece): void {
    this.selected = { ...piece };
    this.notify();
  }

  deselect(): void {
    if (!this.selected) return;
    this.selected = undefined;
    this.notify();
  }

  setSwapPieceBoxes(enabled: boolean): void {
    if (this.swapPieceBoxes === enabled) return;
    this.swapPieceBoxes = enabled;
    this.notify();
  }

  setShapes(shapes: EditorShape[]): void {
    this.shapes = shapes.map(shape => ({ ...shape }));
    this.notify();
  }

  squareName(square: Square): string {
    return makeSquare(square);
  }

  squareCoords(square: Square): { file: number; rank: number } {
    return { file: squareFile(square), rank: squareRank(square) };
  }
}
