// Frontend handle on the Rust-owned Stockfish process.
//
// A single authoritative search is tracked at a time. Every search has a
// generation and an exact FEN; both must match before an event is accepted.
// The backend now stamps lines with the search token that produced them, so a
// late line from a superseded search can never be relabelled as belonging to
// the new position. IPC calls are serialized, and a missing bestmove or engine
// failure triggers bounded recovery (stop → restart → resend position).

import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { parseUci } from 'chessops/util';

import { invoke, listen } from './bridge';

export const ENGINE_EVENT = 'engine://update';

export type SideToMove = 'w' | 'b';
export type WhiteScore = { cp: number } | { mate: number };
export type UciScore = { type: 'cp'; cp: number } | { type: 'mate'; mate: number };

export interface PvLine {
  score: WhiteScore;
  moves: string[]; // uci, already validated as legal from the search FEN
}

export interface EvalSnapshot {
  depth: number;
  nodes: number;
  millis: number;
  pvs: PvLine[]; // multipv order, index 0 = best
  /** Root moves the engine has reached so far (`currmovenumber`). Modern
   *  Stockfish only prints it after 10M nodes per thread, so it is often
   *  absent; `totalMoves` is always known instead. */
  moves?: number;
  /** Legal root moves in the searched position. */
  totalMoves?: number;
}

export type EngineStatus =
  | 'off'
  | 'starting'
  | 'ready'
  | 'computing'
  | 'stopping'
  | 'recovering'
  | 'failed';

/** Why the engine stopped producing results. Kept separate from the raw
 *  message so the UI can offer the right retry path. */
export type EngineFailureCategory =
  | 'spawn'
  | 'handshake'
  | 'process-exit'
  | 'timeout'
  | 'protocol'
  | 'recovery'
  | 'stale'
  | 'unknown';

export interface EngineFailure {
  category: EngineFailureCategory;
  message: string;
}

export interface EngineSettings {
  /** Textual PV rows rendered (0–5; 0 = hide the PV list). */
  multipleLines: number;
  /** Board arrows drawn (0–5; 0 = off). */
  multipleArrows: number;
  movetimeMs: number; // Infinity = infinite ("go deeper")
  threads: number;
  hashMb: number;
  /** Registry id (see settings.ts). Stored for the future engine switch;
   *  the backend currently always runs the registry default. */
  engineId: string;
}

export interface ClientState {
  status: EngineStatus;
  enabled: boolean;
  settings: EngineSettings;
  fen?: string;
  eval?: EvalSnapshot;
  bestmove?: string;
  error?: string;
  /** Structured failure: category for the retry UI, message for the user. */
  failure?: EngineFailure;
}

export interface EngineEventPayload {
  kind: 'status' | 'info' | 'bestmove' | 'rootMoves' | 'error' | 'diagnostic';
  gen: number;
  /** Exact position sent with the search that emitted this line. */
  fen?: string;
  status?: string;
  depth?: number;
  multipv?: number;
  score?: UciScore;
  nodes?: number;
  millis?: number;
  pv?: string[];
  /** Root-move count from `rootMoves` events. */
  moves?: number;
  bestmove?: string | null;
  ponder?: string | null;
  message?: string;
  /** Milliseconds since the Unix epoch; set on `diagnostic` events. */
  timestampMs?: number;
}

export interface EngineTimer {
  cancel(): void;
}

export interface EngineDeps {
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<void>;
  listen: (event: string, handler: (payload: EngineEventPayload) => void) => Promise<void>;
  /** Injectable so tests never leave live timers behind. */
  schedule?: (fn: () => void, ms: number) => EngineTimer;
}

const noTimer = (): EngineTimer => ({ cancel: () => undefined });

const defaultSchedule = (fn: () => void, ms: number): EngineTimer => {
  const timer = globalThis.setTimeout(fn, ms);
  // Avoid keeping a Node test process alive for an unused watchdog.
  (timer as { unref?: () => void }).unref?.();
  return { cancel: () => globalThis.clearTimeout(timer) };
};

