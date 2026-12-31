import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createLibraryApi,
  type Invoke,
  type PlayerGameEvaluation,
} from '../src/libraryDb';
import {
  PlayerStatisticsService,
  type OpeningIdentifier,
} from '../src/analysis/playerStatisticsService';

const fakeBook: OpeningIdentifier = {
  ready: true,
  load: async () => {},
  identify: () => ({
    eco: 'B90',
    name: 'Sicilian Defense: Najdorf Variation',
    ply: 6,
  }),
};

function game(overrides: Partial<PlayerGameEvaluation> = {}): PlayerGameEvaluation {
  return {
    gameId: 'g1',
    color: 'white',
    result: '1-0',
    date: '2024.03.11',
    whiteElo: 2200,
    blackElo: 2600,
    startFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    moves: ['e2e4'],
    revisionId: 'rev1',
    selectedAnalysisId: 'a1',
    engineProfileId: 'p1',
    engineName: 'Stockfish',
    engineVersion: '19',
    evaluatedPlies: 2,
    averageDepth: 20,
    candidateCount: 1,
    hasLegacyAnalysis: false,
    hasOccurrenceAnalysis: true,
    checkpoints: [],
    ...overrides,
  };
}

class Backend {
  calls: { args: Record<string, unknown> }[] = [];
  games: PlayerGameEvaluation[] = [];
  totalBefore = 0;

  invoke: Invoke = async (_cmd, args) => {
    this.calls.push({ args: args ?? {} });
    return {
      games: this.games,
      totalGamesBeforeDateFilter: this.totalBefore,
      availableEngineProfiles: [
        { engineProfileId: 'p1', engineName: 'Stockfish', engineVersion: '19' },
      ],
    } as never;
  };
}

const serviceWith = (backend: Backend) =>
  new PlayerStatisticsService(createLibraryApi(backend.invoke), fakeBook);

test('colour/rating/opening changes reuse cached records (one backend load)', async () => {
  const backend = new Backend();
  backend.games = [
    game({ gameId: 'g1', color: 'white', blackElo: 2600 }),
    game({ gameId: 'g2', color: 'black', whiteElo: 1800, blackElo: 2200 }),
  ];
  backend.totalBefore = 2;
  const service = serviceWith(backend);

  const all = await service.loadForPlayer('player-1');
  assert.equal(backend.calls.length, 1);
  assert.equal(all.overall.games, 2);

  const whiteOnly = await service.loadForPlayer('player-1', {
    filter: { color: 'white' },
  });
  assert.equal(backend.calls.length, 1, 'colour is an in-memory filter');
  assert.equal(whiteOnly.overall.games, 1);
  assert.equal(whiteOnly.coverage.excludedByActiveFilters.excludedByColor, 1);

  const muchHigher = await service.loadForPlayer('player-1', {
    filter: { opponentRating: { kind: 'preset', preset: 'muchHigher' } },
  });
  assert.equal(backend.calls.length, 1, 'rating is an in-memory filter');
  assert.equal(muchHigher.overall.games, 1, 'only the +400 Elo game matches');
  assert.equal(muchHigher.games[0]!.gameId, 'g1');
});

test('unknown-result games are removed from every report population', async () => {
  const backend = new Backend();
  backend.games = [
    game({ gameId: 'g-win', result: '1-0' }),
    game({ gameId: 'g-unknown', result: '*' }),
  ];
  backend.totalBefore = 1;
  const service = serviceWith(backend);
  const report = await service.loadForPlayer('player-1');
  assert.equal(report.overall.games, 1);
  assert.deepEqual(report.loadedGames.map(record => record.gameId), ['g-win']);
  assert.deepEqual(report.games.map(record => record.gameId), ['g-win']);
  assert.equal(report.coverage.loadedGames, 1);
});

test('folder scope reloads with collectionId and is part of the cache key', async () => {
  const backend = new Backend();
  backend.games = [game()];
  const service = serviceWith(backend);
  const all = await service.loadForPlayer('player-1');
  assert.equal(all.collectionId, null);
  const folder = await service.loadForPlayer('player-1', { collectionId: 'c2' });
  assert.equal(backend.calls.length, 2);
  const input = backend.calls[1]!.args.input as Record<string, unknown>;
  assert.equal(input.collectionId, 'c2');
  assert.equal(folder.collectionId, 'c2');
  await service.loadForPlayer('player-1', { collectionId: 'c2' });
  assert.equal(backend.calls.length, 2, 'same folder scope stays cached');
  await service.loadForPlayer('player-1', { collectionId: 'c3' });
  assert.equal(backend.calls.length, 3, 'a different folder reloads');
});

