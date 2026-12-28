import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnalysisPolicy } from '../src/analysis/analysisPolicy';
import type { AnalysisDataset } from '../src/analysis/analysisDatasetRepository';
import type { AnalysisEvent } from '../src/analysis/analysisEvents';
import type {
  EngineAnalysisSession,
  EngineRunOptions,
} from '../src/analysis/engineAnalysisAdapter';
import type { EngineProfile } from '../src/analysis/engineProfileRepository';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import {
  GameAnalysisOrchestrator,
  type GameAnalysisDependencies,
} from '../src/analysis/gameAnalysisOrchestrator';
import {
  liveCheckpoint,
} from '../src/analysis/evaluationHistory';
import type { EnginePositionResult } from '../src/gameAnalysisEngine';
import { AnalysisCancelledError } from '../src/gameAnalysisEngine';
import type {
  EvaluationCheckpoint,
  EvaluationCheckpointInput,
} from '../src/analysis/positionEvaluationRepository';
import { SessionAnalysisStore } from '../src/analysis/sessionAnalysisStore';
import { transferSessionAnalysis } from '../src/analysis/sessionTransfer';
import {
  sessionGameId,
  UnsavedSessionRegistry,
} from '../src/analysis/unsavedSession';

const PGN = '1. e4 e5 2. Nf3 Nc6';
const mainline = mainlineFromPgn(PGN);
const profile: EngineProfile = {
  id: 'ep_session',
  engineId: 'stockfish',
  engineName: 'Stockfish',
  engineVersion: '17',
  engineType: 'stockfish',
  executableRef: '/opt/stockfish',
  backend: null,
  networkIdentity: null,
  networkPath: null,
  options: {},
  fingerprint: 'f'.repeat(64),
  metadata: {},
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 1,
  updatedAt: 1,
};
const policy: AnalysisPolicy = { name: 'custom', requestedDepth: 10 };
const gameId = sessionGameId('unsaved_1', profile.id);

const fenAt = (index: number): string => mainline.positions[index]!.fen;

const input = (
  analysisId: string,
  index: number,
  overrides: Partial<EvaluationCheckpointInput> = {},
): EvaluationCheckpointInput => ({
  analysisId,
  positionKey: mainline.positions[index]!.positionKey,
  fen: fenAt(index),
  cp: 20,
  depth: 10,
  searchCompleted: true,
  pv: ['e2e4'],
  ...overrides,
});

test('unsaved session identities are stable by content and distinct by game', () => {
  const registry = new UnsavedSessionRegistry();
  const first = registry.identify('headers|start|1. e4 e5');
  assert.equal(registry.identify('headers|start|1. e4 e5'), first);
  const second = registry.identify('headers|start|1. d4 d5');
  assert.notEqual(second, first);
  assert.equal(sessionGameId(first, 'profile-a'), `session:${first}:profile-a`);
  assert.notEqual(
    sessionGameId(first, 'profile-a'),
    sessionGameId(first, 'profile-b'),
  );
});

test('session datasets keep independent in-memory histories and acceptance', () => {
  const store = new SessionAnalysisStore();
  const dataset = store.create({
    gameId,
    engineProfileId: profile.id,
    policy,
  });
  const accepted = store.saveCheckpoint(input(dataset.id, 0));
  assert.equal(accepted.isAccepted, true);
  assert.equal(accepted.acceptance, 'accepted');
  assert.equal(store.bestForGame(gameId, profile.id, mainline.positions[0]!.positionKey)?.depth, 10);

  const otherGame = sessionGameId('unsaved_2', profile.id);
  assert.notEqual(store.historyFor(gameId), store.historyFor(otherGame));
  assert.equal(store.bestForGame(otherGame, profile.id, mainline.positions[0]!.positionKey), null);

  const shallow = store.saveCheckpoint(input(dataset.id, 1, { depth: 5, cp: 5 }));
  assert.equal(shallow.isAccepted, false);
  assert.equal(shallow.acceptance, 'below-target');
  assert.equal(store.completedCheckpoints(gameId).length, 1);
});

test('terminal checkmate checkpoints bypass depth and effort targets', () => {
  const store = new SessionAnalysisStore();
  const dataset = store.create({
    gameId,
    engineProfileId: profile.id,
    policy: { name: 'custom', requestedDepth: 30, minDepth: 20 },
  });
  const saved = store.saveCheckpoint(
    input(dataset.id, 0, { cp: null, mate: 0, depth: 0, nodes: 0, timeMs: 0, pv: [] }),
  );
  assert.equal(saved.acceptance, 'accepted');
  assert.equal(saved.acceptanceReason, 'checkmate position is terminal');
  assert.equal(saved.isAccepted, true);
  assert.equal(store.completedCheckpoints(gameId).length, 1);
});