export const defaultDeps: EngineDeps = {
  invoke: (cmd, args) => invoke(cmd, args) as Promise<void>,
  listen: (event, handler) =>
    listen<EngineEventPayload>(event, e => handler(e.payload)).then(() => undefined),
  schedule: defaultSchedule,
};

export const DEFAULT_SETTINGS: EngineSettings = {
  multipleLines: 1,
  multipleArrows: 1,
  movetimeMs: 8000,
  threads: 2,
  hashMb: 16,
  engineId: '',
};

/** MultiPV the backend must be told to compute: enough for both the rendered
 *  line list and the drawn arrows, at least 1 (UCI minimum, keeps the eval
 *  gauge alive when both counts are 0). */
export const requiredMultiPV = (s: Pick<EngineSettings, 'multipleLines' | 'multipleArrows'>): number =>
  Math.max(1, s.multipleLines, s.multipleArrows);

/** UCI scores are side-to-move POV; everything the UI shows is white POV. */
export function toWhiteScore(score: UciScore, stm: SideToMove): WhiteScore {
  const flip = stm === 'b' ? -1 : 1;
  return score.type === 'cp'
    ? { cp: score.cp * flip }
    : { mate: score.mate * flip };
}

/** The side to move is read from the FEN, never trusted from the caller. */
export function sideToMoveOf(fen: string): SideToMove | undefined {
  const parsed = parseFen(fen);
  if (parsed.isErr) return undefined;
  return parsed.value.turn === 'white' ? 'w' : 'b';
}

/** Drop a PV at its first illegal move. This is the last line of defence
 *  between engine output and the board/tree, and also produces SAN-safe data. */
export function legalPv(fen: string, moves: readonly string[]): string[] {
  const parsed = parseFen(fen).chain(setup => Chess.fromSetup(setup));
  if (parsed.isErr) return [];
  const pos = parsed.value;
  const legal: string[] = [];
  for (const uci of moves) {
    const move = parseUci(uci);
    if (!move || !pos.isLegal(move)) break;
    legal.push(uci);
    pos.play(move);
  }
  return legal;
}

/** How many moves the engine has to evaluate at the root of this position. */
export function legalMoveCount(fen: string): number {
  const parsed = parseFen(fen).chain(setup => Chess.fromSetup(setup));
  if (parsed.isErr) return 0;
  let count = 0;
  for (const dests of parsed.value.allDests().values()) count += dests.size();
  return count;
}

const MAX_RESTARTS = 2;
const WATCHDOG_GRACE_MS = 2500;
const RECOVERY_DELAY_MS = 120;

/** Map a backend/IPC error to a user-actionable category. The original text is
 *  never discarded: it is carried alongside the category. */
export function failureCategory(message: string): EngineFailureCategory {
  const text = message.toLowerCase();
  if (text.includes('stale engine command')) return 'stale';
  if (text.includes('restart stage=spawn') || text.includes('failed to spawn'))
    return 'spawn';
  if (text.includes('stage=handshake') || text.includes('did not become ready'))
    return 'handshake';
  if (
    text.includes('process exited') ||
    text.includes('engine process failed') ||
    text.includes('engine is not running')
  )
    return 'process-exit';
  if (
    text.includes('timed out') ||
    text.includes('did not finish') ||
    text.includes('watchdog')
  )
    return 'timeout';
  if (
    text.includes('illegal') ||
    text.includes('invalid') ||
    text.includes('no evaluation') ||
    text.includes('protocol') ||
    text.includes('acknowledge stop')
  )
    return 'protocol';
  if (text.includes('recovery')) return 'recovery';
  return 'unknown';
}


export class EngineClient {
  private gen = 0;
  private pvs = new Map<number, PvLine>();
  /** `currmovenumber` of the search in progress; reset with the PV map. */
  private rootMoves = 0;
  /** Legal root moves of the position being searched; 0 until analysed. */
  private rootMoveTotal = 0;
  private currentFen?: string;
  private currentStm?: SideToMove;
  private lastFen?: string;
  private external = false;

