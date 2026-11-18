// Typed analysis-pipeline events. The future live graph subscribes here
// instead of reading editable tree nodes. Events are emitted once per
// completed position, never on every engine info line, so the database and
// event stream stay low-frequency.

import { emit, listen } from '../bridge';

import type { AnalysisPolicy } from './analysisPolicy';
import type { CheckpointAcceptance } from './positionEvaluationRepository';

export const ANALYSIS_EVENT = 'analysis://update';

export interface AnalysisEventBase {
  gameId: string;
  analysisId: string;
  engineProfileId: string;
}

export interface EvaluationEventData {
  checkpointId: string;
  cp: number | null;
  mate: number | null;
  perspective: 'white';
  depth: number;
  selDepth: number | null;
  nodes: number | null;
  timeMs: number | null;
  multipv: number;
  pv: string[];
  searchCompleted: boolean;
  acceptance: CheckpointAcceptance;
  isAccepted: boolean;
}

export type AnalysisEvent =
  | (AnalysisEventBase & {
      kind: 'analysis-started';
      policy: AnalysisPolicy;
      totalPositions: number;
      reusedPositions: number;
      positionsToAnalyse: number;
    })
  | (AnalysisEventBase & {
      kind: 'position-started';
      positionKey: string;
      ply: number;
      fen: string;
      targetDepth: number | null;
      targetNodes: number | null;
      targetTimeMs: number | null;
    })
  | (AnalysisEventBase & {
      kind: 'evaluation-updated';
      positionKey: string;
      ply: number;
      evaluation: EvaluationEventData;
    })
  | (AnalysisEventBase & {
      kind: 'position-completed';
      positionKey: string;
      ply: number;
      depth: number;
      accepted: boolean;
      reused: boolean;
    })
  | (AnalysisEventBase & {
      kind: 'progress-updated';
      completed: number;
      total: number;
      reused: number;
      analysed: number;
      failed: number;
      currentPly: number | null;
    })
  | (AnalysisEventBase & {
      kind: 'analysis-completed';
      completed: number;
      total: number;
      durationMs: number;
    })
  | (AnalysisEventBase & {
      kind: 'analysis-cancelled';
      completed: number;
      total: number;
      reason?: string;
    })
  | (AnalysisEventBase & {
      kind: 'analysis-failed';
      completed: number;
      total: number;
      error: string;
    });

export interface AnalysisEventSink {
  emit(event: AnalysisEvent): void | Promise<void>;
}

export class TauriAnalysisEventSink implements AnalysisEventSink {
  async emit(event: AnalysisEvent): Promise<void> {
    await emit(ANALYSIS_EVENT, event);
  }
}

export const tauriAnalysisEvents: AnalysisEventSink = new TauriAnalysisEventSink();

export const onAnalysisEvent = (
  handler: (event: AnalysisEvent) => void,
): Promise<() => void> =>
  listen<AnalysisEvent>(ANALYSIS_EVENT, payload => handler(payload.payload));
