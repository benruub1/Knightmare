// Production wiring for Milestone 5. The future analysis UI can call
// createAnalysisPipeline(engineClient), subscribe with onAnalysisEvent(), and
// start/cancel jobs without learning engine or persistence details.
//
// Dataset metadata and checkpoints are kept in the session store for every
// game. Button-triggered analysis therefore never writes the legacy
// position-keyed tables while it runs: only the explicit db_game_analysis_save
// path persists accepted results.

import type { EngineClient } from '../engineClient';
import { library } from '../libraryDb';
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
import { SessionAnalysisStore } from './sessionAnalysisStore';

/**
 * In-memory dataset/evaluation ports used by the production pipeline. The
 * session store owns the lifetime of provisional button-run results; only the
 * explicit occurrence save writes them to the database.
 */
export const createSessionAnalysisPorts = (sessionStore: SessionAnalysisStore) => ({
  datasets: {
    create: (input: Parameters<SessionAnalysisStore['create']>[0]) =>
      Promise.resolve(sessionStore.create(input)),
    get: (id: string) => Promise.resolve(sessionStore.get(id)),
    updateStatus: (id: string, status: Parameters<SessionAnalysisStore['updateStatus']>[1]) =>
      Promise.resolve(sessionStore.updateStatus(id, status)),
  },
  evaluations: {
    accepted: (analysisId: string, positionKey: string) =>
      Promise.resolve(sessionStore.accepted(analysisId, positionKey)),
    bestForGame: (gameId: string, engineProfileId: string, positionKey: string) =>
      Promise.resolve(sessionStore.bestForGame(gameId, engineProfileId, positionKey)),
    saveCheckpoint: (input: Parameters<SessionAnalysisStore['saveCheckpoint']>[0]) =>
      Promise.resolve(sessionStore.saveCheckpoint(input)),
  },
});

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
  // Session storage is authoritative during execution. It uses the same
  // dataset/checkpoint models as the database but never touches SQLite.
  const { datasets, evaluations } = createSessionAnalysisPorts(sessionStore);
  const games = {
    async getGame(id: string) {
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