  private watchdog?: EngineTimer;
  private recoveryTimer?: EngineTimer;
  private restartAttempts = 0;
  private state: ClientState;
  /** Mirrors diagnostics to the browser console when enabled by a developer. */
  private debugConsole = false;

  constructor(
    private onState: (s: ClientState) => void,
    private deps: EngineDeps = defaultDeps,
    settings?: Partial<EngineSettings>,
  ) {
    this.state = {
      status: 'off',
      enabled: false,
      settings: { ...DEFAULT_SETTINGS, ...settings },
    };
  }

  getState(): ClientState {
    return this.state;
  }

  /** Bounded debug trace for troubleshooting; not written during normal use. */
  private debug(message: string): void {
    // A tiny ring buffer is enough to explain the last failure without
    // logging every info line of a healthy search.
    this.diagnostics.push(message);
    if (this.diagnostics.length > 80) this.diagnostics.shift();
    if (this.debugConsole) console.debug(`[engine] ${message}`);
  }

  private readonly diagnostics: string[] = [];

  getDebugLog(): readonly string[] {
    return [...this.diagnostics];
  }

  /** Turn opt-in engine diagnostics on or off.
   *
   *  Enabling asks the backend to mirror process/handshake/search/UCI traces
   *  to the browser console. Nothing is emitted while this is off, so normal
   *  use is unaffected. The command itself is fire-and-forget: a failure to
   *  toggle diagnostics must never disturb analysis. */
  setDebug(enabled: boolean): void {
    this.debugConsole = enabled;
    console.info(`[engine] diagnostics ${enabled ? 'enabled' : 'disabled'}`);
    void this.enqueue('engine_set_debug', { enabled }).catch((err: unknown) => {
      console.warn(`[engine] could not toggle diagnostics: ${String(err)}`);
    });
  }

  async init(): Promise<void> {
    await this.deps.listen(ENGINE_EVENT, payload => this.onEvent(payload));
  }

