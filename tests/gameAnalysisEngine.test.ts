import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EngineEventPayload } from '../src/engineClient';
import {
  ANALYSIS_PRESET_MS,
  AnalysisCancelledError,
  GameAnalysisEngine,
  type BatchAnalysisOptions,
  type GameAnalysisEngineDeps,
} from '../src/gameAnalysisEngine';

interface FakeEngine {
  deps: GameAnalysisEngineDeps;
  calls: { cmd: string; args: Record<string, unknown> }[];
  emit: (payload: EngineEventPayload) => void;
  unlistened: number;
}

const fake = (onAnalyse?: (args: Record<string, unknown>, emit: FakeEngine['emit']) => void): FakeEngine => {
  const fakeEngine: FakeEngine = {
    calls: [],
    emit: () => {},
    unlistened: 0,
    deps: {
      invoke: (cmd, args) => {
        fakeEngine.calls.push({ cmd, args });
        if (cmd === 'engine_analyse') onAnalyse?.(args, fakeEngine.emit);
        return Promise.resolve();
      },
      listen: (_event, handler) => {
        fakeEngine.emit = handler;
        return Promise.resolve(() => {
          fakeEngine.unlistened += 1;
        });
      },
    },
  };
  return fakeEngine;
};

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const positions = [
  { ply: 0, fen: START_FEN, stm: 'w' as const },
  { ply: 1, fen: START_FEN, stm: 'b' as const },
  { ply: 2, fen: START_FEN, stm: 'w' as const },
];

const options = (gen = 1): BatchAnalysisOptions => ({
  gen,
  positions,
  movetimeMs: ANALYSIS_PRESET_MS.normal,
  threads: 2,
  hashMb: 16,
});

const goodEngine = (scoreCp: number) =>
  fake((args, emit) => {
    const gen = args.gen as number;
    emit({
      kind: 'info',
      gen,
      depth: 12,
      multipv: 1,
      score: { type: 'cp', cp: scoreCp },
      nodes: 1000,
      millis: 300,
      pv: ['e2e4'],
    });
    emit({ kind: 'bestmove', gen, bestmove: 'e2e4', ponder: null });
  });

test('presets use the approved millisecond values', () => {
  assert.deepEqual(ANALYSIS_PRESET_MS, { quick: 150, normal: 300, deep: 750 });
});

test('batch analysis evaluates each mainline position and returns engine points', async () => {
  const t = goodEngine(50);
  const engine = new GameAnalysisEngine(t.deps);
  const streamed: number[] = [];
  const progress: number[] = [];
  const points = await engine.run({
    ...options(),
    onResult: point => streamed.push(point.ply),
    onProgress: done => progress.push(done),
  });

  assert.deepEqual(streamed, [0, 1, 2]);
  assert.deepEqual(progress, [1, 2, 3]);
  assert.equal(points.length, 3);
  assert.deepEqual(points[0]!.score, { cp: 50 });
  assert.deepEqual(points[1]!.score, { cp: -50 });
  assert.deepEqual(points[2]!.score, { cp: 50 });
  assert.equal(points[0]!.source, 'engine');
  assert.equal(points[0]!.depth, 12);
  assert.equal(points[0]!.bestmove, 'e2e4');
  assert.equal(t.unlistened, 1);

  const analyses = t.calls.filter(call => call.cmd === 'engine_analyse');
  assert.equal(analyses.length, 3);
  assert.deepEqual(analyses[0]!.args, {
    gen: 1,
    fen: START_FEN,
    multipv: 1,
    movetimeMs: 300,
    threads: 2,
    hashMb: 16,
  });
});

test('batch analysis ignores stale generations and non-best multipv info', async () => {
  const t = fake((args, emit) => {
    const gen = args.gen as number;
    emit({ kind: 'info', gen: gen + 1, depth: 20, multipv: 1, score: { type: 'cp', cp: 999 }, nodes: 1, millis: 1, pv: ['a2a3'] });
    emit({ kind: 'info', gen, depth: 10, multipv: 2, score: { type: 'mate', mate: 2 }, nodes: 1, millis: 1, pv: ['b2b3'] });
    emit({ kind: 'info', gen, depth: 9, multipv: 1, score: { type: 'mate', mate: -2 }, nodes: 1, millis: 1, pv: ['c2c3'] });
    emit({ kind: 'bestmove', gen, bestmove: 'c2c3', ponder: null });
  });
  const engine = new GameAnalysisEngine(t.deps);
  const points = await engine.run(options());
  assert.deepEqual(points[0]!.score, { mate: -2 });
});