test('session datasets keep their own accepted checkpoint when live is stronger', () => {
  const store = new SessionAnalysisStore();
  const dataset = store.create({ gameId, engineProfileId: profile.id, policy });
  const key = mainline.positions[0]!.positionKey;
  store.saveCheckpoint(input(dataset.id, 0, { depth: 10 }));
  store.historyFor(gameId).recordLive(
    liveCheckpoint({
      gameId,
      engineProfileId: profile.id,
      positionKey: key,
      fen: fenAt(0),
      cp: 40,
      depth: 15,
      pv: ['e2e4'],
    }),
  );

  assert.equal(store.bestForGame(gameId, profile.id, key)?.depth, 15);
  assert.equal(store.accepted(dataset.id, key)?.depth, 10);
});

test('session checkpoints are reusable by M5 without SQLite', async () => {
  const store = new SessionAnalysisStore();
  let analysed = 0;
  const events: AnalysisEvent[] = [];
  const engine = {
    async begin(): Promise<EngineAnalysisSession> {
      return { generation: 1, release: () => {} };
    },
    async analyse(_session: EngineAnalysisSession, options: EngineRunOptions): Promise<EnginePositionResult[]> {
      const results: EnginePositionResult[] = [];
      for (const position of options.positions) {
        await options.onPositionStart?.(position);
        const result: EnginePositionResult = {
          ply: position.ply,
          fen: position.fen,
          stm: position.stm,
          score: { cp: position.ply * 10 },
          depth: 10,
          nodes: 1000,
          millis: 10,
          pv: ['e2e4'],
          bestmove: 'e2e4',
          searchCompleted: true,
        };
        analysed += 1;
        await options.onPositionResult?.(result);
        results.push(result);
      }
      return results;
    },
    cancel(): void {},
  };
  const adapters = {
    datasets: {
      create: async (input: Parameters<SessionAnalysisStore['create']>[0]) => store.create(input),
      get: async (id: string) => store.get(id),
      updateStatus: async (id: string, status: AnalysisDataset['status']) =>
        store.updateStatus(id, status),
    },
    evaluations: {
      accepted: async (analysisId: string, positionKey: string) =>
        store.accepted(analysisId, positionKey),
      bestForGame: async (wantedGame: string, wantedProfile: string, positionKey: string) =>
        store.bestForGame(wantedGame, wantedProfile, positionKey),
      saveCheckpoint: async (checkpoint: EvaluationCheckpointInput) =>
        store.saveCheckpoint(checkpoint),
    },
  };
  const deps: GameAnalysisDependencies = {
    profiles: {
      resolve: async () => ({ profile, threads: 2, hashMb: 16 }),
    },
    engine,
    games: {
      getGame: async () => {
        throw new Error('session games must provide a mainline');
      },
    },
    datasets: adapters.datasets,
    evaluations: adapters.evaluations,
    events: { emit: event => { events.push(event); } },
    now: (() => {
      let now = 0;
      return () => ++now;
    })(),
  };
  const orchestrator = new GameAnalysisOrchestrator(deps);
  const request = {
    gameId,
    engineProfileId: profile.id,
    policy,
    mainline,
  };

  const first = await orchestrator.start(request);
  assert.equal(first.status, 'completed');
  assert.equal(analysed, mainline.positions.length);
  assert.equal(events[0]!.gameId, gameId);
  assert.equal(store.completedCheckpoints(gameId).length, mainline.positions.length);

  const second = await orchestrator.start(request);
  assert.equal(second.status, 'completed');
  assert.equal(analysed, mainline.positions.length, 'reuses all session checkpoints');
  assert.equal(second.reusedPositions, mainline.positions.length);
  assert.equal(second.analysedPositions, 0);
});