  private emit(patch: Partial<ClientState>): void {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  /** Dispatch a command immediately. Ordering and cross-command safety are
   *  enforced by the backend's command lock and monotonic generation, so a
   *  frontend promise chain would only add latency/stale queues. */
  private enqueue(cmd: string, args: Record<string, unknown>): Promise<void> {
    return this.deps.invoke(cmd, args);
  }

  private schedule(fn: () => void, ms: number): EngineTimer {
    return this.deps.schedule ? this.deps.schedule(fn, ms) : noTimer();
  }

  private clearWatchdog(): void {
    this.watchdog?.cancel();
    this.watchdog = undefined;
  }

  enable(): void {
    if (this.state.enabled && this.state.status !== 'failed') return;
    const wasFailed = this.state.status === 'failed';
    this.restartAttempts = 0;
    this.emit({ enabled: true, error: undefined, failure: undefined, status: 'ready' });
    if (wasFailed && this.lastFen) this.recover();
  }

  disable(): void {
    this.clearWatchdog();
    this.recoveryTimer?.cancel();
    this.recoveryTimer = undefined;
    if (!this.state.enabled) return;
    if (this.external) {
      // A batch analysis has leased the process. Do not bump the generation or
      // stop the engine under it; just record that live output is off.
      this.emit({
        enabled: false,
        status: 'ready',
        fen: undefined,
        eval: undefined,
        bestmove: undefined,
        error: undefined,
        failure: undefined,
      });
      return;
    }
    this.gen += 1;
    this.currentFen = undefined;
    this.currentStm = undefined;
    this.pvs.clear();
    this.rootMoves = 0;
    this.emit({
      enabled: false,
      status: 'off',
      fen: undefined,
      eval: undefined,
      bestmove: undefined,
      error: undefined,
      failure: undefined,
    });
    void this.enqueue('engine_stop', { gen: this.gen }).catch(() => undefined);
  }

  setSettings(patch: Partial<EngineSettings>): void {
    this.emit({ settings: { ...this.state.settings, ...patch } });
  }

  /** Start (or restart) analysis of `fen`. Skips a duplicate position while
   *  a search is already running unless `force` (settings change). */
  analyse(fen: string, stm: SideToMove, force = false): void {
    if (!this.state.enabled || this.external) return;
    const derived = sideToMoveOf(fen);
    if (!derived || derived !== stm) {
      this.debug(`rejected analyse: stm=${stm}, fen-stm=${derived ?? 'invalid'}`);
      this.fail('engine position has an invalid side to move');
      return;
    }
    if (
      !force &&
      this.currentFen === fen &&
      (this.state.status === 'computing' || this.state.status === 'starting')
    ) {
      return;
    }
    this.clearWatchdog();
    this.currentFen = fen;
    this.currentStm = derived;
    this.lastFen = fen;
    this.gen += 1;
    this.pvs.clear();
    this.rootMoves = 0;
    this.rootMoveTotal = legalMoveCount(fen);
    this.emit({
      status: 'computing',
      fen,
      eval: undefined,
      bestmove: undefined,
      error: undefined,
      failure: undefined,
    });
    const gen = this.gen;
    const s = this.state.settings;
    this.debug(`>> analyse gen=${gen} fen=${fen}`);
    void this.enqueue('engine_analyse', {
      gen,
      fen,
      multipv: requiredMultiPV(s),
      movetimeMs: Number.isFinite(s.movetimeMs) ? s.movetimeMs : null,
      threads: s.threads,
      hashMb: s.hashMb,
    })
      .then(() => {
        if (gen !== this.gen) return;
        // The watchdog only starts once the backend has completed the
        // handshake and actually sent `go`. Arming it at dispatch time counted
        // process startup against the search budget and produced false
        // timeouts on cold Windows launches. An infinite search is unguarded
        // by design.
        if (
          this.state.status === 'computing' &&
          Number.isFinite(s.movetimeMs) &&
          s.movetimeMs > 0
        ) {
          this.armWatchdog(gen, s.movetimeMs + WATCHDOG_GRACE_MS);
        }
      })
      .catch((err: unknown) => {
        if (gen !== this.gen) return;
        const message = String(err);
        const category = failureCategory(message);
        if (category === 'stale') {
          // A newer search already owns the engine; this request is simply
          // obsolete and must not turn the panel into a failure.
          this.debug(`<< ignored stale analyse gen=${gen}`);
          return;
        }
        this.debug(`!! analyse gen=${gen} failed: ${message}`);
        this.fail(message, category);
      });
  }

  private armWatchdog(gen: number, budget: number): void {
    this.clearWatchdog();
    this.watchdog = this.schedule(() => {
      if (gen !== this.gen || this.state.status !== 'computing') return;
      this.debug(`!! watchdog fired for gen=${gen}`);
      this.fail('engine did not finish its search in time', 'timeout');
    }, budget);
  }

  /** Hand the single engine process to an isolated batch search. Live
   *  analysis is cancelled and ignored until endExternalSearch(). The batch
   *  generation is allocated at the top of the sequence (never below the live
   *  generation), because the backend only rejects commands older than the
   *  newest one. Every batch position reuses that same generation.
   *
   *  The cancellation stop is tagged with the *previous* generation. If it
   *  reaches the backend before the batch starts it stops the live search; if
   *  the batch's first `engine_analyse` (the new generation) wins the race the
   *  late stop is genuinely stale and ignored, so it can never kill the batch. */
  beginExternalSearch(): { gen: number; wasEnabled: boolean } {
    const wasEnabled = this.state.enabled;
    this.clearWatchdog();
    this.external = true;
    const previousGen = this.gen;
    this.gen += 1;
    const gen = this.gen;
    this.currentFen = undefined;
    this.currentStm = undefined;
    this.pvs.clear();
    this.rootMoves = 0;
    if (wasEnabled) {
      this.emit({
        status: 'ready',
        fen: undefined,
        eval: undefined,
        bestmove: undefined,
        error: undefined,
        failure: undefined,
      });
    }
    void this.enqueue('engine_stop', { gen: previousGen }).catch(() => undefined);
    return { gen, wasEnabled };
  }

  endExternalSearch(wasEnabled: boolean): void {
    this.external = false;
    // Moving past the batch generation guarantees any batch line that arrives
    // late is stale, and that the next live search is genuinely newer.
    this.gen += 1;
    if (wasEnabled && this.state.enabled) {
      this.emit({
        status: 'ready',
        fen: undefined,
        eval: undefined,
        bestmove: undefined,
        error: undefined,
        failure: undefined,
      });
    }
  }

  isExternalSearch(): boolean {
    return this.external;
  }

  /** Retry manually after recovery was exhausted: start from a clean process,
   *  not by reusing the possibly wedged one. */
  retry(): void {
    if (!this.state.enabled) return;
    this.restartAttempts = 0;
    this.recoveryTimer?.cancel();
    this.recoveryTimer = undefined;
    if (this.lastFen) {
      // Clear the previous failure text before the fresh restart so the UI
      // shows a clean recovery attempt; recover() then preserves whatever the
      // new attempt reports if it fails again.
      this.emit({ status: 'ready', error: undefined, failure: undefined });
      this.recover();
    } else {
      this.emit({ status: 'ready', error: undefined, failure: undefined });
    }
  }

  /** Graceful engine shutdown (window teardown). */
  quit(): void {
    this.clearWatchdog();
    this.recoveryTimer?.cancel();
    this.gen += 1;
    void this.enqueue('engine_quit', { gen: this.gen }).catch(() => undefined);
  }

  private fail(
    message: string,
    category: EngineFailureCategory = failureCategory(message),
  ): void {
    if (!this.state.enabled) return;
    this.clearWatchdog();
    this.pvs.clear();
    this.rootMoves = 0;
    const failure: EngineFailure = { category, message };
    this.emit({
      status: 'failed',
      error: message,
      failure,
      eval: undefined,
      bestmove: undefined,
    });
    this.recover();
  }

  /** Bounded hard restart: force-kill + respawn + handshake + options +
   *  position + go, all inside one backend command. Falling back to `stop`
   *  alone cannot recover a wedged process. */
  private recover(): void {
    if (!this.state.enabled || !this.lastFen || this.external) return;
    if (this.restartAttempts >= MAX_RESTARTS) {
      const previous = this.state.failure?.message ?? this.state.error ?? 'unknown error';
      const message = `Engine recovery failed after ${MAX_RESTARTS} restarts (${previous}). Use Retry to start a fresh engine.`;
      this.debug(`!! recovery exhausted: ${previous}`);
      this.emit({
        status: 'failed',
        error: message,
        failure: { category: 'recovery', message },
        eval: undefined,
        bestmove: undefined,
      });
      return;
    }
    const fen = this.lastFen;
    const stm = sideToMoveOf(fen);
    if (!stm) {
      this.emit({
        status: 'failed',
        error: 'engine position has an invalid side to move',
        failure: {
          category: 'protocol',
          message: 'engine position has an invalid side to move',
        },
      });
      return;
    }
    this.restartAttempts += 1;
    const attempt = this.restartAttempts;
    this.gen += 1;
    const gen = this.gen;
    this.currentFen = fen;
    this.currentStm = stm;
    this.pvs.clear();
    this.rootMoves = 0;
    this.rootMoveTotal = legalMoveCount(fen);
    this.emit({
      status: 'recovering',
      fen,
      eval: undefined,
      bestmove: undefined,
      // Keep the failure that triggered recovery visible: the stage that
      // failed is diagnostic information the user and logs still need.
      error: this.state.error,
      failure: this.state.failure,
    });
    const s = this.state.settings;
    this.debug(`>> restart gen=${gen} attempt=${attempt} fen=${fen}`);
    void this.enqueue('engine_restart', {
      gen,
      fen,
      multipv: requiredMultiPV(s),
      movetimeMs: Number.isFinite(s.movetimeMs) ? s.movetimeMs : null,
      threads: s.threads,
      hashMb: s.hashMb,
    })
      .then(() => {
        if (gen !== this.gen) return;
        this.debug(`>> restart gen=${gen} accepted`);
        // A very fast search can already have delivered info/bestmove before
        // the IPC call returned. Never drag a finished search back to
        // "computing".
        if (this.state.status === 'recovering') this.emit({ status: 'computing' });
        if (
          (this.state.status === 'computing' || this.state.status === 'starting') &&
          Number.isFinite(s.movetimeMs) &&
          s.movetimeMs > 0
        ) {
          this.armWatchdog(gen, s.movetimeMs + WATCHDOG_GRACE_MS);
        }
      })
      .catch((err: unknown) => {
        if (gen !== this.gen) return;
        const message = String(err);
        const category = failureCategory(message);
        this.debug(`!! restart gen=${gen} failed (${category}): ${message}`);
        if (category === 'stale') return;
        if (this.restartAttempts >= MAX_RESTARTS) {
          this.recover(); // emits the exhausted failure with the original text
          return;
        }
        this.emit({
          status: 'recovering',
          error: message,
          failure: { category, message },
        });
        this.recoveryTimer = this.schedule(() => this.recover(), RECOVERY_DELAY_MS);
      });
  }

  private onEvent(payload: EngineEventPayload): void {
    if (payload.kind === 'diagnostic') {
      // Developer trace: never part of analysis state, and never filtered by
      // generation, because its value is showing exactly what happened around
      // a restart or a stale drop.
      if (this.debugConsole) {
        console.debug(`[engine] ${payload.message ?? ''}`);
      }
      return;
    }
    if (payload.kind === 'status') {
      if (payload.gen !== this.gen) return;
      if (payload.status === 'failed') this.fail('engine process failed');
      else if (payload.status === 'ready' && this.state.status === 'starting')
        this.emit({ status: 'ready' });
      return;
    }
    if (payload.gen !== this.gen) {
      this.debug(`drop stale gen=${payload.gen} current=${this.gen}`);
      return;
    }
    if (payload.kind === 'info' || payload.kind === 'bestmove' || payload.kind === 'rootMoves') {
      if (!payload.fen || payload.fen !== this.currentFen) {
        this.debug(`drop wrong-position gen=${payload.gen} fen=${payload.fen ?? 'none'}`);
        return;
      }
    }
    switch (payload.kind) {
      case 'rootMoves': {
        if (!this.state.enabled) return;
        this.rootMoves = payload.moves ?? 0;
        // Progress can arrive before the first scored line; there is nothing
        // to annotate until a search snapshot exists.
        if (this.state.eval) {
          this.emit({ eval: { ...this.state.eval, moves: this.rootMoves } });
        }
        break;
      }
      case 'info': {
        if (!this.state.enabled || !payload.score || !payload.pv) return;
        const moves = legalPv(payload.fen!, payload.pv);
        if (moves.length === 0) {
          this.debug(`drop illegal PV gen=${payload.gen}: ${payload.pv.join(' ')}`);
          return;
        }
        const stm = this.currentStm ?? 'w';
        this.pvs.set(payload.multipv ?? 1, {
          score: toWhiteScore(payload.score, stm),
          moves,
        });
        const pvs = [...this.pvs.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, p]) => p);
        this.emit({
          status: 'computing',
          eval: {
            depth: payload.depth ?? 0,
            nodes: payload.nodes ?? 0,
            millis: payload.millis ?? 0,
            pvs,
            moves: this.rootMoves,
            totalMoves: this.rootMoveTotal,
          },
          // A real eval line proves the restarted engine is healthy.
          error: undefined,
          failure: undefined,
        });
        break;
      }
      case 'bestmove': {
        const move = payload.bestmove ?? undefined;
        if (move) {
          const legal = legalPv(payload.fen!, [move]);
          if (legal.length === 0) {
            this.debug(`drop illegal bestmove gen=${payload.gen}: ${move}`);
            this.fail('engine returned an illegal move', 'protocol');
            return;
          }
        }
        this.clearWatchdog();
        this.restartAttempts = 0;
        this.emit({
          status: 'ready',
          bestmove: move,
          error: undefined,
          failure: undefined,
        });
        break;
      }
      case 'error':
        this.debug(`!! engine error gen=${payload.gen}: ${payload.message ?? ''}`);
        this.fail(payload.message ?? 'engine error');
        break;
    }
  }
}
