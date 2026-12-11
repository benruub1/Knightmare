// Sequential analysis coordinator. It owns one active job, reconstructs the
// mainline with existing tree code, reuses sufficient accepted checkpoints
// from the same dataset/profile, persists each completed search, and exposes
// low-frequency typed events for the future live analysis UI.

import type { AnalysisPolicy } from './analysisPolicy';
import type {
  AnalysisDataset,
  AnalysisDatasetRepository,
  AnalysisStatus,
} from './analysisDatasetRepository';
import { checkpointSatisfiesPolicy } from './checkpointPolicy';
import {
  derivedGameAnalysisService,
  type DerivedAnalysis,
  type DerivedGameAnalysisService,
} from './derivedGameAnalysis';
import type { AnalysisEnginePort, EngineAnalysisSession } from './engineAnalysisAdapter';
import type { EngineProfileResolver } from './engineProfileResolver';
import type { AnalysisEventSink } from './analysisEvents';
import {
  AnalysisCancelledError,
  type BatchAnalysisPosition,
} from '../gameAnalysisEngine';
import {
  mainlineFromPgn,
  type GameMainline,
  type MainlinePosition,
} from './gameAnalysisSource';
import type {
  EvaluationCheckpoint,
  PositionEvaluationRepository,
} from './positionEvaluationRepository';
import type { Game } from '../libraryDb';

export interface GameAnalysisRequest {
  gameId: string;
  engineProfileId: string;
  policy: AnalysisPolicy;
  label?: string | null;
  forceNew?: boolean;
  /** Internal resume target; keeps a forced-new dataset bound to its exact id. */
  datasetId?: string;
  mainline?: GameMainline;
  onDerived?: (analysis: DerivedAnalysis) => void;
  /** Optional in-memory reuse source (for example the working overlay) so a
   *  new run can keep deeper accepted results without reading legacy tables. */
  reuse?: (
    positionKey: string,
  ) => EvaluationCheckpoint | null | undefined | Promise<EvaluationCheckpoint | null | undefined>;
}

export type AnalysisRunStatus = 'completed' | 'cancelled' | 'failed';

export interface GameAnalysisRunResult {
  status: AnalysisRunStatus;
  dataset: AnalysisDataset;
  derived: DerivedAnalysis;
  completedPositions: number;
  totalPositions: number;
  reusedPositions: number;
  analysedPositions: number;
  failedPositions: number;
  durationMs: number;
  error?: string;
}

export interface GameReader {
  getGame(id: string): Promise<Pick<Game, 'pgn'>>;
}

export type DatasetRepositoryPort = Pick<
  AnalysisDatasetRepository,
  'create' | 'get' | 'updateStatus'
>;

export type EvaluationRepositoryPort = Pick<
  PositionEvaluationRepository,
  'accepted' | 'bestForGame' | 'saveCheckpoint'
>;

export type ProfileResolverPort = Pick<EngineProfileResolver, 'resolve'>;

export interface GameAnalysisDependencies {
  profiles: ProfileResolverPort;
  engine: AnalysisEnginePort;
  games: GameReader;
  datasets: DatasetRepositoryPort;
  evaluations: EvaluationRepositoryPort;
  events: AnalysisEventSink;
  derived?: DerivedGameAnalysisService;
  now?: () => number;
}

export class AnalysisAlreadyRunningError extends Error {
  constructor(message = 'another game analysis is already running') {
    super(message);
    this.name = 'AnalysisAlreadyRunningError';
  }
}

interface ActiveRun {
  key: string;
  token: RunToken;
  promise: Promise<GameAnalysisRunResult>;
}

interface RunToken {
  key: string;
  analysisId?: string;
  cancelled: boolean;
  cancelReason?: string;
}

