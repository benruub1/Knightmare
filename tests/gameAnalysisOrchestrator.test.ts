import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnalysisPolicy } from '../src/analysis/analysisPolicy';
import type {
  AnalysisDataset,
} from '../src/analysis/analysisDatasetRepository';
import type { AnalysisEvent } from '../src/analysis/analysisEvents';
import type {
  EngineAnalysisSession,
  EngineRunOptions,
} from '../src/analysis/engineAnalysisAdapter';
import {
  BuiltinEngineProfileResolver,
  EngineProfileResolver,
  EngineResolutionError,
  builtinEngineProfileId,
  type EngineRuntimeIdentity,
  type ProfileRepositoryPort,
} from '../src/analysis/engineProfileResolver';
import type { EngineProfile } from '../src/analysis/engineProfileRepository';
import type { EngineSettings } from '../src/engineClient';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import {
  AnalysisAlreadyRunningError,
  GameAnalysisOrchestrator,
  type GameAnalysisDependencies,
  type GameAnalysisRequest,
} from '../src/analysis/gameAnalysisOrchestrator';
import type {
  EnginePositionResult,
} from '../src/gameAnalysisEngine';
import {
  AnalysisCancelledError,
  InvalidEngineResponseError,
} from '../src/gameAnalysisEngine';
import type {
  EvaluationCheckpoint,
  EvaluationCheckpointInput,
} from '../src/analysis/positionEvaluationRepository';
import { positionKeyFromFen } from '../src/analysis/positionIdentity';
import { setConfiguredEngines } from '../src/settings';

const PGN = '1. e4 e5 2. Nf3 Nc6';
const mainline = mainlineFromPgn(PGN);

const policy: AnalysisPolicy = { name: 'custom', requestedDepth: 10 };
const profile: EngineProfile = {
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
};

const checkpoint = (
  input: EvaluationCheckpointInput,
  overrides: Partial<EvaluationCheckpoint> = {},
): EvaluationCheckpoint => ({
  id: `cp_${input.positionKey}`,
  analysisId: input.analysisId,
  evaluationId: `pe_${input.positionKey}`,
  gameId: 'game-1',
  engineProfileId: profile.id,
  positionKey: input.positionKey,
  cp: input.cp ?? null,
  mate: input.mate ?? null,
  perspective: 'white',
  depth: input.depth,
  selDepth: input.selDepth ?? null,
  nodes: input.nodes ?? null,
  timeMs: input.timeMs ?? null,
  multipv: input.multipv ?? 1,
  pv: input.pv ?? [],
  searchCompleted: input.searchCompleted,
  acceptance: 'accepted',
  acceptanceReason: 'policy target satisfied',
  isLatest: true,
  isAccepted: input.accept !== false,
  createdAt: 1,
  ...overrides,
});

class FakeDatasets {
  readonly items: AnalysisDataset[] = [];
  private next = 0;

  seed(item: AnalysisDataset): void {
    this.items.push(item);
  }

  async create(input: {
    gameId: string;
    engineProfileId: string;
    policy: AnalysisPolicy;
    label?: string | null;
    forceNew?: boolean;
  }): Promise<AnalysisDataset> {
    const existing = this.items.find(
      item =>
        item.gameId === input.gameId &&
        item.engineProfileId === input.engineProfileId &&
        JSON.stringify(item.policy) === JSON.stringify(input.policy) &&
        !input.forceNew,
    );
    if (existing) return existing;
    const created: AnalysisDataset = {
      id: `ad_${++this.next}`,
      gameId: input.gameId,
      engineProfileId: input.engineProfileId,
      label: input.label ?? null,
      policy: input.policy,
      configurationKey: 'b'.repeat(64),
      status: 'not-started',
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };
    this.items.push(created);
    return created;
  }

  async get(id: string): Promise<AnalysisDataset> {
    return this.items.find(item => item.id === id)!;
  }

  async updateStatus(id: string, status: AnalysisDataset['status']): Promise<AnalysisDataset> {
    const item = this.items.find(candidate => candidate.id === id)!;
    if (!allowedTransition(item.status, status)) {
      throw new Error(`invalid analysis status transition: ${item.status} -> ${status}`);
    }
    item.status = status;
    item.updatedAt += 1;
    if (status === 'completed') item.completedAt = item.updatedAt;
    return item;
  }
}

