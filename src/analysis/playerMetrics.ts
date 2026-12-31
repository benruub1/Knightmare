// Normalized per-game metrics for player statistics, and their aggregation.
//
// One game produces exactly one NormalizedGameMetrics record, built by
// reusing the existing single-game machinery unchanged: the mainline replay
// feeds `detectGamePhases` (divider) and `buildGameAnalysis` (accuracy,
// ACPL, classifications, phase accuracies). This module adds only what the
// single-game view does not compute: the sparse evaluation series, phase
// evaluation endpoints, volatility, conversion/comeback touches, per-phase
// mistake counts and relative accuracy. Coverage thresholds are applied at
// aggregation time (see statisticsSettings.ts), never inside the accuracy
// calculation itself, so single-game displays are unaffected.

import { Chess } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { parseUci, squareFile } from 'chessops/util';
import type { Role } from 'chessops/types';

import {
  buildGameAnalysis,
  oppositeColor,
  type EvalPoint,
  type GamePhase,
  type Judgement,
} from '../gameAnalysis';
import { splitOpeningName, type OpeningMatch } from '../openings';
import { detectGamePhases, phaseAtPly, phaseForMove } from './gamePhase';
import { positionKeyFromSetup } from './positionIdentity';
import {
  buildEvalSeries,
  playerPovSeries,
  reachesThreshold,
  seriesVolatility,
  type EvalSeries,
  type SeriesCheckpoint,
} from './evalSeries';
import { qualifiesForCoverage, type StatisticsSettings } from './statisticsSettings';
import {
  averageGameResultChangeOnVolatility,
  type VolatilityObservation,
} from './volatilityResult';
import type { StatisticsCheckpoint } from '../libraryDb';

export type GameOutcome = 'win' | 'draw' | 'loss' | 'unknown';

/** Result classes from one participant's perspective. Anything other than
 *  the three finished results (including `*`) is unknown, never a draw. */
export function outcomeFor(result: string, color: Color): GameOutcome {
  if (result === '1/2-1/2') return 'draw';
  if (result === '1-0') return color === 'white' ? 'win' : 'loss';
  if (result === '0-1') return color === 'white' ? 'loss' : 'win';
  return 'unknown';
}

/** Opponent rating minus player rating; null when either is unrecorded. */
export function ratingDifferenceOf(
  record: Pick<NormalizedGameMetrics, 'playerRating' | 'opponentRating'>,
): number | null {
  if (record.playerRating === null || record.opponentRating === null) return null;
  return record.opponentRating - record.playerRating;
}

export interface ReplayedPosition {
  /** Relative ply: 0 is the revision's starting position. */
  ply: number;
  fen: string;
  positionKey: string;
}

export interface ReplayedMove {
  ply: number;
  color: Color;
  uci: string;
  /** Piece that made the move (from the pre-move position). */
  piece: Role;
  /** Set only for castling moves; the side the king castled to. */
  castlingSide?: 'kingside' | 'queenside';
}

export interface ReplayedMainline {
  positions: ReplayedPosition[];
  moves: ReplayedMove[];
  startColor: Color;
}

/**
 * Replay UCI moves from a starting FEN into the mainline position/move list
 * the phase divider and opening identification consume. Stops at the first
 * illegal move (the prefix replayed so far stays usable); returns undefined
 * when the starting FEN itself cannot be parsed.
 */
export function replayMainline(
  startFen: string,
  uciMoves: readonly string[],
): ReplayedMainline | undefined {
  const parsed = parseFen(startFen).chain(setup => Chess.fromSetup(setup));
  if (parsed.isErr) return undefined;
  const pos = parsed.value;
  const startColor: Color = pos.turn;
  const positions: ReplayedPosition[] = [
    { ply: 0, fen: makeFen(pos.toSetup()), positionKey: positionKeyFromSetup(pos.toSetup()) },
  ];
  const moves: ReplayedMove[] = [];
  for (const uci of uciMoves) {
    const move = parseUci(uci);
    if (!move || !('from' in move) || !pos.isLegal(move)) break;
    const color: Color = moves.length % 2 === 0 ? startColor : oppositeColor(startColor);
    const piece = pos.board.get(move.from)?.role ?? 'pawn';
    const fromFile = squareFile(move.from);
    const toFile = squareFile(move.to);
    const castlingSide =
      piece === 'king' && Math.abs(toFile - fromFile) === 2
        ? toFile > fromFile
          ? 'kingside'
          : 'queenside'
        : undefined;
    pos.play(move);
    positions.push({
      ply: positions.length,
      fen: makeFen(pos.toSetup()),
      positionKey: positionKeyFromSetup(pos.toSetup()),
    });
    moves.push({
      ply: positions.length - 1,
      color,
      uci,
      piece,
      ...(castlingSide ? { castlingSide } : {}),
    });
  }
  return { positions, moves, startColor };
}