test('engine and date changes reload with the scope passed to the loader', async () => {
  const backend = new Backend();
  backend.games = [game()];
  backend.totalBefore = 5;
  const service = serviceWith(backend);

  await service.loadForPlayer('player-1');
  await service.loadForPlayer('player-1', {
    settings: { engineProfileId: 'p1' },
  });
  assert.equal(backend.calls.length, 2);
  const engineInput = backend.calls[1]!.args.input as Record<string, unknown>;
  assert.equal(engineInput.engineProfileId, 'p1');

  const dated = await service.loadForPlayer('player-1', {
    dateRange: { dateFrom: '2024.01.01', dateTo: '2024.12.31', includeUndated: false },
  });
  assert.equal(backend.calls.length, 3);
  const dateInput = backend.calls[2]!.args.input as Record<string, unknown>;
  assert.equal(dateInput.dateFrom, '2024.01.01');
  assert.equal(dateInput.dateTo, '2024.12.31');
  assert.equal(dateInput.includeUndated, false);
  assert.equal(dated.coverage.gamesExcludedByDate, 4);
  assert.equal(dated.coverage.totalGamesBeforeDateFilter, 5);
});

test('invalidate forces a reload for that player only', async () => {
  const backend = new Backend();
  backend.games = [game()];
  const service = serviceWith(backend);
  await service.loadForPlayer('player-1');
  await service.loadForPlayer('player-2');
  assert.equal(backend.calls.length, 2);
  service.invalidate('player-1');
  await service.loadForPlayer('player-1');
  await service.loadForPlayer('player-2');
  assert.equal(backend.calls.length, 3, 'player-2 scope stayed cached');
});

test('coverage distinguishes revision mismatch, legacy-only and unknown ratings', async () => {
  const backend = new Backend();
  backend.games = [
    game({ gameId: 'matched' }),
    // Analysed before an edit: occurrence exists, current revision differs.
    game({
      gameId: 'stale',
      revisionId: null,
      selectedAnalysisId: null,
      engineProfileId: null,
      hasOccurrenceAnalysis: true,
      evaluatedPlies: 0,
    }),
    game({
      gameId: 'legacy-only',
      revisionId: null,
      selectedAnalysisId: null,
      engineProfileId: null,
      hasOccurrenceAnalysis: false,
      hasLegacyAnalysis: true,
      evaluatedPlies: 0,
    }),
    game({ gameId: 'unrated', blackElo: null }),
  ];
  backend.totalBefore = 4;
  const service = serviceWith(backend);
  const report = await service.loadForPlayer('player-1');

  assert.equal(report.coverage.gamesWithSelectedAnalysis, 2);
  assert.equal(report.coverage.revisionMismatchExclusions, 1);
  assert.equal(report.coverage.legacyOnlyGames, 1);
  assert.equal(report.coverage.gamesWithUnknownRatings, 1);
  assert.deepEqual(report.coverage.selectedEngineProfiles, [
    { engineProfileId: 'p1', engineName: 'Stockfish' },
  ]);
  assert.equal(report.coverage.availableEngineProfiles.length, 1);
});

test('opening cascade options come from identified openings on the records', async () => {
  const backend = new Backend();
  backend.games = [game()];
  const service = serviceWith(backend);
  const report = await service.loadForPlayer('player-1');
  assert.deepEqual(report.filterOptions, [
    { family: 'Sicilian Defense', variations: ['Najdorf Variation'], hasNoVariation: false },
  ]);
  assert.equal(report.games[0]!.opening?.family, 'Sicilian Defense');
  assert.equal(report.loadedGames.length, 1);
});

test('a failed load evicts the cache so a retry can succeed', async () => {
  let attempts = 0;
  const flaky = createLibraryApi((async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('backend down');
    return { games: [game()], totalGamesBeforeDateFilter: 1, availableEngineProfiles: [] };
  }) as Invoke);
  const service = new PlayerStatisticsService(flaky, fakeBook);
  await assert.rejects(service.loadForPlayer('player-1'));
  const report = await service.loadForPlayer('player-1');
  assert.equal(attempts, 2);
  assert.equal(report.overall.games, 1);
});
