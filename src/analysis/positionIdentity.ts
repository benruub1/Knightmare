// Stable identity for position-based analysis and study theory. The key is
// chessops' EPD form: piece placement, side to move, castling rights and en
// passant availability. Halfmove/fullmove counters are excluded, so two move
// orders reaching the same chess position share a key.

import { makeFen, parseFen } from 'chessops/fen';

export type PositionKey = string;
type Setup = Parameters<typeof makeFen>[0];

/** Canonical key from a parsed setup (clocks deliberately ignored). */
export const positionKeyFromSetup = (setup: Setup): PositionKey =>
  makeFen(setup, { epd: true });

/** Canonical key from a full or partial FEN. Invalid FENs fail loudly. */
export const positionKeyFromFen = (fen: string): PositionKey => {
  const parsed = parseFen(fen);
  if (parsed.isErr) throw new Error(`Invalid FEN: ${fen}`);
  return positionKeyFromSetup(parsed.value);
};

export const samePosition = (a: PositionKey, b: PositionKey): boolean => a === b;
