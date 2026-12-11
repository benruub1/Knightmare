// Typed access to independent analysis datasets. A dataset owns one game, one
// engine profile, and one policy; creation never overwrites another profile's
// results and same-configuration requests are idempotent unless forceNew.

import { invoke } from '../bridge';

import type { AnalysisInvoke } from './engineProfileRepository';
import type { AnalysisPolicy } from './analysisPolicy';

export type AnalysisStatus =
  | 'not-started'
  | 'queued'
  | 'running'
  | 'partially-analysed'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'stale';

export interface AnalysisDatasetInput {
  gameId: string;
  engineProfileId: string;
  policy: AnalysisPolicy;
  label?: string | null;
  forceNew?: boolean;
}

export interface AnalysisDataset {
  id: string;
  gameId: string;
  engineProfileId: string;
  label: string | null;
  policy: AnalysisPolicy;
  configurationKey: string;
  status: AnalysisStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /** Set for occurrence analyses; null for legacy position-keyed datasets. */
  gameRevisionId?: string | null;
  identityModel?: 'legacy' | 'occurrence';
}

const tauriInvoke: AnalysisInvoke = (command, args) => invoke(command, args);

export class AnalysisDatasetRepository {
  constructor(private readonly invoke: AnalysisInvoke = tauriInvoke) {}

  private call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return this.invoke(command, args) as Promise<T>;
  }

  create(input: AnalysisDatasetInput): Promise<AnalysisDataset> {
    return this.call('db_analysis_dataset_create', {
      input: {
        ...input,
        label: input.label ?? null,
        forceNew: input.forceNew ?? false,
      },
    });
  }

  get(id: string): Promise<AnalysisDataset> {
    return this.call('db_analysis_dataset_get', { id });
  }

  listForGame(gameId: string): Promise<AnalysisDataset[]> {
    return this.call('db_analysis_dataset_list', { gameId });
  }

  listForProfile(engineProfileId: string): Promise<AnalysisDataset[]> {
    return this.call('db_analysis_dataset_list_for_profile', { engineProfileId });
  }

  listIncomplete(): Promise<AnalysisDataset[]> {
    return this.call('db_analysis_dataset_incomplete');
  }

  updateStatus(id: string, status: AnalysisStatus): Promise<AnalysisDataset> {
    return this.call('db_analysis_dataset_update_status', { input: { id, status } });
  }

  delete(id: string): Promise<void> {
    return this.call('db_analysis_dataset_delete', { id });
  }
}

export const analysisDatasetRepository = new AnalysisDatasetRepository();
