// Source-level guards for the main.ts engine selection/registration wiring:
// profiles created from a running process or left behind by an executable
// path edit must never poison Game Analysis with an executable mismatch.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Normalize line endings: Windows CI checks out CRLF, and the block markers
// below are written against LF.
const source = readFileSync(`${process.cwd()}/src/main.ts`, 'utf8').replace(/\r\n/g, '\n');

const block = (start: string, end: string): string => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing block start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing block end after ${start}`);
  return source.slice(from, to);
};

test('persistent profile registration verifies the running executable matches', () => {
  const ensure = block(
    'const ensurePersistentProfile = async',
    '\n/** Refresh the in-memory profile record',
  );
  assert.match(ensure, /\.get\(expectedPath\)/);
  assert.match(ensure, /!runtime\?\.pathMatches/);
  assert.match(ensure, /executableRef: runtime\.path/);
  assert.doesNotMatch(ensure, /executableRef: runtime\?\.path \?\?/);
});

test('sessions and candidates reject profiles for an edited executable path', () => {
  const session = block('const sessionProfile =', '\n/** Engine profile whose data');
  assert.match(session, /profileMatchesEngine\(selectedProfile, def\)/);
  const candidate = block('const profileCandidateFor =', '\n/** Change the engine');
  assert.match(candidate, /chooseProfileCandidate\(/);
  const live = block('const liveProfileFor =', '\n/**\n * Record a Live');
  assert.match(live, /profileMatchesEngine/);
});

test('engine configuration refresh reconciles stale profiles and registers the new path', () => {
  const refresh = block('const refreshConfiguredEngines =', '\nvoid onAnalysisEvent');
  assert.match(refresh, /profileMatchesEngine\(selectedProfile, analysisDef\)/);
  assert.match(refresh, /ensurePersistentProfile\(\)/);
  assert.match(refresh, /adoptUpdatedProfile\(refreshed\)/);
  const select = block('const selectEngine =', '\nconst loadProfiles =');
  assert.match(select, /selectBackendPath\(/);
  assert.match(select, /selectedEnginePath = def\.executablePath \?\? null/);
  assert.match(select, /!profileMatchesEngine\(selectedProfile, def\)/);
});

test('game analysis refreshes a stale backend path selection before resolving', () => {
  const start = block('const startGameAnalysis =', '\nconst runGameAnalysis =');
  assert.match(start, /selectedEnginePathDiffers\(wantedDef\)/);
  const register = block('const registerBuiltinWorkingProfile =', '\n/** Remap pending');
  assert.match(register, /profiles\.find\(item => profileMatchesEngine\(item, def\)\)/);
});
