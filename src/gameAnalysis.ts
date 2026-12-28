import { phaseAtPly } from './analysis/gamePhase';

export type EvalScore = { cp: number } | { mate: number };

export type AnalysisSource = 'pgn' | 'engine' | 'mixed' | 'none';

export type AnalysisStatus = 'empty' | 'partial' | 'complete' | 'running' | 'cancelled' | 'failed';

export type GamePhase = 'opening' | 'middlegame' | 'endgame';

export type GraphEvaluationState = 'missing' | 'running' | 'provisional' | 'accepted';

export interface GraphPositionState {
  ply: number;
  state: GraphEvaluationState;
}

export type Judgement = 'inaccuracy' | 'mistake' | 'blunder';

export type MateSequence = 'created' | 'lost';

export interface EvalPoint {
  ply: number;
  score: EvalScore;
  depth?: number;
  nodes?: number;
  timeMs?: number;
  pv?: string[];
  bestmove?: string;
  source: Exclude<AnalysisSource, 'mixed' | 'none'>;
}

export interface MoveClassification {
  judgement: Judgement;
  kind: 'cp' | 'mate';
  mateSequence?: MateSequence;
}

export interface MoveAnalysis {
  ply: number;
  san?: string;
  color: Color;
  before?: EvalPoint;
  after?: EvalPoint;
  accuracy?: number;
  acpl?: number;
  classification?: MoveClassification;
  /** Set by the derived analysis layer, never persisted on tree nodes. */
  classificationStatus?: 'pending' | 'provisional' | 'evaluated';
  classificationReason?: string;
}

export interface PhaseDivision {
  middle?: number;
  end?: number;
  plies: number;
}

export interface PlayerAnalysis {
  accuracy?: number;
  acpl?: number;
  counts: Record<Judgement, number>;
  phases: Partial<Record<GamePhase, number>>;
}

export interface GameAnalysisResult {
  startPly: number;
  startColor: Color;
  positions: EvalPoint[];
  moves: MoveAnalysis[];
  division: PhaseDivision;
  players: Record<Color, PlayerAnalysis>;
  /** Player tags from the loaded game, when it has them. */
  names?: Partial<Record<Color, string>>;
  source: AnalysisSource;
  status: AnalysisStatus;
}

export interface AnalysisMoveInput {
  ply: number;
  san?: string;
  color: Color;
}

export interface BuildAnalysisInput {
  startPly: number;
  startColor: Color;
  positions: readonly EvalPoint[];
  moves: readonly AnalysisMoveInput[];
  division?: PhaseDivision;
  names?: Partial<Record<Color, string>>;
  source?: AnalysisSource;
  status?: AnalysisStatus;
}

const WHITE = 'white';
const BLACK = 'black';

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const oppositeColor = (color: Color): Color => (color === WHITE ? BLACK : WHITE);

export const emptyPlayer = (): PlayerAnalysis => ({
  counts: { inaccuracy: 0, mistake: 0, blunder: 0 },
  phases: {},
});

export const negateScore = (score: EvalScore): EvalScore =>
  'cp' in score ? { cp: -score.cp } : { mate: -score.mate };

export const scoreFromPov = (score: EvalScore, pov: Color): EvalScore =>
  pov === WHITE ? score : negateScore(score);

export const scoreToCp = (score: EvalScore, sideToMove?: Color): number => {
  if ('cp' in score) return score.cp;
  if (score.mate === 0) {
    // A terminal checkmate is zero from the engine, so its sign must come from
    // the board: the side to move is the one that has been checkmated. White
    // wins when Black is to move and has no legal reply. Without position
    // context, treat the checkmate as delivered by White rather than flipping
    // a White win into a Black advantage.
    return sideToMove === 'white' ? -1000 : 1000;
  }
  return score.mate > 0 ? 1000 : -1000;
};

export const evalToWinPercent = (score: EvalScore, sideToMove?: Color): number => {
  const cp = clamp(scoreToCp(score, sideToMove), -1000, 1000);
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
};

export const evalToWinningChances = (score: EvalScore, sideToMove?: Color): number =>
  (evalToWinPercent(score, sideToMove) - 50) / 50;

