import assert from 'node:assert/strict';
import { test } from 'node:test';

import { policyFor } from '../src/analysis/analysisPolicy';
import type { AnalysisDataset } from '../src/analysis/analysisDatasetRepository';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import {
  analysesForRevision,
  buildOccurrenceSaveInput,
  commonRevisionPrefix,
  displayProfileIdAfterSave,
  mergeSelectedOccurrenceAnalysis,
  revisionExtends,
  revisionFromMainline,
  revisionKeyOf,
  sameRevision,
  WorkingAnalysisOverlay,
  workingProfileIdForEngine,
} from '../src/analysis/workingAnalysis';
import {
  OccurrenceAnalysisRepository,
  type OccurrenceCheckpointInput,
  type OccurrenceEvaluationCheckpoint,
  type SelectedGameAnalysis,
} from '../src/analysis/occurrencePersistence';
import type { AnalysisInvoke } from '../src/analysis/engineProfileRepository';
import type { GameInput } from '../src/libraryDb';

const PGN = '1. e4 e5 2. Nf3 Nc6';
const mainline = mainlineFromPgn(PGN);
const revision = revisionFromMainline(mainline);
const revisionKey = revisionKeyOf(revision);
const profileA = 'ep_engine_a';
const profileB = 'ep_engine_b';
const gameId = 'game-1';

const working = (
  ply: number,
  depth: number,
  overrides: Partial<ReturnType<typeof base>> = {},
  engineProfileId = profileA,
) => ({ ...base(ply, depth, engineProfileId), ...overrides });

const base = (ply: number, depth: number, engineProfileId = profileA) => ({
  gameId,
  revisionKey,
  engineProfileId,
  ply,
  fen: mainline.positions.find(position => position.ply === ply)?.fen ?? mainline.positions[0]!.fen,
  positionKey:
    mainline.positions.find(position => position.ply === ply)?.positionKey ??
    mainline.positions[0]!.positionKey,
  cp: 20,
  mate: null,
  depth,
  selDepth: null,
  nodes: depth * 100,
  timeMs: depth * 10,
  multipv: 1,
  bestmove: 'e2e4',
  pv: ['e2e4'],
  searchCompleted: true,
  createdAt: depth,
});

const dataset = (id: string, engineProfileId: string, revisionId: string): AnalysisDataset => ({
  id,
  gameId,
  engineProfileId,
  label: null,
  policy: policyFor('standard'),
  configurationKey: `${id}-config`,
  status: 'completed',
  createdAt: 1,
  updatedAt: 2,
  completedAt: 2,
  gameRevisionId: revisionId,
  identityModel: 'occurrence',
});

const occurrence = (
  analysisId: string,
  engineProfileId: string,
  ply: number,
  depth: number,
  overrides: Partial<OccurrenceEvaluationCheckpoint> = {},
): OccurrenceEvaluationCheckpoint => ({
  id: `${analysisId}-${ply}-${depth}`,
  analysisId,
  positionId: `position-${ply}`,
  gameId,
  engineProfileId,
  ply,
  fen: mainline.positions.find(position => position.ply === ply)?.fen ?? '',
  positionKey:
    mainline.positions.find(position => position.ply === ply)?.positionKey ?? '',
  cp: 20,
  mate: null,
  perspective: 'white',
  depth,
  selDepth: null,
  nodes: depth * 100,
  timeMs: depth * 10,
  multipv: 1,
  bestmove: 'e2e4',
  pv: ['e2e4'],
  searchCompleted: true,
  acceptance: 'accepted',
  acceptanceReason: null,
  reusedFromCheckpointId: null,
  isLatest: true,
  isAccepted: true,
  createdAt: depth,
  ...overrides,
});

const selected = (
  engineProfileId: string,
  revisionId: string,
  checkpoints: OccurrenceEvaluationCheckpoint[],
  id = 'analysis-1',
): SelectedGameAnalysis => ({
  analysis: dataset(id, engineProfileId, revisionId),
  revision: {
    id: revisionId,
    gameId,
    revisionKey: `stored-${revisionId}`,
    startFen: revision.startFen,
    moves: revision.moves,
    createdAt: 1,
  },
  checkpoints,
  legacyCheckpoints: [],
});

const gameInput = (): GameInput => ({ pgn: '[Event "test"]\n\n1. e4 e5 2. Nf3 Nc6 *' });

