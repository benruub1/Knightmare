// Read-side unified evaluation history. It merges append-only M4 checkpoints
// from every dataset for one game/profile with live results, preferring the
// highest-depth completed search for acceptance while a deeper in-progress
// snapshot may lead the graph. Nothing here mutates stored checkpoints or
// acceptance flags.

import type { AnalysisPolicy } from './analysisPolicy';
import { checkpointSatisfiesPolicy } from './checkpointPolicy';
import type { EvaluationCheckpoint } from './positionEvaluationRepository';
import type { GraphEvaluationState } from '../gameAnalysis';

export type EvaluationHistorySource = 'persisted' | 'live';

const isBetter = (
  candidate: EvaluationCheckpoint,
  current: EvaluationCheckpoint | undefined,
): boolean => {
  if (!current) return true;
  if (candidate.searchCompleted !== current.searchCompleted) {
    return candidate.searchCompleted;
  }
  if (candidate.depth !== current.depth) return candidate.depth > current.depth;
  return candidate.createdAt >= current.createdAt;
};

export class UnifiedEvaluationHistory {
  private readonly persisted = new Map<string, EvaluationCheckpoint>();
  private readonly live = new Map<string, EvaluationCheckpoint>();
  private readonly provisional = new Map<string, EvaluationCheckpoint>();
  private readonly running = new Set<string>();

  mergePersisted(checkpoints: Iterable<EvaluationCheckpoint>): void {
    for (const checkpoint of checkpoints) {
      if (checkpoint.acceptance === 'rejected') continue;
      const current = this.persisted.get(checkpoint.positionKey);
      if (isBetter(checkpoint, current)) this.persisted.set(checkpoint.positionKey, checkpoint);
    }
  }

  recordLive(checkpoint: EvaluationCheckpoint): void {
    if (checkpoint.acceptance === 'rejected') return;
    const current = this.live.get(checkpoint.positionKey);
    if (isBetter(checkpoint, current)) this.live.set(checkpoint.positionKey, checkpoint);
    if (checkpoint.searchCompleted) {
      const provisional = this.provisional.get(checkpoint.positionKey);
      if (!provisional || checkpoint.depth >= provisional.depth) {
        this.provisional.delete(checkpoint.positionKey);
      }
    }
  }

  /** Store the latest in-progress engine snapshot for graph feedback. The
   *  snapshot stays provisional after interruption and is never persisted. */
  recordProvisional(checkpoint: EvaluationCheckpoint): void {
    if (checkpoint.acceptance === 'rejected' || checkpoint.searchCompleted) return;
    const current = this.provisional.get(checkpoint.positionKey);
    if (current && current.engineProfileId !== checkpoint.engineProfileId) return;
    if (current && checkpoint.depth < current.depth) return;
    this.provisional.set(checkpoint.positionKey, checkpoint);
  }

  clearProvisional(positionKey?: string): void {
    if (positionKey) this.provisional.delete(positionKey);
    else this.provisional.clear();
  }

  clearRunning(): void {
    this.running.clear();
  }

  setRunning(positionKey: string, running: boolean): void {
    if (running) this.running.add(positionKey);
    else this.running.delete(positionKey);
  }

  isRunning(positionKey: string): boolean {
    return this.running.has(positionKey);
  }

  liveCheckpoints(): EvaluationCheckpoint[] {
    return [...this.live.values()];
  }

  hasData(): boolean {
    return this.persisted.size > 0 || this.live.size > 0 || this.provisional.size > 0;
  }

  clear(): void {
    this.persisted.clear();
    this.live.clear();
    this.provisional.clear();
    this.running.clear();
  }

  best(positionKey: string): EvaluationCheckpoint | undefined {
    const persisted = this.persisted.get(positionKey);
    const live = this.live.get(positionKey);
    if (!persisted) return live;
    if (!live) return persisted;
    return isBetter(live, persisted) ? live : persisted;
  }

  bestMap(): Map<string, EvaluationCheckpoint> {
    const out = new Map<string, EvaluationCheckpoint>();
    for (const positionKey of new Set([...this.persisted.keys(), ...this.live.keys()])) {
      const checkpoint = this.best(positionKey);
      if (checkpoint) out.set(positionKey, checkpoint);
    }
    return out;
  }

  /** Best value to show in the graph: a deeper retained snapshot may lead the
   *  accepted/history value, including after the search was interrupted. */
  private visible(positionKey: string): EvaluationCheckpoint | undefined {
    const best = this.best(positionKey);
    const provisional = this.provisional.get(positionKey);
    if (provisional && (!best || !best.searchCompleted || provisional.depth > best.depth)) {
      return provisional;
    }
    return best?.searchCompleted ? best : undefined;
  }

  visibleMap(): Map<string, EvaluationCheckpoint> {
    const out = new Map<string, EvaluationCheckpoint>();
    const keys = new Set([
      ...this.persisted.keys(),
      ...this.live.keys(),
      ...this.provisional.keys(),
    ]);
    for (const positionKey of keys) {
      const checkpoint = this.visible(positionKey);
      if (checkpoint) out.set(positionKey, checkpoint);
    }
    return out;
  }

  state(positionKey: string, policy: AnalysisPolicy): GraphEvaluationState {
    if (this.running.has(positionKey)) return 'running';
    const checkpoint = this.visible(positionKey);
    if (!checkpoint) return 'missing';
    if (checkpoint.searchCompleted && checkpointSatisfiesPolicy(policy, checkpoint)) {
      return 'accepted';
    }
    return 'provisional';
  }

  states(positionKeys: readonly string[], policy: AnalysisPolicy): Map<string, GraphEvaluationState> {
    return new Map(positionKeys.map(key => [key, this.state(key, policy)]));
  }
}

export interface LiveCheckpointInput {
  searchCompleted?: boolean;
  gameId: string;
  engineProfileId: string;
  positionKey: string;
  fen: string;
  cp?: number | null;
  mate?: number | null;
  depth: number;
  selDepth?: number | null;
  nodes?: number | null;
  timeMs?: number | null;
  pv?: string[];
}

export const liveCheckpoint = (input: LiveCheckpointInput): EvaluationCheckpoint => ({
  id: `live_${input.positionKey}_${input.depth}_${Date.now()}`,
  analysisId: `live_${input.gameId}`,
  evaluationId: `live_${input.positionKey}`,
  gameId: input.gameId,
  engineProfileId: input.engineProfileId,
  positionKey: input.positionKey,
  cp: input.cp ?? null,
  mate: input.mate ?? null,
  perspective: 'white',
  depth: input.depth,
  selDepth: input.selDepth ?? null,
  nodes: input.nodes ?? null,
  timeMs: input.timeMs ?? null,
  multipv: 1,
  pv: input.pv ?? [],
  searchCompleted: input.searchCompleted ?? true,
  acceptance: input.searchCompleted === false ? 'below-target' : 'accepted',
  acceptanceReason:
    input.searchCompleted === false ? 'live analysis in progress' : 'completed live analysis',
  isLatest: true,
  isAccepted: input.searchCompleted !== false,
  createdAt: Date.now(),
});