export const accuracyFromWinPercents = (before: number, after: number): number => {
  if (after >= before) return 100;
  const winDiff = before - after;
  const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * winDiff) - 3.166924740191411;
  return clamp(raw + 1, 0, 100);
};

export const accuracyFromScores = (before: EvalScore, after: EvalScore, color: Color): number => {
  // Before the move it is the mover's turn; after it, the opponent is to move.
  // This disambiguates a terminal mate 0 in White-POV evaluations.
  const beforeWin = evalToWinPercent(before, color);
  const afterWin = evalToWinPercent(after, oppositeColor(color));
  return color === WHITE
    ? accuracyFromWinPercents(beforeWin, afterWin)
    : accuracyFromWinPercents(afterWin, beforeWin);
};

export const acplFromScores = (before: EvalScore, after: EvalScore, color: Color): number => {
  const delta =
    scoreToCp(after, oppositeColor(color)) - scoreToCp(before, color);
  const loss = color === WHITE ? -delta : delta;
  return Math.max(0, loss);
};

export const mateAdviceForScores = (
  before: EvalScore,
  after: EvalScore,
  color: Color,
): MoveClassification | undefined => {
  const prev = scoreFromPov(before, color);
  const next = scoreFromPov(after, color);

  // Mate 0 after the mover's own move is a delivered checkmate, never a loss.
  if ('mate' in next && next.mate === 0) return undefined;

  let sequence: MateSequence | undefined;
  if ('cp' in prev && 'mate' in next && next.mate <= 0) sequence = 'created';
  else if ('mate' in prev && prev.mate > 0 && ('cp' in next || ('mate' in next && next.mate <= 0))) {
    sequence = 'lost';
  }
  if (!sequence) return undefined;

  const prevCp = 'cp' in prev ? prev.cp : 0;
  const nextCp = 'cp' in next ? next.cp : 0;

  const judgement: Judgement =
    sequence === 'created'
      ? prevCp < -999
        ? 'inaccuracy'
        : prevCp < -700
          ? 'mistake'
          : 'blunder'
      : nextCp > 999
        ? 'inaccuracy'
        : nextCp > 700
          ? 'mistake'
          : 'blunder';

  return { judgement, kind: 'mate', mateSequence: sequence };
};

const lichessWinningChances = (cp: number): number =>
  clamp(2 / (1 + Math.exp(-0.00368208 * cp)) - 1, -1, 1);

export const cpAdviceForScores = (
  before: EvalScore,
  after: EvalScore,
  color: Color,
): MoveClassification | undefined => {
  if (!('cp' in before) || !('cp' in after)) return undefined;

  const prev = lichessWinningChances(before.cp);
  const next = lichessWinningChances(after.cp);
  const delta = color === WHITE ? prev - next : next - prev;

  if (delta >= 0.3) return { judgement: 'blunder', kind: 'cp' };
  if (delta >= 0.2) return { judgement: 'mistake', kind: 'cp' };
  if (delta >= 0.1) return { judgement: 'inaccuracy', kind: 'cp' };
  return undefined;
};

export const classifyMove = (
  before: EvalScore,
  after: EvalScore,
  color: Color,
): MoveClassification | undefined =>
  cpAdviceForScores(before, after, color) ?? mateAdviceForScores(before, after, color);

const mean = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0) / values.length;

const standardDeviation = (values: readonly number[]): number => {
  const avg = mean(values);
  return Math.sqrt(mean(values.map(value => (value - avg) ** 2)));
};

const weightedMean = (values: readonly { value: number; weight: number }[]): number | undefined => {
  if (values.length === 0) return undefined;
  const totalWeight = values.reduce((total, item) => total + item.weight, 0);
  if (totalWeight === 0) return undefined;
  return values.reduce((total, item) => total + item.value * item.weight, 0) / totalWeight;
};

const harmonicMean = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const total = values.reduce((sum, value) => sum + 1 / Math.max(1, value), 0);
  return values.length / total;
};

interface WeightedAccuracy {
  accuracy: number;
  weight: number;
  color: Color;
}