export interface ClassifiedOpening {
  eco: string;
  name: string;
  family: string;
  variation: string | null;
  ply: number;
}

export function classifyOpening(match: OpeningMatch | undefined): ClassifiedOpening | null {
  if (!match) return null;
  const { family, variation } = splitOpeningName(match.name);
  return { eco: match.eco, name: match.name, family, variation, ply: match.ply };
}

const PHASES: readonly GamePhase[] = ['opening', 'middlegame', 'endgame'];

const emptyCounts = (): Record<Judgement, number> => ({
  inaccuracy: 0,
  mistake: 0,
  blunder: 0,
});

const emptyPhaseCounts = (): Record<GamePhase, Record<Judgement, number>> => ({
  opening: emptyCounts(),
  middlegame: emptyCounts(),
  endgame: emptyCounts(),
});

/**
 * Layer 1 — raw game data: moves, players, ratings, results, dates,
 * openings, colours. Engine-independent; meaningful even for games that
 * were never analysed.
 */
export interface RawGameData {
  gameId: string;
  color: Color;
  result: string;
  date: string | null;
  outcome: GameOutcome;
  /** Mainline positions in the replay (starting position included). */
  totalPositions: number;
  opening: ClassifiedOpening | null;
  playerMoves: number;
  /** Recorded ratings from this player's side (null = not recorded). */
  playerRating: number | null;
  opponentRating: number | null;
}

/**
 * Layer 2 — engine analysis provenance: which selected engine dataset the
 * evaluations came from and how much of the game they cover. Engine- and
 * revision-dependent; changing the engine selection changes only this layer
 * (and therefore layer 3), never layer 1.
 */
export interface EngineAnalysisData {
  selectedAnalysisId: string | null;
  engineProfileId: string | null;
  hasLegacyAnalysis: boolean;
  hasOccurrenceAnalysis: boolean;
  /** A stored revision matched the game's current mainline. */
  revisionMatched: boolean;
  /** Qualifying checkpoints matched to replayed positions. */
  evaluatedPlies: number;
  /** evaluatedPlies / totalPositions × 100 (0 when nothing replayed). */
  coveragePct: number;
}

/** One player move in the replayed mainline, used by the Statistics Explorer
 *  for explicitly move-level observations. Engine-dependent fields are present
 *  only when both surrounding evaluations exist. */
export interface PlayerMoveObservation {
  ply: number;
  piece: Role;
  phase?: GamePhase;
  accuracy?: number;
  classification?: Judgement;
  castlingSide?: 'kingside' | 'queenside';
}

/**
 * Layer 3 — derived statistics: reproducible calculations over layers 1+2.
 * Every field here requires a selected engine analysis.
 */
