import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  GamePhaseService,
  detectGamePhases,
  phaseAtPly,
  phaseForMove,
} from '../src/analysis/gamePhase';
import { mainlineNodeList } from '../src/tree/ops';
import parsePgnToTree from '../src/tree/pgnImport';

const game7 = `1. e4 e5 2. f4 d6 3. Nf3 exf4 4. Bc4 h6 5. O-O Bg4
6. d4 Nc6 7. Bxf4 Nf6 8. Nc3 Be7 9. e5 dxe5 10. dxe5 Nh5
11. Be3 O-O 12. h3 Bxf3 13. Qxf3 Nxe5 14. Bxf7+ Rxf7 15. Qxh5 Qf8 *`;

const endgameFen = '8/8/4k3/8/8/4K3/4P3/8 w - - 0 1';

const game7Positions = () => {
  const { root } = parsePgnToTree(game7);
  return mainlineNodeList(root).map(node => ({ ply: node.ply, fen: node.fen }));
};

test('detects real middlegame and endgame boundaries from game positions', () => {
  const positions = game7Positions();
  const division = detectGamePhases(positions);
  assert.equal(division.plies, positions.length - 1);
  assert.ok(division.middle !== undefined && division.middle >= 19 && division.middle <= 25);
  assert.equal(division.end, undefined);
});

test('assigns plies to opening, middlegame, and endgame consistently', () => {
  const division = { middle: 4, end: 8, plies: 12 };
  assert.equal(phaseAtPly(division, 0), 'opening');
  assert.equal(phaseAtPly(division, 3), 'opening');
  assert.equal(phaseAtPly(division, 4), 'middlegame');
  assert.equal(phaseAtPly(division, 7), 'middlegame');
  assert.equal(phaseAtPly(division, 8), 'endgame');
  assert.equal(phaseAtPly(division, 20), 'endgame');
});

test('both players moves receive the phase of their post-move position', () => {
  const division = { middle: 4, end: 8, plies: 12 };
  assert.equal(phaseForMove(division, 3), 'opening');
  assert.equal(phaseForMove(division, 4), 'middlegame');
  assert.equal(phaseForMove(division, 7), 'middlegame');
  assert.equal(phaseForMove(division, 8), 'endgame');
});

test('a game that starts directly in an endgame reports its end boundary', () => {
  const division = detectGamePhases([
    { ply: 1, fen: endgameFen },
    { ply: 2, fen: endgameFen },
    { ply: 3, fen: endgameFen },
  ]);
  assert.equal(division.middle, undefined);
  assert.equal(division.end, 1);
  assert.equal(division.plies, 2);
  assert.equal(phaseAtPly(division, 1), 'endgame');
  assert.equal(phaseForMove(division, 2), 'endgame');
});

test('a game without an endgame has no end boundary', () => {
  const division = detectGamePhases(game7Positions());
  assert.equal(division.end, undefined);
  for (let ply = 0; ply < 60; ply++) assert.notEqual(phaseAtPly(division, ply), 'endgame');
});

test('unusual material configurations do not invent an endgame boundary', () => {
  const fen = 'QQQQQQQQ/8/8/8/8/8/8/QQQQQQQK b - - 0 1';
  const division = detectGamePhases([{ ply: 0, fen }, { ply: 1, fen }]);
  assert.equal(division.middle, 0);
  assert.equal(division.end, undefined);
});

test('long games retain correct phase boundaries', () => {
  const positions = Array.from({ length: 200 }, (_, ply) => ({ ply, fen: endgameFen }));
  const division = detectGamePhases(positions);
  assert.equal(division.plies, 199);
  assert.equal(division.middle, undefined);
  assert.equal(division.end, 0);
  assert.equal(phaseAtPly(division, 199), 'endgame');
});

test('the phase service is engine-independent and exposes the same boundaries', () => {
  const service = new GamePhaseService();
  const division = service.detect(game7Positions());
  assert.deepEqual(division, detectGamePhases(game7Positions()));
  assert.equal(service.phaseAt(division, division.middle!), 'middlegame');
  assert.equal(service.phaseForMove(division, division.middle! - 1), 'opening');
});
