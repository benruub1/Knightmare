// Pure policy checks shared by orchestration and tests. This mirrors the
// Milestone 4 acceptance contract and never changes stored checkpoint flags.

import type { AnalysisPolicy } from './analysisPolicy';
import type {
  CheckpointAcceptance,
  EvaluationCheckpoint,
} from './positionEvaluationRepository';

export const checkpointSatisfiesPolicy = (
  policy: AnalysisPolicy,
  checkpoint: Pick<
    EvaluationCheckpoint,
    'depth' | 'nodes' | 'timeMs' | 'searchCompleted'
  > & { mate?: number | null },
): boolean => {
  if (!checkpoint.searchCompleted) return false;
  // Checkmate is a terminal, exact evaluation: no search depth or effort can
  // add information beyond mate 0.
  if (checkpoint.mate === 0) return true;
  if (policy.minDepth !== undefined && policy.minDepth !== null) {
    if (checkpoint.depth < policy.minDepth) return false;
  }
  if (policy.requestedDepth !== undefined && policy.requestedDepth !== null) {
    return checkpoint.depth >= policy.requestedDepth;
  }
  if (policy.requestedNodes !== undefined && policy.requestedNodes !== null) {
    return (checkpoint.nodes ?? 0) >= policy.requestedNodes;
  }
  if (policy.requestedTimeMs !== undefined && policy.requestedTimeMs !== null) {
    return (checkpoint.timeMs ?? 0) >= policy.requestedTimeMs;
  }
  return true;
};


export interface CheckpointAcceptanceDecision {
  acceptance: CheckpointAcceptance;
  reason: string;
  accepted: boolean;
}

/** TypeScript mirror of the Rust M4 acceptance decision, used by the
 *  session-backed M5 store so in-memory and persisted rules stay identical. */
export const acceptanceFor = (
  policy: AnalysisPolicy,
  checkpoint: Pick<EvaluationCheckpoint, 'depth' | 'nodes' | 'timeMs' | 'searchCompleted'> & {
    mate?: number | null;
  },
  explicit?: boolean | null,
): CheckpointAcceptanceDecision => {
  if (!checkpoint.searchCompleted) {
    return { acceptance: 'interrupted', reason: 'search did not complete', accepted: false };
  }
  if (explicit === false) {
    return { acceptance: 'rejected', reason: 'explicitly rejected', accepted: false };
  }
  if (checkpoint.mate === 0) {
    return {
      acceptance: 'accepted',
      reason: 'checkmate position is terminal',
      accepted: true,
    };
  }
  if (policy.minDepth !== undefined && policy.minDepth !== null) {
    if (checkpoint.depth < policy.minDepth) {
      return {
        acceptance: 'below-target',
        reason: `depth ${checkpoint.depth} is below minimum depth ${policy.minDepth}`,
        accepted: false,
      };
    }
  }
  if (explicit === true) {
    return { acceptance: 'accepted', reason: 'explicitly accepted', accepted: true };
  }
  if (policy.requestedDepth !== undefined && policy.requestedDepth !== null) {
    if (checkpoint.depth < policy.requestedDepth) {
      return {
        acceptance: 'below-target',
        reason: `depth ${checkpoint.depth} is below requested depth ${policy.requestedDepth}`,
        accepted: false,
      };
    }
  } else if (policy.requestedNodes !== undefined && policy.requestedNodes !== null) {
    if ((checkpoint.nodes ?? 0) < policy.requestedNodes) {
      return {
        acceptance: 'below-target',
        reason: `${checkpoint.nodes ?? 0} nodes is below requested nodes ${policy.requestedNodes}`,
        accepted: false,
      };
    }
  } else if (policy.requestedTimeMs !== undefined && policy.requestedTimeMs !== null) {
    if ((checkpoint.timeMs ?? 0) < policy.requestedTimeMs) {
      return {
        acceptance: 'below-target',
        reason: `${checkpoint.timeMs ?? 0} ms is below requested time ${policy.requestedTimeMs}`,
        accepted: false,
      };
    }
  }
  return { acceptance: 'accepted', reason: 'policy target satisfied', accepted: true };
};