const allowedTransition = (
  from: AnalysisDataset['status'],
  to: AnalysisDataset['status'],
): boolean => {
  if (from === to) return true;
  switch (to) {
    case 'not-started':
      return false;
    case 'queued':
      return ['not-started', 'stale', 'partially-analysed', 'failed', 'cancelled'].includes(from);
    case 'running':
      return ['not-started', 'queued', 'stale', 'partially-analysed', 'failed', 'cancelled'].includes(from);
    case 'partially-analysed':
      return from === 'running';
    case 'completed':
      return ['running', 'partially-analysed'].includes(from);
    case 'cancelled':
      return ['not-started', 'queued', 'running', 'partially-analysed', 'stale'].includes(from);
    case 'failed':
      return ['queued', 'running', 'partially-analysed'].includes(from);
    case 'stale':
      return from !== 'not-started';
  }
};

class FakeEvaluations {
  readonly acceptedByKey = new Map<string, EvaluationCheckpoint>();
  readonly bestByKey = new Map<string, EvaluationCheckpoint>();
  readonly saved: EvaluationCheckpointInput[] = [];

  async accepted(analysisId: string, positionKey: string): Promise<EvaluationCheckpoint | null> {
    return this.acceptedByKey.get(`${analysisId}:${positionKey}`) ?? null;
  }

  async bestForGame(
    _gameId: string,
    engineProfileId: string,
    positionKey: string,
  ): Promise<EvaluationCheckpoint | null> {
    return this.bestByKey.get(`${engineProfileId}:${positionKey}`) ?? null;
  }

  async saveCheckpoint(input: EvaluationCheckpointInput): Promise<EvaluationCheckpoint> {
    this.saved.push(input);
    const saved = checkpoint(input);
    this.acceptedByKey.set(`${input.analysisId}:${input.positionKey}`, saved);
    return saved;
  }
}

class FakeEngine {
  readonly analysed: number[] = [];
  readonly started: number[] = [];
  readonly runs: EngineRunOptions[] = [];
  releases = 0;
  begins = 0;
  cancels = 0;
  private cancelled = false;
  private wait?: { resolve: () => void; reject: (error: Error) => void };

  constructor(
    private readonly depth = policy.requestedDepth!,
    private readonly failAfter?: number,
    private readonly pause = false,
    private readonly failure?: Error,
  ) {}

  async begin(): Promise<EngineAnalysisSession> {
    this.begins += 1;
    return {
      generation: 1,
      release: () => {
        this.releases += 1;
      },
    };
  }

  async analyse(
    _session: EngineAnalysisSession,
    options: EngineRunOptions,
  ): Promise<EnginePositionResult[]> {
    this.cancelled = false;
    this.runs.push(options);
    const results: EnginePositionResult[] = [];
    try {
      for (let index = 0; index < options.positions.length; index++) {
        if (this.cancelled) throw new AnalysisCancelledError();
        const position = options.positions[index]!;
        this.started.push(position.ply);
        await options.onPositionStart?.(position);
        if (this.pause && index === 0) {
          await new Promise<void>((resolve, reject) => {
            this.wait = { resolve, reject };
          });
        }
        if (this.cancelled) throw new AnalysisCancelledError();
        if (this.failAfter !== undefined && index >= this.failAfter) {
          throw this.failure ?? new Error('engine crashed');
        }
        const result: EnginePositionResult = {
          ply: position.ply,
          fen: position.fen,
          stm: position.stm,
          score: { cp: position.ply * 10 },
          depth: this.depth,
          nodes: 1000 + position.ply,
          millis: 100 + position.ply,
          pv: ['e2e4'],
          bestmove: 'e2e4',
          searchCompleted: true,
        };
        this.analysed.push(position.ply);
        await options.onPositionResult?.(result);
        results.push(result);
      }
      return results;
    } finally {
      this.wait = undefined;
    }
  }

  cancel(): void {
    this.cancels += 1;
    this.cancelled = true;
    this.wait?.reject(new AnalysisCancelledError());
  }

  unblock(): void {
    this.wait?.resolve();
  }
}

const requested = (
  overrides: Partial<GameAnalysisRequest> = {},
): GameAnalysisRequest => ({
  gameId: 'game-1',
  engineProfileId: profile.id,
  policy,
  ...overrides,
});

