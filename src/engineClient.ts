// Frontend handle on the Rust-owned Stockfish process.
//
// Every request carries a generation number; the backend tags every
// `engine://update` event with the gen it was started under, and this client
// drops anything that is not the current gen (navigation bumps the gen, so a
// late `info` line from a superseded search can never reach the UI).
// Scores arrive side-to-move POV and are converted to white POV here — the
// one place perspective is normalized, matching lila's protocol.ts pivot.

import { invoke, listen } from './bridge';

export const ENGINE_EVENT = 'engine://update';

export type SideToMove = 'w' | 'b';
export type WhiteScore = { cp: number } | { mate: number };
export type UciScore = { type: 'cp'; cp: number } | { type: 'mate'; mate: number };

export interface PvLine {
  score: WhiteScore;
  moves: string[]; // uci
}

export interface EvalSnapshot {
  depth: number;
  nodes: number;
  millis: number;
  pvs: PvLine[]; // multipv order, index 0 = best
}

export type EngineStatus = 'off' | 'starting' | 'ready' | 'computing' | 'failed';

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
}

export type EngineEventPayload =
  | { kind: 'status'; gen: number; status: string }
  | {
      kind: 'info';
      gen: number;
      depth: number;
      multipv: number;
      score: UciScore;
      nodes: number;
      millis: number;
      pv: string[];
    }
  | { kind: 'bestmove'; gen: number; bestmove: string | null; ponder: string | null }
  | { kind: 'error'; gen: number; message: string };

export interface EngineDeps {
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<void>;
  listen: (event: string, handler: (payload: EngineEventPayload) => void) => Promise<void>;
}

export const defaultDeps: EngineDeps = {
  invoke: (cmd, args) => invoke(cmd, args) as Promise<void>,
  listen: (event, handler) =>
    listen<EngineEventPayload>(event, e => handler(e.payload)).then(() => undefined),
};

export const DEFAULT_SETTINGS: EngineSettings = {
  multipleLines: 1,
  multipleArrows: 1,
  movetimeMs: 8000,
  threads: 2,
  hashMb: 16,
  engineId: 'stockfish-19',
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

export class EngineClient {
  private gen = 0;
  private stm: SideToMove = 'w';
  private pvs = new Map<number, PvLine>();
  private currentFen?: string;
  private external = false;
  private state: ClientState;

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

  async init(): Promise<void> {
    await this.deps.listen(ENGINE_EVENT, payload => this.onEvent(payload));
  }

  private emit(patch: Partial<ClientState>): void {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  enable(): void {
    if (this.state.enabled) return;
    this.emit({ enabled: true, error: undefined, status: 'ready' });
  }

  disable(): void {
    if (!this.state.enabled) return;
    this.gen += 1;
    this.pvs.clear();
    this.currentFen = undefined;
    this.emit({
      enabled: false,
      status: 'off',
      fen: undefined,
      eval: undefined,
      bestmove: undefined,
      error: undefined,
    });
    void this.deps.invoke('engine_stop', { gen: this.gen }).catch(() => {});
  }

  setSettings(patch: Partial<EngineSettings>): void {
    this.emit({ settings: { ...this.state.settings, ...patch } });
  }

  /** Start (or restart) analysis of `fen`. Skips a duplicate position while
   *  a search is already running unless `force` (settings change). */
  analyse(fen: string, stm: SideToMove, force = false): void {
    if (!this.state.enabled || this.external) return;
    if (
      !force &&
      this.currentFen === fen &&
      (this.state.status === 'computing' || this.state.status === 'starting')
    ) {
      return;
    }
    this.currentFen = fen;
    this.stm = stm;
    this.gen += 1;
    this.pvs.clear();
    this.emit({
      status: 'computing',
      fen,
      eval: undefined,
      bestmove: undefined,
      error: undefined,
    });
    const s = this.state.settings;
    this.deps
      .invoke('engine_analyse', {
        gen: this.gen,
        fen,
        multipv: requiredMultiPV(s),
        movetimeMs: Number.isFinite(s.movetimeMs) ? s.movetimeMs : null,
        threads: s.threads,
        hashMb: s.hashMb,
      })
      .catch((err: unknown) => {
        this.emit({ status: 'failed', error: String(err) });
      });
  }

  /** Hand the single engine process to an isolated batch search. Live
   *  analysis is cancelled and ignored until endExternalSearch(); the batch
   *  generation sits one below the client generation so its events stay
   *  stale even after live analysis resumes. */
  beginExternalSearch(): { gen: number; wasEnabled: boolean } {
    const wasEnabled = this.state.enabled;
    this.external = true;
    this.gen += 2;
    const gen = this.gen - 1;
    this.pvs.clear();
    this.currentFen = undefined;
    if (wasEnabled) {
      this.emit({
        status: 'ready',
        fen: undefined,
        eval: undefined,
        bestmove: undefined,
        error: undefined,
      });
    }
    void this.deps.invoke('engine_stop', { gen: this.gen }).catch(() => {});
    return { gen, wasEnabled };
  }

  endExternalSearch(wasEnabled: boolean): void {
    this.external = false;
    if (wasEnabled) {
      this.emit({
        status: 'ready',
        fen: undefined,
        eval: undefined,
        bestmove: undefined,
        error: undefined,
      });
    }
  }

  isExternalSearch(): boolean {
    return this.external;
  }

  /** Graceful engine shutdown (window teardown). */
  quit(): void {
    this.gen += 1;
    void this.deps.invoke('engine_quit', { gen: this.gen }).catch(() => {});
  }

  private onEvent(payload: EngineEventPayload): void {
    if (payload.gen !== this.gen) return; // stale — superseded search
    switch (payload.kind) {
      case 'status':
        if (payload.status === 'failed') this.emit({ status: 'failed' });
        else if (payload.status === 'ready' && this.state.status === 'starting')
          this.emit({ status: 'ready' });
        break;
      case 'info': {
        if (!this.state.enabled) return;
        this.pvs.set(payload.multipv, {
          score: toWhiteScore(payload.score, this.stm),
          moves: payload.pv,
        });
        const pvs = [...this.pvs.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, p]) => p);
        this.emit({
          status: 'computing',
          eval: {
            depth: payload.depth,
            nodes: payload.nodes,
            millis: payload.millis,
            pvs,
          },
        });
        break;
      }
      case 'bestmove':
        this.emit({ status: 'ready', bestmove: payload.bestmove ?? undefined });
        break;
      case 'error':
        this.emit({ error: payload.message, status: 'failed' });
        break;
    }
  }
}