const requestKey = (request: GameAnalysisRequest): string =>
  [
    request.datasetId ?? '',
    request.gameId,
    request.engineProfileId,
    request.policy.name,
    request.policy.requestedDepth ?? '',
    request.policy.requestedTimeMs ?? '',
    request.policy.requestedNodes ?? '',
    request.policy.minDepth ?? '',
  ].join('|');

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class GameAnalysisOrchestrator {
  private active?: ActiveRun;
  private readonly derived: DerivedGameAnalysisService;

  constructor(private readonly deps: GameAnalysisDependencies) {
    this.derived = deps.derived ?? derivedGameAnalysisService;
  }

  start(request: GameAnalysisRequest): Promise<GameAnalysisRunResult> {
    const key = requestKey(request);
    if (this.active) {
      if (this.active.key === key && !request.forceNew) return this.active.promise;
      return Promise.reject(
        new AnalysisAlreadyRunningError(
          `analysis ${this.active.token.analysisId ?? '(starting)'} is already running`,
        ),
      );
    }

    const token: RunToken = { key, cancelled: false };
    const active: ActiveRun = {
      key,
      token,
      promise: this.execute(request, token).finally(() => {
        if (this.active === active) this.active = undefined;
      }),
    };
    this.active = active;
    return active.promise;
  }

  /** Resume an incomplete/cancelled/failed dataset by id after a restart. */
  async resume(datasetId: string): Promise<GameAnalysisRunResult> {
    if (this.active?.token.analysisId === datasetId) return this.active.promise;
    const dataset = await this.deps.datasets.get(datasetId);
    return this.start({
      datasetId: dataset.id,
      gameId: dataset.gameId,
      engineProfileId: dataset.engineProfileId,
      policy: dataset.policy,
      label: dataset.label,
    });
  }

  cancel(analysisId?: string): boolean {
    const active = this.active;
    if (!active) return false;
    const run = active.token;
    if (analysisId && run.analysisId !== analysisId) return false;
    if (run.cancelled) return true;
    run.cancelled = true;
    run.cancelReason = 'cancelled by user';
    this.deps.engine.cancel();
    return true;
  }

  cancelAll(): void {
    this.cancel();
  }

  /** Application shutdown hook; cancels the active job and stops its search. */
  shutdown(): void {
    this.cancelAll();
  }

  private async execute(
    request: GameAnalysisRequest,
    run: RunToken,
  ): Promise<GameAnalysisRunResult> {
    const startedAt = this.now();
    const resolved = await this.deps.profiles.resolve(request.engineProfileId);
    if (run.cancelled) throw new AnalysisCancelledError();
    const mainline =
      request.mainline ??
      mainlineFromPgn((await this.deps.games.getGame(request.gameId)).pgn);
    if (run.cancelled) throw new AnalysisCancelledError();
    if (mainline.positions.length === 0) {
      throw new Error('the game has no positions to analyse');
    }

    const dataset = request.datasetId
      ? await this.deps.datasets.get(request.datasetId)
      : await this.deps.datasets.create({
          gameId: request.gameId,
          engineProfileId: request.engineProfileId,
          policy: request.policy,
          label: request.label ?? null,
          forceNew: request.forceNew ?? false,
        });
    run.analysisId = dataset.id;
    if (this.active) this.active.token.analysisId = dataset.id;

    const base = {
      gameId: request.gameId,
      analysisId: dataset.id,
      engineProfileId: resolved.profile.id,
    };
    // Position identity intentionally ignores move clocks, so a repeated
    // position (e.g. a knight returning home) is one stored evaluation. Keep
    // every ply for classification/phase accuracy, but schedule unique keys.
    const uniquePositions = new Map<string, MainlinePosition>();
    for (const position of mainline.positions) {
      if (!uniquePositions.has(position.positionKey)) {
        uniquePositions.set(position.positionKey, position);
      }
    }
    const total = uniquePositions.size;
    const accepted = new Map<string, EvaluationCheckpoint>();
    const positions: MainlinePosition[] = [];
    let reused = 0;

    for (const position of uniquePositions.values()) {
      const sameDataset = await this.deps.evaluations.accepted(
        dataset.id,
        position.positionKey,
      );
      let checkpoint =
        sameDataset &&
        sameDataset.engineProfileId === resolved.profile.id &&
        sameDataset.searchCompleted &&
        sameDataset.isAccepted
          ? sameDataset
          : undefined;

      // Live and full-game datasets intentionally have different policies.
      // Reuse a completed checkpoint from any compatible dataset for this
      // game/profile when the current request's policy is satisfied. The
      // highest retained depth always wins, so a looser live policy can never
      // downgrade a deeper full-game result.
      const bestAcrossDatasets = await this.deps.evaluations.bestForGame(
        request.gameId,
        resolved.profile.id,
        position.positionKey,
      );
      if (
        bestAcrossDatasets &&
        bestAcrossDatasets.engineProfileId === resolved.profile.id &&
        bestAcrossDatasets.searchCompleted &&
        bestAcrossDatasets.acceptance !== 'rejected' &&
        checkpointSatisfiesPolicy(request.policy, bestAcrossDatasets) &&
        (!checkpoint || bestAcrossDatasets.depth > checkpoint.depth)
      ) {
        checkpoint =
          bestAcrossDatasets.isAccepted
            ? bestAcrossDatasets
            : {
                ...bestAcrossDatasets,
                isAccepted: true,
                acceptance: 'accepted',
                acceptanceReason: 'reused from a compatible analysis dataset',
              };
      }

      // Working/loaded results are another in-memory source. They are kept
      // separate from legacy storage and only reused when the identity,
      // completion state and policy match.
      const working = request.reuse
        ? await request.reuse(position.positionKey)
        : null;
      if (
        working &&
        working.engineProfileId === resolved.profile.id &&
        working.searchCompleted &&
        working.acceptance !== 'rejected' &&
        checkpointSatisfiesPolicy(request.policy, working) &&
        (!checkpoint || working.depth > checkpoint.depth)
      ) {
        checkpoint = working.isAccepted
          ? working
          : {
              ...working,
              isAccepted: true,
              acceptance: 'accepted',
              acceptanceReason: 'reused from the working analysis',
            };
      }

      if (checkpoint) {
        accepted.set(position.positionKey, checkpoint);
        reused += 1;
      } else {
        positions.push(position);
      }
    }

    let current = dataset;
    let analysed = 0;
    let failed = 0;
    let markedPartial = false;
    let session: EngineAnalysisSession | undefined;

    const derive = (): DerivedAnalysis =>
      this.derived.calculate(mainline, resolved.profile, request.policy, accepted);

    const reportDerived = (): DerivedAnalysis => {
      const analysis = derive();
      request.onDerived?.(analysis);
      return analysis;
    };

    const progress = async (currentPly: number | null): Promise<void> => {
      await this.deps.events.emit({
        ...base,
        kind: 'progress-updated',
        completed: accepted.size,
        total,
        reused,
        analysed,
        failed,
        currentPly,
      });
    };

    const markRunning = async (): Promise<void> => {
      if (current.status === 'completed') {
        current = await this.deps.datasets.updateStatus(dataset.id, 'stale');
      }
      if (current.status !== 'running') {
        current = await this.deps.datasets.updateStatus(dataset.id, 'running');
      }
    };

    const finishStatus = async (status: AnalysisStatus): Promise<AnalysisDataset> => {
      if (current.status !== status) current = await this.deps.datasets.updateStatus(dataset.id, status);
      return current;
    };

    const reportReused = async (): Promise<void> => {
      if (reused === 0) return;
      for (const [positionKey, checkpoint] of accepted) {
        const position = uniquePositions.get(positionKey);
        if (!position) continue;
        await this.deps.events.emit({
          ...base,
          kind: 'position-completed',
          positionKey,
          ply: position.ply,
          depth: checkpoint.depth,
          accepted: true,
          reused: true,
        });
      }
      await progress(null);
    };

    if (run.cancelled && !(positions.length === 0 && current.status === 'completed')) {
      return this.cancelledResult(
        request,
        run,
        base,
        current,
        derive,
        accepted.size,
        total,
        reused,
        0,
        0,
        startedAt,
      );
    }

    if (positions.length === 0) {
      if (current.status !== 'completed') {
        await markRunning();
        current = await finishStatus('completed');
      }
      await this.deps.events.emit({
        ...base,
        kind: 'analysis-started',
        policy: request.policy,
        totalPositions: total,
        reusedPositions: reused,
        positionsToAnalyse: 0,
      });
      await reportReused();
      const derived = reportDerived();
      await this.deps.events.emit({
        ...base,
        kind: 'analysis-completed',
        completed: accepted.size,
        total,
        durationMs: this.now() - startedAt,
      });
      return this.result('completed', current, derived, accepted.size, total, reused, 0, 0, startedAt);
    }

    await markRunning();
    await this.deps.events.emit({
      ...base,
      kind: 'analysis-started',
      policy: request.policy,
      totalPositions: total,
      reusedPositions: reused,
      positionsToAnalyse: positions.length,
    });
    await reportReused();
    if (run.cancelled) {
      return this.cancelledResult(request, run, base, current, derive, accepted.size, total, reused, analysed, failed, startedAt);
    }

    try {
      session = await this.deps.engine.begin();
      await this.deps.engine.analyse(session, {
        positions: positions.map(position => this.toBatchPosition(position)),
        movetimeMs: this.movetimeFor(request.policy),
        depth: this.depthFor(request.policy),
        nodes: GameAnalysisOrchestrator.positive(request.policy.requestedNodes),
        threads: resolved.threads,
        hashMb: resolved.hashMb,
        timeoutMs: this.timeoutFor(request.policy),
        onPositionStart: async position => {
          await this.deps.events.emit({
            ...base,
            kind: 'position-started',
            positionKey: this.positionKeyAt(mainline, position.ply),
            ply: position.ply,
            fen: position.fen,
            targetDepth: this.depthFor(request.policy),
            targetNodes: GameAnalysisOrchestrator.positive(request.policy.requestedNodes),
            targetTimeMs: GameAnalysisOrchestrator.positive(request.policy.requestedTimeMs),
          });
        },
        onPositionResult: async result => {
          const position = this.positionAt(mainline, result.ply);
          const checkpoint = await this.deps.evaluations.saveCheckpoint({
            analysisId: dataset.id,
            positionKey: position.positionKey,
            fen: result.fen,
            cp: 'cp' in result.score ? result.score.cp : null,
            mate: 'mate' in result.score ? result.score.mate : null,
            depth: result.depth,
            nodes: result.nodes,
            timeMs: result.millis,
            multipv: 1,
            pv: result.pv,
            searchCompleted: true,
          });
          const sufficient =
            checkpoint.isAccepted &&
            checkpointSatisfiesPolicy(request.policy, checkpoint);
          if (sufficient) accepted.set(position.positionKey, checkpoint);
          else failed += 1;
          analysed += 1;

          await this.deps.events.emit({
            ...base,
            kind: 'evaluation-updated',
            positionKey: position.positionKey,
            ply: position.ply,
            evaluation: {
              checkpointId: checkpoint.id,
              cp: checkpoint.cp,
              mate: checkpoint.mate,
              perspective: 'white',
              depth: checkpoint.depth,
              selDepth: checkpoint.selDepth,
              nodes: checkpoint.nodes,
              timeMs: checkpoint.timeMs,
              multipv: checkpoint.multipv,
              pv: checkpoint.pv,
              searchCompleted: checkpoint.searchCompleted,
              acceptance: checkpoint.acceptance,
              isAccepted: checkpoint.isAccepted,
            },
          });
          await this.deps.events.emit({
            ...base,
            kind: 'position-completed',
            positionKey: position.positionKey,
            ply: position.ply,
            depth: checkpoint.depth,
            accepted: sufficient,
            reused: false,
          });

          if (sufficient && !markedPartial && current.status === 'running') {
            current = await this.deps.datasets.updateStatus(dataset.id, 'partially-analysed');
            markedPartial = true;
          }
          await progress(position.ply);
          reportDerived();
        },
      });
    } catch (error) {
      if (session) session.release();
      session = undefined;
      if (error instanceof AnalysisCancelledError || run.cancelled) {
        return this.cancelledResult(request, run, base, current, derive, accepted.size, total, reused, analysed, failed, startedAt);
      }
      const errorText = errorMessage(error);
      current = await finishStatus('failed');
      await this.deps.events.emit({
        ...base,
        kind: 'analysis-failed',
        completed: accepted.size,
        total,
        error: errorText,
      });
      return {
        ...this.result('failed', current, derive(), accepted.size, total, reused, analysed, failed, startedAt),
        error: errorText,
      };
    } finally {
      session?.release();
    }

    if (run.cancelled) {
      return this.cancelledResult(request, run, base, current, derive, accepted.size, total, reused, analysed, failed, startedAt);
    }

    const derived = reportDerived();
    if (accepted.size < total) {
      const errorText = `only ${accepted.size}/${total} positions have sufficient accepted evaluations`;
      current = await finishStatus('failed');
      await this.deps.events.emit({
        ...base,
        kind: 'analysis-failed',
        completed: accepted.size,
        total,
        error: errorText,
      });
      return {
        ...this.result('failed', current, derived, accepted.size, total, reused, analysed, failed, startedAt),
        error: errorText,
      };
    }

    current = await finishStatus('completed');
    await this.deps.events.emit({
      ...base,
      kind: 'analysis-completed',
      completed: accepted.size,
      total,
      durationMs: this.now() - startedAt,
    });
    return this.result('completed', current, derived, accepted.size, total, reused, analysed, failed, startedAt);
  }

  private async cancelledResult(
    request: GameAnalysisRequest,
    run: RunToken,
    base: { gameId: string; analysisId: string; engineProfileId: string },
    dataset: AnalysisDataset,
    derive: () => DerivedAnalysis,
    completed: number,
    total: number,
    reused: number,
    analysed: number,
    failed: number,
    startedAt: number,
  ): Promise<GameAnalysisRunResult> {
    let current = dataset;
    if (current.status !== 'cancelled') {
      current = await this.deps.datasets.updateStatus(dataset.id, 'cancelled');
    }
    const derived = derive();
    request.onDerived?.(derived);
    await this.deps.events.emit({
      ...base,
      kind: 'analysis-cancelled',
      completed,
      total,
      ...(run.cancelReason ? { reason: run.cancelReason } : {}),
    });
    return this.result('cancelled', current, derived, completed, total, reused, analysed, failed, startedAt);
  }

  private result(
    status: AnalysisRunStatus,
    dataset: AnalysisDataset,
    derived: DerivedAnalysis,
    completedPositions: number,
    totalPositions: number,
    reusedPositions: number,
    analysedPositions: number,
    failedPositions: number,
    startedAt: number,
  ): GameAnalysisRunResult {
    return {
      status,
      dataset,
      derived,
      completedPositions,
      totalPositions,
      reusedPositions,
      analysedPositions,
      failedPositions,
      durationMs: this.now() - startedAt,
    };
  }

  private toBatchPosition(position: MainlinePosition): BatchAnalysisPosition {
    return { ply: position.ply, fen: position.fen, stm: position.stm };
  }

  private positionAt(mainline: GameMainline, ply: number): MainlinePosition {
    const position = mainline.positions.find(item => item.ply === ply);
    if (!position) throw new Error(`engine returned an unknown ply: ${ply}`);
    return position;
  }

  private positionKeyAt(mainline: GameMainline, ply: number): string {
    return this.positionAt(mainline, ply).positionKey;
  }

  private static positive(value: number | null | undefined): number | null {
    return value !== undefined && value !== null && value > 0 ? value : null;
  }

  private depthFor(policy: AnalysisPolicy): number | null {
    const requested = GameAnalysisOrchestrator.positive(policy.requestedDepth);
    const minimum = GameAnalysisOrchestrator.positive(policy.minDepth);
    if (requested !== null) return Math.max(requested, minimum ?? 0);
    // A node/time target is searched by that limit; forcing a depth here would
    // make the requested node/time acceptance impossible.
    if (
      GameAnalysisOrchestrator.positive(policy.requestedNodes) !== null ||
      GameAnalysisOrchestrator.positive(policy.requestedTimeMs) !== null
    ) {
      return null;
    }
    return minimum;
  }

  private movetimeFor(policy: AnalysisPolicy): number | null {
    if (this.depthFor(policy) !== null) return null;
    if (GameAnalysisOrchestrator.positive(policy.requestedNodes) !== null) return null;
    return GameAnalysisOrchestrator.positive(policy.requestedTimeMs) ?? 1000;
  }

  private timeoutFor(policy: AnalysisPolicy): number {
    const depth = this.depthFor(policy);
    if (depth !== null) return Math.max(5_000, depth * 5_000);
    if (GameAnalysisOrchestrator.positive(policy.requestedNodes) !== null) {
      return 120_000;
    }
    return (GameAnalysisOrchestrator.positive(policy.requestedTimeMs) ?? 1000) + 10_000;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
