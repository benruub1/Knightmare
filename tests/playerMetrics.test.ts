import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';

import { detectGamePhases } from '../src/analysis/gamePhase';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import {
  aggregatePlayerMetrics,
  calculateGameMetrics,
  outcomeFor,
  replayMainline,
  type NormalizedGameMetrics,
} from '../src/analysis/playerMetrics';
import { DEFAULT_STATISTICS_SETTINGS, type StatisticsSettings } from '../src/analysis/statisticsSettings';
import {
  buildOpeningIndex,
  identifyOpening,
  parseOpeningTsv,
  splitOpeningName,
  type OpeningMatch,
} from '../src/openings';
import type { StatisticsCheckpoint } from '../src/libraryDb';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// A real game whose middlegame boundary the divider detects (see gamePhase tests).
const GAME7 =
  '1. e4 e5 2. f4 d6 3. Nf3 exf4 4. Bc4 h6 5. O-O Bg4 6. d4 Nc6 7. Bxf4 Nf6 8. Nc3 Be7 9. e5 dxe5 10. dxe5 Nh5 11. Be3 O-O 12. h3 Bxf3 13. Qxf3 Nxe5 14. Bxf7+ Rxf7 15. Qxh5 Qf8 *';

let openingIndex: Map<string, OpeningMatch>;
before(() => {
  const text = ['a', 'b', 'c', 'd', 'e']
    .map(file => readFileSync(`${process.cwd()}/assets/openings/${file}.tsv`, 'utf8'))
    .join('\n');
  openingIndex = buildOpeningIndex(parseOpeningTsv(text));
});

const game7Mainline = () => mainlineFromPgn(GAME7);

/** Checkpoints for every mainline position from White-POV cp values. */
const checkpointsFor = (
  values: readonly number[],
  fromPgn = GAME7,
): StatisticsCheckpoint[] => {
  const mainline = mainlineFromPgn(fromPgn);
  return mainline.positions.map((position, index) => ({
    ply: position.ply,
    positionKey: position.positionKey,
    fen: position.fen,
    cp: values[index] ?? 0,
    mate: null,
    depth: 20,
  }));
};

const metricsFor = (
  values: readonly number[],
  overrides: Partial<Parameters<typeof calculateGameMetrics>[0]> = {},
  settings: StatisticsSettings = DEFAULT_STATISTICS_SETTINGS,
) => {
  const mainline = game7Mainline();
  return calculateGameMetrics({
    gameId: 'g1',
    color: 'white',
    result: '1-0',
    date: '2024.01.01',
    startFen: mainline.positions[0]!.fen,
    moves: mainline.moves.map(move => move.uci ?? ''),
    checkpoints: checkpointsFor(values),
    selectedAnalysisId: 'a1',
    engineProfileId: 'p1',
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: false,
    revisionMatched: true,
    whiteElo: null,
    blackElo: null,
    openingMatch: undefined,
    settings,
    ...overrides,
  });
};

// ------------------------------------------------------------------- replay

test('replayMainline reconstructs positions, colours and keys', () => {
  const replay = replayMainline(START_FEN, ['e2e4', 'e7e5', 'g1f3']);
  assert.ok(replay);
  assert.equal(replay.startColor, 'white');
  assert.equal(replay.positions.length, 4);
  assert.deepEqual(
    replay.moves.map(move => move.color),
    ['white', 'black', 'white'],
  );
  assert.equal(replay.positions[0]!.fen, START_FEN);
});

test('replayMainline starts from a custom FEN with Black to move', () => {
  const replay = replayMainline('8/8/4k3/8/8/4K3/8/8 b - - 0 1', ['e6e5']);
  assert.ok(replay);
  assert.equal(replay.startColor, 'black');
  assert.equal(replay.moves[0]!.color, 'black');
});

test('replayMainline truncates at the first illegal move', () => {
  const replay = replayMainline(START_FEN, ['e2e4', 'e7e9', 'g1f3']);
  assert.ok(replay);
  assert.equal(replay.moves.length, 1);
  assert.equal(replay.positions.length, 2);
});

test('replayMainline rejects an unparseable starting FEN', () => {
  assert.equal(replayMainline('nonsense', []), undefined);
});