test('session transfer skips existing accepted depth and survives failure', async () => {
  const store = new SessionAnalysisStore();
  const dataset = store.create({ gameId, engineProfileId: profile.id, policy });
  store.saveCheckpoint(input(dataset.id, 0, { depth: 12 }));
  store.saveCheckpoint(input(dataset.id, 1, { depth: 12 }));
  const fenByKey = new Map(
    mainline.positions.map(position => [position.positionKey, position.fen]),
  );
  const saved: EvaluationCheckpointInput[] = [];
  const existing = (key: string): EvaluationCheckpoint => ({
    id: 'existing',
    analysisId: 'persistent',
    evaluationId: 'persistent',
    gameId: 'saved-game',
    engineProfileId: profile.id,
    positionKey: key,
    cp: 1,
    mate: null,
    perspective: 'white',
    depth: 12,
    selDepth: null,
    nodes: null,
    timeMs: null,
    multipv: 1,
    pv: [],
    searchCompleted: true,
    acceptance: 'accepted',
    acceptanceReason: null,
    isLatest: true,
    isAccepted: true,
    createdAt: 1,
  });
  const transferred = await transferSessionAnalysis(store, {
    sourceGameId: gameId,
    targetGameId: 'saved-game',
    profile,
    fenByKey,
    datasets: {
      create: async () => ({ id: 'persistent-dataset' }),
    },
    evaluations: {
      bestForGame: async (_game, _profile, key) => existing(key),
      saveCheckpoint: async checkpoint => {
        saved.push(checkpoint);
        return existing(checkpoint.positionKey);
      },
    },
  });
  assert.equal(transferred, 0);
  assert.equal(saved.length, 0);

  let calls = 0;
  await assert.rejects(
    transferSessionAnalysis(store, {
      sourceGameId: gameId,
      targetGameId: 'saved-game',
      profile,
      fenByKey,
      datasets: { create: async () => ({ id: 'persistent-dataset' }) },
      evaluations: {
        bestForGame: async () => null,
        saveCheckpoint: async () => {
          calls += 1;
          throw new Error('disk full');
        },
      },
    }),
    /disk full/,
  );
  assert.equal(calls, 1);
  assert.equal(store.completedCheckpoints(gameId).length, 2, 'RAM session stays intact');
});

test('interrupted live snapshots stay in the shared session history', () => {
  const store = new SessionAnalysisStore();
  const history = store.historyFor(gameId);
  const key = mainline.positions[0]!.positionKey;
  history.setRunning(key, true);
  history.recordProvisional(
    liveCheckpoint({
      gameId,
      engineProfileId: profile.id,
      positionKey: key,
      fen: fenAt(0),
      cp: 100,
      depth: 17,
      pv: ['e2e4'],
      searchCompleted: false,
    }),
  );
  history.setRunning(key, false);
  assert.equal(history.visibleMap().get(key)?.depth, 17);
  assert.equal(history.state(key, policy), 'accepted');
  assert.equal(store.completedCheckpoints(gameId).length, 0);
});

test('session cancellation can resume from retained checkpoints', async () => {
  const store = new SessionAnalysisStore();
  let wait: (() => void) | undefined;
  let analysed = 0;
  const engine = {
    async begin(): Promise<EngineAnalysisSession> {
      return { generation: 1, release: () => {} };
    },
    async analyse(_session: EngineAnalysisSession, options: EngineRunOptions): Promise<EnginePositionResult[]> {
      const results: EnginePositionResult[] = [];
      for (const [index, position] of options.positions.entries()) {
        await options.onPositionStart?.(position);
        if (index === 1) await new Promise<void>(resolve => { wait = resolve; });
        const result: EnginePositionResult = {
          ply: position.ply,
          fen: position.fen,
          stm: position.stm,
          score: { cp: 10 },
          depth: 10,
          nodes: 1000,
          millis: 10,
          pv: ['e2e4'],
          searchCompleted: true,
        };
        analysed += 1;
        await options.onPositionResult?.(result);
        results.push(result);
      }
      return results;
    },
    cancel(): void { wait?.(); },
  };
  const deps: GameAnalysisDependencies = {
    profiles: { resolve: async () => ({ profile, threads: 2, hashMb: 16 }) },
    engine,
    games: { getGame: async () => { throw new AnalysisCancelledError(); } },
    datasets: {
      create: async value => store.create(value),
      get: async id => store.get(id),
      updateStatus: async (id, status) => store.updateStatus(id, status),
    },
    evaluations: {
      accepted: async (id, key) => store.accepted(id, key),
      bestForGame: async (game, wantedProfile, key) =>
        store.bestForGame(game, wantedProfile, key),
      saveCheckpoint: async value => store.saveCheckpoint(value),
    },
    events: { emit: () => {} },
  };
  const orchestrator = new GameAnalysisOrchestrator(deps);
  const request = { gameId, engineProfileId: profile.id, policy, mainline };
  const running = orchestrator.start(request);
  while (!wait) await new Promise(resolve => setTimeout(resolve, 0));
  orchestrator.cancel();
  const cancelled = await running;
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(store.completedCheckpoints(gameId).length >= 1);

  const resumed = await orchestrator.start(request);
  assert.equal(resumed.status, 'completed');
  assert.ok(resumed.reusedPositions >= 1);
  assert.ok(analysed < mainline.positions.length * 2);
});
