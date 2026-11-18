import assert from 'node:assert/strict';
import { test } from 'node:test';

import { divideFens } from '../src/divider';
import { mainlineNodeList } from '../src/tree/ops';
import parsePgnToTree from '../src/tree/pgnImport';

const game7 = `1. e4 e5 2. f4 d6 3. Nf3 exf4 4. Bc4 h6 5. O-O Bg4
6. d4 Nc6 7. Bxf4 Nf6 8. Nc3 Be7 9. e5 dxe5 10. dxe5 Nh5
11. Be3 O-O 12. h3 Bxf3 13. Qxf3 Nxe5 14. Bxf7+ Rxf7 15. Qxh5 Qf8 *`;

test('scalachess divider test game 7 finds a middlegame and no endgame', () => {
  const { root } = parsePgnToTree(game7);
  const boards = mainlineNodeList(root).slice(0, -1).map(node => node.fen);
  const division = divideFens(boards);
  assert.equal(division.plies, 30);
  assert.ok(division.middle !== undefined && division.middle >= 19 && division.middle <= 25);
  assert.equal(division.end, undefined);
});

test('the initial position is not divided', () => {
  const division = divideFens(['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1']);
  assert.equal(division.middle, undefined);
  assert.equal(division.end, undefined);
  assert.equal(division.plies, 1);
});

test('sparse back rank starts the middlegame', () => {
  const division = divideFens(['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/3QK2R w kq - 0 1']);
  assert.equal(division.middle, 0);
});

test('a bare endgame position yields end without a separate middlegame', () => {
  const division = divideFens(['8/8/4k3/8/8/4K3/4P3/8 w - - 0 1']);
  assert.equal(division.middle, undefined);
  assert.equal(division.end, 0);
});

test('invalid FENs fail closed with no phase boundaries', () => {
  assert.deepEqual(divideFens(['not a fen']), { plies: 1 });
  assert.deepEqual(divideFens([]), { plies: 0 });
});


const game1 = `1. e3 g6 2. d4 Bg7 3. Nf3 Nf6 4. Bd3 O-O 5. O-O b6 6. c4 Bb7 7. Nbd2 d5
8. b3 Nbd7 9. Bb2 Re8 10. Qc2 dxc4 11. bxc4 c5 12. d5 e5 13. e4 h5 14. a4 Nf8
15. h3 Qd6 16. Nxe5 Rxe5 17. Nf3 N6d7 18. Nxe5 Bxe5 19. Bxe5 Nxe5 20. Be2 Bc8
21. f4 Ned7 22. e5 Qe7 23. Bf3 Rb8 24. Rae1 f5 25. d6 Qh4 26. e6 Nxe6 27. Rxe6 Nf6
28. Ree1 Qxf4 29. Bd5+ Nxd5 30. Rxf4 Nxf4 31. Qd2 g5 32. d7 Bb7 33. d8=Q+ Rxd8
34. Qxd8+ Kh7 35. Qc7+ Kh6 36. Qxb7 g4 37. Qc6+ Ng6 38. Re6 gxh3 39. Rxg6+ Kh7
40. Rh6+ Kg7 41. Qf6+ Kg8 42. Rh8# *`;

test('scalachess divider test game 1 finds both boundaries', () => {
  const { root } = parsePgnToTree(game1);
  const boards = mainlineNodeList(root).slice(0, -1).map(node => node.fen);
  const division = divideFens(boards);
  assert.equal(division.plies, 83);
  assert.ok(division.middle !== undefined && division.middle >= 18 && division.middle <= 40);
  assert.ok(division.end !== undefined && division.end >= 50 && division.end <= 65);
});