const saveInput = (overlay: WorkingAnalysisOverlay, overrides: { gameId?: string | null } = {}) =>
  buildOccurrenceSaveInput({
    gameId: overrides.gameId ?? null,
    game: gameInput(),
    mainline,
    overlay,
    defaultPolicy: policyFor('standard'),
    policies: new Map([[profileB, { name: 'custom', requestedDepth: 30 }]]),
  });

test('main-line revision identity uses the exact start position and UCI moves', () => {
  assert.equal(revision.startFen, mainline.positions[0]!.fen.trim());
  assert.deepEqual(revision.moves, ['e2e4', 'e7e5', 'g1f3', 'b8c6']);
  assert.ok(sameRevision(revision, { ...revision }));
  assert.equal(
    sameRevision(revision, { ...revision, moves: [...revision.moves.slice(0, 3), 'b8a6'] }),
    false,
  );
});

test('appending a move extends a revision; branching and rollback do not', () => {
  const extended = { ...revision, moves: [...revision.moves, 'f1b5'] };
  assert.equal(revisionExtends(revision, extended), true);
  assert.equal(revisionExtends(revision, { ...revision }), false, 'identical is not an extension');
  assert.equal(
    revisionExtends(revision, {
      ...revision,
      moves: [...revision.moves.slice(0, 3), 'b8a6'],
    }),
    false,
    'a replaced last move forks the line',
  );
  assert.equal(
    revisionExtends(revision, { ...revision, startFen: mainline.positions[4]!.fen }),
    false,
    'a different start position is a different game',
  );
  assert.equal(revisionExtends(extended, revision), false, 'removing moves is a rollback');
});

test('appending a move carries loaded evaluations onto the extended revision', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20), working(2, 22)]);
  const extended = { ...revision, moves: [...revision.moves, 'f1b5'] };
  const extendedKey = revisionKeyOf(extended);

  overlay.extendRevision(revisionKey, extendedKey);

  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 20, 'original stays cached');
  assert.equal(overlay.acceptedFor(extendedKey, profileA, 0)?.depth, 20);
  assert.equal(overlay.acceptedFor(extendedKey, profileA, 2)?.depth, 22);
  assert.deepEqual(
    overlay.checkpointInputs(extendedKey, profileA).map(checkpoint => checkpoint.ply),
    [0, 2],
  );
  assert.deepEqual(
    overlay.pendingEngines(extendedKey),
    [profileA],
    'the extended revision can save the copied prefix with its new tail',
  );
  assert.deepEqual(
    overlay
      .displayCheckpoints(extendedKey, profileA)
      .map(checkpoint => checkpoint.positionKey),
    [mainline.positions[0]!.positionKey, mainline.positions[2]!.positionKey],
  );
});

test('existing completed analysis loads into the overlay and graph history', () => {
  const overlay = new WorkingAnalysisOverlay();
  const loaded = mergeSelectedOccurrenceAnalysis(
    overlay,
    selected(profileA, 'rev-1', [occurrence('analysis-1', profileA, 0, 24)]),
    gameId,
  );
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.depth, 24);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 24);
  assert.equal(overlay.hasPending(revisionKey), false, 'loaded data is already persisted');
});

test('live evaluations appear in the working overlay without becoming persisted', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordLive(working(0, 12));
  overlay.recordLive(working(0, 15, { searchCompleted: false, cp: 44 }));
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 12);
  assert.equal(overlay.bestForDisplay(revisionKey, profileA, 0)?.depth, 15);
  assert.equal(overlay.checkpointInputs(revisionKey, profileA)[0]!.depth, 12);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
});

test('shallower live results cannot replace a deeper saved evaluation', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 24)]);
  overlay.recordLive(working(0, 18, { cp: 99 }));
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 24);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.cp, 20);
  assert.deepEqual(overlay.pendingEngines(revisionKey), []);
});

test('a deeper accepted result improves the saved evaluation', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 15)]);
  overlay.recordCompleted(working(0, 22, { cp: 80 }));
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 22);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.cp, 80);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
});

test('an equal-depth completed result never silently overwrites an accepted one', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20, { cp: 20 })]);
  overlay.recordCompleted(working(0, 20, { cp: 500, nodes: 999999 }));
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.cp, 20);
  assert.deepEqual(overlay.pendingEngines(revisionKey), []);
});

