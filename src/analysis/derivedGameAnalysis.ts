// Derived game analysis from accepted Milestone 4 checkpoints. Nothing here
// is attached to editable tree nodes or persisted: classifications, accuracy
// and phase accuracy are always recalculated from the selected dataset.

import {
  buildGameAnalysis,
  type EvalPoint,
  type GameAnalysisResult,
  type MoveAnalysis,
} from '../gameAnalysis';
import type { AnalysisPolicy } from './analysisPolicy';
import type { GameMainline } from './gameAnalysisSource';
import { GamePhaseService } from './gamePhase';
import {
  MoveClassificationService,
  type ClassificationStatus,
  type EngineEvaluation,
  type MoveClassificationResult,
} from './moveClassification';
import type { EngineProfile } from './engineProfileRepository';
import type { EvaluationCheckpoint } from './positionEvaluationRepository';

export interface DerivedAnalysis {
  result: GameAnalysisResult;
  classifications: MoveClassificationResult[];
  acceptedPositions: number;
  totalPositions: number;
}

export interface DerivedAnalysisOptions {
  /** Display completed below-target evaluations as provisional graph points. */
  includeProvisional?: boolean;
  /** Player names from the loaded game, shown instead of White/Black. */
  names?: Partial<Record<'white' | 'black', string>>;
}

const scoreFromCheckpoint = (
  checkpoint: Pick<EvaluationCheckpoint, 'cp' | 'mate'>,
): { cp: number } | { mate: number } | undefined => {
  if (checkpoint.cp !== null && checkpoint.mate === null) return { cp: checkpoint.cp };
  if (checkpoint.mate !== null && checkpoint.cp === null) return { mate: checkpoint.mate };
  return undefined;
};

const evaluationFor = (
  profile: EngineProfile,
  checkpoint: EvaluationCheckpoint | undefined,
): EngineEvaluation | undefined => {
  if (!checkpoint || checkpoint.engineProfileId !== profile.id) return undefined;
  const score = scoreFromCheckpoint(checkpoint);
  if (!score) return undefined;
  return {
    profile: {
      id: profile.id,
      engineId: profile.engineId,
      ...(profile.engineVersion ? { version: profile.engineVersion } : {}),
      optionsFingerprint: profile.fingerprint,
    },
    position: checkpoint.positionKey,
    score,
    depth: checkpoint.depth,
    ...(checkpoint.nodes !== null ? { nodes: checkpoint.nodes } : {}),
  };
};

export class DerivedGameAnalysisService {
  constructor(
    private readonly phases = new GamePhaseService(),
    private readonly classifier = new MoveClassificationService(),
  ) {}

  calculate(
    mainline: GameMainline,
    profile: EngineProfile,
    policy: AnalysisPolicy,
    accepted: ReadonlyMap<string, EvaluationCheckpoint>,
    options: DerivedAnalysisOptions = {},
  ): DerivedAnalysis {
    const positionKeys = new Set(mainline.positions.map(position => position.positionKey));
    const usable = new Map<string, EvaluationCheckpoint>();
    for (const [key, checkpoint] of accepted) {
      if (!positionKeys.has(key)) continue;
      if (checkpoint.engineProfileId !== profile.id) continue;
      if (checkpoint.acceptance === 'rejected') continue;
      if (!checkpoint.searchCompleted && !options.includeProvisional) continue;
      if (!options.includeProvisional && !checkpoint.isAccepted) continue;
      if (!scoreFromCheckpoint(checkpoint)) continue;
      usable.set(key, checkpoint);
    }

    const points: EvalPoint[] = [];
    for (const position of mainline.positions) {
      const checkpoint = usable.get(position.positionKey);
      const score = checkpoint ? scoreFromCheckpoint(checkpoint) : undefined;
      if (!checkpoint || !score) continue;
      points.push({
        ply: position.ply,
        score,
        depth: checkpoint.depth,
        ...(checkpoint.nodes !== null ? { nodes: checkpoint.nodes } : {}),
        ...(checkpoint.timeMs !== null ? { timeMs: checkpoint.timeMs } : {}),
        ...(checkpoint.pv.length ? { pv: checkpoint.pv } : {}),
        source: 'engine',
      });
    }

    const division = this.phases.detect(mainline.positions);
    const complete = usable.size === positionKeys.size;
    const result = buildGameAnalysis({
      startPly: mainline.startPly,
      startColor: mainline.startColor,
      positions: points,
      moves: mainline.moves,
      division,
      ...(options.names ? { names: options.names } : {}),
      source: points.length === 0 ? 'none' : 'engine',
      status: complete ? 'complete' : usable.size > 0 ? 'partial' : 'empty',
    });

    const depthTargets = [policy.minDepth, policy.requestedDepth].filter(
      (value): value is number => value !== undefined && value !== null && value > 0,
    );
    const classificationPolicy = {
      ...(depthTargets.length ? { minDepth: Math.max(...depthTargets) } : {}),
      ...(policy.requestedNodes !== undefined && policy.requestedNodes !== null
        ? { minNodes: policy.requestedNodes }
        : {}),
    };
    const classifications: MoveClassificationResult[] = mainline.moves.map(move => {
      const before = evaluationFor(profile, usable.get(move.beforePositionKey));
      const after = evaluationFor(profile, usable.get(move.afterPositionKey));
      return this.classifier.classify({
        move: {
          ply: move.ply,
          color: move.color,
          before: move.beforePositionKey,
          after: move.afterPositionKey,
          ...(move.san ? { san: move.san } : {}),
        },
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        policy: classificationPolicy,
      });
    });

    const byPly = new Map<number, MoveClassificationResult>(
      classifications.map(classification => [classification.move.ply, classification]),
    );
    for (const move of result.moves) {
      this.attachStatus(move, byPly.get(move.ply));
    }
    return {
      result,
      classifications,
      acceptedPositions: usable.size,
      totalPositions: positionKeys.size,
    };
  }

  private attachStatus(
    move: MoveAnalysis,
    classification: MoveClassificationResult | undefined,
  ): void {
    if (!classification) return;
    move.classificationStatus = classification.status;
    if (classification.reason) move.classificationReason = classification.reason;
    else delete move.classificationReason;
  }

}

export const derivedGameAnalysisService = new DerivedGameAnalysisService();

export const classificationStatusOf = (
  analysis: DerivedAnalysis,
  ply: number,
): ClassificationStatus | undefined =>
  analysis.classifications.find(item => item.move.ply === ply)?.status;
