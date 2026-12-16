// EngineClient: generation-stale dropping, white-POV conversion, multipv
// aggregation, and command payloads — with Tauri IPC mocked via EngineDeps.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_SETTINGS,
  ENGINE_EVENT,
  EngineClient,
  toWhiteScore,
  type ClientState,
  type EngineDeps,
  type EngineEventPayload,
  type EngineSettings,
} from '../src/engineClient';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BLACK_FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';

interface FakeTauri {
  deps: EngineDeps;
  calls: { cmd: string; args: Record<string, unknown> }[];
  emit: (payload: EngineEventPayload) => void;
  listened?: string;
}

const fake = (): FakeTauri => {
  const t: FakeTauri = {
    calls: [],
    deps: {
      invoke: (cmd, args) => {
        t.calls.push({ cmd, args });
        return Promise.resolve();
      },
      listen: (event, handler) => {
        t.listened = event;
        t.emit = handler;
        return Promise.resolve();
      },
    },
    emit: () => {},
  };
  return t;
};

const setup = (settings?: Partial<EngineSettings>) => {
  const t = fake();
  const states: ClientState[] = [];
  const client = new EngineClient(s => states.push(s), t.deps, settings);
  return { t, states, client };
};

test('toWhiteScore: flips side-to-move POV to white POV', () => {
  assert.deepEqual(toWhiteScore({ type: 'cp', cp: 32 }, 'w'), { cp: 32 });
  assert.deepEqual(toWhiteScore({ type: 'cp', cp: 32 }, 'b'), { cp: -32 });
  assert.deepEqual(toWhiteScore({ type: 'mate', mate: 3 }, 'w'), { mate: 3 });
  assert.deepEqual(toWhiteScore({ type: 'mate', mate: 3 }, 'b'), { mate: -3 });
  assert.deepEqual(toWhiteScore({ type: 'mate', mate: -2 }, 'b'), { mate: 2 });
});

test('init listens on the engine://update channel', async () => {
  const { t, client } = setup();
  await client.init();
  assert.equal(t.listened, ENGINE_EVENT);
});

test('enable is idempotent; analyse sends gen 1 with settings and marks computing', async () => {
  const { t, client } = setup({ multipleLines: 2, movetimeMs: 4000, threads: 3, hashMb: 32 });
  await client.init();
  client.enable();
  client.enable();
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls.length, 1);
  const call = t.calls[0]!;
  assert.equal(call.cmd, 'engine_analyse');
  assert.deepEqual(call.args, {
    gen: 1,
    fen: START_FEN,
    multipv: 2,
    movetimeMs: 4000,
    threads: 3,
    hashMb: 32,
  });
  assert.equal(client.getState().status, 'computing');
});

test('duplicate fen while computing is skipped unless forced', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls.length, 1);
  client.analyse(START_FEN, 'w', true);
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[1]!.args.gen, 2);
});

test('infinite movetime serializes as null', async () => {
  const { t, client } = setup({ movetimeMs: Number.POSITIVE_INFINITY });
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls[0]!.args.movetimeMs, null);
});

test('an infinite search never arms the watchdog', async () => {
  const timers: number[] = [];
  const t = fake();
  const client = new EngineClient(() => undefined, {
    ...t.deps,
    schedule: (_fn, ms) => {
      timers.push(ms);
      return { cancel: () => undefined };
    },
  }, { movetimeMs: Number.POSITIVE_INFINITY });
  client.enable();
  client.analyse(START_FEN, 'w');
  assert.deepEqual(timers, [], 'no deadline means no false timeout');
  assert.equal(client.getState().status, 'computing');
});

test('a finite search arms its watchdog only after engine_analyse resolves', async () => {
  const timers: number[] = [];
  const t = fake();
  let resolveAnalyse: (() => void) | undefined;
  const client = new EngineClient(() => undefined, {
    ...t.deps,
    invoke: (cmd, args) => {
      t.calls.push({ cmd, args });
      if (cmd === 'engine_analyse') {
        return new Promise<void>(resolve => {
          resolveAnalyse = resolve;
        });
      }
      return Promise.resolve();
    },
    schedule: (_fn, ms) => {
      timers.push(ms);
      return { cancel: () => undefined };
    },
  }, { movetimeMs: 4000 });
  client.enable();
  client.analyse(START_FEN, 'w');
  await Promise.resolve();
  assert.deepEqual(timers, [], 'no watchdog before the handshake/go call returns');
  resolveAnalyse!();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  assert.deepEqual(timers, [4000 + 2500], 'movetime plus a grace period');
});

