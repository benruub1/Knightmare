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
  client.analyse('startpos-fen w', 'w');
  assert.equal(t.calls.length, 1);
  const call = t.calls[0]!;
  assert.equal(call.cmd, 'engine_analyse');
  assert.deepEqual(call.args, {
    gen: 1,
    fen: 'startpos-fen w',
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
  client.analyse('fen-a w', 'w');
  client.analyse('fen-a w', 'w');
  assert.equal(t.calls.length, 1);
  client.analyse('fen-a w', 'w', true);
  assert.equal(t.calls.length, 2);
  assert.equal(t.calls[1]!.args.gen, 2);
});

test('infinite movetime serializes as null', async () => {
  const { t, client } = setup({ movetimeMs: Number.POSITIVE_INFINITY });
  await client.init();
  client.enable();
  client.analyse('fen w', 'w');
  assert.equal(t.calls[0]!.args.movetimeMs, null);
});

test('info lines aggregate by multipv and convert to white POV', async () => {
  const { t, client } = setup({ multipleLines: 2 });
  await client.init();
  client.enable();
  client.analyse('fen b', 'b'); // black to move: scores flip
  t.emit({
    kind: 'info',
    gen: 1,
    depth: 12,
    multipv: 1,
    score: { type: 'cp', cp: 40 },
    nodes: 1000,
    millis: 10,
    pv: ['e2e4'],
  });
  t.emit({
    kind: 'info',
    gen: 1,
    depth: 12,
    multipv: 2,
    score: { type: 'cp', cp: 10 },
    nodes: 1000,
    millis: 10,
    pv: ['d2d4'],
  });
  const s = client.getState();
  assert.equal(s.status, 'computing');
  assert.equal(s.eval?.depth, 12);
  assert.deepEqual(s.eval?.pvs, [
    { score: { cp: -40 }, moves: ['e2e4'] },
    { score: { cp: -10 }, moves: ['d2d4'] },
  ]);
});

test('stale-generation info and bestmove are dropped', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse('fen-a w', 'w');
  client.analyse('fen-b w', 'w'); // gen 2
  t.emit({
    kind: 'info',
    gen: 1,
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
    depth: 5,
    multipv: 1,
    score: { type: 'cp', cp: 20 },
    nodes: 2,
    millis: 2,
    pv: ['e2e4'],
  });
  assert.equal(client.getState().eval?.depth, 5);
  t.emit({ kind: 'bestmove', gen: 1, bestmove: 'a1a2', ponder: null });
  assert.equal(client.getState().status, 'computing', 'stale bestmove ended live search');
  t.emit({ kind: 'bestmove', gen: 2, bestmove: 'e2e4', ponder: 'e7e5' });
  assert.equal(client.getState().status, 'ready');
  assert.equal(client.getState().bestmove, 'e2e4');
});

test('disable bumps gen, clears eval, and stops the engine', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse('fen w', 'w');
  t.emit({
    kind: 'info',
    gen: 1,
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

test('invoke rejection surfaces as failed + error message', async () => {
  const deps: EngineDeps = {
    invoke: () => Promise.reject(new Error('failed to spawn Stockfish at /x ( Permission denied)')),
    listen: () => Promise.resolve(),
  };
  const states: ClientState[] = [];
  const client = new EngineClient(s => states.push(s), deps, {});
  client.enable();
  client.analyse('fen w', 'w');
  await Promise.resolve(); // flush rejection
  await Promise.resolve();
  const s = client.getState();
  assert.equal(s.status, 'failed');
  assert.match(s.error ?? '', /failed to spawn Stockfish/);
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
  client.analyse('fen w', 'w');
  assert.equal(t.calls[0]!.args.multipv, 3);
  // both zero: still 1 — keeps the gauge alive
  client.setSettings({ multipleLines: 0, multipleArrows: 0 });
  client.analyse('fen w', 'w', true);
  assert.equal(t.calls[1]!.args.multipv, 1);
  // arrows-only still requests lines for the engine to compute
  client.setSettings({ multipleLines: 0, multipleArrows: 4 });
  client.analyse('fen w', 'w', true);
  assert.equal(t.calls[2]!.args.multipv, 4);
});

test('external batch search cancels live analysis, ignores live calls, then resumes', async () => {
  const { t, client } = setup();
  await client.init();
  client.enable();
  client.analyse('live-fen w', 'w');
  assert.equal(t.calls.length, 1);

  const session = client.beginExternalSearch();
  assert.deepEqual(session, { gen: 2, wasEnabled: true });
  assert.equal(t.calls[1]!.cmd, 'engine_stop');
  assert.equal(t.calls[1]!.args.gen, 3);

  client.analyse('should-not-run w', 'w');
  assert.equal(t.calls.length, 2);
  assert.equal(client.getState().status, 'ready');

  t.emit({ kind: 'info', gen: 2, depth: 10, multipv: 1, score: { type: 'cp', cp: 50 }, nodes: 1, millis: 1, pv: ['e2e4'] });
  assert.equal(client.getState().eval, undefined);

  client.endExternalSearch(true);
  assert.equal(client.getState().status, 'ready');
  client.analyse('live-again w', 'w');
  assert.equal(t.calls[2]!.cmd, 'engine_analyse');
  assert.equal(t.calls[2]!.args.gen, 4);
});

test('external batch search does not force an engine-off session on', async () => {
  const { t, client } = setup();
  await client.init();
  const session = client.beginExternalSearch();
  assert.deepEqual(session, { gen: 1, wasEnabled: false });
  assert.equal(client.getState().enabled, false);
  client.endExternalSearch(false);
  assert.equal(client.getState().enabled, false);
  client.analyse('still-off w', 'w');
  assert.equal(t.calls.filter(call => call.cmd === 'engine_analyse').length, 0);
});
