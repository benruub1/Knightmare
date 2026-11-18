// Board arrow layers. Engine PV arrows, opening-explorer frequency arrows,
// and (later) opening-theory arrows are independent layers that can all be
// visible at once. They share chessground's autoShapes channel, which stays
// separate from the user's committed annotations (drawable.shapes).
//
// Explorer arrows use chessground's built-in paleGreen brush: green with the
// same 0.4 opacity as the engine's paleBlue/paleGrey. Opening-theory arrows
// use yellow and are a placeholder until study-backed theory exists.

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

/** One green arrow per explorer continuation at the current position. */
export function explorerArrows(moves: readonly Pick<ExplorerMove, 'uci'>[]): DrawShape[] {
  const shapes: DrawShape[] = [];
  const seen = new Set<string>();
  for (const move of moves) {
    if (!UCI_MOVE_RE.test(move.uci)) continue;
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

/** Placeholder for study-backed opening theory. The toggle already exists so
 *  the layer can be populated without changing the arrow plumbing later. */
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
