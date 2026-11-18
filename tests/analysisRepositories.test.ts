import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AnalysisDatasetRepository,
  type AnalysisDataset,
} from '../src/analysis/analysisDatasetRepository';
import {
  EngineProfileRepository,
  type AnalysisInvoke,
  type EngineProfile,
} from '../src/analysis/engineProfileRepository';
import {
  PositionEvaluationRepository,
  validateCheckpointInput,
} from '../src/analysis/positionEvaluationRepository';
import { policyFor } from '../src/analysis/analysisPolicy';
import { positionKeyFromFen } from '../src/analysis/positionIdentity';

const profile = (overrides: Partial<EngineProfile> = {}): EngineProfile => ({
  id: 'ep_stockfish',
  engineId: 'stockfish',
  engineName: 'Stockfish',
  engineVersion: '17',
  engineType: 'stockfish',
  executableRef: '/opt/stockfish',
  backend: null,
  networkIdentity: null,
  networkPath: null,
  options: { threads: '2', hash: '16' },
  fingerprint: 'a'.repeat(64),
  metadata: {},
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const dataset = (overrides: Partial<AnalysisDataset> = {}): AnalysisDataset => ({
  id: 'ad_1',
  gameId: 'game-1',
  engineProfileId: 'ep_stockfish',
  label: null,
  policy: policyFor('standard'),
  configurationKey: 'b'.repeat(64),
  status: 'not-started',
  createdAt: 1,
  updatedAt: 1,
  completedAt: null,
  ...overrides,
});

test('configured profiles are listed and only available ones are selectable', async () => {
  const checks = new Map<string, EngineProfile>([
    ['ep_stockfish', profile()],
    ['ep_lc0', profile({
      id: 'ep_lc0',
      engineId: 'lc0',
      engineName: 'Lc0',
      engineType: 'lc0',
      availabilityStatus: 'missing-executable',
      availabilityDetail: 'not found',
    })],
  ]);
  const calls: string[] = [];
  const invoke: AnalysisInvoke = async (command, args) => {
    calls.push(command);
    if (command === 'db_engine_profile_list') return [...checks.values()];
    if (command === 'db_engine_profile_check') return checks.get(String(args?.id));
    throw new Error(`unexpected ${command}`);
  };
  const repo = new EngineProfileRepository(invoke);
  const selectable = await repo.listSelectable();
  assert.deepEqual(selectable.map(p => p.id), ['ep_stockfish']);
  assert.ok(calls.includes('db_engine_profile_check'));
});

test('registration is explicit and newly configured profiles become selectable', async () => {
  const profiles: EngineProfile[] = [];
  const invoke: AnalysisInvoke = async (command, args) => {
    if (command === 'db_engine_profile_register') {
      const input = args?.input as Record<string, unknown>;
      const created = profile({
        id: 'ep_new',
        engineId: String(input.engineId),
        engineName: String(input.engineName),
        engineType: input.engineType as EngineProfile['engineType'],
        executableRef: String(input.executableRef),
        availabilityStatus: 'unknown',
      });
      profiles.push(created);
      return created;
    }
    if (command === 'db_engine_profile_list') return profiles;
    if (command === 'db_engine_profile_check') {
      const found = profiles.find(p => p.id === args?.id)!;
      found.availabilityStatus = 'available';
      return found;
    }
    throw new Error(`unexpected ${command}`);
  };
  const repo = new EngineProfileRepository(invoke);
  assert.deepEqual(await repo.listSelectable(), []);
  const created = await repo.register({
    engineId: 'custom-a',
    engineName: 'Custom A',
    engineType: 'custom',
    executableRef: '/opt/custom-a',
  });
  assert.equal(created.id, 'ep_new');
  assert.deepEqual((await repo.listSelectable()).map(p => p.id), ['ep_new']);
});

test('profile observation reports changed identity without mutating the profile', async () => {
  let observed: Record<string, unknown> | undefined;
  const invoke: AnalysisInvoke = async (command, args) => {
    if (command !== 'db_engine_profile_observe') throw new Error(`unexpected ${command}`);
    observed = args?.observation as Record<string, unknown>;
    return profile({ availabilityStatus: 'version-mismatch' });
  };
  const repo = new EngineProfileRepository(invoke);
  const result = await repo.observe('ep_stockfish', {
    engineVersion: '18',
    options: { threads: '2', hash: '16' },
  });
  assert.equal(result.availabilityStatus, 'version-mismatch');
  assert.equal(observed?.engineVersion, '18');
  assert.equal(result.id, 'ep_stockfish');
});

test('dataset creation sends policy, idempotence flag, and never mixes profiles', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const invoke: AnalysisInvoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'db_analysis_dataset_create') return dataset();
    if (command === 'db_analysis_dataset_list') return [dataset()];
    if (command === 'db_analysis_dataset_update_status') {
      return dataset({ status: (args?.input as { status: AnalysisDataset['status'] }).status });
    }
    if (command === 'db_analysis_dataset_incomplete') return [];
    throw new Error(`unexpected ${command}`);
  };
  const repo = new AnalysisDatasetRepository(invoke);
  const created = await repo.create({
    gameId: 'game-1',
    engineProfileId: 'ep_stockfish',
    policy: policyFor('deep'),
  });
  assert.equal(created.id, 'ad_1');
  const input = calls[0]!.args?.input as Record<string, unknown>;
  assert.equal(input.gameId, 'game-1');
  assert.equal(input.engineProfileId, 'ep_stockfish');
  assert.equal(input.forceNew, false);
  assert.deepEqual((input.policy as { requestedDepth: number }).requestedDepth, 26);

  await repo.listForGame('game-1');
  await repo.updateStatus('ad_1', 'running');
  assert.equal(calls[1]!.command, 'db_analysis_dataset_list');
  assert.deepEqual(calls[2]!.args, { input: { id: 'ad_1', status: 'running' } });
});

