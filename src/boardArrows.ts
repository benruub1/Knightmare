import { LS_KEYS, type KeyValueStore } from './settings';
// Board arrow layers. Engine PV arrows, opening-explorer frequency arrows,
// and opening-theory arrows are independent layers that can all be
// visible at once. They share chessground's autoShapes channel, which stays
// separate from the user's committed annotations (drawable.shapes).
//
// Explorer arrows use chessground's built-in paleGreen brush: green with the
// same 0.4 opacity as the engine's paleBlue/paleGrey. Study-backed theory
// arrows use a paler yellow (custom paleYellow brush, opacity 0.55,
// registered in app.ts) and are produced by analysis/studyTheory.ts.

import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { parseUci } from 'chessops/util';

import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';

import type { ExplorerMove } from './libraryDb';

const UCI_MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export type ArrowLayer = 'engine' | 'explorer' | 'theory';

export interface ArrowLayerState {
  engine: boolean;
  explorer: boolean;
  theory: boolean;
}

export const DEFAULT_ARROW_LAYERS: ArrowLayerState = {
  engine: true,
  explorer: true,
  theory: false,
};

/** Restore the layer toggles. Invalid or legacy values fall back per layer. */
export const loadArrowLayers = (store: KeyValueStore): ArrowLayerState => {
  const fallback = { ...DEFAULT_ARROW_LAYERS };
  const raw = store.getItem(LS_KEYS.arrowLayers);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof ArrowLayerState, unknown>>;
    return {
      engine: typeof parsed.engine === 'boolean' ? parsed.engine : fallback.engine,
      explorer: typeof parsed.explorer === 'boolean' ? parsed.explorer : fallback.explorer,
      theory: typeof parsed.theory === 'boolean' ? parsed.theory : fallback.theory,
    };
  } catch {
    return fallback;
  }
};

export const saveArrowLayers = (store: KeyValueStore, layers: ArrowLayerState): void => {
  store.setItem(LS_KEYS.arrowLayers, JSON.stringify(layers));
};

/**
 * Explorer arrow width from the move's share of the most-played
 * continuation's games, mirroring how engine secondary arrows fade with
 * their evaluation gap: the most frequent move gets the full width (12,
 * like an engine best/second line), rarer moves shrink towards 2. The
 * brush colour never changes with size.
 */
export function explorerLineWidth(games: number, maxGames: number): number {
  if (!Number.isFinite(games) || !Number.isFinite(maxGames) || maxGames <= 0) return 12;
  const share = Math.max(0, Math.min(1, games / maxGames));
  return Math.max(2, Math.min(12, Math.round(2 + share * 10)));
}

/** One green arrow per explorer continuation at the current position,
 *  sized by how many games chose that move. */
export function explorerArrows(
  moves: readonly (Pick<ExplorerMove, 'uci'> & { games?: number })[],
  fen?: string,
): DrawShape[] {
  const parsed = fen ? parseFen(fen).chain(setup => Chess.fromSetup(setup)) : undefined;
  if (parsed && parsed.isErr) return [];
  const seen = new Set<string>();
  const accepted: { orig: Key; dest: Key; games: number }[] = [];
  for (const move of moves) {
    if (!UCI_MOVE_RE.test(move.uci)) continue;
    if (parsed && parsed.value) {
      const chessMove = parseUci(move.uci);
      if (!chessMove || !parsed.value.isLegal(chessMove)) continue;
    }
    const endpoints = move.uci.slice(0, 4);
    if (seen.has(endpoints)) continue;
    seen.add(endpoints);
    accepted.push({
      orig: endpoints.slice(0, 2) as Key,
      dest: endpoints.slice(2, 4) as Key,
      games: move.games ?? 0,
    });
  }
  const maxGames = accepted.reduce((max, move) => Math.max(max, move.games), 0);
  return accepted.map(move => {
    const shape: DrawShape = {
      orig: move.orig,
      dest: move.dest,
      brush: 'paleGreen',
    };
    if (maxGames > 0) {
      shape.modifiers = { lineWidth: explorerLineWidth(move.games, maxGames) };
    }
    return shape;
  });
}

/** Empty theory layer kept for callers that only know the arrow-layer API.
 *  The live layer is produced by StudyTheoryService.arrows(). */
export function openingTheoryArrows(): DrawShape[] {
  return [];
}

/**
 * Combine enabled layers with a fixed layering: engine on top, explorer
 * underneath it, theory at the bottom. Chessground paints shapes in array
 * order, so the combined list is ordered theory → explorer → engine.
 * Overlapping arrows are all kept: every layer's brush is deliberately
 * semi-transparent, so arrows underneath stay visible through the ones on
 * top, in a consistent stacking order.
 */
export function combineArrowLayers(
  layers: ArrowLayerState,
  engine: readonly DrawShape[],
  explorer: readonly DrawShape[],
  theory: readonly DrawShape[],
): DrawShape[] {
  return [
    ...(layers.theory ? theory : []),
    ...(layers.explorer ? explorer : []),
    ...(layers.engine ? engine : []),
  ];
}
