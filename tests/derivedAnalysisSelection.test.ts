import assert from 'node:assert/strict';
import { test } from 'node:test';

import { policyFor } from '../src/analysis/analysisPolicy';
import { DerivedGameAnalysisService } from '../src/analysis/derivedGameAnalysis';
import type { EngineProfile } from '../src/analysis/engineProfileRepository';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import type { EvaluationCheckpoint } from '../src/analysis/positionEvaluationRepository';
import {
  revisionFromMainline,
  revisionKeyOf,
  toEvaluationCheckpoint,
  type WorkingCheckpoint,
} from '../src/analysis/workingAnalysis';

const mainline = mainlineFromPgn('1. e4 e5 2. Nf3 Nc6');
const revision = revisionFromMainline(mainline);
const revisionKey = revisionKeyOf(revision);
const profile: EngineProfile = {
  id: 'ep_engine',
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

const checkpoint = (ply: number, cp: number): EvaluationCheckpoint => {
  const position = mainline.positions.find(item => item.ply === ply)!;
  const working: WorkingCheckpoint = {
    gameId: 'game-1',
    revisionKey,
    engineProfileId: profile.id,
    ply,
    fen: position.fen,
    positionKey: position.positionKey,
    cp,
    mate: null,
    depth: 20,
    selDepth: null,
    nodes: null,
    timeMs: null,
    multipv: 1,
    bestmove: null,
    pv: [],
    searchCompleted: true,
    createdAt: ply,
  };
  return toEvaluationCheckpoint(working);
};

const map = (scores: readonly number[]): Map<string, EvaluationCheckpoint> =>
  new Map(
    mainline.positions.map((position, index) => [
      position.positionKey,
      checkpoint(position.ply, scores[index] ?? 0),
    ]),
  );

test('switching the selected analysis recalculates graph and performance', () => {
  const derived = new DerivedGameAnalysisService();
  const policy = policyFor('quick');
  const clean = derived.calculate(mainline, profile, policy, map([0, 0, 0, 0, 0]));
  const blunder = derived.calculate(mainline, profile, policy, map([0, -600, -600, -600, -600]));

  assert.equal(clean.acceptedPositions, 5);
  assert.equal(blunder.acceptedPositions, 5);
  assert.notEqual(
    clean.result.players.white.accuracy,
    blunder.result.players.white.accuracy,
  );
  assert.notDeepEqual(clean.result.players.white.counts, blunder.result.players.white.counts);
  assert.notDeepEqual(
    clean.result.positions.map(point => ('cp' in point.score ? point.score.cp : point.score)),
    blunder.result.positions.map(point => ('cp' in point.score ? point.score.cp : point.score)),
  );
});
