// The displayed-analysis selector names the engine profile that produced each
// stored analysis and never offers one whose engine was removed.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  analysisSelectorOptions,
  engineProfileName,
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
});

test('the selector has one entry per configured engine, named by profile', () => {
  const choices = analysisSelectorOptions(
    [
      dataset('a1', 'ep_sf', 20),
      dataset('a2', 'ep_sf', 30),
      dataset('b1', 'ep_lc0', 15),
      dataset('gone', 'ep_gone', 12),
    ],
    profileOf,
    configured,
  );
  assert.deepEqual(
    choices.map(choice => choice.label),
    ['Stockfish 19', 'Lc0 v0.31.2'],
    'no policy, no source, no removed engine',
  );
  assert.deepEqual(choices.map(choice => choice.id), ['a1', 'b1'], 'the newest per engine wins');
});

test('nothing configured leaves no stale choices', () => {
  assert.deepEqual(analysisSelectorOptions([dataset('gone', 'ep_gone', 12)], profileOf, configured), []);
});
