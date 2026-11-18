// Typed access to position evaluation aggregates and append-only checkpoints.
// Scores are White POV, matching engineClient.toWhiteScore() and Milestone 2.
// Position keys come from positionIdentity.ts and are never recomputed here.

import { invoke } from '../bridge';

import type { AnalysisInvoke } from './engineProfileRepository';
import type { ClassificationStatus } from './moveClassification';

export interface EvaluationCheckpointInput {
  analysisId: string;
  positionKey: string;
  fen: string;
  cp?: number | null;
  mate?: number | null;
  depth: number;
  selDepth?: number | null;
  nodes?: number | null;
  timeMs?: number | null;
  multipv?: number | null;
  pv?: string[];
  searchCompleted: boolean;
  accept?: boolean | null;
}

export type CheckpointAcceptance =
  | 'accepted'
  | 'below-target'
  | 'interrupted'
  | 'rejected'
  | 'superseded';

export interface EvaluationCheckpoint {
  id: string;
  analysisId: string;
  evaluationId: string;
  gameId: string;
  engineProfileId: string;
  positionKey: string;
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
  acceptanceReason: string | null;
  isLatest: boolean;
  isAccepted: boolean;
  createdAt: number;
}

export interface PositionStub {
  positionKey: string;
  fen: string;
}

export type EvaluationState = 'missing' | 'below-target' | 'sufficient';
export type EvaluationClassificationStatus = ClassificationStatus;

export interface PositionEvaluationSummary {
  analysisId: string;
  positionKey: string;
  fen: string;
  latestCheckpointId: string | null;
  acceptedCheckpointId: string | null;
  latestDepth: number | null;
  acceptedDepth: number | null;
  state: EvaluationState;
  status: EvaluationClassificationStatus;
}

/** Client-side guard mirroring the persistence invariant. */
export const validateCheckpointInput = (input: Pick<EvaluationCheckpointInput, 'cp' | 'mate'>): string | null => {
  const hasCp = input.cp !== undefined && input.cp !== null;
  const hasMate = input.mate !== undefined && input.mate !== null;
  if (hasCp === hasMate) return 'exactly one of cp or mate is required';
  return null;
};

const tauriInvoke: AnalysisInvoke = (command, args) => invoke(command, args);

export class PositionEvaluationRepository {
  constructor(private readonly invoke: AnalysisInvoke = tauriInvoke) {}

  private call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return this.invoke(command, args) as Promise<T>;
  }

  saveCheckpoint(input: EvaluationCheckpointInput): Promise<EvaluationCheckpoint> {
    const error = validateCheckpointInput(input);
    if (error) return Promise.reject(new Error(error));
    return this.call('db_position_evaluation_save', {
      input: {
        ...input,
        cp: input.cp ?? null,
        mate: input.mate ?? null,
        selDepth: input.selDepth ?? null,
        nodes: input.nodes ?? null,
        timeMs: input.timeMs ?? null,
        multipv: input.multipv ?? null,
        pv: input.pv ?? [],
        accept: input.accept ?? null,
      },
    });
  }

  acceptCheckpoint(id: string): Promise<EvaluationCheckpoint> {
    return this.call('db_position_evaluation_accept', { id });
  }

  latest(analysisId: string, positionKey: string): Promise<EvaluationCheckpoint | null> {
    return this.call('db_position_evaluation_latest', { analysisId, positionKey });
  }

  accepted(analysisId: string, positionKey: string): Promise<EvaluationCheckpoint | null> {
    return this.call('db_position_evaluation_accepted', { analysisId, positionKey });
  }

  /** Highest-depth checkpoint for this game/profile/position across datasets. */
  bestForGame(
    gameId: string,
    engineProfileId: string,
    positionKey: string,
  ): Promise<EvaluationCheckpoint | null> {
    return this.call('db_position_evaluation_best', { gameId, engineProfileId, positionKey });
  }

  bestForGameBatch(
    gameId: string,
    engineProfileId: string,
    positionKeys: readonly string[],
  ): Promise<EvaluationCheckpoint[]> {
    return this.call('db_position_evaluation_best_batch', {
      gameId,
      engineProfileId,
      positionKeys: [...positionKeys],
    });
  }

  history(analysisId: string, positionKey: string): Promise<EvaluationCheckpoint[]> {
    return this.call('db_position_evaluation_history', { analysisId, positionKey });
  }

  missingPositions(analysisId: string, positions: PositionStub[]): Promise<PositionStub[]> {
    return this.call('db_position_evaluation_missing', { analysisId, positions });
  }

  summary(analysisId: string, positionKey: string): Promise<PositionEvaluationSummary> {
    return this.call('db_position_evaluation_summary', { analysisId, positionKey });
  }

  requiringDepth(analysisId: string, targetDepth: number): Promise<PositionEvaluationSummary[]> {
    return this.call('db_position_evaluation_requiring_depth', { analysisId, targetDepth });
  }
}

export const positionEvaluationRepository = new PositionEvaluationRepository();
