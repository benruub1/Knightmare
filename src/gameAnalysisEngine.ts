import { listen } from './bridge';

import {
  ENGINE_EVENT,
  defaultDeps,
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
  info?: Extract<EngineEventPayload, { kind: 'info' }>;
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
    if (payload.kind === 'info' && payload.multipv === 1) {
      if (this.current) this.current.info = payload;
      return;
    }
    if (payload.kind === 'bestmove') {
      const current = this.current;
      if (!current) return;
      clearTimeout(current.timer);
      this.current = undefined;
      current.resolve(this.resultFrom(current.position, current.info));
      return;
    }
    if (payload.kind === 'error') {
      const current = this.current;
      if (!current) return;
      clearTimeout(current.timer);
      this.current = undefined;
      current.reject(new Error(payload.message));
    }
  }

  private resultFrom(
    position: BatchAnalysisPosition,
    info: Extract<EngineEventPayload, { kind: 'info' }> | undefined,
  ): EnginePositionResult | undefined {
    if (!info) return undefined;
    return {
      ply: position.ply,
      fen: position.fen,
      stm: position.stm,
      score: toWhiteScore(info.score, position.stm),
      depth: info.depth,
      nodes: info.nodes,
      millis: info.millis,
      pv: info.pv,
      ...(info.pv[0] ? { bestmove: info.pv[0] } : {}),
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