export interface DerivedMetrics {
  /** Existing single-game metrics, untouched semantics. */
  accuracy?: number;
  opponentAccuracy?: number;
  /** Player accuracy as a percentage of the opponent's (100 = equal). */
  relativeAccuracy?: number;
  acpl?: number;
  phaseAccuracy: Partial<Record<GamePhase, number>>;
  phaseRelativeAccuracy: Partial<Record<GamePhase, number>>;
  /** Phases in which this game has at least one move. */
  phasesPresent: Record<GamePhase, boolean>;
  counts: Record<Judgement, number>;
  phaseCounts: Record<GamePhase, Record<Judgement, number>>;
  /** Player-POV evaluations at phase boundaries (divider-based). */
  openingExitEval?: number;
  middlegameStartEval?: number;
  middlegameEndEval?: number;
  middlegameChange?: number;
  endgameStartEval?: number;
  endgameEndEval?: number;
  endgameChange?: number;
  volatility: Partial<Record<GamePhase | 'overall', number>>;
  maxSwing: Partial<Record<GamePhase | 'overall', number>>;
  reachedWinAdvantage: boolean;
  reachedDisadvantage: boolean;
  /** Per-phase touches; optional so legacy/fixture records stay compatible. */
  phaseReachedWinAdvantage?: Record<GamePhase, boolean>;
  phaseReachedDisadvantage?: Record<GamePhase, boolean>;
  /** Player moves for move-level Explorer observations (optional so legacy /
   *  synthetic fixtures without a replay remain valid). */
  moveObservations?: PlayerMoveObservation[];
}

/** One normalized per-game record: raw game data, the engine analysis
 *  selected for it, and the statistics derived from both. */
export type NormalizedGameMetrics = RawGameData & EngineAnalysisData & DerivedMetrics;

export interface GameMetricsInput {
  gameId: string;
  color: Color;
  result: string;
  date: string | null;
  startFen: string | null;
  moves: readonly string[];
  checkpoints: readonly StatisticsCheckpoint[];
  selectedAnalysisId: string | null;
  engineProfileId: string | null;
  hasLegacyAnalysis: boolean;
  hasOccurrenceAnalysis: boolean;
  revisionMatched: boolean;
  whiteElo: number | null;
  blackElo: number | null;
  openingMatch: OpeningMatch | undefined;
  settings: StatisticsSettings;
}

