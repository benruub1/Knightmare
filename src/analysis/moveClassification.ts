import {
  classifyMove,
  type EvalScore,
  type Judgement,
  type MoveClassification,
} from '../gameAnalysis';
import type { PositionKey } from './positionIdentity';

/**
 * Identity of an engine plus the settings that can change its evaluations.
 * `id` must be stable and unique per loaded engine configuration (engine
 * binary/version, network/weights, and relevant search options). Evaluations
 * from different profile ids, engine ids, versions, or option fingerprints are
 * never compared.
 */
export interface EngineProfile {
  id: string;
  engineId: string;
  name?: string;
  version?: string;
  optionsFingerprint?: string;
}

export interface EngineEvaluation {
  profile: EngineProfile;
  position: PositionKey;
  /** White-POV score, matching the existing analysis data model. */
  score: EvalScore;
  depth?: number;
  nodes?: number;
}

export interface AnalysisPolicy {
  minDepth?: number;
  minNodes?: number;
}

export type ClassificationStatus = 'pending' | 'provisional' | 'evaluated';

export type ClassificationReason =
  | 'missing-before'
  | 'missing-after'
  | 'missing-evaluations'
  | 'position-mismatch'
  | 'profile-mismatch'
  | 'insufficient-depth'
  | 'insufficient-nodes';

export type MoveJudgement = 'good' | Judgement;

export interface MoveReference {
  ply: number;
  color: Color;
  before: PositionKey;
  after: PositionKey;
  san?: string;
  uci?: string;
}

export interface MoveClassificationInput {
  move: MoveReference;
  before?: EngineEvaluation;
  after?: EngineEvaluation;
  policy?: AnalysisPolicy;
}

export interface MoveClassificationResult {
  status: ClassificationStatus;
  /** Undefined only while pending; `good` means no Lichess advice applied. */
  judgement?: MoveJudgement;
  detail?: MoveClassification;
  reason?: ClassificationReason;
  move: MoveReference;
}

const sameProfile = (a: EngineProfile, b: EngineProfile): boolean =>
  a.id === b.id &&
  a.engineId === b.engineId &&
  (a.version ?? '') === (b.version ?? '') &&
  (a.optionsFingerprint ?? '') === (b.optionsFingerprint ?? '');

const policyMiss = (
  before: EngineEvaluation,
  after: EngineEvaluation,
  policy: AnalysisPolicy,
): ClassificationReason | undefined => {
  if (
    policy.minDepth !== undefined &&
    ((before.depth === undefined || before.depth < policy.minDepth) ||
      (after.depth === undefined || after.depth < policy.minDepth))
  ) {
    return 'insufficient-depth';
  }
  if (
    policy.minNodes !== undefined &&
    ((before.nodes === undefined || before.nodes < policy.minNodes) ||
      (after.nodes === undefined || after.nodes < policy.minNodes))
  ) {
    return 'insufficient-nodes';
  }
  return undefined;
};

const missing = (
  move: MoveReference,
  before: EngineEvaluation | undefined,
  after: EngineEvaluation | undefined,
): MoveClassificationResult | undefined => {
  if (!before && !after) return { status: 'pending', move, reason: 'missing-evaluations' };
  if (!before) return { status: 'pending', move, reason: 'missing-before' };
  if (!after) return { status: 'pending', move, reason: 'missing-after' };
  return undefined;
};

export class MoveClassificationService {
  constructor(private readonly defaultPolicy: AnalysisPolicy = {}) {}

  classify(input: MoveClassificationInput): MoveClassificationResult {
    const { move } = input;
    const missingResult = missing(move, input.before, input.after);
    if (missingResult) return missingResult;

    const before = input.before!;
    const after = input.after!;
    if (before.position !== move.before || after.position !== move.after) {
      return { status: 'pending', move, reason: 'position-mismatch' };
    }
    if (!sameProfile(before.profile, after.profile)) {
      return { status: 'pending', move, reason: 'profile-mismatch' };
    }

    const detail = classifyMove(before.score, after.score, move.color);
    const policyReason = policyMiss(before, after, input.policy ?? this.defaultPolicy);
    return {
      status: policyReason ? 'provisional' : 'evaluated',
      judgement: detail?.judgement ?? 'good',
      ...(detail ? { detail } : {}),
      ...(policyReason ? { reason: policyReason } : {}),
      move,
    };
  }

  /** A deeper/new evaluation is a fresh call; results are immutable. */
  recalculate(
    input: MoveClassificationInput,
    before?: EngineEvaluation,
    after?: EngineEvaluation,
  ): MoveClassificationResult {
    return this.classify({ ...input, before: before ?? input.before, after: after ?? input.after });
  }
}

export const moveClassificationService = new MoveClassificationService();
