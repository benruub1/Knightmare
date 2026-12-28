import { listen } from './bridge';

import {
  ENGINE_EVENT,
  defaultDeps,
  isCheckmateFen,
  legalPv,
  toWhiteScore,
  type EngineDeps,
  type EngineEventPayload,
  type SideToMove,
} from './engineClient';
import type { EvalPoint } from './gameAnalysis';

export type AnalysisPreset = 'quick' | 'normal' | 'deep';

export const ANALYSIS_PRESET_MS: Record<AnalysisPreset, number> = {
  quick: 150,
  normal: 300,
  deep: 750,
};

export interface BatchAnalysisPosition {
  ply: number;
  fen: string;
  stm: SideToMove;
}

export interface BatchAnalysisOptions {
  gen: number;
  positions: readonly BatchAnalysisPosition[];
  movetimeMs: number | null;
  /** Depth/node alternatives to movetime for policy-driven batch analysis. */
  depth?: number | null;
  nodes?: number | null;
  threads: number;
  hashMb: number;
  timeoutMs?: number;
  onResult?: (point: EvalPoint) => void;
  onProgress?: (done: number, total: number) => void;
}

export interface EnginePositionResult {
  ply: number;
  fen: string;
  stm: SideToMove;
  /** White POV, matching the rest of the analysis data model. */
  score: ReturnType<typeof toWhiteScore>;
  depth: number;
  nodes: number;
  millis: number;
  pv: string[];
  bestmove?: string;
  searchCompleted: true;
}

export interface DetailedBatchOptions extends BatchAnalysisOptions {
  onPositionStart?: (position: BatchAnalysisPosition) => void | Promise<void>;
  onPositionResult?: (result: EnginePositionResult) => void | Promise<void>;
}

export interface GameAnalysisEngineDeps {
  invoke: EngineDeps['invoke'];
  listen: (event: string, handler: (payload: EngineEventPayload) => void) => Promise<() => void>;
}

export const defaultGameAnalysisDeps: GameAnalysisEngineDeps = {
  invoke: defaultDeps.invoke,
  listen: (event, handler) =>
    listen<EngineEventPayload>(event, payload => handler(payload.payload)),
};

export class AnalysisCancelledError extends Error {
  constructor() {
    super('Analysis cancelled');
    this.name = 'AnalysisCancelledError';
  }
}

export class InvalidEngineResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidEngineResponseError';
  }
}

