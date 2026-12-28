import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  accuracyFromScores,
  accuracyFromWinPercents,
  acplFromEvaluations,
  acplFromScores,
  buildGameAnalysis,
  classifyMove,
  evalToWinPercent,
  evalToWinningChances,
  gameAccuracyFromScores,
  graphData,
  type EvalPoint,
  type EvalScore,
} from '../src/gameAnalysis';

const cp = (value: number): EvalScore => ({ cp: value });
const mate = (value: number): EvalScore => ({ mate: value });
const close = (actual: number | undefined, expected: number, tolerance: number): void => {
  assert.notEqual(actual, undefined);
  assert.ok(Math.abs(actual! - expected) <= tolerance, `${actual} not within ${tolerance} of ${expected}`);
};

test('win probability matches Lichess formula and clamps to mate scores', () => {
  close(evalToWinPercent(cp(0)), 50, 0.0001);
  close(evalToWinPercent(cp(1000)), 97.54, 0.01);
  close(evalToWinPercent(cp(-1000)), 2.46, 0.01);
  assert.equal(evalToWinPercent(cp(5000)), evalToWinPercent(cp(1000)));
  close(evalToWinPercent(mate(3)), 97.54, 0.01);
  close(evalToWinPercent(mate(-3)), 2.46, 0.01);
  close(evalToWinningChances(cp(0)), 0, 0.0001);
  close(evalToWinningChances(cp(1000)), 0.9509, 0.01);
  // Terminal mate 0 has no sign of its own: the side to move is checkmated.
  close(evalToWinPercent(mate(0), 'black'), evalToWinPercent(mate(1)), 0.0001);
  close(evalToWinPercent(mate(0), 'white'), evalToWinPercent(mate(-1)), 0.0001);
  close(evalToWinPercent(mate(0)), evalToWinPercent(mate(1)), 0.0001);
});

test('per-move accuracy rewards equal or improving positions', () => {
  assert.equal(accuracyFromWinPercents(50, 50), 100);
  assert.equal(accuracyFromWinPercents(40, 50), 100);
  close(accuracyFromWinPercents(50, 40), 64.58, 0.05);
  close(accuracyFromScores(cp(0), cp(-100), 'white'), accuracyFromWinPercents(50, evalToWinPercent(cp(-100))), 0.0001);
  close(accuracyFromScores(cp(0), cp(-100), 'black'), 100, 0.0001);
});

test('game accuracy matches Lichess reference vectors', () => {
  const initial = cp(15);
  const withInitial = (values: number[]): EvalScore[] => [initial, ...values.map(cp)];

  assert.deepEqual(gameAccuracyFromScores('white', [initial]), { white: undefined, black: undefined });
  assert.deepEqual(gameAccuracyFromScores('white', withInitial([15])), { white: undefined, black: undefined });

  const twoGood = gameAccuracyFromScores('white', withInitial([15, 15]));
  close(twoGood.white, 100, 1);
  close(twoGood.black, 100, 1);

  const whiteBlunder = gameAccuracyFromScores('white', withInitial([-900, -900]));
  close(whiteBlunder.white, 10, 5);
  close(whiteBlunder.black, 100, 1);

  const blackBlunder = gameAccuracyFromScores('white', withInitial([15, 900]));
  close(blackBlunder.white, 100, 1);
  close(blackBlunder.black, 10, 5);

  const bothBlunder = gameAccuracyFromScores('white', withInitial([-900, 0]));
  close(bothBlunder.white, 10, 5);
  close(bothBlunder.black, 10, 5);

  const perfect = gameAccuracyFromScores('white', withInitial(Array(20).fill(15)));
  close(perfect.white, 100, 1);
  close(perfect.black, 100, 1);

  const lateWhiteBlunder = gameAccuracyFromScores('white', withInitial([...Array(20).fill(15), -900]));
  close(lateWhiteBlunder.white, 50, 5);
  close(lateWhiteBlunder.black, 100, 1);

  const lateBlackBlunder = gameAccuracyFromScores('white', withInitial([...Array(21).fill(15), 900]));
  close(lateBlackBlunder.white, 100, 1);
  close(lateBlackBlunder.black, 50, 5);
});

test('game accuracy matches long-game Lichess vectors', () => {
  const initial = cp(15);
  const average = gameAccuracyFromScores('white', [initial, ...Array(50).fill([cp(-50), cp(15)]).flat()]);
  close(average.white, 76, 8);
  close(average.black, 76, 8);

  const mediocre = gameAccuracyFromScores('white', [initial, ...Array(50).fill([cp(-135), cp(15)]).flat()]);
  close(mediocre.white, 54, 8);
  close(mediocre.black, 54, 8);

  const terrible = gameAccuracyFromScores('white', [initial, ...Array(50).fill([cp(-435), cp(15)]).flat()]);
  close(terrible.white, 20, 8);
  close(terrible.black, 20, 8);
});

