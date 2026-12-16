// The displayed-analysis selector names the engine profile that produced each
// stored analysis and never offers one whose engine was removed.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { policyFor } from '../src/analysis/analysisPolicy';
import {
  analysisSelectorOptions,
  engineProfileName,
  policyLabel,
} from '../src/analysis/analysisSelection';
import type { AnalysisDataset } from '../src/analysis/analysisDatasetRepository';
import type { EngineProfile } from '../src/analysis/engineProfileRepository';

const profile = (id: string, engineId: string, name: string, version: string | null): EngineProfile => ({
  id,
  engineId,
  engineName: name,
  engineVersion: version,
  engineType: 'stockfish',
  executableRef: `/opt/${engineId}`,
  backend: null,
  networkIdentity: null,
  networkPath: null,
  options: {},
  fingerprint: id,
  metadata: {},
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 1,
  updatedAt: 1,
});

const dataset = (id: string, engineProfileId: string, depth: number): AnalysisDataset => ({
  id,
  gameId: 'game-1',
  engineProfileId,
  label: null,
  policy: { name: 'custom', requestedDepth: depth },
  configurationKey: `${id}-config`,
  status: 'partially-analysed',
  createdAt: 1,
  updatedAt: 1,
  completedAt: null,
  gameRevisionId: 'rev-1',
  identityModel: 'occurrence',
});

const profiles = new Map<string, EngineProfile>([
  ['ep_sf', profile('ep_sf', 'configured:sf', 'Stockfish', '19')],
  ['ep_lc0', profile('ep_lc0', 'configured:lc0', 'Lc0', 'Lc0 v0.31.2')],
  ['ep_gone', profile('ep_gone', 'configured:gone', 'OldFish', '3')],
]);
const profileOf = (id: string): EngineProfile => profiles.get(id)!;
const configured = (engineId: string): boolean =>
  engineId === 'configured:sf' || engineId === 'configured:lc0';

test('profile names show the version once and never just the engine type', () => {
  assert.equal(engineProfileName(profileOf('ep_sf')), 'Stockfish 19');
  assert.equal(engineProfileName(profileOf('ep_lc0')), 'Lc0 v0.31.2');
  assert.equal(
    engineProfileName(profile('ep_x', 'configured:x', 'Stockfish 19', 'Stockfish 19')),
    'Stockfish 19',
    'a version already in the name is not repeated',
  );
  assert.equal(policyLabel(policyFor('standard')), 'depth 20', 'the policy target is named');
  assert.equal(policyLabel({ name: 'custom', requestedTimeMs: 8000 }), '8 s');
});

test('the selector offers only configured profiles and disambiguates duplicates', () => {
  const choices = analysisSelectorOptions(
    [
      dataset('a1', 'ep_sf', 20),
      dataset('a2', 'ep_sf', 20),
      dataset('b1', 'ep_lc0', 15),
      dataset('gone', 'ep_gone', 12),
    ],
    profileOf,
    configured,
  );
  assert.deepEqual(
    choices.map(choice => choice.label),
    ['Stockfish 19 · depth 20', 'Stockfish 19 · depth 20 #2', 'Lc0 v0.31.2 · depth 15'],
    'removed engines disappear and same-profile analyses stay distinguishable',
  );
  assert.deepEqual(choices.map(choice => choice.id), ['a1', 'a2', 'b1']);
});

test('nothing configured leaves no stale choices', () => {
  assert.deepEqual(analysisSelectorOptions([dataset('gone', 'ep_gone', 12)], profileOf, configured), []);
});