export function calculateGameMetrics(input: GameMetricsInput): NormalizedGameMetrics {
  const replay =
    input.startFen !== null ? replayMainline(input.startFen, input.moves) : undefined;
  const positions = replay?.positions ?? [];
  const moves = replay?.moves ?? [];
  const totalPositions = positions.length;
  const lastPly = totalPositions - 1;

  // Match qualifying checkpoints to replayed positions by position key, so
  // absolute ply numbering of the stored game can never skew the series.
  const plyByKey = new Map(positions.map(position => [position.positionKey, position.ply]));
  const matched: (SeriesCheckpoint & { depth: number })[] = [];
  const seenPlies = new Set<number>();
  for (const checkpoint of input.checkpoints) {
    const ply = plyByKey.get(checkpoint.positionKey);
    if (ply === undefined || seenPlies.has(ply)) continue;
    if (checkpoint.cp === null && checkpoint.mate === null) continue;
    seenPlies.add(ply);
    matched.push({ ply, cp: checkpoint.cp, mate: checkpoint.mate, depth: checkpoint.depth });
  }
  matched.sort((a, b) => a.ply - b.ply);

  const evaluatedPlies = matched.length;
  const coveragePct = totalPositions > 0 ? (evaluatedPlies / totalPositions) * 100 : 0;

  const startColor: Color = replay?.startColor ?? input.color;
  const whiteSeries: EvalSeries = buildEvalSeries(matched, startColor);
  const playerSeries = playerPovSeries(whiteSeries, input.color);

  const division = detectGamePhases(positions);
  const points: EvalPoint[] = [];
  for (const checkpoint of matched) {
    const score =
      checkpoint.cp !== null && checkpoint.mate === null
        ? { cp: checkpoint.cp }
        : checkpoint.mate !== null && checkpoint.cp === null
          ? { mate: checkpoint.mate }
          : undefined;
    if (score) points.push({ ply: checkpoint.ply, score, depth: checkpoint.depth, source: 'engine' });
  }
  const analysis = buildGameAnalysis({
    startPly: 0,
    startColor,
    positions: points,
    moves: moves.map(move => ({ ply: move.ply, color: move.color })),
    division,
  });
  const mine = analysis.players[input.color];
  const opponent = analysis.players[oppositeColor(input.color)];

  const phasesPresent: Record<GamePhase, boolean> = {
    opening: false,
    middlegame: false,
    endgame: false,
  };
  const phaseCounts = emptyPhaseCounts();
  for (const move of analysis.moves) {
    const phase = phaseForMove(division, move.ply);
    if (phase) phasesPresent[phase] = true;
    if (move.color === input.color && phase && move.classification) {
      phaseCounts[phase][move.classification.judgement] += 1;
    }
  }

  const phaseRelativeAccuracy: Partial<Record<GamePhase, number>> = {};
  for (const phase of PHASES) {
    const own = mine.phases[phase];
    const theirs = opponent.phases[phase];
    if (own !== undefined && theirs !== undefined && theirs > 0) {
      phaseRelativeAccuracy[phase] = (own / theirs) * 100;
    }
  }

  const valueAt = (ply: number | undefined): number | undefined =>
    ply === undefined ? undefined : playerSeries.get(ply);
  const middlegameStartPly = division.middle;
  const middlegameEndPly =
    division.middle === undefined
      ? undefined
      : division.end !== undefined
        ? division.end - 1
        : lastPly;
  const endgameStartPly = division.end;
  const middlegameStartEval = valueAt(middlegameStartPly);
  const middlegameEndEval =
    middlegameEndPly !== undefined && middlegameStartPly !== undefined && middlegameEndPly >= middlegameStartPly
      ? valueAt(middlegameEndPly)
      : undefined;
  const endgameStartEval = valueAt(endgameStartPly);
  const endgameEndEval = endgameStartPly !== undefined ? valueAt(lastPly) : undefined;

  const volatilityFor = (scope: GamePhase | 'overall') => {
    const predicate =
      scope === 'overall'
        ? undefined
        : (ply: number) => phaseAtPly(division, ply) === scope;
    return seriesVolatility(playerSeries, predicate);
  };
  const volatility: NormalizedGameMetrics['volatility'] = {};
  const maxSwing: NormalizedGameMetrics['maxSwing'] = {};
  for (const scope of ['overall', ...PHASES] as const) {
    const result = volatilityFor(scope);
    if (result.average !== undefined) volatility[scope] = result.average;
    if (result.maxSwing !== undefined) maxSwing[scope] = result.maxSwing;
  }

  const reachedWinAdvantage = reachesThreshold(
    playerSeries,
    input.settings.winningThresholdCp,
    input.settings.advantagePersistencePlies,
    'above',
  );
  const reachedDisadvantage = reachesThreshold(
    playerSeries,
    input.settings.losingThresholdCp,
    input.settings.advantagePersistencePlies,
    'below',
  );
  const phaseReachedWinAdvantage = {} as Record<GamePhase, boolean>;
  const phaseReachedDisadvantage = {} as Record<GamePhase, boolean>;
  for (const phase of PHASES) {
    const inPhase = (ply: number): boolean => phaseAtPly(division, ply) === phase;
    phaseReachedWinAdvantage[phase] = reachesThreshold(
      playerSeries,
      input.settings.winningThresholdCp,
      input.settings.advantagePersistencePlies,
      'above',
      inPhase,
    );
    phaseReachedDisadvantage[phase] = reachesThreshold(
      playerSeries,
      input.settings.losingThresholdCp,
      input.settings.advantagePersistencePlies,
      'below',
      inPhase,
    );
  }

  const replayMoveByPly = new Map(moves.map(move => [move.ply, move]));
  const moveObservations: PlayerMoveObservation[] = [];
  for (const move of analysis.moves) {
    if (move.color !== input.color) continue;
    const replayed = replayMoveByPly.get(move.ply);
    if (!replayed) continue;
    const observation: PlayerMoveObservation = { ply: move.ply, piece: replayed.piece };
    const phase = phaseForMove(division, move.ply);
    if (phase) observation.phase = phase;
    if (move.accuracy !== undefined) observation.accuracy = move.accuracy;
    if (move.classification) observation.classification = move.classification.judgement;
    if (replayed.castlingSide) observation.castlingSide = replayed.castlingSide;
    moveObservations.push(observation);
  }

  return {
    gameId: input.gameId,
    color: input.color,
    result: input.result,
    date: input.date,
    outcome: outcomeFor(input.result, input.color),
    selectedAnalysisId: input.selectedAnalysisId,
    engineProfileId: input.engineProfileId,
    hasLegacyAnalysis: input.hasLegacyAnalysis,
    hasOccurrenceAnalysis: input.hasOccurrenceAnalysis,
    revisionMatched: input.revisionMatched,
    totalPositions,
    evaluatedPlies,
    coveragePct,
    opening: replay ? classifyOpening(input.openingMatch) : null,
    playerMoves: moves.filter(move => move.color === input.color).length,
    playerRating: input.color === 'white' ? input.whiteElo : input.blackElo,
    opponentRating: input.color === 'white' ? input.blackElo : input.whiteElo,
    ...(mine.accuracy !== undefined ? { accuracy: mine.accuracy } : {}),
    ...(opponent.accuracy !== undefined ? { opponentAccuracy: opponent.accuracy } : {}),
    ...(mine.accuracy !== undefined && opponent.accuracy !== undefined && opponent.accuracy > 0
      ? { relativeAccuracy: (mine.accuracy / opponent.accuracy) * 100 }
      : {}),
    ...(mine.acpl !== undefined ? { acpl: mine.acpl } : {}),
    phaseAccuracy: { ...mine.phases },
    phaseRelativeAccuracy,
    phasesPresent,
    counts: { ...mine.counts },
    phaseCounts,
    ...(middlegameStartEval !== undefined ? { openingExitEval: middlegameStartEval } : {}),
    ...(middlegameStartEval !== undefined ? { middlegameStartEval } : {}),
    ...(middlegameEndEval !== undefined ? { middlegameEndEval } : {}),
    ...(middlegameStartEval !== undefined && middlegameEndEval !== undefined
      ? { middlegameChange: middlegameEndEval - middlegameStartEval }
      : {}),
    ...(endgameStartEval !== undefined ? { endgameStartEval } : {}),
    ...(endgameEndEval !== undefined ? { endgameEndEval } : {}),
    ...(endgameStartEval !== undefined && endgameEndEval !== undefined
      ? { endgameChange: endgameEndEval - endgameStartEval }
      : {}),
    volatility,
    maxSwing,
    reachedWinAdvantage,
    reachedDisadvantage,
    phaseReachedWinAdvantage,
    phaseReachedDisadvantage,
    ...(replay && moves.length > 0 ? { moveObservations } : {}),
  };
}

