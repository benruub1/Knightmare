// Opening identification from the Lichess chess-openings dataset.
//
// The dataset ships with the app as TSV files (ECO, name and PGN moves). Every
// opening is replayed once and indexed by its final *position key* (EPD:
// placement, side to move, castling and legally relevant en passant), so a
// transposition matches the same opening as its canonical move order. Matching
// walks the game position by position and keeps the deepest known opening;
// beyond opening theory the last match is retained.

import { defaultPosition } from 'chessops/variant';
import { makeFen } from 'chessops/fen';
import { parseSan } from 'chessops/san';
import { makeUci, parseUci } from 'chessops/util';

import { positionKeyFromFen } from './analysis/positionIdentity';

export interface OpeningEntry {
  eco: string;
  name: string;
  /** UCI moves from the standard starting position. */
  moves: string[];
}

export interface OpeningMatch {
  eco: string;
  name: string;
  /** Half-moves played when this opening was reached. */
  ply: number;
}

/** Position key of the standard starting position; openings only apply from it. */
export const OPENING_START_KEY = positionKeyFromFen(
  'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
);

/** Position key of the current board state. */
const keyOf = (pos: ReturnType<typeof defaultPosition>): string =>
  positionKeyFromFen(makeFen(pos.toSetup()));

/** Parse the PGN movetext of one dataset row into UCI moves. Returns null when
 *  the row cannot be replayed (malformed data is skipped, never guessed). */
export const openingMoves = (pgn: string): string[] | null => {
  const pos = defaultPosition('chess');
  const moves: string[] = [];
  for (const token of pgn.split(/\s+/)) {
    if (!token || /^\d+\.+$/.test(token) || token.startsWith('$') || /^\d+\.\.\.$/.test(token)) {
      continue;
    }
    if (token === '*' || token === '1-0' || token === '0-1' || token === '1/2-1/2') continue;
    const formatted = token.replace(/^\d+\.+/, '');
    if (!formatted) continue;
    const move = parseSan(pos, formatted);
    if (!move) return null;
    moves.push(makeUci(move));
    pos.play(move);
  }
  return moves;
};

/** All entries of the dataset's TSV text (one header line, then rows). */
export const parseOpeningTsv = (text: string, into: OpeningEntry[] = []): OpeningEntry[] => {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.startsWith('eco\t')) continue;
    const [eco, name, pgn] = line.split('\t');
    if (!eco || !name || !pgn) continue;
    const moves = openingMoves(pgn);
    if (moves) into.push({ eco, name, moves });
  }
  return into;
};

/** Position key after every move, or undefined when a move is illegal. */
const positionKeys = (moves: readonly string[]): string[] | undefined => {
  const pos = defaultPosition('chess');
  const keys: string[] = [];
  for (const uci of moves) {
    const move = parseUci(uci);
    if (!move || !pos.isLegal(move)) return undefined;
    pos.play(move);
    keys.push(keyOf(pos));
  }
  return keys;
};

/**
 * Index every opening by the position it ends in. The most specific entry wins
 * a shared position (a transposition keeps the longest known line).
 */
export const buildOpeningIndex = (
  entries: readonly OpeningEntry[],
): Map<string, OpeningMatch> => {
  const ordered = [...entries].sort(
    (left, right) =>
      right.moves.length - left.moves.length ||
      left.eco.localeCompare(right.eco) ||
      left.name.localeCompare(right.name),
  );
  const index = new Map<string, OpeningMatch>();
  for (const entry of ordered) {
    const keys = positionKeys(entry.moves);
    if (!keys) continue;
    const key = keys[keys.length - 1]!;
    if (!index.has(key)) {
      index.set(key, { eco: entry.eco, name: entry.name, ply: entry.moves.length });
    }
  }
  return index;
};

/**
 * Deepest opening reached by this game. Only positions along the played moves
 * are consulted; a custom starting position never matches opening theory.
 */
export const identifyOpening = (
  index: ReadonlyMap<string, OpeningMatch>,
  startFen: string,
  uciMoves: readonly string[],
): OpeningMatch | undefined => {
  let key: string;
  try {
    key = positionKeyFromFen(startFen);
  } catch {
    return undefined;
  }
  if (key !== OPENING_START_KEY) return undefined;
  const pos = defaultPosition('chess');
  let match = index.get(key);
  let ply = 0;
  for (const uci of uciMoves) {
    const move = parseUci(uci);
    if (!move || !pos.isLegal(move)) break;
    pos.play(move);
    ply += 1;
    key = keyOf(pos);
    const found = index.get(key);
    // Beyond theory the last recognized opening is retained.
    if (found) match = found;
  }
  return match;
};

export interface OpeningFamily {
  /** Complete opening name as identified, preserved verbatim. */
  name: string;
  /** Text before the first colon, or the whole name when there is none. */
  family: string;
  /** Text after the first colon, or null when the name has no variation. */
  variation: string | null;
}

/**
 * Split an opening name into family and variation on its first colon:
 * "Sicilian Defense: Najdorf Variation" → family "Sicilian Defense",
 * variation "Najdorf Variation"; "English Opening" → family
 * "English Opening", variation null. Deliberately kept separate and simple
 * so a richer family mapping can replace it later without touching callers.
 */
export const splitOpeningName = (name: string): OpeningFamily => {
  const trimmed = name.trim();
  const colon = trimmed.indexOf(':');
  if (colon === -1) return { name: trimmed, family: trimmed, variation: null };
  const family = trimmed.slice(0, colon).trim();
  const variation = trimmed.slice(colon + 1).trim();
  if (!family) return { name: trimmed, family: trimmed, variation: null };
  return { name: trimmed, family, variation: variation || null };
};

const OPENING_FILES = ['a', 'b', 'c', 'd', 'e'] as const;

/**
 * The app's opening book. The dataset is distributed with the app and read
 * locally; identification stays synchronous once loaded and never calls an
 * external API.
 */
export class OpeningBook {
  private index?: Map<string, OpeningMatch>;

  constructor(private readonly readText: (file: string) => Promise<string>) {}

  async load(): Promise<void> {
    if (this.index) return;
    const texts = await Promise.all(OPENING_FILES.map(file => this.readText(file)));
    this.index = buildOpeningIndex(parseOpeningTsv(texts.join('\n')));
  }

  get ready(): boolean {
    return this.index !== undefined;
  }

  identify(startFen: string, moves: readonly string[]): OpeningMatch | undefined {
    return this.index ? identifyOpening(this.index, startFen, moves) : undefined;
  }
}
