// Typed access to occurrence-based analysis persistence.
//
// An analysis belongs to one exact main-line revision (starting FEN plus
// ordered UCI moves). Evaluations are identified by analysis + ply; FEN and
// position keys travel along only as diagnostics. Saves are explicit and
// atomic, and legacy position-keyed analyses are returned separately through
// `legacyCheckpoints` so the two models can never be merged by accident.

import { invoke } from '../bridge';
import type { Game, GameInput } from '../libraryDb';

import type { AnalysisDataset, AnalysisStatus } from './analysisDatasetRepository';
import type { AnalysisInvoke } from './engineProfileRepository';
import type { AnalysisPolicy } from './analysisPolicy';
import type { CheckpointAcceptance, EvaluationCheckpoint } from './positionEvaluationRepository';

export interface GameRevisionInput {
  startFen: string;
  moves: string[];
}

export interface GameRevision {
  id: string;
  gameId: string;
  revisionKey: string;
  startFen: string;
  moves: string[];
  createdAt: number;
}

export interface OccurrenceCheckpointInput {
  ply: number;
  fen: string;
  positionKey: string;
  cp?: number | null;
  mate?: number | null;
  depth: number;
  selDepth?: number | null;
  nodes?: number | null;
  timeMs?: number | null;
  multipv?: number | null;
  bestmove?: string | null;
  pv?: string[];
  searchCompleted: boolean;
}

export interface NewGameAnalysisInput {
  engineProfileId: string;
  label?: string | null;
  policy: AnalysisPolicy;
  checkpoints?: OccurrenceCheckpointInput[];
}

export interface GameAnalysisSaveInput {
  gameId?: string | null;
  game: GameInput;
  /** Board orientation of the manual save; absent preserves the stored one. */
  orientation?: 'white' | 'black' | null;
  providerId?: string | null;
  classification?: string | null;
  provider?: string | null;
  collectionIds?: string[] | null;
  revision: GameRevisionInput;
  analyses?: NewGameAnalysisInput[];
}

export interface GameAnalysisSaveResult {
  game: Game;
  revision: GameRevision;
  analyses: AnalysisDataset[];
  reusedCheckpoints: number;
}

export interface OccurrenceEvaluationCheckpoint {
  id: string;
  analysisId: string;
  positionId: string;
  gameId: string;
  engineProfileId: string;
  ply: number;
  fen: string;
  positionKey: string;
  cp: number | null;
  mate: number | null;
  perspective: 'white';
  depth: number;
  selDepth: number | null;
  nodes: number | null;
  timeMs: number | null;
  multipv: number;
  bestmove: string | null;
  pv: string[];
  searchCompleted: boolean;
  acceptance: CheckpointAcceptance;
  acceptanceReason: string | null;
  reusedFromCheckpointId: string | null;
  isLatest: boolean;
  isAccepted: boolean;
  createdAt: number;
}

export interface SelectedGameAnalysis {
  analysis: AnalysisDataset;
  revision: GameRevision | null;
  /** Ply-keyed rows. Empty for a legacy analysis. */
  checkpoints: OccurrenceEvaluationCheckpoint[];
  /** Position-keyed compatibility rows. Empty for an occurrence analysis. */
  legacyCheckpoints: EvaluationCheckpoint[];
}

export interface GameAnalysesBundle {
  game: Game;
  revisions: GameRevision[];
  analyses: AnalysisDataset[];
}

export interface ReusablePrefixInput {
  gameId: string;
  engineProfileId: string;
  startFen: string;
  moves: string[];
}

export interface ReusableAnalysisPrefix {
  sourceAnalysisId: string | null;
  sourceRevisionId: string | null;
  commonPrefixMoves: number;
  checkpoints: OccurrenceEvaluationCheckpoint[];
}

/** Status helper shared by callers that only need a coarse saved state. */
export function occurrenceAnalysisStatus(
  completedPlies: number,
  totalPositions: number,
): AnalysisStatus {
  if (completedPlies <= 0) return 'not-started';
  if (completedPlies >= totalPositions) return 'completed';
  return 'partially-analysed';
}

const tauriInvoke: AnalysisInvoke = (command, args) => invoke(command, args);

export class OccurrenceAnalysisRepository {
  constructor(private readonly invoke: AnalysisInvoke = tauriInvoke) {}

  private call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return this.invoke(command, args) as Promise<T>;
  }

  save(input: GameAnalysisSaveInput): Promise<GameAnalysisSaveResult> {
    return this.call('db_game_analysis_save', {
      input: {
        ...input,
        gameId: input.gameId ?? null,
        providerId: input.providerId ?? null,
        classification: input.classification ?? null,
        provider: input.provider ?? null,
        collectionIds: input.collectionIds ?? null,
        analyses: input.analyses ?? [],
      },
    });
  }

  loadGame(gameId: string): Promise<GameAnalysesBundle> {
    return this.call('db_game_analyses_load', { gameId });
  }

  loadSelected(analysisId: string): Promise<SelectedGameAnalysis> {
    return this.call('db_game_analysis_load', { analysisId });
  }

  reusablePrefix(input: ReusablePrefixInput): Promise<ReusableAnalysisPrefix> {
    return this.call('db_game_analysis_reusable_prefix', { input });
  }
}

export const occurrenceAnalysisRepository = new OccurrenceAnalysisRepository();
