// Typed frontend access to configured engine profiles. Profiles are only ever
// created through register(); there is deliberately no discovery method here,
// so a found executable cannot silently become a selectable analysis engine.

import { invoke } from '../bridge';

export type EngineType = 'stockfish' | 'lc0' | 'custom';

export type AvailabilityStatus =
  | 'unknown'
  | 'available'
  | 'missing-executable'
  | 'missing-network'
  | 'version-mismatch'
  | 'configuration-mismatch'
  | 'unavailable';

export interface EngineProfileInput {
  engineId: string;
  engineName: string;
  engineVersion?: string | null;
  engineType: EngineType;
  executableRef: string;
  backend?: string | null;
  networkIdentity?: string | null;
  networkPath?: string | null;
  options?: Record<string, string>;
  metadata?: unknown;
}

export interface EngineProfile {
  id: string;
  engineId: string;
  engineName: string;
  engineVersion: string | null;
  engineType: EngineType;
  executableRef: string;
  backend: string | null;
  networkIdentity: string | null;
  networkPath: string | null;
  options: Record<string, string>;
  fingerprint: string;
  metadata: unknown;
  availabilityStatus: AvailabilityStatus;
  availabilityDetail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EngineProfileMetadataInput {
  id: string;
  engineName?: string;
  metadata?: unknown;
}

export interface EngineObservation {
  engineVersion?: string | null;
  backend?: string | null;
  networkIdentity?: string | null;
  options?: Record<string, string>;
}

export type AnalysisInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const tauriInvoke: AnalysisInvoke = (command, args) => invoke(command, args);

export class EngineProfileRepository {
  constructor(private readonly invoke: AnalysisInvoke = tauriInvoke) {}

  private call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return this.invoke(command, args) as Promise<T>;
  }

  register(input: EngineProfileInput): Promise<EngineProfile> {
    return this.call('db_engine_profile_register', { input });
  }

  list(): Promise<EngineProfile[]> {
    return this.call('db_engine_profile_list');
  }

  get(id: string): Promise<EngineProfile> {
    return this.call('db_engine_profile_get', { id });
  }

  updateMetadata(input: EngineProfileMetadataInput): Promise<EngineProfile> {
    return this.call('db_engine_profile_update_metadata', { input });
  }

  /** Re-checks the configured executable/network. Database presence alone is
   *  never treated as availability. */
  checkAvailability(id: string): Promise<EngineProfile> {
    return this.call('db_engine_profile_check', { id });
  }

  /** The future engine manager reports the loaded engine's real identity here;
   *  a version/options/network change becomes a mismatch, never a silent swap. */
  observe(id: string, observation: EngineObservation): Promise<EngineProfile> {
    return this.call('db_engine_profile_observe', { id, observation });
  }

  /** Configured profiles whose configured engine is currently available.
   *  Newly discovered/unregistered executables never appear in this list. */
  async listSelectable(): Promise<EngineProfile[]> {
    const profiles = await this.list();
    const checked = await Promise.all(profiles.map(profile => this.checkAvailability(profile.id)));
    return checked.filter(profile => profile.availabilityStatus === 'available');
  }
}

export const engineProfileRepository = new EngineProfileRepository();