const harness = (
  options: {
    engine?: FakeEngine;
    datasets?: FakeDatasets;
    evaluations?: FakeEvaluations;
    resolvedProfile?: typeof profile;
    pgn?: string;
  } = {},
) => {
  const events: AnalysisEvent[] = [];
  const engine = options.engine ?? new FakeEngine();
  const datasets = options.datasets ?? new FakeDatasets();
  const evaluations = options.evaluations ?? new FakeEvaluations();
  const deps: GameAnalysisDependencies = {
    profiles: {
      resolve: async () =>
        options.resolvedProfile === undefined
          ? { profile, threads: 2, hashMb: 16 }
          : { profile: options.resolvedProfile, threads: 2, hashMb: 16 },
    },
    engine,
    games: {
      getGame: async () => ({ pgn: options.pgn ?? PGN }),
    },
    datasets,
    evaluations,
    events: {
      emit: event => {
        events.push(event);
      },
    },
    now: (() => {
      let now = 0;
      return () => ++now;
    })(),
  };
  return {
    orchestrator: new GameAnalysisOrchestrator(deps),
    engine,
    datasets,
    evaluations,
    events,
  };
};

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('condition was not reached');
};

test('orchestrator analyses the mainline sequentially and publishes typed events', async () => {
  const h = harness();
  const result = await h.orchestrator.start(requested());

  assert.equal(result.status, 'completed');
  assert.equal(result.completedPositions, mainline.positions.length);
  assert.equal(result.totalPositions, mainline.positions.length);
  assert.equal(result.analysedPositions, mainline.positions.length);
  assert.equal(result.reusedPositions, 0);
  assert.equal(result.dataset.status, 'completed');
  assert.equal(h.engine.begins, 1);
  assert.equal(h.engine.releases, 1);
  assert.deepEqual(h.engine.analysed, mainline.positions.map(position => position.ply));
  assert.equal(h.evaluations.saved.length, mainline.positions.length);
  for (const saved of h.evaluations.saved) {
    assert.equal('cp' in saved, true);
    assert.equal(saved.mate ?? null, null);
    assert.equal(saved.searchCompleted, true);
  }

  assert.equal(result.derived.result.status, 'complete');
  assert.equal(result.derived.acceptedPositions, mainline.positions.length);
  assert.ok(result.derived.result.players.white.accuracy !== undefined);
  assert.ok(result.derived.classifications.every(item => item.status === 'evaluated'));

  assert.equal(h.events[0]!.kind, 'analysis-started');
  assert.equal(h.events.at(-1)!.kind, 'analysis-completed');
  assert.equal(h.events.filter(event => event.kind === 'position-started').length, mainline.positions.length);
  assert.equal(h.events.filter(event => event.kind === 'evaluation-updated').length, mainline.positions.length);
  assert.equal(h.events.filter(event => event.kind === 'position-completed').length, mainline.positions.length);
  assert.equal(h.events.filter(event => event.kind === 'progress-updated').length, mainline.positions.length);
  assert.equal(h.events.some(event => event.kind === 'analysis-failed'), false);
  for (const event of h.events) {
    assert.equal(event.gameId, 'game-1');
    assert.equal(event.engineProfileId, profile.id);
    assert.ok(event.analysisId.startsWith('ad_'));
  }
});

