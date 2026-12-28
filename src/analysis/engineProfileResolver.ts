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

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Is `expected` a version token of `actual`? Compared on token boundaries so
 *  a digit inside the engine name ("Lc0") never stands in for the version,
 *  and "17" does not match "17.1" or "117". */
const versionMatches = (expected: string, actual: string | null): boolean => {
  if (!actual) return false;
  const want = expected.trim().toLowerCase();
  if (!want) return false;
  return new RegExp(`(^|[^0-9.])${escapeRegExp(want)}([^0-9.]|$)`).test(
    actual.toLowerCase(),
  );
};

/** Option keys (lowercased, as profiles store them) that never identify an
 *  evaluation: resource tuning plus presentation/search limits. Mirrors the
 *  backend's profile normalization in `db/engine_profiles.rs`. */
const PRESENTATION_OR_RESOURCE_OPTIONS = new Set([
  'multipv',
  'multiplelines',
  'multiplearrows',
  'showlines',
  'showarrows',
  'lines',
  'arrows',
  'depth',
  'movetime',
  'nodes',
  'searchmoves',
  'wtime',
  'btime',
  'winc',
  'binc',
  'movestogo',
  'infinite',
  'ponder',
  'threads',
  'threadcount',
  'hash',
  'hashsize',
  'ramlimit',
  'ramlimitmb',
  'memory',
  'memorymb',
  'ram',
  'ramsize',
  'cpucores',
  'cores',
]);

const isPresentationOrResourceOption = (key: string): boolean =>
  PRESENTATION_OR_RESOURCE_OPTIONS.has(key.trim().toLowerCase());

interface EngineOptionsSnapshotLike {
  pathMatches: boolean;
  options: Array<{ name: string; type: string; default?: unknown }>;
  active: Record<string, string>;
}

export class EngineProfileResolver {
  constructor(
    private readonly profiles: ProfileRepositoryPort,
    private readonly identity: EngineIdentityClient,
  ) {}

  /**
   * Effective option values the live process will run for this profile:
   * engine defaults overlaid with confirmed active values. For a configured
   * engine the saved values are applied first (the configure command is
   * idempotent), so a freshly spawned process reports the user's settings
   * rather than defaults. Returns null when the snapshot cannot be read;
   * callers then fall back to the stored profile options.
   */
  private async effectiveOptions(
    profile: EngineProfile,
  ): Promise<Record<string, string> | null> {
    try {
      const snapshot = await invoke<EngineOptionsSnapshotLike>('engine_options', {
        expectedPath: profile.executableRef,
      });
      if (!snapshot.pathMatches) return null;
      const effective: Record<string, string> = {};
      for (const option of snapshot.options) {
        if (option.type !== 'button' && option.default !== undefined) {
          effective[option.name.toLowerCase()] = String(option.default);
        }
      }
      for (const [name, value] of Object.entries(snapshot.active ?? {})) {
        effective[name.toLowerCase()] = value;
      }
      const configured = /^configured:(.+)$/.exec(profile.engineId);
      if (configured) {
        const saved = await invoke<Array<{ name: string; value: string }>>(
          'db_engine_options_get',
          { id: configured[1] },
        );
        const result = await invoke<{ active: Record<string, string>; applied: boolean }>(
          'engine_configure',
          {
            input: {
              engineId: configured[1],
              expectedPath: profile.executableRef,
              values: saved,
              actions: [],
              reset: false,
            },
          },
        );
        if (result.applied) {
          for (const [name, value] of Object.entries(result.active)) {
            effective[name.toLowerCase()] = value;
          }
        }
      }
      return effective;
    } catch {
      return null;
    }
  }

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

    // The engine process is a generic UCI engine: Stockfish, Leela, or any
    // configured UCI executable. Only checks that are specific to one engine
    // family may be conditional on its type.
    const runtime = await this.identity.get(profile.executableRef);
    if (!runtime.pathMatches) {
      throw new EngineResolutionError(
        'executable-mismatch',
        'configured engine executable does not match the running engine process',
        `profile: ${profile.executableRef}; running: ${runtime.path}`,
      );
    }
    // A pinned version must agree with the live process; an unpinned profile
    // is identified by its executable path alone.
    if (profile.engineVersion && !versionMatches(profile.engineVersion, runtime.name)) {
      throw new EngineResolutionError(
        'version-mismatch',
        'running engine version does not match the configured profile',
        `profile: ${profile.engineVersion}; running: ${runtime.name ?? 'unknown'}`,
      );
    }
    if (
      profile.engineType === 'stockfish' &&
      (profile.backend || profile.networkIdentity || profile.networkPath)
    ) {
      throw new EngineResolutionError(
        'unsupported-engine',
        'backend/network identity is not verifiable for the current Stockfish process',
      );
    }

    // Verify evaluation-affecting options against what the process will
    // actually run (engine defaults overlaid with confirmed active values,
    // after applying this configured engine's saved values). Resource
    // options (threads/hash — already excluded from profile fingerprints)
    // and presentation/search-limit options (MultiPV, lines, ...) do not
    // identify an evaluation, so they are not compared. When the live
    // snapshot cannot be read, fall back to the stored profile options.
    const effective = await this.effectiveOptions(profile);
    if (effective) {
      const mismatched = Object.entries(profile.options)
        .filter(([key]) => !isPresentationOrResourceOption(key))
        .filter(([key, value]) => effective[key.toLowerCase()] !== value)
        .map(([key]) => key);
      if (mismatched.length > 0) {
        throw new EngineResolutionError(
          'identity-mismatch',
          'running engine options do not match the configured profile',
          mismatched.join(', '),
        );
      }
    }

    // The version comparison above is against the live UCI identity. Pass the
    // stored representation to the Milestone 4 observation path so a profile
    // such as "17" is not rejected merely because UCI reports "Stockfish 17".
    const observation: EngineObservation = {
      engineVersion: profile.engineVersion ?? runtime.name,
      backend: null,
      networkIdentity: null,
      options: effective ?? profile.options,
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
      hashMb: integerOption(profile.options, 'hash', 16, 0, 100_000_000),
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

const effectiveHash = (settings: EngineSettings): number => {
  const rounded = Math.round(settings.hashMb);
  if (!Number.isFinite(rounded) || rounded < 0) return 16;
  // Lc0's RamLimitMb uses 0 for "unlimited"; keep it rather than forcing 16 MB.
  return rounded === 0 ? 0 : Math.max(16, rounded);
};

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
    // Configuration (threads/hash) belongs to runtime tuning, not identity.
    fingerprint: `builtin:${def.id}:${runtime?.name ?? 'unknown'}`,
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
    // The profile identity is the engine named by the profile id, captured
    // when the analysis starts. The live board selection may have moved on
    // since (another engine can be selected for the board), so it is only
    // used for settings while it still refers to this engine.
    const live = this.settings();
    const settings: EngineSettings =
      live.engineId === def.id
        ? live
        : { ...live, engineId: def.id, threads: 1, hashMb: 16 };
    let runtime: EngineRuntimeIdentity;
    try {
      runtime = await this.identity.get(def.executablePath ?? '');
    } catch (error) {
      throw new EngineResolutionError(
        'profile-unavailable',
        'the selected engine is not reachable',
        String(error),
      );
    }
    if (!runtime.pathMatches) {
      throw new EngineResolutionError(
        'executable-mismatch',
        `the analysis engine is not the running engine process: ${def.label}`,
        `running: ${runtime.path}`,
      );
    }
    return {
      profile: builtinEngineProfile(def, settings, runtime),
      threads: effectiveThreads(settings),
      hashMb: effectiveHash(settings),
    };
  }
}
