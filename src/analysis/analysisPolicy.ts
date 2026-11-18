// Analysis policy is stored with the dataset and is independent of engine
// strength claims. Depth targets are initial configurable goals, not promises
// of equivalent strength between Stockfish, Lc0, or custom engines.

export type AnalysisPolicyName = 'quick' | 'standard' | 'deep' | 'custom';

export interface AnalysisPolicy {
  name: AnalysisPolicyName;
  requestedDepth?: number | null;
  requestedTimeMs?: number | null;
  requestedNodes?: number | null;
  minDepth?: number | null;
}

export const ANALYSIS_POLICIES: Record<'quick' | 'standard' | 'deep', AnalysisPolicy> = {
  quick: { name: 'quick', requestedDepth: 14 },
  standard: { name: 'standard', requestedDepth: 20 },
  deep: { name: 'deep', requestedDepth: 26 },
};

export const policyFor = (
  preset: 'quick' | 'standard' | 'deep',
  overrides: Partial<AnalysisPolicy> = {},
): AnalysisPolicy => ({ ...ANALYSIS_POLICIES[preset], ...overrides });
