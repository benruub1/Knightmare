// Display choices for stored game analyses. A choice names the engine profile
// that produced the analysis (never the board engine) and its policy, and
// identical labels stay distinguishable.

import type { AnalysisPolicy } from './analysisPolicy';
import type { AnalysisDataset } from './analysisDatasetRepository';
import type { EngineProfile } from './engineProfileRepository';

export interface AnalysisChoice {
  id: string;
  label: string;
}

/** Human label for a search policy: "8 s", "depth 20", "5000 nodes". */
export const policyLabel = (policy: AnalysisPolicy): string => {
  if (policy.requestedTimeMs) return `${policy.requestedTimeMs / 1000} s`;
  if (policy.requestedDepth) return `depth ${policy.requestedDepth}`;
  if (policy.requestedNodes) return `${policy.requestedNodes} nodes`;
  if (policy.minDepth) return `min depth ${policy.minDepth}`;
  return policy.name;
};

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

export const analysisChoiceLabel = (
  analysis: AnalysisDataset,
  profile: EngineProfile,
): string => `${engineProfileName(profile)} · ${policyLabel(analysis.policy)}`;

/**
 * Options for the displayed-analysis selector. Only analyses whose engine is
 * still configured are offered; a removed profile can never leave a stale
 * entry behind. Duplicate labels get a stable numeric suffix.
 */
export const analysisSelectorOptions = (
  analyses: readonly AnalysisDataset[],
  profileOf: (engineProfileId: string) => EngineProfile,
  isConfigured: (engineId: string) => boolean,
): AnalysisChoice[] => {
  const seen = new Map<string, number>();
  const choices: AnalysisChoice[] = [];
  for (const analysis of analyses) {
    const profile = profileOf(analysis.engineProfileId);
    if (!isConfigured(profile.engineId)) continue;
    const base = analysisChoiceLabel(analysis, profile);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    choices.push({ id: analysis.id, label: count > 1 ? `${base} #${count}` : base });
  }
  return choices;
};
