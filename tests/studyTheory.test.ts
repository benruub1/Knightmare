// Study theory index: position-based matching across different move orders,
// duplicate suppression, and persisted folder/study selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StudyTheoryService, legalStudyMove, type TheorySource } from '../src/analysis/studyTheory';
import { positionKeyFromFen } from '../src/analysis/positionIdentity';

const FINAL_KEY = positionKeyFromFen(
  'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 4 3',
);

const pgns: Record<string, string> = {
  a: '[Event "A"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 *',
  b: '[Event "B"]\n\n1. Nf3 Nc6 2. e4 e5 3. Bb5 *',
  c: '[Event "C"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 *',
};

const source: TheorySource = {
  listFolders: async () => [
    { id: 'openings', name: 'Openings', parentId: null, sortOrder: 0, createdAt: 0 },
  ],
  queryStudies: async (query = {}) => {
    if (query.folderId === null) return [];
    if (query.folderId !== 'openings') return [];
    return ['a', 'b', 'c'].map(id => ({
      id,
      title: id.toUpperCase(),
      description: null,
      type: 'opening' as const,
      folderId: 'openings',
      positionCount: 1,
      createdAt: 0,
      modifiedAt: 0,
    }));
  },
  getStudy: async id => ({
    id,
    title: id.toUpperCase(),
    description: null,
    type: 'opening' as const,
    folderId: 'openings',
    positionCount: 1,
    createdAt: 0,
    modifiedAt: 0,
    positions: [
      {
        id: `${id}-p`,
        studyId: id,
        savedPositionId: null,
        name: null,
        description: null,
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        treePgn: pgns[id]!,
        sortOrder: 0,
        createdAt: 0,
        modifiedAt: 0,
      },
    ],
  }),
};

const memoryStore = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
};

test('theories from different move orders share one position key and deduplicate moves', async () => {
  const service = new StudyTheoryService(source, memoryStore());
  await service.refresh();
  const continuations = service.continuations(FINAL_KEY);
  assert.deepEqual(
    continuations.map(item => item.uci),
    ['f1b5', 'f1c4'],
  );
  assert.equal(continuations[0]!.support, 2, 'two studies reach the same position with Bb5');
});

test('disabling a folder removes its studies, and individual choices are preserved', async () => {
  const store = memoryStore();
  const first = new StudyTheoryService(source, store);
  await first.refresh();
  first.setFolderEnabled('openings', false);
  first.setStudyEnabled('c', false);
  await first.refresh();
  assert.deepEqual(first.continuations(FINAL_KEY), []);

  first.setFolderEnabled('openings', true);
  await first.refresh();
  const continuations = first.continuations(FINAL_KEY);
  assert.deepEqual(continuations.map(item => item.uci), ['f1b5']);

  const restored = new StudyTheoryService(source, store);
  assert.equal(restored.isFolderEnabled('openings'), true);
  assert.equal(restored.isStudyEnabled('c'), false);
  await restored.refresh();
  assert.deepEqual(restored.continuations(FINAL_KEY).map(item => item.uci), ['f1b5']);
});

test('the player-side-only option is persisted with the selection', () => {
  const store = memoryStore();
  const service = new StudyTheoryService(source, store);
  assert.equal(service.isPlayerSideOnly, false);
  service.setPlayerSideOnly(true);
  assert.equal(service.isPlayerSideOnly, true);

  const restored = new StudyTheoryService(source, store);
  assert.equal(restored.isPlayerSideOnly, true);
  restored.setPlayerSideOnly(false);
  assert.equal(new StudyTheoryService(source, store).isPlayerSideOnly, false);
});

test('illegal continuations never become arrows', () => {
  assert.equal(
    legalStudyMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'e2e5'),
    false,
  );
  assert.equal(
    legalStudyMove('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'e2e4'),
    true,
  );
});
