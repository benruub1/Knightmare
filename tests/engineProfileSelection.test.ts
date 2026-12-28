import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EngineProfile } from '../src/analysis/engineProfileRepository';
import {
  chooseProfileCandidate,
  executablePathsMatch,
  profileMatchesEngine,
} from '../src/analysis/engineProfileSelection';
import type { EngineDef } from '../src/settings';

const profile = (overrides: Partial<EngineProfile> = {}): EngineProfile => ({
  id: 'ep_old',
  engineId: 'configured:engine-1',
  engineName: 'TestFish 19',
  engineVersion: 'TestFish 19',
  engineType: 'custom',
  executableRef: '/opt/old/testfish',
  backend: null,
  networkIdentity: null,
  networkPath: null,
  options: {},
  fingerprint: 'old',
  metadata: { builtin: true },
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const def: EngineDef = {
  id: 'configured:engine-1',
  label: 'TestFish 19',
  engineType: 'custom',
  executablePath: '/opt/new/testfish',
};

test('executable path matching ignores separators and trailing slashes only', () => {
  assert.equal(executablePathsMatch('/opt/testfish', '/opt/testfish/'), true);
  assert.equal(executablePathsMatch('C:\\Engines\\testfish.exe', 'C:/Engines/testfish.exe'), true);
  assert.equal(executablePathsMatch('/opt/testfish', '/opt/other/testfish'), false);
  assert.equal(executablePathsMatch('', ''), false);
  assert.equal(executablePathsMatch('  ', '/opt/testfish'), false);
});

test('a profile must own the engine and match its current executable path', () => {
  assert.equal(profileMatchesEngine(profile({ executableRef: '/opt/new/testfish' }), def), true);
  assert.equal(profileMatchesEngine(profile(), def), false, 'edited executable path is a new identity');
  assert.equal(
    profileMatchesEngine(profile({ engineId: 'configured:other' }), def),
    false,
    'another configured engine never stands in for this one',
  );
});

test('candidate selection skips profiles left behind by an edited executable path', () => {
  const oldPath = profile({ id: 'ep_old', executableRef: '/opt/old/testfish' });
  const newPath = profile({ id: 'ep_new', executableRef: '/opt/new/testfish' });
  const unrelated = profile({
    id: 'ep_other',
    engineId: 'configured:engine-2',
    executableRef: '/opt/new/testfish',
  });

  // Even a stored explicit choice for the old path is ignored once the engine
  // points at a new executable.
  assert.equal(
    chooseProfileCandidate([oldPath, newPath, unrelated], def, 'ep_old')?.id,
    'ep_new',
  );
  // With no profile yet for the edited path, fall back to the registry engine
  // rather than handing the resolver a guaranteed executable mismatch.
  assert.equal(chooseProfileCandidate([oldPath, unrelated], def, 'ep_old'), undefined);
});

test('builtin definitions without an executable path keep type fallback matching', () => {
  const builtinDef: EngineDef = {
    id: 'builtin-stockfish',
    label: 'Stockfish',
    engineType: 'stockfish',
  };
  const typeProfile = profile({
    id: 'ep_type',
    engineId: 'configured:sf',
    engineType: 'stockfish',
    executableRef: '/opt/stockfish',
  });
  assert.equal(chooseProfileCandidate([typeProfile], builtinDef, null)?.id, 'ep_type');
});