// ---------------------------------------------------------------- aggregation

/** A mean over contributing games, with the contributing count. `value` is
 *  undefined when no game contributed — never presented as zero. */
export interface MetricMean {
  value?: number;
  n: number;
}

const meanOf = (values: Iterable<number | undefined>): MetricMean => {
  let sum = 0;
  let n = 0;
  for (const value of values) {
    if (value !== undefined) {
      sum += value;
      n += 1;
    }
  }
  return n === 0 ? { n: 0 } : { value: sum / n, n };
};

export interface MistakeRates {
  inaccuraciesPerGame: MetricMean;
  mistakesPerGame: MetricMean;
  blundersPerGame: MetricMean;
  inaccuraciesPer100Moves: MetricMean;
  mistakesPer100Moves: MetricMean;
  blundersPer100Moves: MetricMean;
  n: number;
}

function mistakeRates(
  records: readonly NormalizedGameMetrics[],
  countsOf: (record: NormalizedGameMetrics) => Record<Judgement, number>,
): MistakeRates {
  const per100 = (record: NormalizedGameMetrics, judgement: Judgement): number | undefined =>
    record.playerMoves > 0 ? (countsOf(record)[judgement] / record.playerMoves) * 100 : undefined;
  return {
    inaccuraciesPerGame: meanOf(records.map(record => countsOf(record).inaccuracy)),
    mistakesPerGame: meanOf(records.map(record => countsOf(record).mistake)),
    blundersPerGame: meanOf(records.map(record => countsOf(record).blunder)),
    inaccuraciesPer100Moves: meanOf(records.map(record => per100(record, 'inaccuracy'))),
    mistakesPer100Moves: meanOf(records.map(record => per100(record, 'mistake'))),
    blundersPer100Moves: meanOf(records.map(record => per100(record, 'blunder'))),
    n: records.length,
  };
}

