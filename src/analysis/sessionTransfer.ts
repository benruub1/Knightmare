// Promote completed session checkpoints into the existing M4 tables when an
// unsaved game is saved. The RAM session remains authoritative until this
// resolves; callers must not clear it on failure.

import type { AnalysisDatasetInput, AnalysisDataset } from './analysisDatasetRepository';
import type { EngineProfile } from './engineProfileRepository';
import type {
  EvaluationCheckpoint,
  EvaluationCheckpointInput,
} from './positionEvaluationRepository';
import type { SessionAnalysisStore } from './sessionAnalysisStore';

export interface SessionTransferDependencies {
  sourceGameId: string;
  targetGameId: string;
  profile: EngineProfile;
  fenByKey: ReadonlyMap<string, string>;
  datasets: {
    create(input: AnalysisDatasetInput): Promise<Pick<AnalysisDataset, 'id'>>;
  };
  evaluations: {
    bestForGame(
      gameId: string,
      engineProfileId: string,
      positionKey: string,
    ): Promise<EvaluationCheckpoint | null>;
    saveCheckpoint(input: EvaluationCheckpointInput): Promise<EvaluationCheckpoint>;
  };
}

export const transferSessionAnalysis = async (
  store: SessionAnalysisStore,
  deps: SessionTransferDependencies,
): Promise<number> => {
  const checkpoints = store.completedCheckpoints(deps.sourceGameId);
  if (checkpoints.length === 0) return 0;
  const datasets = new Map<string, Promise<string>>();
  let transferred = 0;

  for (const checkpoint of checkpoints) {
    const existing = await deps.evaluations.bestForGame(
      deps.targetGameId,
      deps.profile.id,
      checkpoint.positionKey,
    );
    if (
      existing &&
      existing.searchCompleted &&
      existing.isAccepted &&
      existing.depth >= checkpoint.depth
    ) {
      continue;
    }
    const fen = deps.fenByKey.get(checkpoint.positionKey);
    if (!fen) continue;

    const sessionDataset = store.datasetForCheckpoint(checkpoint);
    const datasetKey = sessionDataset ? JSON.stringify(sessionDataset.policy) : 'live';
    let dataset = datasets.get(datasetKey);
    if (!dataset) {
      dataset = deps.datasets
        .create({
          gameId: deps.targetGameId,
          engineProfileId: deps.profile.id,
          policy: sessionDataset?.policy ?? { name: 'custom' },
          label: sessionDataset?.label ?? 'Live analysis',
        })
        .then(created => created.id);
      datasets.set(datasetKey, dataset);
    }
    await deps.evaluations.saveCheckpoint({
      analysisId: await dataset,
      positionKey: checkpoint.positionKey,
      fen,
      cp: checkpoint.cp,
      mate: checkpoint.mate,
      depth: checkpoint.depth,
      selDepth: checkpoint.selDepth,
      nodes: checkpoint.nodes,
      timeMs: checkpoint.timeMs,
      multipv: checkpoint.multipv,
      pv: checkpoint.pv,
      searchCompleted: true,
    });
    transferred += 1;
  }
  return transferred;
};