test('cancel rejects promptly, stops the engine, and unlistens', async () => {
  const t = fake();
  const engine = new GameAnalysisEngine(t.deps);
  const run = engine.run(options(7));
  await new Promise(resolve => setTimeout(resolve, 0));
  engine.cancel();
  await assert.rejects(run, AnalysisCancelledError);
  assert.ok(t.calls.some(call => call.cmd === 'engine_stop' && call.args.gen === 7));
  assert.equal(t.unlistened, 1);
  assert.equal(t.calls.filter(call => call.cmd === 'engine_analyse').length, 1);
});

test('cancel before the first search is not forgotten', async () => {
  const t = fake();
  const engine = new GameAnalysisEngine(t.deps);
  engine.cancel();
  await assert.rejects(engine.run(options()), AnalysisCancelledError);
  assert.equal(t.calls.filter(call => call.cmd === 'engine_analyse').length, 0);
});

test('an engine error rejects the batch', async () => {
  const t = fake((args, emit) => {
    emit({ kind: 'error', gen: args.gen as number, message: 'boom' });
  });
  const engine = new GameAnalysisEngine(t.deps);
  await assert.rejects(engine.run(options()), /boom/);
  assert.equal(t.unlistened, 1);
});

test('a position with no final info is left missing rather than invented', async () => {
  const t = fake((args, emit) => {
    emit({ kind: 'bestmove', gen: args.gen as number, bestmove: null, ponder: null });
  });
  const engine = new GameAnalysisEngine(t.deps);
  const points = await engine.run({ ...options(), positions: [positions[0]!] });
  assert.deepEqual(points, []);
});

test('detailed runs return search metadata and await position callbacks in order', async () => {
  const t = goodEngine(31);
  const engine = new GameAnalysisEngine(t.deps);
  const order: string[] = [];
  const results = await engine.runDetailed({
    ...options(),
    depth: 12,
    movetimeMs: null,
    onPositionStart: async position => {
      order.push(`start:${position.ply}`);
      await Promise.resolve();
    },
    onPositionResult: async result => {
      order.push(`result:${result.ply}`);
      await Promise.resolve();
    },
  });

  assert.equal(results.length, 3);
  assert.deepEqual(results[0]!.score, { cp: 31 });
  assert.equal(results[0]!.depth, 12);
  assert.equal(results[0]!.nodes, 1000);
  assert.equal(results[0]!.millis, 300);
  assert.deepEqual(results[0]!.pv, ['e2e4']);
  assert.deepEqual(order, [
    'start:0', 'result:0',
    'start:1', 'result:1',
    'start:2', 'result:2',
  ]);
  const analyses = t.calls.filter(call => call.cmd === 'engine_analyse');
  assert.equal(analyses[0]!.args.depth, 12);
  assert.equal(analyses[0]!.args.movetimeMs, null);
  assert.equal('nodes' in analyses[0]!.args, false);
});

test('checkmate positions synthesize a terminal mate 0 evaluation', async () => {
  const checkmateFen = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
  const t = fake((args, emit) => {
    emit({ kind: 'bestmove', gen: args.gen as number, bestmove: null, ponder: null });
  });
  const engine = new GameAnalysisEngine(t.deps);
  const results = await engine.runDetailed({
    ...options(),
    positions: [{ ply: 3, fen: checkmateFen, stm: 'w' }],
  });
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    ply: 3,
    fen: checkmateFen,
    stm: 'w',
    score: { mate: 0 },
    depth: 0,
    nodes: 0,
    millis: 0,
    pv: [],
    searchCompleted: true,
  });
});

test('detailed runs reject a bestmove without a usable score', async () => {
  const t = fake((args, emit) => {
    emit({ kind: 'bestmove', gen: args.gen as number, bestmove: null, ponder: null });
  });
  const engine = new GameAnalysisEngine(t.deps);
  await assert.rejects(
    engine.runDetailed({ ...options(), positions: [positions[0]!] }),
    /no evaluation at ply 0/,
  );
});

test('detailed runs enforce a search timeout', async () => {
  const t = fake();
  const engine = new GameAnalysisEngine(t.deps);
  await assert.rejects(
    engine.runDetailed({
      ...options(),
      positions: [positions[0]!],
      timeoutMs: 5,
    }),
    /timed out at ply 0/,
  );
  assert.ok(t.calls.some(call => call.cmd === 'engine_stop' && call.args.gen === 1));
  assert.equal(t.unlistened, 1);
});
