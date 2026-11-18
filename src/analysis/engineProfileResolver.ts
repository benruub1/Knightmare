// Resolve a registered analysis profile against the actual engine process.
// This never discovers or registers engines: it only accepts a profile id
// that already exists in Milestone 4 storage.

import { invoke } from '../bridge';

import type { EngineSettings } from '../engineClient';
import { ENGINE_REGISTRY, type EngineDef } from '../settings';
import type {
  EngineObservation,
  EngineProfile,
  EngineProfileRepository,
} from './engineProfileRepository';

export interface EngineRuntimeIdentity {
  path: string;
  name: string | null;
  author: string | null;
  pathMatches: boolean;
}

export interface EngineIdentityClient {
  get(expectedPath: string): Promise<EngineRuntimeIdentity>;
}

export type ProfileRepositoryPort = Pick<
  EngineProfileRepository,
  'get' | 'checkAvailability' | 'observe'
>;

export class TauriEngineIdentityClient implements EngineIdentityClient {
  async get(expectedPath: string): Promise<EngineRuntimeIdentity> {
    return invoke<EngineRuntimeIdentity>('engine_identity', { expectedPath });
  }
}

export interface ResolvedEngineProfile {
  profile: EngineProfile;
  threads: number;
  hashMb: number;
}

export type EngineResolutionErrorCode =
  | 'profile-not-found'
  | 'profile-unavailable'
  | 'executable-mismatch'
  | 'unsupported-engine'
  | 'version-mismatch'
  | 'identity-mismatch'
  | 'unsupported-option';

export class EngineResolutionError extends Error {
  constructor(
    public readonly code: EngineResolutionErrorCode,
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = 'EngineResolutionError';
  }
}

const integerOption = (
  options: Record<string, string>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  const raw = options[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new EngineResolutionError(
      'identity-mismatch',
      `engine profile option ${name} must be an integer in ${min}..${max}`,
    );
  }
  return value;
};

const versionToken = (value: string): string =>
  value.match(/\d+(?:\.\d+)*/)?.[0] ?? value.trim().toLowerCase();

const versionMatches = (expected: string, actual: string | null): boolean => {
  if (!actual) return false;
  return versionToken(expected) === versionToken(actual);
};

export class EngineProfileResolver {
  constructor(
    private readonly profiles: ProfileRepositoryPort,
    private readonly identity: EngineIdentityClient,
  ) {}

  async resolve(profileId: string): Promise<ResolvedEngineProfile> {
    let profile: EngineProfile;
    try {
      profile = await this.profiles.get(profileId);
    } catch (error) {
      throw new EngineResolutionError(
        'profile-not-found',
        `engine profile not found: ${profileId}`,
        String(error),
      );
    }

    const checked = await this.profiles.checkAvailability(profile.id);
    if (checked.availabilityStatus !== 'available') {
      throw new EngineResolutionError(
        'profile-unavailable',
        `engine profile is not available: ${checked.availabilityStatus}`,
        checked.availabilityDetail ?? undefined,
      );
    }

    if (profile.engineType !== 'stockfish') {
      throw new EngineResolutionError(
        'unsupported-engine',
        'the current engine process supports registered Stockfish profiles only',
        `engine type: ${profile.engineType}`,
      );
    }

    const runtime = await this.identity.get(profile.executableRef);
    if (!runtime.pathMatches) {
      throw new EngineResolutionError(
        'executable-mismatch',
        'configured engine executable does not match the running engine process',
        `profile: ${profile.executableRef}; running: ${runtime.path}`,
      );
    }
    if (!profile.engineVersion) {
      throw new EngineResolutionError(
        'version-mismatch',
        'engine profile does not pin an engine version',
      );
    }
    if (!versionMatches(profile.engineVersion, runtime.name)) {
      throw new EngineResolutionError(
        'version-mismatch',
        'running engine version does not match the configured profile',
        `profile: ${profile.engineVersion}; running: ${runtime.name ?? 'unknown'}`,
      );
    }
    if (profile.backend || profile.networkIdentity || profile.networkPath) {
      throw new EngineResolutionError(
        'unsupported-engine',
        'backend/network identity is not verifiable for the current Stockfish process',
      );
    }

    const unsupported = Object.keys(profile.options).filter(
      option => option !== 'threads' && option !== 'hash',
    );
    if (unsupported.length > 0) {
      throw new EngineResolutionError(
        'unsupported-option',
        'the current engine process cannot verify all configured options',
        unsupported.join(', '),
      );
    }

    // The version comparison above is against the live UCI identity. Pass the
    // stored representation to the Milestone 4 observation path so a profile
    // such as "17" is not rejected merely because UCI reports "Stockfish 17".
    const observation: EngineObservation = {
      engineVersion: profile.engineVersion ?? runtime.name,
      backend: null,
      networkIdentity: null,
      options: profile.options,
    };
    const observed = await this.profiles.observe(profile.id, observation);
    if (observed.availabilityStatus !== 'available') {
      throw new EngineResolutionError(
        'identity-mismatch',
        `engine identity check failed: ${observed.availabilityStatus}`,
        observed.availabilityDetail ?? undefined,
      );
    }

    return {
      profile: observed,
      threads: integerOption(profile.options, 'threads', 1, 1, 1024),
      hashMb: integerOption(profile.options, 'hash', 16, 16, 2048),
    };
  }
}


