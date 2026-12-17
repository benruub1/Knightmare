import { LS_KEYS, type KeyValueStore } from './settings';
// Board arrow layers. Engine PV arrows, opening-explorer frequency arrows,
// and opening-theory arrows are independent layers that can all be
// visible at once. They share chessground's autoShapes channel, which stays
// separate from the user's committed annotations (drawable.shapes).
//
// Explorer arrows use chessground's built-in paleGreen brush: green with the
// same 0.4 opacity as the engine's paleBlue/paleGrey. Study-backed theory
// arrows use yellow and are produced by analysis/studyTheory.ts.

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

/** One green arrow per explorer continuation at the current position. */
export function explorerArrows(
  moves: readonly Pick<ExplorerMove, 'uci'>[],
  fen?: string,
): DrawShape[] {
  const parsed = fen ? parseFen(fen).chain(setup => Chess.fromSetup(setup)) : undefined;
  const shapes: DrawShape[] = [];
  const seen = new Set<string>();
  for (const move of moves) {
    if (!UCI_MOVE_RE.test(move.uci)) continue;
    if (parsed && parsed.isErr) return [];
    if (parsed && parsed.value) {
      const chessMove = parseUci(move.uci);
      if (!chessMove || !parsed.value.isLegal(chessMove)) continue;
    }
    const endpoints = move.uci.slice(0, 4);
    if (seen.has(endpoints)) continue;
    seen.add(endpoints);
    shapes.push({
      orig: endpoints.slice(0, 2) as Key,
      dest: endpoints.slice(2, 4) as Key,
      brush: 'paleGreen',
    });
  }
  return shapes;
}

/** Empty theory layer kept for callers that only know the arrow-layer API.
 *  The live layer is produced by StudyTheoryService.arrows(). */
export function openingTheoryArrows(): DrawShape[] {
  return [];
}

/** Combine enabled layers in a stable order: engine, explorer, theory. */
export function combineArrowLayers(
  layers: ArrowLayerState,
  engine: readonly DrawShape[],
  explorer: readonly DrawShape[],
  theory: readonly DrawShape[],
): DrawShape[] {
  return [
    ...(layers.engine ? engine : []),
    ...(layers.explorer ? explorer : []),
    ...(layers.theory ? theory : []),
  ];
}
