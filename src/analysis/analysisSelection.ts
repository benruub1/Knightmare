// Display choices for stored game analyses. A choice names the engine profile
// that produced the analysis (never the board engine); the analysis source and
// its time/depth policy are not part of a profile's identity.

import type { AnalysisDataset } from './analysisDatasetRepository';
import type { EngineProfile } from './engineProfileRepository';

export interface AnalysisChoice {
  id: string;
  label: string;
}

/** The profile's own name, with its version when that is not already part of
 *  the name ("Stockfish" + "17" → "Stockfish 17", "Lc0" + "Lc0 v0.31.2" →
 *  "Lc0 v0.31.2"). */
export const engineProfileName = (profile: EngineProfile): string => {
  const name = profile.engineName.trim();
  const version = profile.engineVersion?.trim();
  if (!version) return name || 'Unknown engine';
  if (!name) return version;
  return version.toLowerCase().includes(name.toLowerCase()) ? version : `${name} ${version}`;
};

/**
 * Options for the displayed-analysis selector: exactly one entry per
 * configured engine, named by its engine profile. The policy and the analysis
 * source never appear, and a removed engine can never leave a stale entry.
 */
export const analysisSelectorOptions = (
  analyses: readonly AnalysisDataset[],
  profileOf: (engineProfileId: string) => EngineProfile,
  isConfigured: (engineId: string) => boolean,
): AnalysisChoice[] => {
  const seen = new Set<string>();
  const choices: AnalysisChoice[] = [];
  for (const analysis of analyses) {
    const profile = profileOf(analysis.engineProfileId);
    if (!isConfigured(profile.engineId) || seen.has(profile.engineId)) continue;
    seen.add(profile.engineId);
    choices.push({ id: analysis.id, label: engineProfileName(profile) });
  }
  return choices;
};