/** Game analysis profiles for the engines exposed by normal engine settings.
 * They are derived from the central registry and the live engine identity, so
 * an available engine never needs a second registration just for analysis. */
export const BUILTIN_PROFILE_PREFIX = 'builtin:';

export const builtinEngineProfileId = (engineId: string): string =>
  `${BUILTIN_PROFILE_PREFIX}${engineId}`;

export const isBuiltinEngineProfileId = (profileId: string): boolean =>
  profileId.startsWith(BUILTIN_PROFILE_PREFIX);

const effectiveThreads = (settings: EngineSettings): number =>
  Math.max(1, Math.round(settings.threads));

const effectiveHash = (settings: EngineSettings): number =>
  Math.max(16, Math.round(settings.hashMb));

export const builtinEngineProfile = (
  def: EngineDef,
  settings: EngineSettings,
  runtime?: EngineRuntimeIdentity,
): EngineProfile => {
  const threads = effectiveThreads(settings);
  const hashMb = effectiveHash(settings);
  return {
    id: builtinEngineProfileId(def.id),
    engineId: def.id,
    engineName: def.label,
    engineVersion: runtime?.name ?? null,
    engineType: def.engineType,
    executableRef: runtime?.path ?? '',
    backend: null,
    networkIdentity: null,
    networkPath: null,
    options: { threads: String(threads), hash: String(hashMb) },
    fingerprint: `builtin:${def.id}:${runtime?.name ?? 'unknown'}:${threads}:${hashMb}`,
    metadata: { builtin: true },
    availabilityStatus: 'available',
    availabilityDetail: null,
    createdAt: 0,
    updatedAt: 0,
  };
};

export class BuiltinEngineProfileResolver {
  constructor(
    private readonly settings: () => EngineSettings,
    private readonly identity: EngineIdentityClient,
  ) {}

  async resolve(profileId: string): Promise<ResolvedEngineProfile> {
    const engineId = profileId.slice(BUILTIN_PROFILE_PREFIX.length);
    const def = ENGINE_REGISTRY.find(item => item.id === engineId);
    if (!def) {
      throw new EngineResolutionError(
        'profile-not-found',
        `engine is not available: ${engineId}`,
      );
    }
    const settings = this.settings();
    if (settings.engineId !== def.id) {
      throw new EngineResolutionError(
        'profile-unavailable',
        `engine selection changed while analysis was starting: ${settings.engineId}`,
      );
    }
    let runtime: EngineRuntimeIdentity;
    try {
      runtime = await this.identity.get('');
    } catch (error) {
      throw new EngineResolutionError(
        'profile-unavailable',
        'the selected engine is not reachable',
        String(error),
      );
    }
    return {
      profile: builtinEngineProfile(def, settings, runtime),
      threads: effectiveThreads(settings),
      hashMb: effectiveHash(settings),
    };
  }
}
