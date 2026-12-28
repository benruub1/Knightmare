// Transport between the front end and the Rust backend.
//
// Inside the desktop app the backend is reached through Tauri's IPC. The
// browser front end — the app served over HTTP by the Rust web server — has
// no IPC, so the very same calls go over HTTP instead: commands become
// `POST /api/invoke` and events arrive through a server-sent-event stream.
//
// The exported functions have the same shape as the ones in
// `@tauri-apps/api`, so callers do not care which transport is in use.

import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { emit as tauriEmit, listen as tauriListen } from '@tauri-apps/api/event';

import type { InvokeArgs } from '@tauri-apps/api/core';
import type { Event, EventCallback, UnlistenFn } from '@tauri-apps/api/event';

export type { Event, EventCallback, UnlistenFn };

/** Arguments accepted by [`invoke`]. */
export type BridgeInvokeArgs = InvokeArgs;

/**
 * Is the app running inside the Tauri webview?
 *
 * The desktop build injects `__TAURI_INTERNALS__`; a plain browser does not.
 */
export const hasTauriRuntime = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

// --------------------------------------------------------------- commands

interface InvokeResponse {
  ok: boolean;
  data?: unknown;
  error?: string;
}

const httpInvoke = async <T>(command: string, args?: BridgeInvokeArgs): Promise<T> => {
  const response = await fetch('/api/invoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, args: args ?? {} }),
  });
  let body: InvokeResponse;
  try {
    body = (await response.json()) as InvokeResponse;
  } catch {
    throw new Error(`command failed: ${command} (${response.status})`);
  }
  if (!body || body.ok !== true) {
    throw new Error(String(body?.error ?? `command failed: ${command}`));
  }
  return body.data as T;
};

/**
 * Commands that can start an engine process (live analysis, configuration,
 * identity/options reads against the running process, standalone probes and
 * restarts). At startup the update decision must precede any engine launch
 * (an accepted update restarts the app; a concurrently started engine
 * could be left behind), so while the gate is set these calls wait for it
 * instead of reaching the backend. Everything else flows immediately, so
 * the UI is fully usable during the check.
 */
const ENGINE_LAUNCH_COMMANDS = new Set([
  'engine_analyse',
  'engine_configure',
  'engine_identity',
  'engine_options',
  'engine_probe',
  'engine_restart',
]);

let engineLaunchGate: Promise<void> | null = null;

/** Hold engine-launching commands until `gate` settles; `null` releases. */
export const setEngineLaunchGate = (gate: Promise<void> | null): void => {
  engineLaunchGate = gate;
};

/** Call a backend command and return its result. */
export const invoke = async <T>(
  command: string,
  args?: BridgeInvokeArgs,
): Promise<T> => {
  if (engineLaunchGate && ENGINE_LAUNCH_COMMANDS.has(command)) {
    await engineLaunchGate;
  }
  return hasTauriRuntime() ? tauriInvoke<T>(command, args) : httpInvoke<T>(command, args);
};

// ---------------------------------------------------------------- events

interface WireEvent {
  event: string;
  payload: unknown;
}

const listeners = new Map<string, Set<EventCallback<unknown>>>();
let stream: EventSource | null = null;

/** Open the (single) event stream and fan messages out to the listeners. */
const ensureStream = (): EventSource => {
  if (stream) return stream;
  const source = new EventSource('/api/events');
  source.onmessage = (message: MessageEvent<string>) => {
    let parsed: WireEvent;
    try {
      parsed = JSON.parse(message.data) as WireEvent;
    } catch {
      return;
    }
    const handlers = listeners.get(parsed.event);
    if (!handlers) return;
    for (const handler of handlers) {
      handler({ event: parsed.event, id: 0, payload: parsed.payload } as Event<unknown>);
    }
  };
  stream = source;
  return source;
};

const httpListen = async <T>(
  event: string,
  handler: EventCallback<T>,
): Promise<UnlistenFn> => {
  let handlers = listeners.get(event);
  if (!handlers) {
    handlers = new Set();
    listeners.set(event, handlers);
  }
  const wrapped = handler as EventCallback<unknown>;
  handlers.add(wrapped);
  ensureStream();
  return () => {
    handlers?.delete(wrapped);
  };
};

/** Subscribe to a backend event; resolves with the unsubscribe function. */
export const listen = <T>(
  event: string,
  handler: EventCallback<T>,
): Promise<UnlistenFn> =>
  hasTauriRuntime() ? tauriListen<T>(event, handler) : httpListen<T>(event, handler);

const httpEmit = async (event: string, payload?: unknown): Promise<void> => {
  await fetch('/api/emit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, payload: payload ?? null }),
  });
};

/** Emit an event into the backend's event system. */
export const emit = <T>(event: string, payload?: T): Promise<void> =>
  hasTauriRuntime() ? tauriEmit<T>(event, payload) : httpEmit(event, payload);