// ------------------------------------------------------------------ opening

test('splitOpeningName separates family and variation on the first colon', () => {
  assert.deepEqual(splitOpeningName('Sicilian Defense: Najdorf Variation'), {
    name: 'Sicilian Defense: Najdorf Variation',
    family: 'Sicilian Defense',
    variation: 'Najdorf Variation',
  });
  assert.deepEqual(splitOpeningName('English Opening'), {
    name: 'English Opening',
    family: 'English Opening',
    variation: null,
  });
  assert.deepEqual(splitOpeningName('A: B: C').variation, 'B: C');
});

test('a game without opening headers is identified from its actual moves', () => {
  const mainline = game7Mainline();
  const match = identifyOpening(
    openingIndex,
    mainline.positions[0]!.fen,
    mainline.moves.map(move => move.uci ?? ''),
  );
  assert.ok(match, 'the played line identifies an opening without any headers');
  const record = metricsFor([], { openingMatch: match });
  assert.equal(record.opening?.name, match.name);
  assert.equal(record.opening?.eco, match.eco);
  assert.ok(record.opening!.family.length > 0);
});

test('a custom starting position has no opening classification', () => {
  const match = identifyOpening(openingIndex, '8/8/4k3/8/8/4K3/8/8 w - - 0 1', ['e1e2']);
  assert.equal(match, undefined);
  const record = calculateGameMetrics({
    gameId: 'g-custom',
    color: 'white',
    result: '*',
    date: null,
    startFen: '8/8/4k3/8/8/4K3/8/8 w - - 0 1',
    moves: ['e1e2'],
    checkpoints: [],
    selectedAnalysisId: null,
    engineProfileId: null,
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: false,
    revisionMatched: true,
    whiteElo: null,
    blackElo: null,
    openingMatch: match,
    settings: DEFAULT_STATISTICS_SETTINGS,
  });
  assert.equal(record.opening, null);
});

// ------------------------------------------------------------- per-game sync

test('outcomeFor classifies results from the participant perspective', () => {
  assert.equal(outcomeFor('1-0', 'white'), 'win');
  assert.equal(outcomeFor('1-0', 'black'), 'loss');
  assert.equal(outcomeFor('0-1', 'black'), 'win');
  assert.equal(outcomeFor('1/2-1/2', 'black'), 'draw');
  assert.equal(outcomeFor('*', 'white'), 'unknown');
  assert.equal(outcomeFor('anything', 'white'), 'unknown');
});

test('fully evaluated game: coverage, phase metrics and endpoints agree', () => {
  const mainline = game7Mainline();
  const total = mainline.positions.length;
  const division = detectGamePhases(mainline.positions);
  assert.ok(division.middle !== undefined);

  // White-POV series: 0 early, +400 in the middlegame, back to 0 at the end.
  const values = mainline.positions.map((_, index) =>
    index >= division.middle! && index < division.middle! + 5 ? 400 : index * 10,
  );
  const record = metricsFor(values);

  assert.equal(record.totalPositions, total);
  assert.equal(record.evaluatedPlies, total);
  assert.equal(record.coveragePct, 100);
  // Opening-exit / middlegame-start evaluation is the value at the boundary.
  assert.equal(record.openingExitEval, values[division.middle!]);
  assert.equal(record.middlegameStartEval, values[division.middle!]);
  const expectedEndPly =
    division.end !== undefined ? division.end - 1 : total - 1;
  assert.equal(record.middlegameEndEval, values[expectedEndPly]);
  assert.equal(
    record.middlegameChange,
    values[expectedEndPly] - values[division.middle!],
  );
  // Constant stretches keep the existing accuracy computable for both sides.
  assert.ok(record.accuracy !== undefined);
  assert.ok(record.opponentAccuracy !== undefined);
  // Relative accuracy is a percentage of the opponent's accuracy (100 = equal).
  assert.equal(record.relativeAccuracy, (record.accuracy! / record.opponentAccuracy!) * 100);
  assert.ok(record.relativeAccuracy! > 100);
  assert.ok(record.phaseAccuracy.opening !== undefined);
  assert.ok(record.phaseRelativeAccuracy.middlegame !== undefined);
  assert.equal(record.phasesPresent.opening, true);
  assert.equal(record.phasesPresent.middlegame, true);
  assert.equal(record.phasesPresent.endgame, division.end !== undefined);
});