test('game accuracy handles a black starting side', () => {
  const initial = cp(15);
  const result = gameAccuracyFromScores('black', [initial, cp(900), cp(900)]);
  close(result.black, 10, 5);
  close(result.white, 100, 1);
});

test('missing evaluations are skipped and remain distinct from zero', () => {
  const initial = cp(15);
  const missing = gameAccuracyFromScores('white', [initial, cp(15), undefined, cp(15)]);
  close(missing.white, 100, 1);
  assert.equal(missing.black, undefined);

  const zero = gameAccuracyFromScores('white', [initial, cp(0), cp(0)]);
  assert.notEqual(zero.white, undefined);
  assert.notEqual(zero.black, undefined);
  assert.notEqual(zero.white, 0);
});

test('ACPL uses mover POV, clamps gains to zero, and rounds', () => {
  const evaluations = [cp(20), cp(10), cp(15), cp(20)];
  const result = acplFromEvaluations('white', evaluations);
  assert.equal(result.white, 5);
  assert.equal(result.black, 5);
  assert.equal(acplFromScores(cp(20), cp(0), 'white'), 20);
  assert.equal(acplFromScores(cp(20), cp(40), 'white'), 0);
  assert.equal(acplFromScores(cp(20), cp(40), 'black'), 20);
});

test('CP advice follows Lichess win-chance thresholds', () => {
  assert.equal(classifyMove(cp(0), cp(-10), 'white')?.judgement, undefined);
  assert.equal(classifyMove(cp(0), cp(-60), 'white')?.judgement, 'inaccuracy');
  assert.equal(classifyMove(cp(0), cp(-120), 'white')?.judgement, 'mistake');
  assert.equal(classifyMove(cp(0), cp(-250), 'white')?.judgement, 'blunder');
  assert.equal(classifyMove(cp(0), cp(-60), 'black'), undefined);
  assert.equal(classifyMove(cp(0), cp(60), 'black')?.judgement, 'inaccuracy');
});

test('mate advice distinguishes created and lost mates', () => {
  assert.deepEqual(classifyMove(cp(0), mate(-3), 'white'), {
    judgement: 'blunder',
    kind: 'mate',
    mateSequence: 'created',
  });
  assert.deepEqual(classifyMove(mate(3), cp(0), 'white'), {
    judgement: 'blunder',
    kind: 'mate',
    mateSequence: 'lost',
  });
  assert.deepEqual(classifyMove(cp(-800), mate(-2), 'white'), {
    judgement: 'mistake',
    kind: 'mate',
    mateSequence: 'created',
  });
  assert.deepEqual(classifyMove(mate(2), cp(800), 'white'), {
    judgement: 'mistake',
    kind: 'mate',
    mateSequence: 'lost',
  });
});

test('delivering mate with mate 0 is not classified as a blunder', () => {
  assert.equal(classifyMove(cp(0), mate(0), 'white'), undefined);
  assert.equal(classifyMove(cp(-300), mate(0), 'white'), undefined);
  assert.equal(classifyMove(mate(2), mate(0), 'black'), undefined);
});

test('terminal mate 0 keeps the winner side in the graph and move metrics', () => {
  const whiteMate = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: mate(1), source: 'engine' },
      { ply: 1, score: mate(0), source: 'engine' },
    ],
    moves: [{ ply: 1, color: 'white' }],
  });
  const whiteGraph = graphData(whiteMate);
  close(whiteGraph[0]!.winningChances, evalToWinningChances(mate(1)), 0.0001);
  assert.ok(whiteGraph[0]!.winningChances > 0.9);
  assert.equal(whiteMate.moves[0]!.accuracy, 100);
  assert.equal(whiteMate.moves[0]!.acpl, 0);

  const blackMate = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: cp(0), source: 'engine' },
      { ply: 1, score: mate(-1), source: 'engine' },
      { ply: 2, score: mate(0), source: 'engine' },
    ],
    moves: [
      { ply: 1, color: 'white' },
      { ply: 2, color: 'black' },
    ],
  });
  const blackGraph = graphData(blackMate);
  const terminal = blackGraph.find(point => point.ply === 2)!;
  close(terminal.winningChances, evalToWinningChances(mate(-1)), 0.0001);
  assert.ok(terminal.winningChances < -0.9);
  assert.equal(blackMate.moves[1]!.accuracy, 100);
  assert.equal(blackMate.moves[1]!.acpl, 0);
});