const weightedAccuracies = (
  startColor: Color,
  evaluations: readonly (EvalScore | undefined)[],
): WeightedAccuracy[] => {
  const winPercents = evaluations.map((score, index) =>
    score === undefined
      ? undefined
      : evalToWinPercent(
          score,
          index % 2 === 0 ? startColor : oppositeColor(startColor),
        ),
  );
  const windowSize = clamp(Math.floor((evaluations.length - 1) / 10), 2, 8);
  const windows: (number | undefined)[][] = [];

  const leading = Math.max(0, Math.min(windowSize, winPercents.length) - 2);
  for (let i = 0; i < leading; i++) windows.push(winPercents.slice(0, windowSize));
  for (let i = 0; i + windowSize <= winPercents.length; i++) {
    windows.push(winPercents.slice(i, i + windowSize));
  }

  const weights = windows.map(window => {
    if (window.some(value => value === undefined)) return undefined;
    return clamp(standardDeviation(window as number[]), 0.5, 12);
  });

  const result: WeightedAccuracy[] = [];
  for (let i = 0; i < winPercents.length - 1; i++) {
    const prev = winPercents[i];
    const next = winPercents[i + 1];
    const weight = weights[i];
    if (prev === undefined || next === undefined || weight === undefined) continue;

    const color = i % 2 === 0 ? startColor : oppositeColor(startColor);
    const accuracy =
      color === WHITE
        ? accuracyFromWinPercents(prev, next)
        : accuracyFromWinPercents(next, prev);
    result.push({ accuracy, weight, color });
  }
  return result;
};

export const gameAccuracyFromScores = (
  startColor: Color,
  evaluations: readonly (EvalScore | undefined)[],
): Record<Color, number | undefined> => {
  if (evaluations.length < 3) return { white: undefined, black: undefined };
  const weighted = weightedAccuracies(startColor, evaluations);

  const forColor = (color: Color): number | undefined => {
    const items = weighted.filter(item => item.color === color);
    const weightedMeanValue = weightedMean(items.map(item => ({ value: item.accuracy, weight: item.weight })));
    const harmonicMeanValue = harmonicMean(items.map(item => item.accuracy));
    if (weightedMeanValue === undefined || harmonicMeanValue === undefined) return undefined;
    return (weightedMeanValue + harmonicMeanValue) / 2;
  };

  return { white: forColor(WHITE), black: forColor(BLACK) };
};

export const acplFromEvaluations = (
  startColor: Color,
  evaluations: readonly (EvalScore | undefined)[],
): Record<Color, number | undefined> => {
  const totals: Record<Color, { sum: number; count: number }> = {
    white: { sum: 0, count: 0 },
    black: { sum: 0, count: 0 },
  };

  for (let i = 0; i < evaluations.length - 1; i++) {
    const before = evaluations[i];
    const after = evaluations[i + 1];
    if (before === undefined || after === undefined) continue;

    const color = i % 2 === 0 ? startColor : oppositeColor(startColor);
    totals[color].sum += acplFromScores(before, after, color);
    totals[color].count++;
  }

  const result = (color: Color): number | undefined => {
    const { sum, count } = totals[color];
    return count === 0 ? undefined : Math.round(sum / count);
  };

  return { white: result(WHITE), black: result(BLACK) };
};

export const graphData = (
  result: GameAnalysisResult,
): { ply: number; winningChances: number; depth?: number }[] => {
  const sideToMoveAt = (ply: number): Color =>
    (ply - result.startPly) % 2 === 0
      ? result.startColor
      : oppositeColor(result.startColor);
  return result.positions
    .filter(point => point.ply > result.startPly)
    .map(point => ({
      ply: point.ply,
      winningChances: evalToWinningChances(point.score, sideToMoveAt(point.ply)),
      ...(point.depth !== undefined ? { depth: point.depth } : {}),
    }));
};

/** Next occurrence by the requested player strictly after the current
 *  analysed position, cycling back to that player's first occurrence. */
export const nextMistakePly = (
  moves: readonly MoveAnalysis[],
  judgement: Judgement,
  afterPly: number,
  color: Color,
): number | undefined => {
  const plies = moves
    .filter(
      move =>
        move.color === color &&
        move.classification?.judgement === judgement,
    )
    .map(move => move.ply)
    .sort((a, b) => a - b);
  return plies.find(ply => ply > afterPly) ?? plies[0];
};

/** Keeps a separate cursor for every player/category pair so navigating one
 *  indicator never consumes another indicator's place in the game. */
