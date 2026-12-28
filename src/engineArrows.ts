// Engine PV arrows, mirroring lila's ceval autoShape.ts on our chessground
// board. The best line gets chessground's built-in paleBlue brush; the other
// requested lines get paleGrey with a width that fades as their evaluation
// falls away from the best (lila: lineWidth = Math.round(12 - shift*50),
// where shift = winningChances.povDiff(stm, best, pv)).
//
// Deliberate deviation from lila: lila only draws a secondary arrow while
// 0 ≤ shift < 0.2 (near-ties); we draw every requested arrow and clamp the
// width to 2..12 instead, so "Multiple arrows = 4" always shows 4 arrows.
//
// Shapes are applied via chessground setAutoShapes, which stays out of the
// user drawable (annotations), so drawing never captures or filters engine
// arrows.

import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { parseUci } from 'chessops/util';

import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';


import type { ClientState, SideToMove, WhiteScore } from './engineClient';
import { winningChances } from './evalPanel';

const UCI_MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/** Only draw an arrow when its move is legal in the exact position shown. */
export const legalFirstMove = (fen: string, uci: string): boolean => {
  if (!UCI_MOVE_RE.test(uci)) return false;
  const parsed = parseFen(fen).chain(setup => Chess.fromSetup(setup));
  if (parsed.isErr) return false;
  const move = parseUci(uci);
  return move !== undefined && parsed.value.isLegal(move);
};

/** toPov: winning chances from `color`'s perspective (lila winningChances). */
const povChances = (color: SideToMove, score: WhiteScore): number => {
  // `color` is the side to move in the evaluated position, which also
  // disambiguates a terminal mate 0.
  const c = winningChances(score, color);
  return color === 'w' ? c : -c;
};

/** lila winningChances.povDiff — half the POV gap between two scores. */
export function povDiff(color: SideToMove, a: WhiteScore, b: WhiteScore): number {
  return (povChances(color, a) - povChances(color, b)) / 2;
}

/** Secondary-arrow width for an eval gap (lila's formula, clamped to a
 *  renderable 2..12 range for gaps beyond lila's 0..0.2 filter window). */
export function secondaryLineWidth(shift: number): number {
  return Math.max(2, Math.min(12, Math.round(12 - shift * 50)));
}

/** Engine arrows for the position `fen`, from the current client state.
 *  Empty when eval is off, absent, or not for this exact position
 *  (stale-by-default: navigation can never show another position's arrows). */
export function engineArrows(state: ClientState, fen?: string): DrawShape[] {
  if (!state.enabled || !state.eval || !state.fen || !fen || state.fen !== fen) return [];
  const raw = state.settings.multipleArrows;
  if (!Number.isFinite(raw)) return [];
  const count = Math.max(0, Math.min(5, Math.trunc(raw)));
  if (count === 0) return [];

  const stm: SideToMove = fen.split(' ')[1] === 'b' ? 'b' : 'w';
  const pvs = state.eval.pvs.slice(0, count);
  const best = pvs[0];
  if (!best || best.moves.length === 0) return [];

  const seen = new Set<string>();
  const shapes: DrawShape[] = [];
  for (let i = 0; i < pvs.length; i++) {
    const uci = pvs[i]!.moves[0];
    if (!uci || !legalFirstMove(fen, uci)) continue;
    const orig = uci.slice(0, 2) as Key;
    const dest = uci.slice(2, 4) as Key;
    const endpoints = `${orig}${dest}`;
    if (seen.has(endpoints)) continue; // two PVs agreeing on the first move
    seen.add(endpoints);
    if (i === 0) {
      shapes.push({ orig, dest, brush: 'paleBlue' });
    } else {
      const shift = povDiff(stm, best.score, pvs[i]!.score);
      shapes.push({
        orig,
        dest,
        brush: 'paleGrey',
        modifiers: { lineWidth: secondaryLineWidth(shift) },
      });
    }
  }
  return shapes;
}
