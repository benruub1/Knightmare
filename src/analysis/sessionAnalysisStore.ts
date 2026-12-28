// Session-scoped implementation of the existing M5 dataset/evaluation ports.
// It is deliberately not a second persistence system: checkpoints use the
// normal EvaluationCheckpoint model and live in the same in-memory
// UnifiedEvaluationHistory that feeds the graph. Nothing here touches SQLite.

import type { AnalysisPolicy } from './analysisPolicy';
import type {
  AnalysisDataset,
  AnalysisDatasetInput,
  AnalysisStatus,
} from './analysisDatasetRepository';
import { acceptanceFor } from './checkpointPolicy';
import { UnifiedEvaluationHistory } from './evaluationHistory';
import type {
  EvaluationCheckpoint,
  EvaluationCheckpointInput,
} from './positionEvaluationRepository';

export const SESSION_GAME_PREFIX = 'session:';
export const SESSION_DATASET_PREFIX = 'session-dataset:';

export const isSessionGameId = (id: string): boolean => id.startsWith(SESSION_GAME_PREFIX);
export const isSessionDatasetId = (id: string): boolean =>
  id.startsWith(SESSION_DATASET_PREFIX);

const policyKey = (policy: AnalysisPolicy): string => JSON.stringify(policy);

export class SessionAnalysisStore {
  private readonly histories = new Map<string, UnifiedEvaluationHistory>();
  private readonly datasets = new Map<string, AnalysisDataset>();
  private readonly datasetIds = new Map<string, string>();
  private readonly acceptedByDataset = new Map<string, EvaluationCheckpoint>();
  private nextDataset = 0;
  private nextCheckpoint = 0;
  private nextTimestamp = 1;

  historyFor(gameId: string): UnifiedEvaluationHistory {
    let history = this.histories.get(gameId);
    if (!history) {
      history = new UnifiedEvaluationHistory();
      this.histories.set(gameId, history);
    }
    return history;
  }

  hasHistory(gameId: string): boolean {
    return this.histories.has(gameId);
  }

  create(input: AnalysisDatasetInput): AnalysisDataset {
    const key = [
      input.gameId,
      input.engineProfileId,
      policyKey(input.policy),
    ].join('|');
    if (!input.forceNew) {
      const existingId = this.datasetIds.get(key);
      if (existingId) return this.datasets.get(existingId)!;
    }
    const now = this.timestamp();
    const created: AnalysisDataset = {
      id: `${SESSION_DATASET_PREFIX}${++this.nextDataset}`,
      gameId: input.gameId,
      engineProfileId: input.engineProfileId,
      label: input.label ?? null,
      policy: input.policy,
      configurationKey: key,
      status: 'not-started',
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.datasets.set(created.id, created);
    this.datasetIds.set(key, created.id);
    return created;
  }

  get(id: string): AnalysisDataset {
    const dataset = this.datasets.get(id);
    if (!dataset) throw new Error(`session analysis dataset not found: ${id}`);
    return dataset;
  }

  updateStatus(id: string, status: AnalysisStatus): AnalysisDataset {
    const dataset = this.get(id);
    const updated: AnalysisDataset = {
      ...dataset,
      status,
      updatedAt: this.timestamp(),
      completedAt: status === 'completed' ? this.timestamp() : dataset.completedAt,
    };
    this.datasets.set(id, updated);
    return updated;
  }

  accepted(analysisId: string, positionKey: string): EvaluationCheckpoint | null {
    this.get(analysisId);
    return this.acceptedByDataset.get(`${analysisId}\u0000${positionKey}`) ?? null;
  }

  bestForGame(
    gameId: string,
    engineProfileId: string,
    positionKey: string,
  ): EvaluationCheckpoint | null {
    const checkpoint = this.historyFor(gameId).best(positionKey, engineProfileId);
    if (!checkpoint || checkpoint.engineProfileId !== engineProfileId) return null;
    return checkpoint;
  }

  saveCheckpoint(input: EvaluationCheckpointInput): EvaluationCheckpoint {
    const dataset = this.get(input.analysisId);
    const completed = {
      depth: input.depth,
      nodes: input.nodes ?? null,
      timeMs: input.timeMs ?? null,
      searchCompleted: input.searchCompleted,
      mate: input.mate ?? null,
    };
    const decision = acceptanceFor(dataset.policy, completed, input.accept);
    const checkpoint: EvaluationCheckpoint = {
      id: `session-checkpoint-${++this.nextCheckpoint}`,
      analysisId: dataset.id,
      evaluationId: `session-evaluation-${dataset.id}:${input.positionKey}`,
      gameId: dataset.gameId,
      engineProfileId: dataset.engineProfileId,
      positionKey: input.positionKey,
      cp: input.cp ?? null,
      mate: input.mate ?? null,
      perspective: 'white',
      depth: input.depth,
      selDepth: input.selDepth ?? null,
      nodes: input.nodes ?? null,
      timeMs: input.timeMs ?? null,
      multipv: input.multipv ?? 1,
      pv: input.pv ?? [],
      searchCompleted: input.searchCompleted,
      acceptance: decision.acceptance,
      acceptanceReason: decision.reason,
      isLatest: true,
      isAccepted: decision.accepted,
      createdAt: this.timestamp(),
    };
    this.historyFor(dataset.gameId).recordLive(checkpoint);
    if (checkpoint.isAccepted && checkpoint.searchCompleted) {
      const key = `${dataset.id}\u0000${checkpoint.positionKey}`;
      const current = this.acceptedByDataset.get(key);
      if (!current || checkpoint.depth >= current.depth) {
        this.acceptedByDataset.set(key, checkpoint);
      }
    }
    return checkpoint;
  }

  /** Completed, non-rejected checkpoints for a session, strongest per position. */
  completedCheckpoints(gameId: string): EvaluationCheckpoint[] {
    return [...this.historyFor(gameId).bestMap().values()].filter(
      checkpoint =>
        checkpoint.searchCompleted &&
        checkpoint.acceptance !== 'rejected' &&
        checkpoint.isAccepted,
    );
  }

  /** Dataset metadata for choosing the persistent policy during save transfer. */
  datasetForCheckpoint(checkpoint: EvaluationCheckpoint): AnalysisDataset | undefined {
    return this.datasets.get(checkpoint.analysisId);
  }

  private timestamp(): number {
    return this.nextTimestamp++;
  }
}