test('Black perspective negates phase evaluations and touches', () => {
  const mainline = game7Mainline();
  const division = detectGamePhases(mainline.positions);
  const values = mainline.positions.map((_, index) =>
    index >= division.middle! ? 400 : 0,
  );
  const asBlack = metricsFor(values, { color: 'black', result: '0-1' });
  assert.equal(asBlack.middlegameStartEval, -400);
  assert.equal(asBlack.reachedDisadvantage, true);
  assert.equal(asBlack.reachedWinAdvantage, false);
  assert.equal(asBlack.outcome, 'win');
});

test('opening-exit evaluation averages White and Black games in the player perspective', () => {
  const mainline = game7Mainline();
  const division = detectGamePhases(mainline.positions);
  assert.ok(division.middle !== undefined);

  // White game: White-perspective eval is +2 pawns at the opening exit.
  const whiteValues = mainline.positions.map(() => 200);
  // Black game: White-perspective eval is -2 pawns, i.e. +2 for the Black player.
  const blackValues = mainline.positions.map(() => -200);
  const whiteGame = metricsFor(whiteValues, { gameId: 'white-game', color: 'white', result: '1-0' });
  const blackGame = metricsFor(blackValues, { gameId: 'black-game', color: 'black', result: '0-1' });

  // Raw opening-exit values are in opposite White-POV signs, but both favour
  // the player being analysed (+200 cp each) and average to +2 pawns.
  assert.equal(
    calculateGameMetrics({
      gameId: 'white-game',
      color: 'white',
      result: '1-0',
      date: '2024.01.01',
      startFen: mainline.positions[0]!.fen,
      moves: mainline.moves.map(move => move.uci ?? ''),
      checkpoints: checkpointsFor(whiteValues),
      selectedAnalysisId: 'a1',
      engineProfileId: 'p1',
      hasLegacyAnalysis: false,
      hasOccurrenceAnalysis: false,
      revisionMatched: true,
      whiteElo: null,
      blackElo: null,
      openingMatch: undefined,
      settings: DEFAULT_STATISTICS_SETTINGS,
    }).middlegameStartEval,
    200,
  );
  assert.equal(whiteGame.openingExitEval, 200);
  assert.equal(blackGame.openingExitEval, 200);

  const aggregate = aggregatePlayerMetrics([whiteGame, blackGame], DEFAULT_STATISTICS_SETTINGS);
  assert.equal(aggregate.games, 2);
  assert.equal(aggregate.phaseEvaluations.openingExitEval.n, 2);
  assert.equal(aggregate.phaseEvaluations.openingExitEval.value, 200);
  assert.equal(aggregate.phases.opening.evaluation.value, 200);

  // Normalized openingExitEval is already player-perspective (+200 cp = +2).
});

test('a missing endpoint makes that phase evaluation undefined (no substitution)', () => {
  const mainline = game7Mainline();
  const division = detectGamePhases(mainline.positions);
  const checkpoints = checkpointsFor(mainline.positions.map(() => 25)).filter(
    checkpoint => checkpoint.ply !== division.middle,
  );
  const record = metricsFor([], { checkpoints });
  assert.equal(record.middlegameStartEval, undefined);
  assert.equal(record.openingExitEval, undefined);
  assert.equal(record.middlegameChange, undefined);
  // The end of the middlegame is still evaluated, so it stays defined.
  assert.equal(record.middlegameEndEval, 25);
});

test('sparse coverage is retained separately from the accuracy result', () => {
  const mainline = game7Mainline();
  const few = checkpointsFor(mainline.positions.map(() => 0)).filter(
    checkpoint => checkpoint.ply <= 2,
  );
  const record = metricsFor([], { checkpoints: few });
  assert.equal(record.evaluatedPlies, 3);
  assert.ok(record.coveragePct < 50);
});