test('checkpoint validation rejects ambiguous scores and preserves the Milestone 3 position key', async () => {
  assert.match(validateCheckpointInput({ cp: 12, mate: null }) ?? '', /^$/);
  assert.match(validateCheckpointInput({ cp: null, mate: 2 }) ?? '', /^$/);
  assert.ok(validateCheckpointInput({ cp: 12, mate: 2 }));
  assert.ok(validateCheckpointInput({ cp: null, mate: null }));

  let sent: Record<string, unknown> | undefined;
  const key = positionKeyFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  const invoke: AnalysisInvoke = async (command, args) => {
    assert.equal(command, 'db_position_evaluation_save');
    sent = args?.input as Record<string, unknown>;
    return {
      id: 'cp_1', analysisId: 'ad_1', evaluationId: 'pe_1', gameId: 'game-1',
      engineProfileId: 'ep_stockfish', positionKey: key, cp: 12, mate: null,
      perspective: 'white', depth: 14, selDepth: null, nodes: null, timeMs: null,
      multipv: 1, pv: [], searchCompleted: true, acceptance: 'accepted',
      acceptanceReason: 'policy target satisfied', isLatest: true, isAccepted: true,
      createdAt: 1,
    };
  };
  const repo = new PositionEvaluationRepository(invoke);
  await repo.saveCheckpoint({
    analysisId: 'ad_1',
    positionKey: key,
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    cp: 12,
    depth: 14,
    searchCompleted: true,
  });
  assert.equal(sent?.positionKey, key);
  assert.equal(key, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -');
  await assert.rejects(
    repo.saveCheckpoint({
      analysisId: 'ad_1',
      positionKey: key,
      fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      cp: 12,
      mate: 2,
      depth: 14,
      searchCompleted: true,
    }),
    /exactly one of cp or mate/,
  );
});

test('cross-dataset best lookups are read-only and preserve batch order', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const found = {
    id: 'cp_best', analysisId: 'ad_live', evaluationId: 'pe_1', gameId: 'game-1',
    engineProfileId: 'ep_stockfish', positionKey: 'position-a', cp: 18, mate: null,
    perspective: 'white' as const, depth: 24, selDepth: 30, nodes: 1000,
    timeMs: 900, multipv: 1, pv: ['e2e4'], searchCompleted: true,
    acceptance: 'accepted' as const, acceptanceReason: null, isLatest: true,
    isAccepted: true, createdAt: 3,
  };
  const invoke: AnalysisInvoke = async (command, args) => {
    calls.push({ command, args });
    if (command === 'db_position_evaluation_best') return found;
    if (command === 'db_position_evaluation_best_batch') return [found];
    throw new Error(`unexpected ${command}`);
  };
  const repo = new PositionEvaluationRepository(invoke);
  assert.equal((await repo.bestForGame('game-1', 'ep_stockfish', 'position-a'))?.depth, 24);
  const batch = await repo.bestForGameBatch(
    'game-1',
    'ep_stockfish',
    ['position-a', 'position-missing'],
  );
  assert.deepEqual(batch.map(item => item.positionKey), ['position-a']);
  assert.deepEqual(calls[0]!.args, {
    gameId: 'game-1',
    engineProfileId: 'ep_stockfish',
    positionKey: 'position-a',
  });
  assert.deepEqual(calls[1]!.args, {
    gameId: 'game-1',
    engineProfileId: 'ep_stockfish',
    positionKeys: ['position-a', 'position-missing'],
  });
});