test('a persisted equal-depth result resolves an otherwise duplicate working save', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20, { cp: 20 }));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
  overlay.mergePersisted([working(0, 20, { cp: 20 })]);
  assert.deepEqual(overlay.pendingEngines(revisionKey), []);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.cp, 20);
});

test('multiple installed engine identities remain independent', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20, {}, profileA));
  overlay.recordCompleted(working(0, 30, { cp: 60 }, profileB));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA, profileB]);
  assert.equal(overlay.checkpointInputs(revisionKey, profileA)[0]!.depth, 20);
  assert.equal(overlay.checkpointInputs(revisionKey, profileB)[0]!.depth, 30);

  const input = saveInput(overlay);
  const analyses = input.analyses ?? [];
  assert.equal(analyses.length, 2);
  assert.deepEqual(
    analyses.map(analysis => analysis.engineProfileId).sort(),
    [profileA, profileB],
  );
  assert.equal(analyses.find(analysis => analysis.engineProfileId === profileB)!.policy.requestedDepth, 30);
});

test('temporary sidelines are never included in the save payload', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20));
  overlay.recordCompleted(working(2, 21));
  // A caller could record a position outside the main line; the builder still
  // filters by main-line ply.
  overlay.recordCompleted(working(99, 40));
  const input = saveInput(overlay);
  const analyses = input.analyses ?? [];
  assert.deepEqual(
    analyses[0]!.checkpoints!.map((checkpoint: OccurrenceCheckpointInput) => checkpoint.ply),
    [0, 2],
  );
});

test('partial analyses save and load without inventing missing plies', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20));
  overlay.recordCompleted(working(2, 22));
  const input = saveInput(overlay);
  const analyses = input.analyses ?? [];
  assert.deepEqual(
    analyses[0]!.checkpoints!.map((checkpoint: OccurrenceCheckpointInput) => checkpoint.ply),
    [0, 2],
  );

  const loaded = new WorkingAnalysisOverlay();
  mergeSelectedOccurrenceAnalysis(
    loaded,
    selected(profileA, 'rev-1', [
      occurrence('analysis-1', profileA, 0, 20),
      occurrence('analysis-1', profileA, 2, 22),
    ]),
    gameId,
  );
  assert.deepEqual(
    loaded.checkpointInputs(revisionKey, profileA).map(checkpoint => checkpoint.ply),
    [0, 2],
  );
});

test('explicit confirmation saves the working results once and clears pending state', async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const invoke: AnalysisInvoke = async (command, args) => {
    calls.push({ command, args });
    return {
      game: { id: 'game-1' },
      revision: { id: 'rev-1' },
      analyses: [dataset('analysis-1', profileA, 'rev-1')],
      reusedCheckpoints: 0,
    };
  };
  const repository = new OccurrenceAnalysisRepository(invoke);
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20, {}, profileA));
  overlay.recordCompleted(working(0, 26, {}, profileB));

  const input = saveInput(overlay, { gameId: gameId });
  assert.equal(input.gameId, gameId, 'an existing game keeps its id');
  await repository.save(input);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.command, 'db_game_analysis_save');
  const sent = calls[0]!.args?.input as { gameId: string; analyses: unknown[] };
  assert.equal(sent.gameId, gameId);
  assert.equal(sent.analyses.length, 2);

  overlay.markRevisionPersisted(revisionKey);
  assert.equal(overlay.hasPending(revisionKey), false);
});

test('discarding working changes never calls the persistence repository', async () => {
  const calls: string[] = [];
  const repository = new OccurrenceAnalysisRepository(async command => {
    calls.push(command);
    throw new Error('should not be called');
  });
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20)]);
  overlay.recordCompleted(working(0, 25));

  overlay.clearRevision(revisionKey);

  assert.equal(overlay.hasPending(revisionKey), false);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0), undefined);
  assert.deepEqual(calls, []);
  assert.ok(repository, 'repository is only used by explicit save');
});

test('a failed explicit save leaves the working results pending for retry', async () => {
  const repository = new OccurrenceAnalysisRepository(async () => {
    throw new Error('database rejected the save');
  });
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20));
  const input = saveInput(overlay);

  await assert.rejects(repository.save(input), /database rejected the save/);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
  assert.equal(overlay.checkpointInputs(revisionKey, profileA).length, 1);
});

