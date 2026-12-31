// Sparse evaluation series for statistics: one clamped centipawn value per
// evaluated ply, built from qualifying checkpoints with the app's existing
// score conversion (`scoreToCp`: mate scores become ±1000, mate 0 takes its
// sign from the side to move). Missing plies stay missing — a checkpoint is
// only ever present when the engine was actually evaluated there, and no
// interpolation or zero-substitution happens anywhere in this module.
//
// Plies here are *relative* to the replayed mainline (0 = the starting
// position of the revision), matching `replayMainline` in playerMetrics.ts.

import { clamp, oppositeColor, scoreToCp, type EvalScore } from '../gameAnalysis';

/** A qualifying checkpoint reduced to what series maths needs. */
export interface SeriesCheckpoint {
  /** Relative ply (0 = revision starting position). */
  ply: number;
  cp: number | null;
  mate: number | null;
}

/** Relative ply → clamped White-POV centipawns. Absent ply = not evaluated. */
export type EvalSeries = ReadonlyMap<number, number>;

export const SERIES_CP_LIMIT = 1000;

const scoreOf = (checkpoint: SeriesCheckpoint): EvalScore | undefined => {
  if (checkpoint.cp !== null && checkpoint.mate === null) return { cp: checkpoint.cp };
  if (checkpoint.mate !== null && checkpoint.cp === null) return { mate: checkpoint.mate };
  return undefined;
};

/**
 * Build the sparse White-POV series. `startColor` is the side to move at
 * ply 0; it disambiguates terminal mate 0 exactly as the single-game
 * analysis does. Values are clamped to ±1000 cp before any differencing.
 */
export function buildEvalSeries(
  checkpoints: readonly SeriesCheckpoint[],
  startColor: Color,
): EvalSeries {
  const series = new Map<number, number>();
  for (const checkpoint of checkpoints) {
    const score = scoreOf(checkpoint);
    if (!score || checkpoint.ply < 0 || series.has(checkpoint.ply)) continue;
    const sideToMove = checkpoint.ply % 2 === 0 ? startColor : oppositeColor(startColor);
    series.set(
      checkpoint.ply,
      clamp(scoreToCp(score, sideToMove), -SERIES_CP_LIMIT, SERIES_CP_LIMIT),
    );
  }
  return series;
}

/** The same series from the given player's perspective (sign flip for Black). */
export function playerPovSeries(series: EvalSeries, color: Color): EvalSeries {
  if (color === 'white') return series;
  const flipped = new Map<number, number>();
  for (const [ply, cp] of series) flipped.set(ply, -cp);
  return flipped;
}

/** Transform a centipawn evaluation into an estimated winning probability. */
export function cpToWinningProbability(cp: number): number {
  return 1 / (1 + Math.exp(-0.00368208 * cp));
}

export interface VolatilityResult {
  /** Mean |ΔWP| over consecutive evaluated ply pairs in scope (0..1). */
  average?: number;
  /** Largest single-step |Δcp| in scope (diagnostic, in centipawns). */
  maxSwing?: number;
  /** Number of consecutive pairs the figures were computed from. */
  pairs: number;
}

/**
 * Volatility over consecutive evaluated plies only: a pair counts when both
 * plies are present and adjacent (`ply - 1`), optionally restricted to pairs
 * whose later ply satisfies `laterPlyInScope` (used for per-phase figures).
 * A missing ply therefore breaks the chain instead of being bridged.
 * Each evaluation is transformed to estimated winning probability first and
 * the volatility is the mean absolute WP change (a proportion in 0..1).
 */
export function seriesVolatility(
  series: EvalSeries,
  laterPlyInScope?: (ply: number) => boolean,
): VolatilityResult {
  const plies = [...series.keys()].sort((a, b) => a - b);
  let sum = 0;
  let pairs = 0;
  let maxSwing: number | undefined;
  for (let i = 1; i < plies.length; i++) {
    const ply = plies[i]!;
    if (ply - plies[i - 1] !== 1) continue;
    if (laterPlyInScope && !laterPlyInScope(ply)) continue;
    const before = series.get(ply - 1)!;
    const after = series.get(ply)!;
    const swing = Math.abs(cpToWinningProbability(after) - cpToWinningProbability(before));
    sum += swing;
    pairs += 1;
    const cpSwing = Math.abs(after - before);
    maxSwing = maxSwing === undefined ? cpSwing : Math.max(maxSwing, cpSwing);
  }
  if (pairs === 0) return { pairs: 0 };
  return { average: sum / pairs, maxSwing, pairs };
}

/**
 * Whether the series sustains `thresholdCp` (player POV) for at least
 * `persistence` consecutive evaluated plies: at/above for a winning
 * advantage, at/below for a significant disadvantage. Missing plies and
 * plies back inside the threshold both break the run.
 */
export function reachesThreshold(
  playerSeries: EvalSeries,
  thresholdCp: number,
  persistence: number,
  direction: 'above' | 'below',
  plyInScope?: (ply: number) => boolean,
): boolean {
  if (persistence <= 0) return false;
  const plies = [...playerSeries.keys()].sort((a, b) => a - b);
  let run = 0;
  let previousPly: number | undefined;
  for (const ply of plies) {
    if (plyInScope && !plyInScope(ply)) continue;
    const value = playerSeries.get(ply)!;
    const beyond = direction === 'above' ? value >= thresholdCp : value <= thresholdCp;
    if (!beyond) {
      run = 0;
    } else if (previousPly !== undefined && ply === previousPly + 1) {
      run += 1;
    } else {
      run = 1;
    }
    if (run >= persistence) return true;
    previousPly = ply;
  }
  return false;
}
