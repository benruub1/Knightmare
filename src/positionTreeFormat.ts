// Knightmare-only PGN headers for saved positions (Milestone 3).
//
// A stored position keeps the *whole game* PGN in `tree_pgn` so the moves
// before the saved node (history) and root-level annotations survive, plus
// two custom headers describing where the saved node sits and what
// assessment it carries (chessops has no way to serialize a NAG on the
// root itself):
//
//   [KMPath "e4 e5 Nf3"]    SAN chain from the game root to the saved node
//   [KMRootGlyphs "1 4"]    root glyph ids, space-joined NAG numbers
//
// The path is stored as SAN rather than node ids because ids are derived
// per-UCI and SAN re-parses straight through the standard PGN loader.
// Both headers are stripped from the session on load (see
// openSavedPosition), so they never appear in exports or re-saves.
//
// Space-joining avoids all PGN escaping/quoting rules; every element is a
// SAN token or a number, neither of which can contain a space.
import type { GlyphId } from './tree/types';

export const KM_PATH_HEADER = 'KMPath';
export const KM_ROOT_GLYPHS_HEADER = 'KMRootGlyphs';

export const encodeKmPath = (sans: readonly string[]): string => sans.join(' ');

export const decodeKmPath = (value: string): string[] => value.split(/\s+/).filter(Boolean);

export const encodeKmRootGlyphs = (ids: readonly GlyphId[]): string => ids.join(' ');

/** Drop anything that is not a finite integer (tolerates hand-edited PGN). */
export const decodeKmRootGlyphs = (value: string): GlyphId[] =>
  value
    .split(/\s+/)
    .map(part => Number.parseInt(part, 10))
    .filter(Number.isFinite);

/** True when a header pair is one of ours (never exported). */
export const isKmHeader = ([key]: readonly [string, string]): boolean =>
  key === KM_PATH_HEADER || key === KM_ROOT_GLYPHS_HEADER;

/** A copy of `headers` without the Knightmare-only pairs. */
export const stripKmHeaders = (headers: ReadonlyArray<[string, string]>): Array<[string, string]> =>
  headers.filter(header => !isKmHeader(header));