test('orchestrator reuses sufficient checkpoints only from the same dataset and profile', async () => {
  const h = harness();
  const dataset: AnalysisDataset = {
    id: 'ad_resume',
    gameId: 'game-1',
    engineProfileId: profile.id,
    label: null,
    policy,
    configurationKey: 'b'.repeat(64),
    status: 'partially-analysed',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  h.datasets.seed(dataset);
  const first = mainline.positions[0]!;
  const sufficient = checkpoint({
    analysisId: dataset.id,
    positionKey: first.positionKey,
    fen: first.fen,
    cp: 12,
    depth: policy.requestedDepth!,
    searchCompleted: true,
  });
  h.evaluations.acceptedByKey.set(`${dataset.id}:${first.positionKey}`, sufficient);

  const result = await h.orchestrator.start(requested());

  assert.equal(result.status, 'completed');
  assert.equal(result.reusedPositions, 1);
  assert.equal(result.analysedPositions, mainline.positions.length - 1);
  assert.equal(h.engine.analysed.length, mainline.positions.length - 1);
  assert.ok(!h.engine.analysed.includes(first.ply));
  assert.equal(h.evaluations.saved.some(item => item.positionKey === first.positionKey), false);
});

test('orchestrator reuses the deepest compatible checkpoint across live/full-game datasets', async () => {
  const h = harness();
  const first = mainline.positions[0]!;
  h.evaluations.bestByKey.set(
    `${profile.id}:${first.positionKey}`,
    checkpoint({
      analysisId: 'ad_live',
      positionKey: first.positionKey,
      fen: first.fen,
      cp: 42,
      depth: 24,
      searchCompleted: true,
    }),
  );

  const result = await h.orchestrator.start(requested());

  assert.equal(result.status, 'completed');
  assert.equal(result.reusedPositions, 1);
  assert.equal(h.engine.analysed.includes(first.ply), false);
  assert.equal(h.evaluations.saved.some(item => item.positionKey === first.positionKey), false);
});

test('orchestrator never downgrades a deeper accepted result to a shallower cross-dataset one', async () => {
  const h = harness();
  const dataset: AnalysisDataset = {
    id: 'ad_deep',
    gameId: 'game-1',
    engineProfileId: profile.id,
    label: null,
    policy,
    configurationKey: 'b'.repeat(64),
    status: 'partially-analysed',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  h.datasets.seed(dataset);
  const first = mainline.positions[0]!;
  const deeper = checkpoint({
    analysisId: dataset.id,
    positionKey: first.positionKey,
    fen: first.fen,
    cp: 20,
    depth: 22,
    searchCompleted: true,
  });
  h.evaluations.acceptedByKey.set(`${dataset.id}:${first.positionKey}`, deeper);
  h.evaluations.bestByKey.set(
    `${profile.id}:${first.positionKey}`,
    checkpoint({
      analysisId: 'ad_live',
      positionKey: first.positionKey,
      fen: first.fen,
      cp: 10,
      depth: 8,
      searchCompleted: true,
    }),
  );

  const result = await h.orchestrator.start(requested());
  assert.equal(result.reusedPositions, 1);
  assert.equal(h.engine.analysed.includes(first.ply), false);
});

test('orchestrator does not reuse another profile checkpoint or a below-target one', async () => {
  const h = harness();
  const dataset: AnalysisDataset = {
    id: 'ad_1',
    gameId: 'game-1',
    engineProfileId: profile.id,
    label: null,
    policy,
    configurationKey: 'b'.repeat(64),
    status: 'partially-analysed',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  h.datasets.seed(dataset);
  const first = mainline.positions[0]!;
  const second = mainline.positions[1]!;
  const shallow = checkpoint(
    {
      analysisId: dataset.id,
      positionKey: first.positionKey,
      fen: first.fen,
      cp: 12,
      depth: 4,
      searchCompleted: true,
    },
    { depth: 4, isAccepted: false, acceptance: 'below-target' },
  );
  const foreign = checkpoint(
    {
      analysisId: dataset.id,
      positionKey: second.positionKey,
      fen: second.fen,
      cp: 20,
      depth: 10,
      searchCompleted: true,
    },
    { engineProfileId: 'ep_other' },
  );
  h.evaluations.acceptedByKey.set(`${dataset.id}:${first.positionKey}`, shallow);
  h.evaluations.acceptedByKey.set(`${dataset.id}:${second.positionKey}`, foreign);

  const result = await h.orchestrator.start(requested());
  assert.equal(result.status, 'completed');
  assert.equal(result.reusedPositions, 0);
  assert.equal(h.engine.analysed.length, mainline.positions.length);
});

test('orchestrator honours an explicitly accepted below-target checkpoint', async () => {
  const h = harness();
  const dataset: AnalysisDataset = {
    id: 'ad_explicit',
    gameId: 'game-1',
    engineProfileId: profile.id,
    label: null,
    policy,
    configurationKey: 'b'.repeat(64),
    status: 'partially-analysed',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  h.datasets.seed(dataset);
  const first = mainline.positions[0]!;
  h.evaluations.acceptedByKey.set(
    `${dataset.id}:${first.positionKey}`,
    checkpoint(
      {
        analysisId: dataset.id,
        positionKey: first.positionKey,
        fen: first.fen,
        cp: 12,
        depth: 4,
        searchCompleted: true,
      },
      { depth: 4, isAccepted: true, acceptanceReason: 'explicitly accepted' },
    ),
  );

  const result = await h.orchestrator.start(requested());
  assert.equal(result.status, 'completed');
  assert.equal(result.reusedPositions, 1);
  assert.ok(!h.engine.analysed.includes(first.ply));
});

test('orchestrator resumes after an engine failure and preserves completed checkpoints', async () => {
  const h = harness({ engine: new FakeEngine(10, 1) });
  const first = await h.orchestrator.start(requested());

  assert.equal(first.status, 'failed');
  assert.equal(first.completedPositions, 1);
  assert.match(first.error ?? '', /engine crashed/);
  assert.equal(first.dataset.status, 'failed');
  assert.equal(h.evaluations.saved.length, 1);
  assert.equal(h.events.at(-1)!.kind, 'analysis-failed');
  assert.equal(h.engine.releases, 1);

  const recovery = harness({
    datasets: h.datasets,
    evaluations: h.evaluations,
    engine: new FakeEngine(),
  });
  const second = await recovery.orchestrator.resume(first.dataset.id);
  assert.equal(second.status, 'completed');
  assert.equal(second.reusedPositions, 1);
  assert.equal(second.analysedPositions, mainline.positions.length - 1);
  assert.equal(recovery.engine.analysed.length, mainline.positions.length - 1);
  assert.equal(
    recovery.events.filter(event => event.kind === 'position-completed' && event.reused).length,
    1,
  );

  const already = await recovery.orchestrator.resume(second.dataset.id);
  assert.equal(already.status, 'completed');
  assert.equal(already.reusedPositions, mainline.positions.length);
  assert.equal(recovery.engine.begins, 1);
});

test('orchestrator handles cancellation and marks the dataset cancelled', async () => {
  const h = harness({ engine: new FakeEngine(10, undefined, true) });
  const running = h.orchestrator.start(requested());
  await waitFor(() => h.events.some(event => event.kind === 'position-started'));
  assert.equal(h.orchestrator.cancel(), true);

  const result = await running;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.dataset.status, 'cancelled');
  assert.equal(h.engine.cancels, 1);
  assert.equal(h.engine.releases, 1);
  assert.equal(h.events.at(-1)!.kind, 'analysis-cancelled');
  assert.ok(h.events.some(event => event.kind === 'analysis-started'));

  const recovery = harness({ datasets: h.datasets, evaluations: h.evaluations });
  const resumed = await recovery.orchestrator.resume(result.dataset.id);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.reusedPositions, 0);
  assert.equal(resumed.analysedPositions, mainline.positions.length);
});

test('orchestrator maps depth, node, time, and minimum-depth policies to engine limits', async () => {
  const depth = harness();
  await depth.orchestrator.start(requested());
  assert.equal(depth.engine.runs[0]!.depth, 10);
  assert.equal(depth.engine.runs[0]!.nodes, null);
  assert.equal(depth.engine.runs[0]!.movetimeMs, null);

  const time = harness();
  await time.orchestrator.start(requested({ policy: { name: 'custom', requestedTimeMs: 50 } }));
  assert.equal(time.engine.runs[0]!.depth, null);
  assert.equal(time.engine.runs[0]!.nodes, null);
  assert.equal(time.engine.runs[0]!.movetimeMs, 50);

  const nodes = harness();
  await nodes.orchestrator.start(requested({ policy: { name: 'custom', requestedNodes: 500 } }));
  assert.equal(nodes.engine.runs[0]!.depth, null);
  assert.equal(nodes.engine.runs[0]!.nodes, 500);
  assert.equal(nodes.engine.runs[0]!.movetimeMs, null);

  const minimum = harness({ engine: new FakeEngine(12) });
  await minimum.orchestrator.start(requested({ policy: { name: 'custom', minDepth: 12 } }));
  assert.equal(minimum.engine.runs[0]!.depth, 12);
  assert.equal(minimum.engine.runs[0]!.movetimeMs, null);
});

test('repeated positions are stored and scheduled once while every ply is derived', async () => {
  const repeatPgn = '1. Nf3 Nf6 2. Ng1 Ng8';
  const repeatMainline = mainlineFromPgn(repeatPgn);
  assert.equal(repeatMainline.positions.length, 5);
  assert.equal(new Set(repeatMainline.positions.map(position => position.positionKey)).size, 4);

  const h = harness({ pgn: repeatPgn });
  const result = await h.orchestrator.start(requested());
  assert.equal(result.status, 'completed');
  assert.equal(result.totalPositions, 4);
  assert.equal(result.completedPositions, 4);
  assert.equal(h.engine.analysed.length, 4);
  assert.equal(result.derived.acceptedPositions, 4);
  assert.equal(result.derived.totalPositions, 4);
  assert.equal(result.derived.result.positions.length, 5);
  assert.equal(result.derived.result.status, 'complete');
});

test('orchestrator reports invalid engine responses as failed', async () => {
  const h = harness({
    engine: new FakeEngine(10, 0, false, new InvalidEngineResponseError('no evaluation')),
  });
  const result = await h.orchestrator.start(requested());
  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /no evaluation/);
  assert.equal(result.dataset.status, 'failed');
  assert.equal(h.events.at(-1)!.kind, 'analysis-failed');
  assert.equal(h.engine.releases, 1);
});

test('duplicate requests share one promise and conflicting jobs are rejected', async () => {
  const h = harness({ engine: new FakeEngine(10, undefined, true) });
  const first = h.orchestrator.start(requested());
  await waitFor(() => h.events.length > 0);
  const duplicate = h.orchestrator.start(requested());
  assert.equal(duplicate, first);
  await assert.rejects(
    h.orchestrator.start(requested({ gameId: 'game-2' })),
    AnalysisAlreadyRunningError,
  );
  await assert.rejects(
    h.orchestrator.start(requested({ forceNew: true })),
    AnalysisAlreadyRunningError,
  );

  h.orchestrator.shutdown();
  const result = await first;
  assert.equal(result.status, 'cancelled');

  const next = harness({ datasets: h.datasets, evaluations: h.evaluations });
  const completed = await next.orchestrator.start(requested());
  assert.equal(completed.status, 'completed');
});

test('derived analysis ignores checkpoints for a different engine profile', async () => {
  const h = harness();
  const dataset: AnalysisDataset = {
    id: 'ad_other',
    gameId: 'game-1',
    engineProfileId: 'ep_other',
    label: null,
    policy,
    configurationKey: 'c'.repeat(64),
    status: 'completed',
    createdAt: 1,
    updatedAt: 1,
    completedAt: 2,
  };
  h.datasets.seed(dataset);
  for (const position of mainline.positions) {
    h.evaluations.acceptedByKey.set(
      `${dataset.id}:${position.positionKey}`,
      checkpoint(
        {
          analysisId: dataset.id,
          positionKey: position.positionKey,
          fen: position.fen,
          cp: 10,
          depth: 10,
          searchCompleted: true,
        },
        { engineProfileId: 'ep_other' },
      ),
    );
  }

  const result = await h.orchestrator.start(requested());
  assert.equal(result.status, 'completed');
  assert.equal(result.reusedPositions, 0);
  assert.equal(result.completedPositions, mainline.positions.length);
  assert.equal(h.engine.analysed.length, mainline.positions.length);
});

test('profile resolution rejects mismatched or unsupported registered profiles', async () => {
  const base: ProfileRepositoryPort = {
    get: async () => profile,
    checkAvailability: async () => profile,
    observe: async () => profile,
  };
  const currentIdentity: EngineRuntimeIdentity = {
    path: '/opt/stockfish',
    name: 'Stockfish 17',
    author: 'the Stockfish developers',
    pathMatches: true,
  };
  const resolver = (identity: Partial<EngineRuntimeIdentity> = {}, repo = base) =>
    new EngineProfileResolver(repo, {
      get: async () => ({ ...currentIdentity, ...identity }),
    });

  const resolved = await resolver().resolve(profile.id);
  assert.equal(resolved.profile.id, profile.id);
  assert.equal(resolved.threads, 2);
  assert.equal(resolved.hashMb, 16);

  await assert.rejects(
    resolver({ pathMatches: false, path: '/opt/other' }).resolve(profile.id),
    (error: unknown) =>
      error instanceof EngineResolutionError && error.code === 'executable-mismatch',
  );
  await assert.rejects(
    resolver({ name: 'Stockfish 16' }).resolve(profile.id),
    (error: unknown) => error instanceof EngineResolutionError && error.code === 'version-mismatch',
  );
  await assert.rejects(
    resolver({}, {
      ...base,
      get: async () => profile,
      checkAvailability: async () => ({ ...profile, availabilityStatus: 'missing-executable' }),
    }).resolve(profile.id),
    (error: unknown) =>
      error instanceof EngineResolutionError && error.code === 'profile-unavailable',
  );
  // An unpinned version is identified by its executable path alone.
  const unpinned = await resolver({}, {
    ...base,
    get: async () => ({ ...profile, engineVersion: null }),
    checkAvailability: async () => ({ ...profile, engineVersion: null }),
  }).resolve(profile.id);
  assert.equal(unpinned.profile.id, profile.id);

  // The UCI process is generic: a Leela profile resolves like any other.
  const leela = await resolver({ name: 'Lc0 v0.31.2' }, {
    ...base,
    get: async () => ({ ...profile, engineType: 'lc0', engineVersion: '0.31.2' }),
    checkAvailability: async () => ({ ...profile, engineType: 'lc0', engineVersion: '0.31.2' }),
  }).resolve(profile.id);
  assert.equal(leela.profile.id, profile.id, 'a Leela profile resolves like any UCI engine');
  const multipvProfile = await resolver({}, {
    ...base,
    get: async () => ({ ...profile, options: { threads: '2', multipv: '4' } }),
    checkAvailability: async () => ({ ...profile, options: { threads: '2', multipv: '4' } }),
  }).resolve(profile.id);
  assert.equal(
    multipvProfile.profile.id,
    profile.id,
    'MultiPV is a presentation option and never blocks resolution',
  );
});

test('builtin analysis profiles mirror the normal engine settings without registration', async () => {
  setConfiguredEngines([
    {
      id: 'testfish',
      label: 'TestFish 17',
      executablePath: '/opt/stockfish',
      detectedVersion: '17',
    },
  ]);
  try {
    const settings: EngineSettings = {
      multipleLines: 2,
      multipleArrows: 1,
      movetimeMs: 8000,
      threads: 4,
      hashMb: 128,
      engineId: 'configured:testfish',
    };
    const identity: EngineRuntimeIdentity = {
      path: '/opt/stockfish',
      name: 'TestFish 17',
      author: 'the TestFish developers',
      pathMatches: true,
    };
    const resolver = (current = settings) =>
      new BuiltinEngineProfileResolver(() => current, { get: async () => identity });

    const profileId = builtinEngineProfileId('configured:testfish');
    const resolved = await resolver().resolve(profileId);
    assert.equal(resolved.profile.id, profileId);
    assert.equal(resolved.profile.engineId, 'configured:testfish');
    assert.equal(resolved.profile.executableRef, '/opt/stockfish');
    assert.deepEqual(resolved.profile.options, { threads: '4', hash: '128' });
    assert.equal(resolved.threads, 4);
    assert.equal(resolved.hashMb, 128);

    // Threads/hash are runtime tuning, not identity: changing them keeps the
    // same builtin analysis profile and fingerprint.
    const retuned = await resolver({ ...settings, threads: 1, hashMb: 16 }).resolve(profileId);
    assert.equal(retuned.profile.id, profileId);
    assert.equal(retuned.profile.fingerprint, resolved.profile.fingerprint);
    assert.deepEqual(retuned.profile.options, { threads: '1', hash: '16' });

    await assert.rejects(
      resolver().resolve(builtinEngineProfileId('missing')),
      (error: unknown) =>
        error instanceof EngineResolutionError && error.code === 'profile-not-found',
    );
    // The live board selection may already have moved on; the profile's own
    // engine still resolves, with neutral settings.
    const moved = await resolver({ ...settings, engineId: 'other' }).resolve(profileId);
    assert.equal(moved.profile.id, profileId);
    assert.deepEqual(moved.profile.options, { threads: '1', hash: '16' });

    // A genuinely wrong running executable is still rejected for builtin
    // profiles; selection fixes must not weaken this guard.
    const mismatched = new BuiltinEngineProfileResolver(
      () => settings,
      {
        get: async () => ({
          ...identity,
          path: '/opt/other',
          pathMatches: false,
        }),
      },
    );
    await assert.rejects(
      mismatched.resolve(profileId),
      (error: unknown) =>
        error instanceof EngineResolutionError &&
        error.code === 'executable-mismatch' &&
        /not the running engine process/.test(error.message),
    );
  } finally {
    setConfiguredEngines([]);
  }
});

test('position identity and mainline reconstruction stay tied to the existing tree model', () => {
  assert.equal(mainline.positions.length, 5);
  assert.equal(mainline.moves.length, 4);
  assert.deepEqual(
    mainline.positions.map(position => position.positionKey),
    mainline.positions.map(position => positionKeyFromFen(position.fen)),
  );
  assert.equal(mainline.startPly, 0);
  assert.equal(mainline.startColor, 'white');
});
