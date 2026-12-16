// Read-side unified evaluation history. It merges append-only M4 checkpoints
// from every dataset for one game/profile with live results, preferring the
// highest-depth completed search for acceptance while a deeper in-progress
// snapshot may lead the graph. Nothing here mutates stored checkpoints or
// acceptance flags.

import type { AnalysisPolicy } from './analysisPolicy';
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

const profileMatches = (
  checkpoint: EvaluationCheckpoint,
  engineProfileId: string | undefined,
): boolean => engineProfileId === undefined || checkpoint.engineProfileId === engineProfileId;

const historyKey = (engineProfileId: string, positionKey: string): string =>
  `${engineProfileId}\u0000${positionKey}`;

const runningKey = (positionKey: string, engineProfileId?: string): string =>
  `${engineProfileId ?? ''}\u0000${positionKey}`;

const atPosition = (
  map: Map<string, EvaluationCheckpoint>,
  positionKey: string,
  engineProfileId?: string,
): EvaluationCheckpoint[] =>
  [...map.values()].filter(
    checkpoint =>
      checkpoint.positionKey === positionKey &&
      profileMatches(checkpoint, engineProfileId),
  );

const deepest = (
  checkpoints: Iterable<EvaluationCheckpoint>,
): EvaluationCheckpoint | undefined => {
  let best: EvaluationCheckpoint | undefined;
  for (const checkpoint of checkpoints) {
    if (!best || isBetter(checkpoint, best)) best = checkpoint;
  }
  return best;
};

export class UnifiedEvaluationHistory {
  private readonly persisted = new Map<string, EvaluationCheckpoint>();
  private readonly live = new Map<string, EvaluationCheckpoint>();
  private readonly provisional = new Map<string, EvaluationCheckpoint>();
  private readonly running = new Set<string>();

  mergePersisted(checkpoints: Iterable<EvaluationCheckpoint>): void {
    for (const checkpoint of checkpoints) {
      if (checkpoint.acceptance === 'rejected') continue;
      const key = historyKey(checkpoint.engineProfileId, checkpoint.positionKey);
      const current = this.persisted.get(key);
      if (isBetter(checkpoint, current)) this.persisted.set(key, checkpoint);
    }
  }

  /** Replace only the persisted baseline. Live/provisional working results stay
   *  visible so switching the selected stored analysis never erases Live. */
  clearPersisted(): void {
    this.persisted.clear();
  }

  recordLive(checkpoint: EvaluationCheckpoint): void {
    if (checkpoint.acceptance === 'rejected') return;
    const key = historyKey(checkpoint.engineProfileId, checkpoint.positionKey);
    const current = this.live.get(key);
    if (isBetter(checkpoint, current)) this.live.set(key, checkpoint);
    if (checkpoint.searchCompleted) {
      const provisional = this.provisional.get(key);
      if (!provisional || checkpoint.depth >= provisional.depth) {
        this.provisional.delete(key);
      }
    }
  }

  /** Store the latest in-progress engine snapshot for graph feedback. The
   *  snapshot stays provisional after interruption and is never persisted. */
  recordProvisional(checkpoint: EvaluationCheckpoint): void {
    if (checkpoint.acceptance === 'rejected' || checkpoint.searchCompleted) return;
    const key = historyKey(checkpoint.engineProfileId, checkpoint.positionKey);
    const current = this.provisional.get(key);
    if (current && checkpoint.depth < current.depth) return;
    this.provisional.set(key, checkpoint);
  }

  clearProvisional(positionKey?: string): void {
    if (!positionKey) {
      this.provisional.clear();
      return;
    }
    for (const [key, checkpoint] of this.provisional) {
      if (checkpoint.positionKey === positionKey) this.provisional.delete(key);
    }
  }

  clearRunning(): void {
    this.running.clear();
  }

  setRunning(positionKey: string, running: boolean, engineProfileId?: string): void {
    const key = runningKey(positionKey, engineProfileId);
    if (running) this.running.add(key);
    else this.running.delete(key);
  }

  isRunning(positionKey: string, engineProfileId?: string): boolean {
    return this.running.has(runningKey(positionKey, engineProfileId));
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

  best(positionKey: string, engineProfileId?: string): EvaluationCheckpoint | undefined {
    return deepest([
      ...atPosition(this.persisted, positionKey, engineProfileId),
      ...atPosition(this.live, positionKey, engineProfileId),
    ]);
  }

  bestMap(engineProfileId?: string): Map<string, EvaluationCheckpoint> {
    const out = new Map<string, EvaluationCheckpoint>();
    for (const positionKey of this.positionKeys(engineProfileId)) {
      const checkpoint = this.best(positionKey, engineProfileId);
      if (checkpoint) out.set(positionKey, checkpoint);
    }
    return out;
  }

  private positionKeys(engineProfileId?: string): Set<string> {
    const keys = new Set<string>();
    for (const map of [this.persisted, this.live, this.provisional]) {
      for (const checkpoint of map.values()) {
        if (profileMatches(checkpoint, engineProfileId)) keys.add(checkpoint.positionKey);
      }
    }
    return keys;
  }

  /** Best value to show in the graph: a deeper retained snapshot may lead the
   *  accepted/history value, including after the search was interrupted. An
   *  interrupted evaluation is still real data (it has a depth and a score),
   *  so it is displayed as provisional instead of becoming a gap - this is
   *  what makes saved Live results visible after reopening a game. */
  private visible(
    positionKey: string,
    engineProfileId?: string,
  ): EvaluationCheckpoint | undefined {
    const best = this.best(positionKey, engineProfileId);
    const provisional = deepest(
      atPosition(this.provisional, positionKey, engineProfileId),
    );
    if (provisional && (!best || !best.searchCompleted || provisional.depth > best.depth)) {
      return provisional;
    }
    return best;
  }

  visibleMap(engineProfileId?: string): Map<string, EvaluationCheckpoint> {
    const out = new Map<string, EvaluationCheckpoint>();
    for (const positionKey of this.positionKeys(engineProfileId)) {
      const checkpoint = this.visible(positionKey, engineProfileId);
      if (checkpoint) out.set(positionKey, checkpoint);
    }
    return out;
  }

  state(
    positionKey: string,
    _policy: AnalysisPolicy,
    engineProfileId?: string,
  ): GraphEvaluationState {
    if (this.isRunning(positionKey, engineProfileId)) return 'running';
    const checkpoint = this.visible(positionKey, engineProfileId);
    if (!checkpoint) return 'missing';
    // A completed evaluation is accepted at whatever depth it reached; there
    // is no minimum-depth requirement for using it.
    return checkpoint.searchCompleted ? 'accepted' : 'provisional';
  }

  states(
    positionKeys: readonly string[],
    policy: AnalysisPolicy,
    engineProfileId?: string,
  ): Map<string, GraphEvaluationState> {
    return new Map(
      positionKeys.map(key => [key, this.state(key, policy, engineProfileId)]),
    );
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