export interface OpeningAggregate {
  family: string;
  variation: string | null;
  name: string;
  eco: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  knownResults: number;
  winPct?: number;
  drawPct?: number;
  lossPct?: number;
  accuracy: MetricMean;
  relativeAccuracy: MetricMean;
  openingExitEval: MetricMean;
}

export interface ConversionAggregate {
  advantageReached: number;
  advantageWins: number;
  advantageDraws: number;
  advantageLosses: number;
  conversionRate?: number;
  disadvantageReached: number;
  comebackWins: number;
  comebackDraws: number;
  comebackLosses: number;
  comebackRate?: number;
  comebackWinRate?: number;
  /** Spec-shaped views of the same counts (kept alongside the fields above). */
  advantageConversion: {
    wins: number;
    draws: number;
    losses: number;
    total: number;
    percentage?: number;
  };
  comeback: {
    wins: number;
    draws: number;
    losses: number;
    total: number;
    /** Share of disadvantage games won or drawn. */
    percentage?: number;
  };
}

export interface PhaseAggregate {
  accuracy: MetricMean;
  relativeAccuracy: MetricMean;
  mistakes: MistakeRates;
  /** Opening: eval after opening; middlegame/endgame: eval change over phase. */
  evaluation: MetricMean;
  volatility: MetricMean;
  maxSwing: MetricMean;
  volatilityResult: MetricMean;
  conversion: ConversionAggregate;
}

export type VolatilityScope = 'overall' | GamePhase;

export interface PlayerMetricsAggregate {
  games: number;
  knownResults: number;
  wins: number;
  draws: number;
  losses: number;
  winPct?: number;
  drawPct?: number;
  lossPct?: number;
  analysedGames: number;
  gamesWithSelectedAnalysis: number;
  legacyOnlyGames: number;
  accuracy: MetricMean;
  relativeAccuracy: MetricMean;
  acpl: MetricMean;
  mistakes: MistakeRates;
  phases: Record<GamePhase, PhaseAggregate>;
  phaseEvaluations: {
    openingExitEval: MetricMean;
    middlegameStartEval: MetricMean;
    middlegameEndEval: MetricMean;
    middlegameChange: MetricMean;
    endgameStartEval: MetricMean;
    endgameEndEval: MetricMean;
    endgameChange: MetricMean;
  };
  volatility: {
    overall: MetricMean;
    opening: MetricMean;
    middlegame: MetricMean;
    endgame: MetricMean;
    maxSwingOverall: MetricMean;
    maxSwingOpening: MetricMean;
    maxSwingMiddlegame: MetricMean;
    maxSwingEndgame: MetricMean;
  };
  /** Volatility effect on expected score (multinomial logit AME, pp per +1pp). */
  volatilityResult: Record<VolatilityScope, MetricMean>;
  conversion: ConversionAggregate;
  openings: OpeningAggregate[];
}

const pctOf = (part: number, whole: number): number | undefined =>
  whole > 0 ? (part / whole) * 100 : undefined;

function conversionAggregate(
  pool: readonly NormalizedGameMetrics[],
  reachedWinAdvantage: (record: NormalizedGameMetrics) => boolean,
  reachedDisadvantage: (record: NormalizedGameMetrics) => boolean,
): ConversionAggregate {
  const advantage = pool.filter(reachedWinAdvantage);
  const disadvantage = pool.filter(reachedDisadvantage);
  const countOutcome = (group: readonly NormalizedGameMetrics[], outcome: GameOutcome): number =>
    group.filter(record => record.outcome === outcome).length;
  const advantageWins = countOutcome(advantage, 'win');
  const comebackWins = countOutcome(disadvantage, 'win');
  const comebackDraws = countOutcome(disadvantage, 'draw');
  return {
    advantageReached: advantage.length,
    advantageWins,
    advantageDraws: countOutcome(advantage, 'draw'),
    advantageLosses: countOutcome(advantage, 'loss'),
    conversionRate: pctOf(advantageWins, advantage.length),
    disadvantageReached: disadvantage.length,
    comebackWins,
    comebackDraws,
    comebackLosses: countOutcome(disadvantage, 'loss'),
    comebackRate: pctOf(comebackWins + comebackDraws, disadvantage.length),
    comebackWinRate: pctOf(comebackWins, disadvantage.length),
    advantageConversion: {
      wins: advantageWins,
      draws: countOutcome(advantage, 'draw'),
      losses: countOutcome(advantage, 'loss'),
      total: advantage.length,
      percentage: pctOf(advantageWins, advantage.length),
    },
    comeback: {
      wins: comebackWins,
      draws: comebackDraws,
      losses: countOutcome(disadvantage, 'loss'),
      total: disadvantage.length,
      percentage: pctOf(comebackWins + comebackDraws, disadvantage.length),
    },
  };
}