test('loading one selected analysis never merges another engine or dataset', () => {
  const overlay = new WorkingAnalysisOverlay();
  mergeSelectedOccurrenceAnalysis(
    overlay,
    selected(
      profileA,
      'rev-1',
      [
        occurrence('analysis-a', profileA, 0, 20),
        occurrence('analysis-b', profileB, 0, 40),
      ],
      'analysis-a',
    ),
    gameId,
  );
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 20);
  assert.equal(overlay.acceptedFor(revisionKey, profileB, 0), undefined);
});

test('stored analyses for one revision are listed independently, newest first', () => {
  const older = dataset('analysis-old', profileA, 'rev-1');
  const newer = dataset('analysis-new', profileB, 'rev-1');
  newer.updatedAt = 50;
  const otherRevision = dataset('analysis-other', profileA, 'rev-2');
  const legacy: AnalysisDataset = {
    ...dataset('legacy', profileA, 'rev-1'),
    gameRevisionId: null,
    identityModel: 'legacy',
  };
  const choices = analysesForRevision(
    [older, newer, otherRevision, legacy],
    'rev-1',
  );
  assert.deepEqual(
    choices.map(choice => choice.id),
    ['analysis-new', 'analysis-old'],
  );
  assert.deepEqual(analysesForRevision([older, newer], undefined), []);
});

test('switching stored analyses replaces the baseline instead of merging them', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 30), working(2, 20)]);
  overlay.recordCompleted(working(2, 25, { cp: 75 }));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);

  // A different stored analysis happens to be shallower for ply 0 and does not
  // contain ply 2. The old baseline must disappear while the unsaved ply 2
  // improvement remains working data.
  overlay.replacePersisted(revisionKey, profileA, [working(0, 10, { cp: 5 })]);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 10);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 2)?.depth, 25);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 2)?.cp, 75);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
});

test('a deeper selected baseline resolves a duplicate working improvement', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20)]);
  overlay.recordCompleted(working(0, 25, { cp: 60 }));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);

  overlay.replacePersisted(revisionKey, profileA, [working(0, 30, { cp: 90 })]);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 30);
  assert.deepEqual(overlay.pendingEngines(revisionKey), []);
});

test('display values keep working/provisional data separate from saved candidates', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20)]);
  overlay.recordLive(working(0, 28, { searchCompleted: false, cp: 88 }));

  const display = overlay.displayCheckpoints(revisionKey, profileA);
  assert.equal(display[0]?.depth, 28, 'the deeper in-progress snapshot leads the graph');
  const accepted = overlay.acceptedAtPosition(
    revisionKey,
    profileA,
    mainline.positions[0]!.positionKey,
  );
  assert.equal(accepted?.depth, 20, 'persistence/reuse only sees the completed value');
  assert.equal(overlay.checkpointInputs(revisionKey, profileA)[0]!.depth, 20);
});

test('an interrupted deeper result never replaces the completed saved value', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20)]);
  overlay.recordLive(working(0, 32, { searchCompleted: false, cp: 120 }));
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 20);
  assert.deepEqual(overlay.pendingEngines(revisionKey), []);
  assert.equal(overlay.checkpointInputs(revisionKey, profileA)[0]!.depth, 20);
});

test('a built-in engine result is remapped to its stable registered identity', () => {
  const builtin = 'builtin:stockfish';
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20, {}, builtin));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [builtin]);

  overlay.remapEngineProfile(revisionKey, builtin, profileA);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 20);
  assert.equal(overlay.acceptedFor(revisionKey, builtin, 0), undefined);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
  assert.equal(overlay.checkpointInputs(revisionKey, profileA).length, 1);
});

test('remapping two built-in values onto one identity keeps the deeper result', () => {
  const builtin = 'builtin:stockfish';
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 24, {}, profileA)]);
  overlay.recordCompleted(working(0, 30, { cp: 70 }, builtin));
  overlay.remapEngineProfile(revisionKey, builtin, profileA);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0)?.depth, 30);
  assert.deepEqual(overlay.pendingEngines(revisionKey), [profileA]);
});

