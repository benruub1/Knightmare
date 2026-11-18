import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DerivedGameAnalysisService } from '../src/analysis/derivedGameAnalysis';
import type { EngineProfile } from '../src/analysis/engineProfileRepository';
import { mainlineFromPgn } from '../src/analysis/gameAnalysisSource';
import type { EvaluationCheckpoint } from '../src/analysis/positionEvaluationRepository';
import { MistakeNavigator, nextMistakePly, type Judgement, type MoveAnalysis } from '../src/gameAnalysis';
import parsePgnToTree from '../src/tree/pgnImport';
import { makeTree } from '../src/tree/tree';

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
  options: {},
  fingerprint: 'f'.repeat(64),
  metadata: {},
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 1,
  updatedAt: 1,
};

const move = (ply: number, judgement: Judgement, color: Color): MoveAnalysis => ({
  ply,
  color,
  classification: { judgement, kind: 'cp' },
});

test('mistake navigation filters strictly by player and cycles that player', () => {
  const moves = [
    move(1, 'blunder', 'white'),
    move(2, 'blunder', 'black'),
    move(3, 'mistake', 'white'),
    move(4, 'mistake', 'black'),
    move(5, 'inaccuracy', 'white'),
    move(6, 'inaccuracy', 'black'),
    move(9, 'blunder', 'white'),
    move(10, 'blunder', 'black'),
  ];
  assert.equal(nextMistakePly(moves, 'blunder', 0, 'white'), 1);
  assert.equal(nextMistakePly(moves, 'blunder', 1, 'white'), 9);
  assert.equal(nextMistakePly(moves, 'blunder', 9, 'white'), 1);
  assert.equal(nextMistakePly(moves, 'blunder', 0, 'black'), 2);
  assert.equal(nextMistakePly(moves, 'blunder', 2, 'black'), 10);
  assert.equal(nextMistakePly(moves, 'blunder', 10, 'black'), 2);

  assert.equal(nextMistakePly(moves, 'mistake', 0, 'white'), 3);
  assert.equal(nextMistakePly(moves, 'mistake', 0, 'black'), 4);
  assert.equal(nextMistakePly(moves, 'inaccuracy', 0, 'white'), 5);
  assert.equal(nextMistakePly(moves, 'inaccuracy', 0, 'black'), 6);

  assert.equal(nextMistakePly([move(2, 'blunder', 'black')], 'blunder', 0, 'white'), undefined);
  assert.equal(nextMistakePly([], 'blunder', 0, 'white'), undefined);
});

test('mistake navigator keeps an independent cursor for every player and category', () => {
  const moves = [
    move(1, 'blunder', 'white'),
    move(2, 'blunder', 'black'),
    move(3, 'mistake', 'white'),
    move(4, 'mistake', 'black'),
    move(9, 'blunder', 'white'),
    move(10, 'blunder', 'black'),
  ];
  const navigator = new MistakeNavigator();
  assert.equal(navigator.next(moves, 'blunder', 'white', 0), 1);
  assert.equal(navigator.next(moves, 'blunder', 'white', 0), 9);
  assert.equal(navigator.next(moves, 'blunder', 'black', 0), 2);
  assert.equal(navigator.next(moves, 'blunder', 'black', 0), 10);
  assert.equal(navigator.next(moves, 'blunder', 'white', 0), 1);
  assert.equal(navigator.next(moves, 'mistake', 'white', 0), 3);
  assert.equal(navigator.next(moves, 'mistake', 'black', 0), 4);
  assert.equal(navigator.next(moves, 'blunder', 'black', 0), 2);

  navigator.reset();
  assert.equal(navigator.next(moves, 'blunder', 'white', 0), 1);
});

test('sidelines resolve mistake search from the last mainline move before deviation', () => {
  const { root } = parsePgnToTree('1. e4 e5 2. Nf3 (2. Bc4) Nc6 *');
  const tree = makeTree(root);
  const e4 = root.children[0]!;
  const e5 = e4.children[0]!;
  const bc4 = e5.children[1]!;
  const sidelinePath = `${e4.id}${e5.id}${bc4.id}`;
  assert.equal(tree.pathIsMainline(sidelinePath), false);
  assert.equal(tree.lastMainlineNode(sidelinePath).ply, 2);
});

test('summary counts include classifications the graph displays for provisional data', () => {
  const mainline = mainlineFromPgn('1. e4 e5');
  const checkpoint = (index: number, cp: number): EvaluationCheckpoint => ({
    id: `cp_${index}`,
    analysisId: 'ad_1',
    evaluationId: `ev_${index}`,
    gameId: 'game-1',
    engineProfileId: profile.id,
    positionKey: mainline.positions[index]!.positionKey,
    cp,
    mate: null,
    perspective: 'white',
    depth: 10,
    selDepth: null,
    nodes: null,
    timeMs: null,
    multipv: 1,
    pv: [],
    searchCompleted: true,
    acceptance: 'accepted',
    acceptanceReason: 'policy target satisfied',
    isLatest: true,
    isAccepted: true,
    createdAt: 1,
  });
  const accepted = new Map(
    [
      checkpoint(0, 0),
      checkpoint(1, 0),
      checkpoint(2, 500),
    ].map(item => [item.positionKey, item]),
  );
  const derived = new DerivedGameAnalysisService().calculate(
    mainline,
    profile,
    { name: 'custom', requestedDepth: 20 },
    accepted,
    { includeProvisional: true },
  );
  assert.equal(derived.result.moves[1]!.classification?.judgement, 'blunder');
  assert.equal(derived.result.moves[1]!.classificationStatus, 'provisional');
  assert.equal(derived.result.players.black.counts.blunder, 1);
});