/**
 * Aggregate normalized per-game records (one population: all of a player's
 * games, or a colour subset) into report statistics. Unknown-result games
 * are removed entirely before any statistic is calculated. Coverage gates are
 * applied here, per metric, with strict-greater-than thresholds from the
 * settings; result-only statistics (W/D/L, opening game counts) are never
 * coverage-gated.
 */
export function aggregatePlayerMetrics(
  allRecords: readonly NormalizedGameMetrics[],
  settings: StatisticsSettings,
): PlayerMetricsAggregate {
  const records = allRecords.filter(record => record.outcome !== 'unknown');
  const wins = records.filter(record => record.outcome === 'win').length;
  const draws = records.filter(record => record.outcome === 'draw').length;
  const losses = records.filter(record => record.outcome === 'loss').length;
  const knownResults = wins + draws + losses;

  const coverageQualified = records.filter(record =>
    qualifiesForCoverage(record.evaluatedPlies, record.totalPositions, settings.minCoveragePct),
  );
  const volatilityQualified = records.filter(record =>
    qualifiesForCoverage(
      record.evaluatedPlies,
      record.totalPositions,
      settings.minVolatilityCoveragePct,
    ),
  );

  const volatilityResultFor = (scope: VolatilityScope): MetricMean => {
    const observations: VolatilityObservation[] = [];
    for (const record of volatilityQualified) {
      const volatility =
        scope === 'overall' ? record.volatility.overall : record.volatility[scope];
      if (volatility === undefined || record.outcome === 'unknown') continue;
      observations.push({
        volatility,
        outcome: record.outcome,
        ratingDifference: ratingDifferenceOf(record),
        color: record.color,
      });
    }
    return averageGameResultChangeOnVolatility(observations);
  };

  const phases = {} as Record<GamePhase, PhaseAggregate>;
  const phaseConversionPool = coverageQualified.filter(record => record.outcome !== 'unknown');
  for (const phase of PHASES) {
    const present = coverageQualified.filter(record => record.phasesPresent[phase]);
    const evaluationField =
      phase === 'opening'
        ? 'openingExitEval'
        : phase === 'middlegame'
          ? 'middlegameChange'
          : 'endgameChange';
    phases[phase] = {
      accuracy: meanOf(present.map(record => record.phaseAccuracy[phase])),
      relativeAccuracy: meanOf(present.map(record => record.phaseRelativeAccuracy[phase])),
      mistakes: mistakeRates(present, record => record.phaseCounts[phase]),
      evaluation: meanOf(coverageQualified.map(record => record[evaluationField])),
      volatility: meanOf(volatilityQualified.map(record => record.volatility[phase])),
      maxSwing: meanOf(volatilityQualified.map(record => record.maxSwing[phase])),
      volatilityResult: volatilityResultFor(phase),
      conversion: conversionAggregate(
        phaseConversionPool,
        record => record.phaseReachedWinAdvantage?.[phase] ?? false,
        record => record.phaseReachedDisadvantage?.[phase] ?? false,
      ),
    };
  }

  const conversionPool = coverageQualified.filter(record => record.outcome !== 'unknown');
  const conversion = conversionAggregate(
    conversionPool,
    record => record.reachedWinAdvantage,
    record => record.reachedDisadvantage,
  );

  // Opening results are reported by family (not specific variation); the
  // advanced variation filter can narrow the underlying records further.
  const openingGroups = new Map<string, NormalizedGameMetrics[]>();
  for (const record of records) {
    if (!record.opening) continue;
    const key = record.opening.family;
    const group = openingGroups.get(key);
    if (group) group.push(record);
    else openingGroups.set(key, [record]);
  }
  const openings: OpeningAggregate[] = [...openingGroups.values()].map(group => {
    const first = group[0]!.opening!;
    const groupWins = group.filter(record => record.outcome === 'win').length;
    const groupDraws = group.filter(record => record.outcome === 'draw').length;
    const groupLosses = group.filter(record => record.outcome === 'loss').length;
    const groupKnown = groupWins + groupDraws + groupLosses;
    const qualified = group.filter(record =>
      qualifiesForCoverage(record.evaluatedPlies, record.totalPositions, settings.minCoveragePct),
    );
    return {
      family: first.family,
      variation: null,
      name: first.family,
      eco: first.eco,
      games: group.length,
      wins: groupWins,
      draws: groupDraws,
      losses: groupLosses,
      knownResults: groupKnown,
      winPct: pctOf(groupWins, groupKnown),
      drawPct: pctOf(groupDraws, groupKnown),
      lossPct: pctOf(groupLosses, groupKnown),
      accuracy: meanOf(qualified.map(record => record.accuracy)),
      relativeAccuracy: meanOf(qualified.map(record => record.relativeAccuracy)),
      openingExitEval: meanOf(qualified.map(record => record.openingExitEval)),
    };
  });
  openings.sort(
    (a, b) => b.games - a.games || a.family.localeCompare(b.family),
  );

  return {
    games: records.length,
    knownResults,
    wins,
    draws,
    losses,
    winPct: pctOf(wins, knownResults),
    drawPct: pctOf(draws, knownResults),
    lossPct: pctOf(losses, knownResults),
    analysedGames: records.filter(record => record.evaluatedPlies > 0).length,
    gamesWithSelectedAnalysis: records.filter(record => record.selectedAnalysisId !== null).length,
    legacyOnlyGames: records.filter(
      record => record.selectedAnalysisId === null && record.hasLegacyAnalysis,
    ).length,
    accuracy: meanOf(coverageQualified.map(record => record.accuracy)),
    relativeAccuracy: meanOf(coverageQualified.map(record => record.relativeAccuracy)),
    acpl: meanOf(coverageQualified.map(record => record.acpl)),
    mistakes: mistakeRates(coverageQualified, record => record.counts),
    phases,
    phaseEvaluations: {
      openingExitEval: meanOf(coverageQualified.map(record => record.openingExitEval)),
      middlegameStartEval: meanOf(coverageQualified.map(record => record.middlegameStartEval)),
      middlegameEndEval: meanOf(coverageQualified.map(record => record.middlegameEndEval)),
      middlegameChange: meanOf(coverageQualified.map(record => record.middlegameChange)),
      endgameStartEval: meanOf(coverageQualified.map(record => record.endgameStartEval)),
      endgameEndEval: meanOf(coverageQualified.map(record => record.endgameEndEval)),
      endgameChange: meanOf(coverageQualified.map(record => record.endgameChange)),
    },
    volatility: {
      overall: meanOf(volatilityQualified.map(record => record.volatility.overall)),
      opening: meanOf(volatilityQualified.map(record => record.volatility.opening)),
      middlegame: meanOf(volatilityQualified.map(record => record.volatility.middlegame)),
      endgame: meanOf(volatilityQualified.map(record => record.volatility.endgame)),
      maxSwingOverall: meanOf(volatilityQualified.map(record => record.maxSwing.overall)),
      maxSwingOpening: meanOf(volatilityQualified.map(record => record.maxSwing.opening)),
      maxSwingMiddlegame: meanOf(volatilityQualified.map(record => record.maxSwing.middlegame)),
      maxSwingEndgame: meanOf(volatilityQualified.map(record => record.maxSwing.endgame)),
    },
    volatilityResult: {
      overall: volatilityResultFor('overall'),
      opening: volatilityResultFor('opening'),
      middlegame: volatilityResultFor('middlegame'),
      endgame: volatilityResultFor('endgame'),
    },
    conversion,
    openings,
  };
}
