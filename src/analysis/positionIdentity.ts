// Stable identity for position-based analysis. FEN fields 5-6 are deliberately
// excluded: halfmove clock and fullmove number do not change available moves,
// while piece placement, side to move, castling rights, and en passant do.
// Do not use this as a persistence key yet; it is the identity contract only.

export type PositionKey = string;

const CASTLING_ORDER = 'KQkq';

const normalizeCastling = (castling: string): string | undefined => {
  if (castling === '-') return '-';
  if (!castling || castling.includes('-')) return undefined;
  const seen = new Set<string>();
  for (const char of castling) {
    if (!CASTLING_ORDER.includes(char) || seen.has(char)) return undefined;
    seen.add(char);
  }
  return [...CASTLING_ORDER].filter(char => seen.has(char)).join('');
};

const normalizeEnPassant = (ep: string): string | undefined => {
  if (ep === '-') return '-';
  return /^[a-h][1-8]$/i.test(ep) ? ep.toLowerCase() : undefined;
};

/**
 * Canonical key from the first four FEN fields.
 *
 * The en passant field is retained exactly. Two otherwise identical positions
 * with different en passant rights are intentionally distinct because their
 * legal move sets differ.
 */
export const positionKeyFromFen = (fen: string): PositionKey => {
  const fields = fen.trim().split(/\s+/);
  if (fields.length < 4) throw new Error(`Invalid FEN: ${fen}`);
  const [placement, sideToMove, castling, enPassant] = fields;
  if (!placement || (sideToMove !== 'w' && sideToMove !== 'b')) {
    throw new Error(`Invalid FEN: ${fen}`);
  }
  const normalizedCastling = normalizeCastling(castling!);
  const normalizedEnPassant = normalizeEnPassant(enPassant!);
  if (normalizedCastling === undefined || normalizedEnPassant === undefined) {
    throw new Error(`Invalid FEN: ${fen}`);
  }
  return `${placement} ${sideToMove} ${normalizedCastling} ${normalizedEnPassant}`;
};

export const samePosition = (a: PositionKey, b: PositionKey): boolean => a === b;