export class MistakeNavigator {
  private readonly cursors = new Map<string, number>();

  next(
    moves: readonly MoveAnalysis[],
    judgement: Judgement,
    color: Color,
    currentPly: number,
  ): number | undefined {
    const key = `${color}:${judgement}`;
    const afterPly = this.cursors.get(key) ?? currentPly;
    const target = nextMistakePly(moves, judgement, afterPly, color);
    if (target !== undefined) this.cursors.set(key, target);
    return target;
  }

  reset(): void {
    this.cursors.clear();
  }
}

export const buildGameAnalysis = (input: BuildAnalysisInput): GameAnalysisResult => {
  const positions = [...input.positions].sort((a, b) => a.ply - b.ply);
  const byPly = new Map(positions.map(point => [point.ply, point]));
  const root = byPly.get(input.startPly);
  const evaluations: (EvalScore | undefined)[] = [
    root?.score,
    ...input.moves.map(move => byPly.get(move.ply)?.score),
  ];

  const players: Record<Color, PlayerAnalysis> = {
    white: emptyPlayer(),
    black: emptyPlayer(),
  };

  const accuracy = gameAccuracyFromScores(input.startColor, evaluations);
  const acpl = acplFromEvaluations(input.startColor, evaluations);
  players.white.accuracy = accuracy.white;
  players.black.accuracy = accuracy.black;
  players.white.acpl = acpl.white;
  players.black.acpl = acpl.black;

  const division = input.division ?? { plies: input.moves.length };
  const evaluationPlies = [input.startPly, ...input.moves.map(move => move.ply)];
  if (division.middle !== undefined || division.end !== undefined) {
    const phaseOf = (ply: number): GamePhase | undefined => phaseAtPly(division, ply);
    const phaseNames: readonly GamePhase[] = ['opening', 'middlegame', 'endgame'];

    for (const phase of phaseNames) {
      let first = -1;
      const slice: (EvalScore | undefined)[] = [];
      for (let i = 0; i < evaluationPlies.length; i++) {
        const ply = evaluationPlies[i]!;
        if (phaseOf(ply) !== phase && phaseOf(ply + 1) !== phase) continue;
        if (first === -1) first = i;
        slice.push(evaluations[i]);
      }
      if (first === -1) continue;
      const phaseStartColor =
        (evaluationPlies[first]! - input.startPly) % 2 === 0
          ? input.startColor
          : oppositeColor(input.startColor);
      const phaseAccuracy = gameAccuracyFromScores(phaseStartColor, slice);
      if (phaseAccuracy.white !== undefined) players.white.phases[phase] = phaseAccuracy.white;
      if (phaseAccuracy.black !== undefined) players.black.phases[phase] = phaseAccuracy.black;
    }
  }

  const moves: MoveAnalysis[] = input.moves.map((move, index) => {
    const before = byPly.get(index === 0 ? input.startPly : input.moves[index - 1]!.ply);
    const after = byPly.get(move.ply);
    const analysis: MoveAnalysis = { ply: move.ply, san: move.san, color: move.color, before, after };

    if (before && after) {
      analysis.accuracy = accuracyFromScores(before.score, after.score, move.color);
      analysis.acpl = acplFromScores(before.score, after.score, move.color);
      analysis.classification = classifyMove(before.score, after.score, move.color);
      if (analysis.classification) players[move.color].counts[analysis.classification.judgement]++;
    }

    return analysis;
  });

  const source = input.source ?? inferSource(positions);
  return {
    startPly: input.startPly,
    startColor: input.startColor,
    positions,
    moves,
    division,
    players,
    ...(input.names ? { names: input.names } : {}),
    source,
    status: input.status ?? inferStatus(positions, evaluations),
  };
};

const inferSource = (positions: readonly EvalPoint[]): AnalysisSource => {
  if (positions.length === 0) return 'none';
  const sources = new Set(positions.map(point => point.source));
  if (sources.size === 1) return positions[0]!.source;
  return 'mixed';
};

const inferStatus = (
  positions: readonly EvalPoint[],
  evaluations: readonly (EvalScore | undefined)[],
): AnalysisStatus => {
  if (positions.length === 0) return 'empty';
  return evaluations.every(score => score !== undefined) ? 'complete' : 'partial';
};