test('buildGameAnalysis keeps one central structure for graph and summary', () => {
  const positions: EvalPoint[] = [
    { ply: 0, score: cp(15), source: 'pgn' },
    { ply: 1, score: cp(25), source: 'pgn' },
    { ply: 2, score: cp(0), source: 'pgn' },
    { ply: 4, score: cp(-100), source: 'pgn' },
  ];
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions,
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
      { ply: 3, san: 'Nf3', color: 'white' },
      { ply: 4, san: 'Nc6', color: 'black' },
    ],
  });

  assert.equal(result.source, 'pgn');
  assert.equal(result.status, 'partial');
  assert.equal(result.moves.length, 4);
  assert.equal(result.moves[0]!.accuracy, 100);
  assert.equal(result.moves[2]!.after, undefined);
  assert.equal(result.moves[3]!.before, undefined);
  assert.deepEqual(graphData(result).map(point => point.ply), [1, 2, 4]);
  assert.notEqual(result.players.white.accuracy, undefined);
});

test('buildGameAnalysis treats zero as a real evaluation', () => {
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: cp(0), source: 'engine' },
      { ply: 1, score: cp(0), source: 'engine' },
      { ply: 2, score: cp(0), source: 'engine' },
    ],
    moves: [
      { ply: 1, color: 'white' },
      { ply: 2, color: 'black' },
    ],
  });
  assert.equal(result.status, 'complete');
  const rootScore = result.moves[0]!.before?.score;
  assert.ok(rootScore && 'cp' in rootScore);
  assert.equal(rootScore.cp, 0);
  assert.ok(result.moves.every(move => move.accuracy !== undefined));
});


test('phase accuracies use Divider boundaries and overlapping boundary evals', () => {
  const scores = [0, 20, 40, 30, 50, 10, -20, -40, -80].map((cp, ply) => ({ ply, score: { cp }, source: 'pgn' as const }));
  const moves = Array.from({ length: 8 }, (_, i) => ({
    ply: i + 1,
    san: `m${i + 1}`,
    color: i % 2 === 0 ? ('white' as const) : ('black' as const),
  }));
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: scores,
    moves,
    division: { middle: 4, end: 6, plies: 8 },
  });

  for (const player of [result.players.white, result.players.black]) {
    assert.ok(player.phases.opening !== undefined);
    assert.ok(player.phases.middlegame !== undefined);
    assert.ok(player.phases.endgame !== undefined);
  }
});

test('phase accuracies are absent when the divider finds no middlegame', () => {
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 10 }, source: 'pgn' },
      { ply: 1, score: { cp: 20 }, source: 'pgn' },
      { ply: 2, score: { cp: 30 }, source: 'pgn' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
    ],
    division: { plies: 2 },
  });
  assert.deepEqual(result.players.white.phases, {});
  assert.deepEqual(result.players.black.phases, {});
});


test('phase accuracies are unavailable when a phase has no evaluated moves', () => {
  const result = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 10 }, source: 'pgn' },
      { ply: 1, score: { cp: 20 }, source: 'pgn' },
      { ply: 2, score: { cp: 30 }, source: 'pgn' },
      { ply: 3, score: { cp: 40 }, source: 'pgn' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
      { ply: 3, san: 'Nf3', color: 'white' },
    ],
    division: { middle: 8, end: 10, plies: 3 },
  });
  assert.ok(result.players.white.phases.opening !== undefined);
  assert.ok(result.players.black.phases.opening !== undefined);
  assert.equal(result.players.white.phases.middlegame, undefined);
  assert.equal(result.players.black.phases.middlegame, undefined);
  assert.equal(result.players.white.phases.endgame, undefined);
  assert.equal(result.players.black.phases.endgame, undefined);
});

test('accuracy and classifications recalculate when deeper evaluations replace old data', () => {
  const shallow = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 0 }, source: 'engine' },
      { ply: 1, score: { cp: 0 }, source: 'engine' },
      { ply: 2, score: { cp: 400 }, source: 'engine' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
    ],
    division: { middle: 1, end: 2, plies: 2 },
  });
  const deep = buildGameAnalysis({
    startPly: 0,
    startColor: 'white',
    positions: [
      { ply: 0, score: { cp: 0 }, source: 'engine' },
      { ply: 1, score: { cp: 0 }, source: 'engine' },
      { ply: 2, score: { cp: 40 }, source: 'engine' },
    ],
    moves: [
      { ply: 1, san: 'e4', color: 'white' },
      { ply: 2, san: 'e5', color: 'black' },
    ],
    division: { middle: 1, end: 2, plies: 2 },
  });

  assert.equal(shallow.moves[1]!.classification?.judgement, 'blunder');
  assert.equal(shallow.players.black.counts.blunder, 1);
  assert.equal(deep.moves[1]!.classification, undefined);
  assert.equal(deep.players.black.counts.blunder, 0);
  assert.notEqual(shallow.players.black.accuracy, deep.players.black.accuracy);
});
