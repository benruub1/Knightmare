// Adapter between the existing single-engine client and the orchestration
// layer. It only leases the already-running engine process; no second engine
// communication path is introduced.

import type { EngineClient } from '../engineClient';
import {
  GameAnalysisEngine,
  type DetailedBatchOptions,
  type EnginePositionResult,
} from '../gameAnalysisEngine';

export interface EngineAnalysisSession {
  generation: number;
  release(): void;
}

export type EngineRunOptions = Omit<DetailedBatchOptions, 'gen'>;

export interface AnalysisEnginePort {
  begin(): Promise<EngineAnalysisSession>;
  analyse(
    session: EngineAnalysisSession,
    options: EngineRunOptions,
  ): Promise<EnginePositionResult[]>;
  cancel(): void;
}

export class ExistingEngineAnalysisAdapter implements AnalysisEnginePort {
  private batch?: GameAnalysisEngine;
  private session?: EngineAnalysisSession;

  constructor(
    private readonly engine: EngineClient,
    private readonly createBatch = () => new GameAnalysisEngine(),
  ) {}

  async begin(): Promise<EngineAnalysisSession> {
    if (this.session) {
      throw new Error('the engine already has an active batch analysis');
    }
    if (this.engine.isExternalSearch()) {
      throw new Error('the engine is already leased by another analysis');
    }
    const lease = this.engine.beginExternalSearch();
    this.batch = this.createBatch();
    let released = false;
    const session: EngineAnalysisSession = {
      generation: lease.gen,
      release: () => {
        if (released) return;
        released = true;
        this.session = undefined;
        this.batch = undefined;
        this.engine.endExternalSearch(lease.wasEnabled);
      },
    };
    this.session = session;
    return session;
  }

  analyse(
    session: EngineAnalysisSession,
    options: EngineRunOptions,
  ): Promise<EnginePositionResult[]> {
    if (!this.session || this.session !== session || !this.batch) {
      return Promise.reject(new Error('analysis engine session is not active'));
    }
    return this.batch.runDetailed({ ...options, gen: session.generation });
  }

  cancel(): void {
    this.batch?.cancel();
  }
}
