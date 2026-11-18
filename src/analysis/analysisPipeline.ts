// Production wiring for Milestone 5. The future analysis UI can call
// createAnalysisPipeline(engineClient), subscribe with onAnalysisEvent(), and
// start/cancel jobs without learning engine or persistence details.

import type { EngineClient } from '../engineClient';
import { library } from '../libraryDb';
import { analysisDatasetRepository } from './analysisDatasetRepository';
import { tauriAnalysisEvents } from './analysisEvents';
import { DerivedGameAnalysisService } from './derivedGameAnalysis';
import { ExistingEngineAnalysisAdapter } from './engineAnalysisAdapter';
import {
  BuiltinEngineProfileResolver,
  EngineProfileResolver,
  TauriEngineIdentityClient,
  isBuiltinEngineProfileId,
} from './engineProfileResolver';
import { GameAnalysisOrchestrator } from './gameAnalysisOrchestrator';
import { engineProfileRepository } from './engineProfileRepository';
import { positionEvaluationRepository } from './positionEvaluationRepository';
import {
  isSessionDatasetId,
  isSessionGameId,
  SessionAnalysisStore,
} from './sessionAnalysisStore';

export const createAnalysisPipeline = (
  engine: EngineClient,
  sessionStore = new SessionAnalysisStore(),
): GameAnalysisOrchestrator => {
  const identity = new TauriEngineIdentityClient();
  const registeredProfiles = new EngineProfileResolver(engineProfileRepository, identity);
  const builtinProfiles = new BuiltinEngineProfileResolver(
    () => engine.getState().settings,
    identity,
  );
  const profiles = {
    resolve: (profileId: string) =>
      isBuiltinEngineProfileId(profileId)
        ? builtinProfiles.resolve(profileId)
        : registeredProfiles.resolve(profileId),
  };
  const datasets = {
    create: (input: Parameters<typeof analysisDatasetRepository.create>[0]) =>
      isSessionGameId(input.gameId)
        ? Promise.resolve(sessionStore.create(input))
        : analysisDatasetRepository.create(input),
    get: (id: string) =>
      isSessionDatasetId(id)
        ? Promise.resolve(sessionStore.get(id))
        : analysisDatasetRepository.get(id),
    updateStatus: (id: string, status: Parameters<typeof analysisDatasetRepository.updateStatus>[1]) =>
      isSessionDatasetId(id)
        ? Promise.resolve(sessionStore.updateStatus(id, status))
        : analysisDatasetRepository.updateStatus(id, status),
  };
  const evaluations = {
    accepted: (analysisId: string, positionKey: string) =>
      isSessionDatasetId(analysisId)
        ? Promise.resolve(sessionStore.accepted(analysisId, positionKey))
        : positionEvaluationRepository.accepted(analysisId, positionKey),
    bestForGame: (gameId: string, engineProfileId: string, positionKey: string) =>
      isSessionGameId(gameId)
        ? Promise.resolve(sessionStore.bestForGame(gameId, engineProfileId, positionKey))
        : positionEvaluationRepository.bestForGame(gameId, engineProfileId, positionKey),
    saveCheckpoint: (input: Parameters<typeof positionEvaluationRepository.saveCheckpoint>[0]) =>
      isSessionDatasetId(input.analysisId)
        ? Promise.resolve(sessionStore.saveCheckpoint(input))
        : positionEvaluationRepository.saveCheckpoint(input),
  };
  const games = {
    async getGame(id: string) {
      if (isSessionGameId(id)) {
        throw new Error('session analysis requires the current mainline');
      }
      return library.getGame(id);
    },
  };
  const orchestrator = new GameAnalysisOrchestrator({
    profiles,
    engine: new ExistingEngineAnalysisAdapter(engine),
    games,
    datasets,
    evaluations,
    events: tauriAnalysisEvents,
    derived: new DerivedGameAnalysisService(),
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => orchestrator.shutdown());
  }
  return orchestrator;
};