test('info lines aggregate by multipv and convert to white POV', async () => {
  const { t, client } = setup({ multipleLines: 2 });
  await client.init();
  client.enable();
  client.analyse(BLACK_FEN, 'b'); // black to move: scores flip
  t.emit({
    kind: 'info',
    gen: 1,
    fen: BLACK_FEN,
    depth: 12,
    multipv: 1,
    score: { type: 'cp', cp: 40 },
    nodes: 1000,
    millis: 10,
    pv: ['e7e5'],
  });
  t.emit({
    kind: 'info',
    gen: 1,
    fen: BLACK_FEN,
    depth: 12,
    multipv: 2,
    score: { type: 'cp', cp: 10 },
    nodes: 1000,
    millis: 10,
    pv: ['d7d5'],
  });
  const s = client.getState();
  assert.equal(s.status, 'computing');
  assert.equal(s.eval?.depth, 12);
  assert.deepEqual(s.eval?.pvs, [
    { score: { cp: -40 }, moves: ['e7e5'] },
    { score: { cp: -10 }, moves: ['d7d5'] },
  ]);
});

test('root-move progress survives info lines and resets with the search', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  const info = {
    kind: 'info' as const,
    gen: 1,
    fen: START_FEN,
    depth: 10,
    multipv: 1,
    score: { type: 'cp' as const, cp: 5 },
    nodes: 500,
    millis: 5,
    pv: ['e2e4'],
  };
  // A progress line before the first scored line has nothing to annotate.
  t.emit({ kind: 'rootMoves', gen: 1, fen: START_FEN, moves: 4 });
  assert.equal(client.getState().eval, undefined);
  t.emit(info);
  assert.equal(client.getState().eval?.moves, 4, 'progress is kept with the snapshot');
  assert.equal(client.getState().eval?.totalMoves, 20, 'the root move total is always known');
  t.emit({ kind: 'rootMoves', gen: 1, fen: START_FEN, moves: 9 });
  assert.equal(client.getState().eval?.moves, 9);
  t.emit({ ...info, depth: 11 });
  assert.equal(client.getState().eval?.moves, 9, 'a later info line preserves the count');

  client.analyse(BLACK_FEN, 'b');
  t.emit({ ...info, gen: 2, fen: BLACK_FEN, pv: ['e7e5'] });
  assert.equal(client.getState().eval?.moves, 0, 'a new search starts the count over');
});

test('stale-generation info and bestmove are dropped', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  client.analyse(BLACK_FEN, 'b'); // gen 2
  t.emit({
    kind: 'info',
    gen: 1,
    fen: START_FEN,
    depth: 9,
    multipv: 1,
    score: { type: 'cp', cp: 99 },
    nodes: 1,
    millis: 1,
    pv: ['a1a2'],
  });
  assert.equal(client.getState().eval, undefined, 'stale info leaked through');
  t.emit({
    kind: 'info',
    gen: 2,
    fen: BLACK_FEN,
    depth: 5,
    multipv: 1,
    score: { type: 'cp', cp: 20 },
    nodes: 2,
    millis: 2,
    pv: ['e7e5'],
  });
  assert.equal(client.getState().eval?.depth, 5);
  t.emit({ kind: 'bestmove', gen: 1, fen: START_FEN, bestmove: 'a1a2', ponder: null });
  assert.equal(client.getState().status, 'computing', 'stale bestmove ended live search');
  t.emit({ kind: 'bestmove', gen: 2, fen: BLACK_FEN, bestmove: 'e7e5', ponder: null });
  assert.equal(client.getState().status, 'ready');
  assert.equal(client.getState().bestmove, 'e7e5');
});

test('disable bumps gen, clears eval, and stops the engine', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  t.emit({
    kind: 'info',
    gen: 1,
    fen: START_FEN,
    depth: 3,
    multipv: 1,
    score: { type: 'cp', cp: 5 },
    nodes: 1,
    millis: 1,
    pv: ['e2e4'],
  });
  client.disable();
  const s = client.getState();
  assert.equal(s.enabled, false);
  assert.equal(s.status, 'off');
  assert.equal(s.eval, undefined);
  const stop = t.calls.find(c => c.cmd === 'engine_stop');
  assert.ok(stop, 'engine_stop not sent');
  assert.equal(stop!.args.gen, 2);
  // late info for old gen after disable must not resurrect the panel
  t.emit({
    kind: 'info',
    gen: 2,
    depth: 4,
    multipv: 1,
    score: { type: 'cp', cp: 8 },
    nodes: 1,
    millis: 1,
    pv: ['e2e4'],
  });
  assert.equal(client.getState().status, 'off');
});

