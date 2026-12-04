// Typed frontend access to user-managed external UCI engines.
//
// The backend owns validation, uniqueness, path probing and persistence. This
// module only translates command names and wire shapes; it never guesses an
// engine's identity or constructs a shell command.

import { invoke } from './bridge';

export type EngineAvailabilityStatus =
  | 'available'
  | 'missing-file'
  | 'not-executable'
  | 'not-a-file'
  | 'invalid-path';

export interface EngineConfig {
  id: string;
  displayName: string;
  executablePath: string;
  detectedName: string | null;
  detectedVersion: string | null;
  detectedAuthor: string | null;
  availabilityStatus: EngineAvailabilityStatus;
  availabilityDetail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EngineConfigInput {
  displayName: string;
  executablePath: string;
}

export interface EngineConfigUpdate extends EngineConfigInput {
  id: string;
}

export interface EngineProbe {
  name: string | null;
  version: string | null;
  author: string | null;
}

export type EngineInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const tauriInvoke: EngineInvoke = (command, args) => invoke(command, args);

export class EngineConfigRepository {
  constructor(private readonly call: EngineInvoke = tauriInvoke) {}

  list(): Promise<EngineConfig[]> {
    return this.call('db_engine_list') as Promise<EngineConfig[]>;
  }

  get(id: string): Promise<EngineConfig> {
    return this.call('db_engine_get', { id }) as Promise<EngineConfig>;
  }

  create(input: EngineConfigInput): Promise<EngineConfig> {
    return this.call('db_engine_create', { input }) as Promise<EngineConfig>;
  }

  update(input: EngineConfigUpdate): Promise<EngineConfig> {
    return this.call('db_engine_update', { input }) as Promise<EngineConfig>;
  }

  remove(id: string): Promise<void> {
    return this.call('db_engine_delete', { id }) as Promise<void>;
  }

  /** Re-check filesystem availability; does not run the UCI handshake. */
  check(id: string): Promise<EngineConfig> {
    return this.call('db_engine_check', { id }) as Promise<EngineConfig>;
  }

  /** Explicit Test action: spawn, handshake, report identity, clean up. */
  probe(path: string): Promise<EngineProbe> {
    return this.call('engine_probe', { path }) as Promise<EngineProbe>;
  }

  /** Open the native executable picker; null when the user cancels. */
  browse(): Promise<string | null> {
    return this.call('engine_browse') as Promise<string | null>;
  }

  /** Select a configured executable for live/batch analysis, or clear it to
   *  restore the environment/bundled fallback. */
  selectPath(path: string | null): Promise<void> {
    return this.call('engine_select_path', { path }) as Promise<void>;
  }
}

export const engineConfigRepository = new EngineConfigRepository();
