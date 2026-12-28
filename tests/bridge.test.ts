// The browser transport of the bridge.
//
// Inside the desktop app the backend is reached through Tauri's IPC; in a
// plain browser the same calls go over HTTP. These tests cover the browser
// side: commands become `POST /api/invoke`, events arrive through a
// server-sent-event stream, and a failing command rejects with the
// server's message.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { emit, hasTauriRuntime, invoke, listen, setEngineLaunchGate } from '../src/bridge';

interface RecordedCall {
  url: string;
  body: Record<string, unknown>;
}

const calls: RecordedCall[] = [];
const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

/** Stub the two browser APIs the bridge uses. */
const stubTransport = (): void => {
  calls.length = 0;
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ ok: true, data: { id: 'player-1' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof globalThis.fetch;
};

afterEach(() => {
  setEngineLaunchGate(null);
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
});

test('bridge: a page without the Tauri runtime uses the HTTP transport', () => {
  assert.equal(hasTauriRuntime(), false);
});

test('bridge: invoke posts the command and returns the payload', async () => {
  stubTransport();

  const result = await invoke<{ id: string }>('db_player_get', { id: 'player-1' });

  assert.deepEqual(result, { id: 'player-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/invoke');
  assert.deepEqual(calls[0].body, {
    command: 'db_player_get',
    args: { id: 'player-1' },
  });
});

test('bridge: a failing command rejects with the server message', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, error: 'database is not open' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;

  await assert.rejects(
    () => invoke('db_player_get', { id: 'player-1' }),
    /database is not open/,
  );
});

test('bridge: the launch gate holds engine commands but not other commands', async () => {
  stubTransport();
  let release!: () => void;
  setEngineLaunchGate(
    new Promise<void>(resolve => {
      release = resolve;
    }),
  );
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  };

  const engineCall = invoke<{ id: string }>('engine_analyse', { fen: 'x' });
  await settle();
  assert.equal(calls.length, 0, 'an engine-launching command waits for the gate');

  // Non-engine commands flow immediately, so the UI stays usable.
  await invoke('db_player_get', { id: 'player-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.command, 'db_player_get');

  release();
  await engineCall;
  assert.equal(calls.length, 2, 'the held command is sent once the gate releases');
  assert.equal(calls[1].body.command, 'engine_analyse');

  setEngineLaunchGate(null);
  await invoke('engine_probe', { path: '/bin/engine' });
  assert.equal(calls.length, 3, 'with no gate set, engine commands flow immediately');
});

test('bridge: emit posts the event and its payload', async () => {
  stubTransport();

  await emit('analysis://update', { kind: 'analysis-started' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/emit');
  assert.deepEqual(calls[0].body, {
    event: 'analysis://update',
    payload: { kind: 'analysis-started' },
  });
});

test('bridge: listen receives the events of the server-sent-event stream', async () => {
  stubTransport();

  class FakeEventSource {
    static last: FakeEventSource | null = null;
    onmessage: ((message: { data: string }) => void) | null = null;
    constructor(public readonly url: string) {
      FakeEventSource.last = this;
    }
  }
  globalThis.EventSource = FakeEventSource as unknown as typeof globalThis.EventSource;

  const received: unknown[] = [];
  const unlisten = await listen<{ kind: string }>('engine://update', event => {
    received.push(event.payload);
  });

  const source = FakeEventSource.last;
  assert.ok(source, 'the event stream must be opened');
  assert.equal(source.url, '/api/events');

  source.onmessage?.({
    data: JSON.stringify({ event: 'engine://update', payload: { kind: 'info' } }),
  });
  assert.deepEqual(received, [{ kind: 'info' }]);

  // An event nobody listens to is ignored.
  source.onmessage?.({
    data: JSON.stringify({ event: 'analysis://update', payload: { kind: 'progress' } }),
  });
  assert.equal(received.length, 1);

  unlisten();
  source.onmessage?.({
    data: JSON.stringify({ event: 'engine://update', payload: { kind: 'info' } }),
  });
  assert.equal(received.length, 1, 'unlisten must stop the delivery');
});