test('volatility and conversion flags use consecutive evaluated plies only', () => {
  const mainline = game7Mainline();
  const division = detectGamePhases(mainline.positions);
  // +400 from just before the boundary onward: run length >= persistence.
  const values = mainline.positions.map((_, index) =>
    index >= division.middle! - 1 ? 400 : 0,
  );
  const record = metricsFor(values);
  assert.equal(record.reachedWinAdvantage, true);
  assert.equal(record.reachedDisadvantage, false);
  assert.ok(record.volatility.overall !== undefined);
  assert.ok(record.maxSwing.overall !== undefined);

  // Knock out the middle ply of every run: persistence can never complete.
  const broken = checkpointsFor(values).filter(
    checkpoint => checkpoint.ply % 2 === 0 || checkpoint.ply < division.middle!,
  );
  const sparse = metricsFor(values, { checkpoints: broken });
  assert.equal(sparse.reachedWinAdvantage, false);
});

test('phase mistake counts attribute classifications to the phase of the move', () => {
  const mainline = game7Mainline();
  const division = detectGamePhases(mainline.positions);
  // White crashes from +900 to -900 on White's first move at/after the
  // middlegame boundary: a blunder attributed to that move's phase.
  const crashIndex = mainline.moves.findIndex(
    move => move.ply >= division.middle! && move.color === 'white',
  );
  assert.ok(crashIndex >= 0);
  const crashPly = mainline.moves[crashIndex]!.ply;
  const values = mainline.positions.map((_, index) =>
    index < crashPly ? 900 : -900,
  );
  const record = metricsFor(values);
  const total =
    record.phaseCounts.opening.blunder +
    record.phaseCounts.middlegame.blunder +
    record.phaseCounts.endgame.blunder;
  assert.ok(total >= 1, 'the boundary blunder is counted');
  assert.equal(record.counts.blunder, total);
  assert.equal(record.phaseCounts.middlegame.blunder, total);
});

// --------------------------------------------------------------- aggregation

const emptyCounts = () => ({ inaccuracy: 0, mistake: 0, blunder: 0 });

function fakeRecord(overrides: Partial<NormalizedGameMetrics>): NormalizedGameMetrics {
  return {
    gameId: 'g',
    color: 'white',
    result: '1-0',
    date: null,
    outcome: 'win',
    selectedAnalysisId: 'a',
    engineProfileId: 'p',
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: true,
    revisionMatched: true,
    playerRating: 2200,
    opponentRating: 2250,
    totalPositions: 100,
    evaluatedPlies: 100,
    coveragePct: 100,
    opening: null,
    playerMoves: 40,
    accuracy: 80,
    opponentAccuracy: 75,
    relativeAccuracy: (80 / 75) * 100,
    acpl: 30,
    phaseAccuracy: {},
    phaseRelativeAccuracy: {},
    phasesPresent: { opening: true, middlegame: true, endgame: false },
    counts: emptyCounts(),
    phaseCounts: { opening: emptyCounts(), middlegame: emptyCounts(), endgame: emptyCounts() },
    volatility: { overall: 0.2 },
    maxSwing: { overall: 100 },
    reachedWinAdvantage: false,
    reachedDisadvantage: false,
    ...overrides,
  };
}