test('editing the move order cannot reuse an analysis from the old revision', () => {
  const edited = {
    startFen: revision.startFen,
    moves: [...revision.moves.slice(0, 3), 'b8a6'],
  };
  const editedKey = revisionKeyOf(edited);
  assert.notEqual(editedKey, revisionKey);
  assert.equal(sameRevision(revision, edited), false);

  const stored = dataset('analysis-1', profileA, 'rev-1');
  assert.equal(analysesForRevision([stored], 'rev-1').length, 1);
  assert.equal(analysesForRevision([stored], 'rev-2').length, 0);

  // Restoring the exact original sequence matches the original revision again.
  assert.equal(sameRevision(revision, { ...revision, moves: [...revision.moves] }), true);
  assert.equal(analysesForRevision([stored], 'rev-1')[0]!.id, 'analysis-1');
});

test('an interrupted Live snapshot is saved and survives the next save', () => {
  const overlay = new WorkingAnalysisOverlay();
  // Live search still running at ply 1: provisional, never completed.
  overlay.recordLive(working(1, 18, { searchCompleted: false }));
  assert.deepEqual(overlay.pendingEngines(revisionKey), [], 'incomplete results are not pending');
  assert.deepEqual(overlay.saveEngines(revisionKey), [profileA], 'but an explicit save keeps them');

  const first = saveInput(overlay);
  const checkpoints = first.analyses?.[0]?.checkpoints ?? [];
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0]!.ply, 1);
  assert.equal(checkpoints[0]!.searchCompleted, false);

  // The backend stores it as an interrupted row; loading it back keeps it as a
  // baseline (not an accepted result) so a later save can carry it forward.
  overlay.markRevisionPersisted(revisionKey);
  overlay.replacePersisted(revisionKey, profileA, [
    { ...base(1, 18), searchCompleted: false },
  ]);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 1), undefined, 'never accepted');

  overlay.recordCompleted(working(0, 20));
  const second = saveInput(overlay);
  const plies = (second.analyses?.[0]?.checkpoints ?? []).map(checkpoint => checkpoint.ply).sort();
  assert.deepEqual(plies, [0, 1], 'the interrupted ply is not dropped by a later save');
});

test('the shared prefix of two revisions is compared by move sequence', () => {
  assert.equal(commonRevisionPrefix(revision, { ...revision }), revision.moves.length);
  const changed = { ...revision, moves: [...revision.moves.slice(0, 2), 'f1c4', revision.moves[3]!] };
  assert.equal(commonRevisionPrefix(revision, changed), 2);
  assert.equal(
    commonRevisionPrefix(revision, { ...revision, startFen: mainline.positions[4]!.fen }),
    -1,
    'a different starting position shares nothing',
  );
});

test('a changed move keeps only the shared prefix of every profile', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([
    working(0, 20),
    working(2, 22),
    working(4, 24),
    working(2, 30, {}, profileB),
    working(4, 32, {}, profileB),
  ]);
  const changed = { ...revision, moves: [...revision.moves.slice(0, 2), 'f1c4', revision.moves[3]!] };
  const changedKey = revisionKeyOf(changed);

  overlay.carryPrefixRevision(revisionKey, changedKey, commonRevisionPrefix(revision, changed));

  assert.deepEqual(
    overlay.checkpointInputs(changedKey, profileA).map(checkpoint => checkpoint.ply),
    [0, 2],
    'stockfish keeps the prefix',
  );
  assert.deepEqual(
    overlay.checkpointInputs(changedKey, profileB).map(checkpoint => checkpoint.ply),
    [2],
    'leela is invalidated independently',
  );
  assert.equal(overlay.acceptedFor(changedKey, profileA, 4), undefined);
  assert.equal(overlay.acceptedFor(changedKey, profileB, 4), undefined);
  // The old sequence keeps its own data: it is not deleted, just not reused.
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 4)?.depth, 24);
  assert.equal(overlay.acceptedFor(revisionKey, profileB, 4)?.depth, 32);
});

test('restoring the original move sequence reuses only sequence-matching values', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([working(0, 20), working(2, 22), working(4, 24)]);
  const changed = { ...revision, moves: [...revision.moves.slice(0, 2), 'f1c4', revision.moves[3]!] };
  const changedKey = revisionKeyOf(changed);
  overlay.carryPrefixRevision(revisionKey, changedKey, 2);

  // A different line that merely shares ply numbers has nothing to reuse.
  const other = { ...revision, moves: [...revision.moves.slice(0, 2), 'd2d4', revision.moves[3]!] };
  const otherKey = revisionKeyOf(other);
  overlay.carryPrefixRevision(changedKey, otherKey, commonRevisionPrefix(changed, other));
  assert.deepEqual(
    overlay.checkpointInputs(otherKey, profileA).map(checkpoint => checkpoint.ply),
    [0, 2],
  );

  // Coming back to the original sequence restores its own stored values.
  overlay.carryPrefixRevision(changedKey, revisionKey, 2);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 4)?.depth, 24);
});

