// NAG <-> glyph conversion for the move-tree model.
// The catalog covers the six move-assessment NAGs used by lila (names as in
// lila's server-side Glyph fixtures). NAGs outside the catalog are preserved
// as synthetic glyphs ($N symbol) so round trips never discard information.
import type { Glyph, GlyphId } from './types';

interface GlyphDef {
  name: string;
  symbol: string;
}

const CATALOG: Partial<Record<GlyphId, GlyphDef>> = {
  1: { name: 'Good move', symbol: '!' },
  2: { name: 'Mistake', symbol: '?' },
  3: { name: 'Brilliant', symbol: '!!' },
  4: { name: 'Blunder', symbol: '??' },
  5: { name: 'Interesting', symbol: '!?' },
  6: { name: 'Dubious move', symbol: '?!' },
};

export const nagToGlyph = (nag: GlyphId): Glyph => {
  const def = CATALOG[nag];
  return def ? { id: nag, ...def } : { id: nag, name: `NAG ${nag}`, symbol: `$${nag}` };
};

export const nagsToGlyphs = (nags: readonly GlyphId[]): Glyph[] => nags.map(nagToGlyph);

export const glyphsToNags = (glyphs: readonly Glyph[] | undefined): GlyphId[] =>
  (glyphs ?? []).map(glyph => glyph.id);

/** The six move-assessment glyphs the annotate menu offers (catalog ids). */
export const MOVE_GLYPH_IDS: readonly GlyphId[] = [1, 2, 3, 4, 5, 6];

/** Move-list CSS class per catalog glyph id (lila's inlineView ordering). */
export const GLYPH_CLASS: Partial<Record<GlyphId, string>> = {
  1: 'good',
  2: 'mistake',
  3: 'brilliant',
  4: 'blunder',
  5: 'interesting',
  6: 'inaccuracy',
};