test('unknown-result games are removed from every statistic entirely', () => {
  const aggregate = aggregatePlayerMetrics(
    [
      fakeRecord({ outcome: 'win' }),
      fakeRecord({ outcome: 'draw' }),
      fakeRecord({ outcome: 'loss' }),
      fakeRecord({ outcome: 'unknown', result: '*', accuracy: 100 }),
    ],
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(aggregate.games, 3);
  assert.equal(aggregate.knownResults, 3);
  assert.equal(aggregate.accuracy.n, 3);
  assert.ok(Math.abs(aggregate.winPct! - (1 / 3) * 100) < 1e-9);
});

test('exactly 50% coverage does not contribute to accuracy but still counts as a game', () => {
  const atBoundary = fakeRecord({ evaluatedPlies: 50, coveragePct: 50, accuracy: 100 });
  const above = fakeRecord({ evaluatedPlies: 51, coveragePct: 51, accuracy: 60 });
  const aggregate = aggregatePlayerMetrics([atBoundary, above], DEFAULT_STATISTICS_SETTINGS);
  assert.equal(aggregate.games, 2);
  assert.equal(aggregate.accuracy.n, 1);
  assert.equal(aggregate.accuracy.value, 60);
});

test('volatility requires strictly more than 80% coverage', () => {
  const at80 = fakeRecord({ evaluatedPlies: 80, volatility: { overall: 0.1 }, maxSwing: { overall: 50 } });
  const at81 = fakeRecord({ evaluatedPlies: 81, volatility: { overall: 0.3 }, maxSwing: { overall: 90 } });
  const aggregate = aggregatePlayerMetrics([at80, at81], DEFAULT_STATISTICS_SETTINGS);
  // Both qualify for accuracy (>50%) but only the 81% game for volatility.
  assert.equal(aggregate.accuracy.n, 2);
  assert.equal(aggregate.volatility.overall.n, 1);
  assert.equal(aggregate.volatility.overall.value, 0.3);
  assert.equal(aggregate.volatility.maxSwingOverall.value, 90);
});

test('relative accuracy needs both players valid and is never zero-substituted', () => {
  const valid = fakeRecord({ accuracy: 85, opponentAccuracy: 80, relativeAccuracy: (85 / 80) * 100 });
  const invalid = fakeRecord({ accuracy: 90, opponentAccuracy: undefined, relativeAccuracy: undefined });
  const aggregate = aggregatePlayerMetrics([valid, invalid], DEFAULT_STATISTICS_SETTINGS);
  assert.equal(aggregate.accuracy.n, 2);
  assert.equal(aggregate.relativeAccuracy.n, 1);
  assert.equal(aggregate.relativeAccuracy.value, (85 / 80) * 100);
});

test('per-game means are not weighted by game length or pair count', () => {
  const short = fakeRecord({ volatility: { overall: 0.1 } });
  const long = fakeRecord({ volatility: { overall: 0.3 } });
  const aggregate = aggregatePlayerMetrics([short, long], DEFAULT_STATISTICS_SETTINGS);
  assert.ok(Math.abs(aggregate.volatility.overall.value! - 0.2) < 1e-12);
});

test('mistake rates aggregate per game and per 100 player moves', () => {
  const record = fakeRecord({
    counts: { inaccuracy: 2, mistake: 1, blunder: 1 },
    playerMoves: 40,
  });
  const aggregate = aggregatePlayerMetrics([record], DEFAULT_STATISTICS_SETTINGS);
  assert.equal(aggregate.mistakes.inaccuraciesPer100Moves.value, 5);
  assert.equal(aggregate.mistakes.mistakesPer100Moves.value, 2.5);
  assert.equal(aggregate.mistakes.blundersPerGame.value, 1);
});

test('conversion counts only known-result, coverage-qualified games', () => {
  const converted = fakeRecord({ reachedWinAdvantage: true, outcome: 'win' });
  const thrown = fakeRecord({ reachedWinAdvantage: true, outcome: 'loss' });
  const unknown = fakeRecord({ reachedWinAdvantage: true, outcome: 'unknown', result: '*' });
  const comebackDraw = fakeRecord({ reachedDisadvantage: true, outcome: 'draw' });
  const aggregate = aggregatePlayerMetrics(
    [converted, thrown, unknown, comebackDraw],
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(aggregate.conversion.advantageReached, 2);
  assert.equal(aggregate.conversion.advantageWins, 1);
  assert.equal(aggregate.conversion.conversionRate, 50);
  assert.equal(aggregate.conversion.disadvantageReached, 1);
  assert.equal(aggregate.conversion.comebackDraws, 1);
  assert.equal(aggregate.conversion.comebackRate, 100);
});

test('opening groups aggregate by family (not variation) and keep their own denominators', () => {
  const sicilian = (outcome: NormalizedGameMetrics['outcome'], accuracy: number, variation = 'Najdorf Variation') =>
    fakeRecord({
      outcome,
      accuracy,
      relativeAccuracy: accuracy + 20,
      openingExitEval: 45,
      opening: {
        eco: 'B90',
        name: `Sicilian Defense: ${variation}`,
        family: 'Sicilian Defense',
        variation,
        ply: 6,
      },
    });
  const english = fakeRecord({
    outcome: 'loss',
    opening: {
      eco: 'A10',
      name: 'English Opening',
      family: 'English Opening',
      variation: null,
      ply: 2,
    },
  });
  const aggregate = aggregatePlayerMetrics(
    [
      sicilian('win', 80),
      sicilian('draw', 90),
      sicilian('unknown', 70),
      sicilian('loss', 60, 'Dragon Variation'),
      english,
    ],
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(aggregate.openings.length, 2, 'variations of one family combine');
  const [first, second] = aggregate.openings;
  assert.equal(first!.family, 'Sicilian Defense');
  assert.equal(first!.variation, null);
  assert.equal(first!.games, 3, 'the unknown-result game is removed entirely');
  assert.equal(first!.knownResults, 3);
  assert.ok(Math.abs(first!.winPct! - 100 / 3) < 1e-9);
  assert.equal(first!.accuracy.value, (80 + 90 + 60) / 3);
  assert.equal(first!.relativeAccuracy.value, (100 + 110 + 80) / 3);
  assert.equal(first!.openingExitEval.value, 45);
  assert.equal(second!.family, 'English Opening');
  assert.equal(second!.variation, null);
});

test('metrics with no contributing games are undefined with n=0, never zero', () => {
  const aggregate = aggregatePlayerMetrics(
    [fakeRecord({ accuracy: undefined, relativeAccuracy: undefined, evaluatedPlies: 0, coveragePct: 0 })],
    DEFAULT_STATISTICS_SETTINGS,
  );
  assert.equal(aggregate.accuracy.n, 0);
  assert.equal(aggregate.accuracy.value, undefined);
  assert.equal(aggregate.volatility.overall.n, 0);
});

test('phase aggregates include volatility result, evaluation, conversion and comeback', () => {
  const phaseFlags = (won: boolean) => ({
    opening: won,
    middlegame: false,
    endgame: false,
  });
  const records: NormalizedGameMetrics[] = [];
  for (let index = 0; index < 12; index += 1) {
    const highVolatility = index >= 8;
    records.push(
      fakeRecord({
        gameId: `g-${index}`,
        outcome: highVolatility ? 'loss' : index % 2 === 0 ? 'win' : 'draw',
        result: highVolatility ? '0-1' : index % 2 === 0 ? '1-0' : '1/2-1/2',
        accuracy: 80,
        opponentAccuracy: 80,
        relativeAccuracy: 100,
        openingExitEval: 30,
        volatility: {
          overall: highVolatility ? 0.9 + index * 0.001 : 0.1 + index * 0.001,
          opening: highVolatility ? 0.6 : 0.05,
          middlegame: 0.2,
          endgame: 0.15,
        },
        maxSwing: { overall: 100, opening: 40, middlegame: 50, endgame: 45 },
        phaseReachedWinAdvantage: phaseFlags(!highVolatility),
        phaseReachedDisadvantage: phaseFlags(false),
      }),
    );
  }
  const aggregate = aggregatePlayerMetrics(records, DEFAULT_STATISTICS_SETTINGS);
  assert.ok(Math.abs(aggregate.volatility.opening.value! - (8 * 0.05 + 4 * 0.6) / 12) < 1e-12);
  assert.equal(aggregate.phases.opening.volatility.n, 12);
  assert.equal(aggregate.phases.opening.evaluation.value, 30);
  assert.equal(aggregate.phases.opening.conversion.advantageConversion.total, 8);
  assert.equal(aggregate.phases.opening.conversion.advantageConversion.percentage, 50);
  assert.equal(aggregate.volatilityResult.opening.n, 12);
  assert.ok(aggregate.volatilityResult.opening.value !== undefined);
  assert.ok(aggregate.volatilityResult.opening.value! < 0);
  assert.ok(aggregate.volatilityResult.overall.value !== undefined);
});

test('thresholds are configurable without changing calculation semantics', () => {
  const records = [fakeRecord({ evaluatedPlies: 60, coveragePct: 60, accuracy: 77 })];
  const strict = aggregatePlayerMetrics(records, { ...DEFAULT_STATISTICS_SETTINGS, minCoveragePct: 60 });
  assert.equal(strict.accuracy.n, 0, 'exactly at a custom 60% threshold still fails');
  const lax = aggregatePlayerMetrics(records, { ...DEFAULT_STATISTICS_SETTINGS, minCoveragePct: 59 });
  assert.equal(lax.accuracy.n, 1);
});
