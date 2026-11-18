import { divideFens } from '../divider';
import type { GamePhase, PhaseDivision } from '../gameAnalysis';

export interface PhasePosition {
  ply: number;
  fen: string;
}

/**
 * Detect phase boundaries from the game's actual board sequence. The sequence
 * must include the root position and every position after each move, exactly
 * like the mainline tree. Scalachess' Divider consumes the boards *before*
 * each move, so the final position is intentionally excluded here.
 *
 * Returned boundary plies are absolute game plies, not indices into this
 * slice. This keeps FEN-start games aligned with the rest of the analysis.
 */
export const detectGamePhases = (positions: readonly PhasePosition[]): PhaseDivision => {
  if (positions.length === 0) return { plies: 0 };
  const startPly = positions[0]!.ply;
  const raw = divideFens(positions.slice(0, -1).map(position => position.fen));
  return {
    ...(raw.middle === undefined ? {} : { middle: startPly + raw.middle }),
    ...(raw.end === undefined ? {} : { end: startPly + raw.end }),
    plies: Math.max(0, positions.length - 1),
  };
};

/**
 * Lichess' phase rule for a position/info ply. If a game starts directly in an
 * endgame the Divider can return an end boundary without a middle boundary;
 * that endgame is still reported (unlike Lichess' phase-accuracy guard, which
 * requires a middlegame boundary).
 */
export const phaseAtPly = (division: PhaseDivision, ply: number): GamePhase | undefined => {
  if (division.middle === undefined && division.end === undefined) return undefined;
  if (division.middle !== undefined && ply < division.middle) return 'opening';
  if (division.end !== undefined && ply >= division.end) return 'endgame';
  if (division.middle !== undefined) return 'middlegame';
  return undefined;
};

/** Phase of the move whose post-move position is `movePly`. */
export const phaseForMove = (division: PhaseDivision, movePly: number): GamePhase | undefined =>
  phaseAtPly(division, movePly);

export class GamePhaseService {
  detect(positions: readonly PhasePosition[]): PhaseDivision {
    return detectGamePhases(positions);
  }

  phaseAt(division: PhaseDivision, ply: number): GamePhase | undefined {
    return phaseAtPly(division, ply);
  }

  phaseForMove(division: PhaseDivision, movePly: number): GamePhase | undefined {
    return phaseForMove(division, movePly);
  }
}

export const gamePhaseService = new GamePhaseService();