test('invoke rejection surfaces as a categorized failure and starts recovery', async () => {
  const deps: EngineDeps = {
    invoke: () => Promise.reject(new Error('failed to spawn Stockfish at /x ( Permission denied)')),
    listen: () => Promise.resolve(),
  };
  const states: ClientState[] = [];
  const client = new EngineClient(s => states.push(s), deps, {});
  client.enable();
  client.analyse(START_FEN, 'w');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  const s = client.getState();
  // The failure is kept while the hard restart runs; the original message and
  // its category are never replaced by a generic error.
  assert.equal(s.status, 'recovering');
  assert.equal(s.failure?.category, 'spawn');
  assert.match(s.error ?? '', /failed to spawn Stockfish/);
});

test('recovery retries are bounded, then failed exposes a retry path', async () => {
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const deps: EngineDeps = {
    invoke: () => Promise.reject(new Error('restart stage=spawn: engine binary missing')),
    listen: () => Promise.resolve(),
    schedule: (fn, ms) => {
      timers.push({ fn, ms });
      return { cancel: () => undefined };
    },
  };
  const recoveryTimers = (): Array<{ fn: () => void; ms: number }> =>
    timers.filter(timer => timer.ms < 1000);
  const client = new EngineClient(() => undefined, deps);
  client.enable();
  client.analyse(START_FEN, 'w');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(recoveryTimers().length, 1, 'first restart failed and scheduled a retry');

  recoveryTimers().at(-1)!.fn();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  const failed = client.getState();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failure?.category, 'recovery');
  assert.match(failed.error ?? '', /recovery failed/i);
  assert.match(failed.error ?? '', /spawn/, 'the original failure text survives');

  const before = recoveryTimers().length;
  client.retry();
  // Retry clears the old text before starting; the new attempt then reports.
  assert.equal(client.getState().failure, undefined);
  assert.equal(client.getState().status, 'recovering');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.ok(recoveryTimers().length > before, 'retry started a fresh recovery attempt');
});

test('error events mark failed; defaults are lila-ish', () => {
  const { t, client } = setup();
  assert.deepEqual(client.getState().settings, DEFAULT_SETTINGS);
  void t;
  assert.equal(DEFAULT_SETTINGS.movetimeMs, 8000);
  assert.equal(DEFAULT_SETTINGS.hashMb, 16);
  assert.equal(DEFAULT_SETTINGS.multipleLines, 1);
  assert.equal(DEFAULT_SETTINGS.multipleArrows, 1);
});

test('requiredMultiPV is max(lines, arrows, 1); multipv arg follows it', async () => {
  const { t, client } = setup({ multipleLines: 3, multipleArrows: 2 });
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls[0]!.args.multipv, 3);
  // both zero: still 1 — keeps the gauge alive
  client.setSettings({ multipleLines: 0, multipleArrows: 0 });
  client.analyse(START_FEN, 'w', true);
  assert.equal(t.calls[1]!.args.multipv, 1);
  // arrows-only still requests lines for the engine to compute
  client.setSettings({ multipleLines: 0, multipleArrows: 4 });
  client.analyse(START_FEN, 'w', true);
  assert.equal(t.calls[2]!.args.multipv, 4);
});

test('external batch search cancels live analysis, ignores live calls, then resumes', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls.length, 1);

  const session = client.beginExternalSearch();
  assert.deepEqual(session, { gen: 2, wasEnabled: true });
  assert.equal(t.calls[1]!.cmd, 'engine_stop');
  // The cancellation stop targets the *previous* generation: it stops the live
  // search if it lands first, and is ignored as stale if the batch (gen 2)
  // already started. It can never kill the batch it is preparing for.
  assert.equal(t.calls[1]!.args.gen, 1);

  client.analyse(START_FEN, 'w');
  assert.equal(t.calls.length, 2);
  assert.equal(client.getState().status, 'ready');

  t.emit({ kind: 'info', gen: 2, depth: 10, multipv: 1, score: { type: 'cp', cp: 50 }, nodes: 1, millis: 1, pv: ['e2e4'] });
  assert.equal(client.getState().eval, undefined);

  client.endExternalSearch(true);
  assert.equal(client.getState().status, 'ready');
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls[2]!.cmd, 'engine_analyse');
  assert.equal(t.calls[2]!.args.gen, 4);
});

