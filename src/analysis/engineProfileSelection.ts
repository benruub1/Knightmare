// Selection helpers for registered analysis profiles. A configured engine's
// executable path is part of its profile identity: editing the path leaves old
// profiles intact for their saved analyses, but they must never be picked for
// the newly configured executable.

import type { EngineDef } from '../settings';
import type { EngineProfile } from './engineProfileRepository';

const normalizeExecutablePath = (raw: string): string => {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed.length <= 1) return trimmed;
  return trimmed.replace(/\/+$/, '');
};

/** Compare executable paths the same way the selected definition spells them,
 *  ignoring trailing separators and Windows/POSIX separator mixups. Empty paths
 *  never match: an unknown executable cannot vouch for a profile. */
export const executablePathsMatch = (left: string, right: string): boolean => {
  const a = normalizeExecutablePath(left);
  const b = normalizeExecutablePath(right);
  return a.length > 0 && b.length > 0 && a === b;
};

/** Whether a profile's executable still belongs to this engine definition.
 *  Built-in definitions without an executable path keep the historical
 *  type/registry matching behavior. */
export const profileExecutableMatchesEngine = (
  profile: EngineProfile,
  def: EngineDef,
): boolean => {
  if (!def.executablePath) return true;
  return executablePathsMatch(profile.executableRef, def.executablePath);
};

/** Whether a profile is both owned by this engine definition and matches its
 *  current executable path. */
export const profileMatchesEngine = (
  profile: EngineProfile,
  def: EngineDef,
): boolean =>
  profile.engineId === def.id && profileExecutableMatchesEngine(profile, def);

/** Best stored profile for one engine, preferring the last explicit choice.
 *  Profiles for an older executable path are ignored so a path edit cannot
 *  select a profile the backend will reject as an executable mismatch. */
export const chooseProfileCandidate = (
  profiles: readonly EngineProfile[],
  def: EngineDef,
  storedId: string | null,
): EngineProfile | undefined => {
  const candidates = profiles.filter(item => profileMatchesEngine(item, def));
  const fallbacks =
    def.engineType === 'custom'
      ? []
      : profiles.filter(
          item =>
            item.engineId !== def.id &&
            item.engineType === def.engineType &&
            profileExecutableMatchesEngine(item, def),
        );
  return (
    candidates.find(item => item.id === storedId) ??
    fallbacks.find(item => item.id === storedId) ??
    candidates[0] ??
    fallbacks[0]
  );
};