interface CurrentSearch {
  position: BatchAnalysisPosition;
  info?: EngineEventPayload;
  resolve: (result: EnginePositionResult | undefined) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class GameAnalysisEngine {
  private cancelled = false;
  private current?: CurrentSearch;
  private unlisten?: () => void;
  private activeGen?: number;

  constructor(private deps: GameAnalysisEngineDeps = defaultGameAnalysisDeps) {}

  async run(options: BatchAnalysisOptions): Promise<EvalPoint[]> {
    return this.runPositions(options, result => {
      const point: EvalPoint = {
        ply: result.ply,
        score: result.score,
        depth: result.depth,
        ...(result.bestmove ? { bestmove: result.bestmove } : {}),
        nodes: result.nodes,
        timeMs: result.millis,
        pv: result.pv,
        source: 'engine',
      };
      options.onResult?.(point);
      return point;
    });
  }

  /** Sequentially evaluates the requested positions and returns full search
   *  metadata. Unlike `run()`, a `bestmove` without a usable score is an
   *  invalid response and fails the batch instead of being silently skipped. */
  async runDetailed(options: DetailedBatchOptions): Promise<EnginePositionResult[]> {
    return this.runPositions(options, async result => {
      await options.onPositionResult?.(result);
      return result;
    }, true);
  }

  private async runPositions<T>(
    options: DetailedBatchOptions,
    map: (result: EnginePositionResult) => T | Promise<T>,
    requireEvaluation = false,
  ): Promise<T[]> {
    this.activeGen = options.gen;
    const results: T[] = [];
    this.unlisten = await this.deps.listen(ENGINE_EVENT, payload => this.onEvent(payload, options.gen));

    try {
      for (let index = 0; index < options.positions.length; index++) {
        if (this.cancelled) throw new AnalysisCancelledError();
        const position = options.positions[index]!;
        await options.onPositionStart?.(position);
        if (this.cancelled) throw new AnalysisCancelledError();
        const result = await this.analysePosition(position, options);
        if (this.cancelled) throw new AnalysisCancelledError();
        if (!result) {
          if (requireEvaluation) {
            throw new InvalidEngineResponseError(
              `engine returned no evaluation at ply ${position.ply}`,
            );
          }
        } else {
          results.push(await map(result));
        }
        options.onProgress?.(index + 1, options.positions.length);
      }
      return results;
    } finally {
      this.unlisten?.();
      this.unlisten = undefined;
      this.current = undefined;
      this.activeGen = undefined;
      this.cancelled = false;
    }
  }

  cancel(): void {
    this.cancelled = true;
    const gen = this.activeGen;
    if (this.current) {
      clearTimeout(this.current.timer);
      const reject = this.current.reject;
      this.current = undefined;
      reject(new AnalysisCancelledError());
    }
    if (gen !== undefined) {
      void this.deps.invoke('engine_stop', { gen }).catch(() => {});
    }
  }

  private onEvent(payload: EngineEventPayload, gen: number): void {
    if (payload.gen !== gen) return;
    const current = this.current;
    if (!current) return;
    // A line is only credible when it belongs to the exact position we sent.
    if (payload.fen && payload.fen !== current.position.fen) return;
    if (payload.kind === 'info' && payload.multipv === 1 && payload.score && payload.pv) {
      current.info = payload;
      return;
    }
    if (payload.kind === 'bestmove') {
      clearTimeout(current.timer);
      this.current = undefined;
      // `run()` tolerates a position with no usable evaluation (it is simply
      // omitted); `runDetailed()` turns that into an error after the search.
      current.resolve(this.resultFrom(current.position, current.info, payload.bestmove ?? undefined));
      return;
    }
    if (payload.kind === 'error') {
      clearTimeout(current.timer);
      this.current = undefined;
      current.reject(new Error(payload.message ?? 'engine error'));
    }
  }

  private resultFrom(
    position: BatchAnalysisPosition,
    info: EngineEventPayload | undefined,
    bestmove?: string,
  ): EnginePositionResult | undefined {
    const validatedBest = bestmove && legalPv(position.fen, [bestmove])[0];
    if (info && info.kind === 'info' && info.score && info.depth && info.pv?.length) {
      const pv = legalPv(position.fen, info.pv);
      if (pv.length > 0) {
        return {
          ply: position.ply,
          fen: position.fen,
          stm: position.stm,
          score: toWhiteScore(info.score, position.stm),
          depth: info.depth,
          nodes: info.nodes ?? 0,
          millis: info.millis ?? 0,
          pv,
          ...(validatedBest ? { bestmove: validatedBest } : {}),
          searchCompleted: true,
        };
      }
    }
    // Terminal checkmate positions have no legal moves, so UCI engines return
    // no PV and no usable score. The position itself is the exact proof of a
    // mate; never invent an evaluation for any other position without one.
    if (!isCheckmateFen(position.fen)) return undefined;
    return {
      ply: position.ply,
      fen: position.fen,
      stm: position.stm,
      score: { mate: 0 },
      depth: 0,
      nodes: 0,
      millis: 0,
      pv: [],
      searchCompleted: true,
    };
  }

  private analysePosition(
    position: BatchAnalysisPosition,
    options: BatchAnalysisOptions,
  ): Promise<EnginePositionResult | undefined> {
    return new Promise((resolve, reject) => {
      const timeoutMs =
        options.timeoutMs ??
        Math.max(
          5000,
          (options.movetimeMs ?? 0) + 5000,
          (options.depth ?? 0) * 5000,
        );
      const timer = setTimeout(() => {
        if (!this.current) return;
        const current = this.current;
        this.current = undefined;
        void this.deps.invoke('engine_stop', { gen: options.gen }).catch(() => {});
        current.reject(new Error(`Engine timed out at ply ${position.ply}`));
      }, timeoutMs);
      const current: CurrentSearch = {
        position,
        resolve,
        reject,
        timer,
      };
      this.current = current;
      const args: Record<string, unknown> = {
        gen: options.gen,
        fen: position.fen,
        multipv: 1,
        movetimeMs: options.movetimeMs,
        threads: options.threads,
        hashMb: options.hashMb,
      };
      if (options.depth !== undefined && options.depth !== null) args.depth = options.depth;
      if (options.nodes !== undefined && options.nodes !== null) args.nodes = options.nodes;
      this.deps
        .invoke('engine_analyse', args)
        .catch((error: unknown) => {
          if (!this.current) return;
          clearTimeout(current.timer);
          this.current = undefined;
          reject(new Error(String(error)));
        });
    });
  }
}