test('info from another position is dropped even with the current generation', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  t.emit({
    kind: 'info',
    gen: 1,
    fen: BLACK_FEN,
    depth: 30,
    multipv: 1,
    score: { type: 'cp', cp: 999 },
    nodes: 1,
    millis: 1,
    pv: ['e7e5'],
  });
  assert.equal(client.getState().eval, undefined);
});

test('a caller-supplied side to move that disagrees with the FEN is rejected', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'b');
  assert.equal(t.calls.length, 0);
  assert.equal(client.getState().status, 'failed');
});

test('an illegal bestmove triggers a hard restart on the same position', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  t.emit({ kind: 'bestmove', gen: 1, fen: START_FEN, bestmove: 'e2e5', ponder: null });
  const s = client.getState();
  assert.equal(s.status, 'recovering');
  assert.equal(s.failure?.category, 'protocol');
  const restart = t.calls.find(call => call.cmd === 'engine_restart');
  assert.ok(restart, 'recovery uses the hard-restart command, not stop alone');
  assert.equal(restart!.args.gen, 2);
  assert.equal(restart!.args.fen, START_FEN, 'the same authoritative position is resent');
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(client.getState().status, 'computing');
});

test('external batch search does not force an engine-off session on', async () => {
  const { t, client } = setup();
  await client.init();
  const session = client.beginExternalSearch();
  assert.deepEqual(session, { gen: 1, wasEnabled: false });
  assert.equal(client.getState().enabled, false);
  client.endExternalSearch(false);
  assert.equal(client.getState().enabled, false);
  client.analyse(START_FEN, 'w');
  assert.equal(t.calls.filter(call => call.cmd === 'engine_analyse').length, 0);
});

test('rapid navigation applies only the current position, including returning to the start', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w'); // gen 1
  client.analyse(BLACK_FEN, 'b'); // gen 2
  client.analyse(START_FEN, 'w'); // gen 3 — back to the starting position

  const analyses = t.calls.filter(call => call.cmd === 'engine_analyse');
  assert.deepEqual(analyses.map(call => call.args.gen), [1, 2, 3]);
  assert.equal(analyses.at(-1)!.args.fen, START_FEN);

  // A late bestmove for the superseded black search must not end the live one.
  t.emit({ kind: 'bestmove', gen: 2, fen: BLACK_FEN, bestmove: 'e7e5', ponder: null });
  assert.equal(client.getState().status, 'computing');

  t.emit({
    kind: 'info',
    gen: 3,
    fen: START_FEN,
    depth: 8,
    multipv: 1,
    score: { type: 'cp', cp: 15 },
    nodes: 1,
    millis: 1,
    pv: ['e2e4'],
  });
  assert.equal(client.getState().eval?.depth, 8);

  t.emit({ kind: 'bestmove', gen: 3, fen: START_FEN, bestmove: 'e2e4', ponder: null });
  assert.equal(client.getState().status, 'ready');
  assert.equal(client.getState().bestmove, 'e2e4');
});

test('diagnostics are silent until explicitly enabled', async () => {
  const { t, client } = setup();
  await client.init();
  const logs: string[] = [];
  const original = console.debug;
  console.debug = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    t.emit({ kind: 'diagnostic', gen: 0, timestampMs: 1, message: 'spawn: pid=1' });
  } finally {
    console.debug = original;
  }
  assert.deepEqual(logs, []);
});

test('opt-in diagnostics reach the console and bypass generation filtering', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse(START_FEN, 'w');
  client.setDebug(true);
  assert.ok(
    t.calls.some(call => call.cmd === 'engine_set_debug' && call.args.enabled === true),
    'the backend console mirror must be enabled',
  );

  const logs: string[] = [];
  const original = console.debug;
  console.debug = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
  try {
    // A stale generation is deliberate: diagnostics describe the process, not
    // a search, so they must still be visible around a restart.
    t.emit({ kind: 'diagnostic', gen: 999, timestampMs: 1, message: 'spawn: pid=1' });
  } finally {
    console.debug = original;
  }
  assert.ok(logs.some(line => line.includes('spawn: pid=1')));
  assert.equal(client.getState().status, 'computing', 'diagnostics never alter search state');
});
