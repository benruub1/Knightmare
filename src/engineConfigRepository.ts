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
  /** Every option the engine announced during the handshake. */
  options: UciOption[];
}

/**
 * One option an engine announced over UCI, discriminated by `type`.
 *
 * This is the engine's own schema (bounds, defaults, choices), never a user
 * preference. Values displayed as current/saved are layered on separately.
 */
export type UciOption =
  | { name: string; type: 'spin'; default: number; min: number; max: number }
  | { name: string; type: 'check'; default: boolean }
  | { name: string; type: 'combo'; default: string; vars: string[] }
  | { name: string; type: 'string'; default: string }
  | { name: string; type: 'button' };

/** Options announced by the running engine, with the identity they belong to. */
export interface EngineOptionsSnapshot {
  path: string;
  name: string | null;
  author: string | null;
  version: string | null;
  /** False when the running process is not the executable that was expected. */
  pathMatches: boolean;
  options: UciOption[];
  /** Values confirmed applied to the running process ({} until first apply). */
  active: Record<string, string>;
}

/** One explicit user value for a configured engine option. */
export interface EngineOptionValueInput {
  name: string;
  value: string;
}

export interface ConfigureOptionsInput {
  engineId: string;
  expectedPath?: string | null;
  values: EngineOptionValueInput[];
  actions?: string[];
  reset?: boolean;
}

export interface RejectedEngineOption {
  name: string;
  reason: string;
}

/** Outcome of `engine_configure`: saved vs confirmed-active values. */
export interface ConfigureOptionsResult {
  saved: Record<string, string>;
  active: Record<string, string>;
  applied: boolean;
  restarted: boolean;
  rejected: RejectedEngineOption[];
  path: string | null;
  pathMatches: boolean;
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

  /** Explicit Test action: spawn, handshake, report identity and options,
   *  clean up. */
  probe(path: string): Promise<EngineProbe> {
    return this.call('engine_probe', { path }) as Promise<EngineProbe>;
  }

  /** Options announced by the running engine (the process shared with live
   *  analysis), or by the engine selected for the given path. */
  options(expectedPath?: string): Promise<EngineOptionsSnapshot> {
    return this.call('engine_options', {
      expectedPath: expectedPath ?? null,
    }) as Promise<EngineOptionsSnapshot>;
  }

  /** Saved explicit option values for a configured engine (all of them,
   *  including options the engine may not currently announce). */
  getOptions(engineId: string): Promise<EngineOptionValueInput[]> {
    return this.call('db_engine_options_get', { id: engineId }) as Promise<
      EngineOptionValueInput[]
    >;
  }

  /**
   * Persist explicit user values for a configured engine and, when it is the
   * live selected engine, apply them (stopping any search first). The
   * backend validates against the discovered schema and generates every UCI
   * command; this only forwards structured values.
   */
  configureOptions(input: ConfigureOptionsInput): Promise<ConfigureOptionsResult> {
    return this.call('engine_configure', {
      input: {
        engineId: input.engineId,
        expectedPath: input.expectedPath ?? null,
        values: input.values,
        actions: input.actions ?? [],
        reset: input.reset ?? false,
      },
    }) as Promise<ConfigureOptionsResult>;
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
