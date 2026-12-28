// Frontend wiring guards for analysis display consistency: loading a saved
// game must never fall back to another engine's profile, and saving must keep
// the displayed analysis's owning profile instead of resetting to the session
// profile. The selection helpers themselves are covered in
// workingAnalysis.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(`${process.cwd()}/src/main.ts`, 'utf8');

const block = (start: string, end: string): string => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing block start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing block end after ${start}`);
  return source.slice(from, to);
};

test('saved history never falls back to another engine profile', () => {
  const load = block('const loadSavedHistory =', '\nconst resetAnalysisSession =');
  assert.doesNotMatch(load, /profileIds\(revisionKey\)\[0\]/);
  assert.match(load, /workingProfileIdForEngine\(/);
});

test('saving keeps the owning display profile and only marks saved engines', () => {
  const save = block('const saveGameFromTree =', '\nconst saveStudyFromTree =');
  assert.match(save, /displayProfileIdAfterSave\(/);
  assert.match(save, /markRevisionPersisted\(revisionKey, savedProfileIds\)/);
  assert.doesNotMatch(
    save,
    /workingAnalysis\.markRevisionPersisted\(revisionKey\);/,
    'a metadata-only or partially rejected save must not clear unsaved engines',
  );
});

test('changing the analysis engine profile clears the explicit display override', () => {
  const adopt = block('const adoptAnalysisEngine =', '\n/** Game-analysis engine selector');
  assert.match(adopt, /displayAnalysisProfile = undefined/);
});

test('changing engine configuration keeps the same profile and analysis', () => {
  const threads = block("if (key === 'threads' || key === 'hashMb')", 'if (!pipelineRunning) analyseCurrent(true);');
  assert.doesNotMatch(threads, /displayAnalysisProfile = undefined/);
  assert.doesNotMatch(threads, /selectedAnalysisId = undefined/);
  assert.doesNotMatch(threads, /resetAnalysisSession\(/);
});