test('interrupted baseline rows survive a move change for every profile', () => {
  const overlay = new WorkingAnalysisOverlay();
  // A stored Live snapshot is interrupted, so it only lives in the baseline.
  overlay.replacePersisted(revisionKey, profileA, [{ ...base(0, 18), searchCompleted: false }]);
  overlay.replacePersisted(revisionKey, profileB, [
    { ...base(1, 16, profileB), searchCompleted: false },
  ]);

  const changed = {
    ...revision,
    moves: [...revision.moves.slice(0, 2), 'f1c4', revision.moves[3]!],
  };
  const changedKey = revisionKeyOf(changed);
  overlay.carryPrefixRevision(revisionKey, changedKey, 2);

  assert.deepEqual(
    overlay.saveInputs(changedKey, profileA).map(item => [item.ply, item.searchCompleted]),
    [[0, false]],
    'the interrupted value is still displayed and saveable',
  );
  assert.deepEqual(
    overlay.saveInputs(changedKey, profileB).map(item => item.ply),
    [1],
    'the second profile keeps its own rows',
  );
  assert.deepEqual(overlay.profileIds(changedKey).sort(), [profileA, profileB]);
});

test('working data is selected only from the requested engine, never another engine', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.mergePersisted([
    working(0, 20, {}, profileA),
    working(1, 22, {}, profileB),
  ]);
  const engineOf = (id: string): string => (id === profileA ? 'stockfish' : 'lc0');

  assert.equal(
    workingProfileIdForEngine(overlay, revisionKey, 'lc0', engineOf, 'builtin:lc0'),
    profileB,
    'the preferred session profile wins when it owns data for the engine',
  );
  assert.equal(
    workingProfileIdForEngine(overlay, revisionKey, 'stockfish', engineOf, 'builtin:stockfish'),
    profileA,
  );
  assert.equal(
    workingProfileIdForEngine(overlay, revisionKey, 'lc0', engineOf, profileA),
    profileB,
    'a preferred profile of another engine is ignored',
  );
  assert.equal(
    workingProfileIdForEngine(overlay, revisionKey, 'unknown-engine', engineOf),
    undefined,
    'an unanalysed engine has no profile to fall back to',
  );
});

test('saving keeps the profile that owned the displayed analysis', () => {
  const profileC = 'ep_engine_c';
  assert.equal(
    displayProfileIdAfterSave(profileA, profileB),
    profileA,
    'a stored analysis of another profile is not replaced by the session profile',
  );
  assert.equal(displayProfileIdAfterSave(profileB, profileB), undefined);

  const remapped = new Map([['builtin:stockfish', profileA]]);
  assert.equal(
    displayProfileIdAfterSave('builtin:stockfish', 'builtin:stockfish', remapped),
    profileA,
  );
  assert.equal(
    displayProfileIdAfterSave('builtin:stockfish', profileA, remapped),
    undefined,
  );
  assert.equal(displayProfileIdAfterSave(profileC, profileA, remapped), profileC);
});

test('marking persisted only clears the engines that were actually saved', () => {
  const overlay = new WorkingAnalysisOverlay();
  overlay.recordCompleted(working(0, 20, {}, profileA));
  overlay.recordLive(working(1, 15, { searchCompleted: false }, profileA));
  overlay.recordCompleted(working(0, 22, {}, profileB));

  overlay.markRevisionPersisted(revisionKey, [profileA]);

  assert.deepEqual(
    overlay.pendingEngines(revisionKey),
    [profileB],
    'an unsaved engine stays pending for the next save',
  );
  assert.deepEqual(overlay.saveEngines(revisionKey), [profileB]);
  // The saved profile's values are now the persisted baseline, so replacing a
  // stored baseline cannot resurrect them as unsaved working changes.
  overlay.replacePersisted(revisionKey, profileA, []);
  assert.equal(overlay.acceptedFor(revisionKey, profileA, 0), undefined);
});
