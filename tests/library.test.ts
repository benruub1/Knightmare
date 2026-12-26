// Library database foundation tests: FEN validation, PGN→GameInput import
// mapping, and saved-position loading into real App instances (including
// the two-session isolation contract). The SQLite repos themselves are
// covered by the Rust test suite; here we exercise the chess-related
// frontend logic that sits in front of them.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { App } from '../src/app';
import {
  fenOnlyPgn,
  gamesFromPgn,
  importPgnFile,
  loadAllPlayers,
  openSavedPosition,
  validateFen,
  type GameInput,
  type ImportFailure,
  type ImportReport,
} from '../src/libraryDb';
import { renderFullPgn } from '../src/tree/pgnExport';
import parsePgnToTree from '../src/tree/pgnImport';
import type { TreeNode } from '../src/tree/types';

// --- jsdom environment (must be in place before chessground touches it) ---
const dom = new JSDOM('<!doctype html><div id="a"></div><div id="b"></div>', {
  pretendToBeVisual: true,
  url: 'http://localhost/',
});
const win = dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'CustomEvent',
  'getComputedStyle',
  'DOMRect',
] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;
globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
if (!win.devicePixelRatio) Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });

type AppConstructor = new (
  element: HTMLElement,
  events: { onJump: () => void; onError: (msg: string) => void },
  pgn?: string,
) => App;

let AppCtor: AppConstructor;

before(async () => {
  ({ App: AppCtor } = await import('../src/app'));
});

const board = (id: string): HTMLElement => win.document.getElementById(id) as HTMLElement;

const makeApp = (id: string, pgn?: string): { app: App; errors: string[] } => {
  const errors: string[] = [];
  const app = new AppCtor(board(id), { onJump: () => {}, onError: msg => errors.push(msg) }, pgn);
  return { app, errors };
};

// ------------------------------------------------------------- validateFen

const KIWIPETE = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';

test('validateFen accepts legal positions including tricky setups', () => {
  validateFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  validateFen(KIWIPETE);
  validateFen('8/8/8/8/8/5QK1/8/6k1 w - - 0 1');
  validateFen('rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8');
});

test('validateFen rejects structurally broken and illegal positions', () => {
  assert.throws(() => validateFen('not a fen'), /invalid FEN/);
  assert.throws(() => validateFen('8/8/8/8/8/8/8 w - - 0 1'), /invalid FEN/);
  assert.throws(() => validateFen('8/8/8/8/8/8/8/8 x - - 0 1'), /invalid FEN/);
  assert.throws(() => validateFen('8/8/8/8/8/8/8/8 w - - 0 1'), /empty board/);
  assert.throws(() => validateFen('4k3/8/8/8/8/8/8/8 w - - 0 1'), /king\(s\) missing/);
  assert.throws(
    () => validateFen('PPPPPPPP/8/4k3/8/8/8/8/4K3 w - - 0 1'),
    /pawns on back rank/,
  );
  // Black is already in check while white is to move (white queen on e2).
  assert.throws(
    () => validateFen('4k3/8/8/8/8/8/4Q3/4K3 w - - 0 1'),
    /king in check/,
  );
});

test('fenOnlyPgn wraps the position in setup tags', () => {
  const pgn = fenOnlyPgn(KIWIPETE);
  assert.ok(pgn.includes(`[FEN "${KIWIPETE}"]`));
  assert.ok(pgn.includes('[SetUp "1"]'));
});

// ------------------------------------------------- openSavedPosition (load)

const ENDGAME = '8/8/8/8/8/5QK1/8/6k1 w - - 0 1';

test('loads a bare saved position with no solution tree', () => {
  const { app } = makeApp('a');
  const ok = openSavedPosition(app, { fen: ENDGAME, treePgn: null });
  assert.equal(ok, true);
  assert.equal(app.initialFen, ENDGAME);
  assert.equal(app.node.fen, ENDGAME);
  assert.equal(app.tree.root.children.length, 0, 'no moves for a bare position');
});

interface Snap {
  san: string;
  fen: string;
  comments: string[];
  glyphs: number[];
  children: Snap[];
}

const snap = (n: TreeNode): Snap => ({
  san: n.san ?? '',
  fen: n.fen,
  comments: (n.comments ?? []).map(c => c.text),
  glyphs: (n.glyphs ?? []).map(g => g.id),
  children: n.children.map(snap),
});

const ANNOTATED =
  '{ Opening thoughts } 1. e4 e5 (1... c5 { Sicilian } 2. Nf3 $1 d6) 2. Nf3 Nc6 3. Bb5 $2 { Ruy Lopez } *';

const savedFrom = (pgn: string) => {
  const parsed = parsePgnToTree(pgn);
  return {
    fen: parsed.initialFen,
    treePgn: renderFullPgn(parsed.root, parsed.initialFen, parsed.variant, parsed.headers),
    parsed,
  };
};

test('round-trips a saved position with nested variations, comments, and glyphs', () => {
  const position = savedFrom(ANNOTATED);
  const { app } = makeApp('a');
  const ok = openSavedPosition(app, position);
  assert.equal(ok, true);
  assert.equal(app.initialFen, position.parsed.initialFen);
  assert.deepEqual(snap(app.tree.root), snap(position.parsed.root));
  // The session re-exports to the same stored PGN (stable save/load cycle).
  assert.equal(app.exportPgn(), position.treePgn);
});

test('loading a saved position leaves an unrelated session untouched', () => {
  const unrelated = '1. d4 d5 2. c4 *';
  const { app: sessionA } = makeApp('a', unrelated);
  const pgnBefore = sessionA.exportPgn();
  const pathBefore = sessionA.path;
  const fenBefore = sessionA.node.fen;

  const position = savedFrom(ANNOTATED);
  const recordBefore = JSON.stringify(position);
  const { app: sessionB } = makeApp('b');
  openSavedPosition(sessionB, position);

  assert.equal(sessionA.exportPgn(), pgnBefore, 'session A game unchanged');
  assert.equal(sessionA.path, pathBefore, 'session A path unchanged');
  assert.equal(sessionA.node.fen, fenBefore, 'session A board unchanged');
  assert.equal(JSON.stringify(position), recordBefore, 'stored record not mutated');
});

test('a corrupt stored treePgn fails without clobbering the session', () => {
  const { app, errors } = makeApp('a', '1. d4 d5 *');
  const before = app.exportPgn();
  const ok = openSavedPosition(app, { fen: ENDGAME, treePgn: '1. e5 Qxe5 *' });
  assert.equal(ok, false);
  assert.equal(app.exportPgn(), before, 'session keeps its previous game');
  assert.ok(errors.length > 0, 'parse error reported through events');
});

// --------------------------------------------------------------- PGN import

const GAME_1 =
  '[Event "Unknown Event"]\n[Site "Hub"]\n[Date "2026.02.03"]\n[Round "4"]\n[White "Alpha"]\n[Black "Beta"]\n[Result "1-0"]\n[X-Custom "kept"]\n\n{ Neat } 1. e4 e5 (1... c5 { Sicilian } 2. Nf3) 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';
const GAME_2_BROKEN = '[Event "Broken"]\n[White "Gamma"]\n[Result "*"]\n\n1. e5 *';
const GAME_3 = '[Event "Quiet"]\n[White "Delta"]\n[Black "Epsilon"]\n[Result "1/2-1/2"]\n\n1. d4 d5 1/2-1/2';

const THREE_GAME_FILE = `${GAME_1}\n\n${GAME_2_BROKEN}\n\n${GAME_3}`;

test('gamesFromPgn maps games to inputs and isolates parse failures', () => {
  const { games, failed } = gamesFromPgn(THREE_GAME_FILE);
  assert.equal(games.length, 2);
  assert.deepEqual(
    failed.map(f => f.index),
    [1],
    'the broken game is reported by its source index',
  );
  const first = games[0];
  assert.equal(first.whiteName, 'Alpha');
  assert.equal(first.blackName, 'Beta');
  assert.equal(first.result, '1-0');
  assert.equal(first.date, '2026.02.03');
  assert.equal(first.event, 'Unknown Event');
  assert.equal(first.site, 'Hub');
  assert.equal(first.round, '4');
  // Full fidelity: unknown headers, comments, variations, and NAGs survive.
  assert.ok(first.pgn.includes('[X-Custom "kept"]'));
  assert.ok(first.pgn.includes('{ Neat }'));
  assert.ok(first.pgn.includes('(1... c5 { Sicilian } 2. Nf3)'));
  const reparsed = parsePgnToTree(first.pgn);
  assert.equal(reparsed.headers.find(([k]) => k === 'X-Custom')?.[1], 'kept');
  assert.equal(reparsed.root.children[0].children.length, 2, 'variation preserved');
  assert.equal(games[1].whiteName, 'Delta');
  assert.equal(games[1].result, '1/2-1/2');
});

const emptyReport = (overrides: Partial<ImportReport> = {}): ImportReport => ({
  totalGamesDetected: 0,
  importedGames: 0,
  duplicateGames: 0,
  failedGames: 0,
  playersCreated: 0,
  playersReused: 0,
  importedIds: [],
  errors: [],
  ...overrides,
});

interface ImportCall {
  collectionId: string | null;
  games: GameInput[];
  options: { source?: string | null; skipDuplicates?: boolean };
}

const stubApi = (report: ImportReport, calls: ImportCall[] = []) => ({
  importGames: async (
    collectionId: string | null,
    games: GameInput[],
    options: { source?: string | null; skipDuplicates?: boolean } = {},
  ) => {
    calls.push({ collectionId, games, options });
    return report;
  },
});

test('importPgnFile batches valid games and merges failure indices', async () => {
  const calls: ImportCall[] = [];
  const api = stubApi(
    emptyReport({
      totalGamesDetected: 2,
      importedGames: 2,
      failedGames: 1,
      importedIds: ['id0', 'id1'],
      errors: [{ index: 1, error: "invalid result '9-0'" }],
    }),
    calls,
  );
  const result = await importPgnFile(THREE_GAME_FILE, {
    collectionId: 'col-1',
    source: 'three.pgn',
    api,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].collectionId, 'col-1');
  assert.equal(calls[0].options.source, 'three.pgn');
  assert.equal(calls[0].options.skipDuplicates, true, 'dedup on by default');
  assert.equal(calls[0].games.length, 2, 'only parseable games are sent');
  assert.deepEqual(result.importedIds, ['id0', 'id1']);
  assert.equal(result.importedGames, 2);
  assert.equal(result.totalGamesDetected, 3, 'parse failures count as detected');
  const failed: ImportFailure[] = result.errors;
  assert.deepEqual(failed.map(f => f.index).sort((a, b) => a - b), [1, 2]);
  const parseFailure = failed.find(f => f.index === 1);
  assert.ok(parseFailure && parseFailure.error.length > 0);
  const insertFailure = failed.find(f => f.index === 2);
  assert.equal(insertFailure?.error, "invalid result '9-0'", 'backend index remapped to source index');
});

test('importPgnFile with only broken games never calls the backend', async () => {
  let called = false;
  const api = {
    importGames: async () => {
      called = true;
      return emptyReport();
    },
  };
  const result = await importPgnFile(GAME_2_BROKEN, { api });
  assert.equal(called, false);
  assert.deepEqual(result.importedIds, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.failedGames, 1);
  assert.equal(result.totalGamesDetected, 1);
});

test('importPgnFile reports duplicates and player tallies from the backend', async () => {
  const api = stubApi(
    emptyReport({
      totalGamesDetected: 2,
      importedGames: 1,
      duplicateGames: 1,
      playersCreated: 2,
      playersReused: 1,
      importedIds: ['id0'],
    }),
  );
  const result = await importPgnFile(`${GAME_1}\n\n${GAME_3}`, { api, skipDuplicates: true });
  assert.equal(result.duplicateGames, 1);
  assert.equal(result.playersCreated, 2);
  assert.equal(result.playersReused, 1);
  assert.deepEqual(result.importedIds, ['id0']);
});

// ------------------------------------------------------ parser edge cases

test('parsePgnGames tolerates missing optional headers', () => {
  const bare = '[White "Solo"]\n[Result "*"]\n\n1. e4 *';
  const { games, failed } = gamesFromPgn(bare);
  assert.equal(failed.length, 0);
  assert.equal(games.length, 1);
  assert.equal(games[0].whiteName, 'Solo');
  assert.equal(games[0].blackName, null);
  assert.equal(games[0].date, null);
  assert.equal(games[0].event, null);
});

test('parsePgnGames accepts unknown results and custom headers', () => {
  const custom =
    '[White "A"]\n[Black "B"]\n[Result "Abandoned"]\n[Opening "My Line"]\n[ECO "C20"]\n[My-Tag "x"]\n\n1. e4 *';
  const { games, failed } = gamesFromPgn(custom);
  assert.equal(failed.length, 0);
  assert.equal(games.length, 1);
  // Unknown Result values pass through the parser; the backend validates.
  assert.ok(games[0].pgn.includes('[My-Tag "x"]'));
});

test('parsePgnGames keeps variations, comments, and NAGs across games', () => {
  const annotated =
    '[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n{ intro } 1. e4 (1. d4 { queen pawn } 1... Nf6 2. c4) 1... e5 $1 1-0';
  const { games, failed } = gamesFromPgn(annotated);
  assert.equal(failed.length, 0);
  assert.ok(games[0].pgn.includes('{ intro }'));
  assert.ok(games[0].pgn.includes('(1. d4 { queen pawn } Nf6 2. c4)'));
  assert.ok(games[0].pgn.includes('$1'));
});

test('gamesFromPgn fills GameInput.comments from root braces or [comments] headers', () => {
  const root = gamesFromPgn('[White "A"]\n[Black "B"]\n\n{ opening idea } 1. e4 *');
  assert.equal(root.games[0]!.comments, 'opening idea');
  const header = gamesFromPgn('[Comments "Header idea"]\n[White "A"]\n\n1. d4 *');
  assert.equal(header.games[0]!.comments, 'Header idea');
  const multiple = gamesFromPgn('{ first } { second } 1. c4 *');
  assert.equal(multiple.games[0]!.comments, 'first\nsecond');
  const shapeOnly = gamesFromPgn('{ [%cal Ge2e4] } 1. e4 *');
  assert.equal(shapeOnly.games[0]!.comments, null);
  const none = gamesFromPgn('1. e4 *');
  assert.equal(none.games[0]!.comments, null);
});

test('setGameComment updates the exported PGN root comment', () => {
  const { app } = makeApp('a', '[White "A"]\n\n{ old note } 1. e4 *');
  app.setGameComment('new note');
  assert.ok(app.exportPgn().includes('{ new note }'));
  assert.ok(!app.exportPgn().includes('old note'));
  app.setGameComment('');
  assert.ok(!app.exportPgn().includes('new note'));
});

test('parsePgnGames isolates a malformed game between two valid ones', () => {
  const { games, failed } = gamesFromPgn(THREE_GAME_FILE);
  assert.equal(games.length, 2);
  assert.deepEqual(failed.map(f => f.index), [1]);
});

test('parsePgnGames passes through a non-standard starting FEN', () => {
  const setup =
    '[FEN "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2"]\n[SetUp "1"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n2. Nf3 Nc6 1-0';
  const { games, failed } = gamesFromPgn(setup);
  assert.equal(failed.length, 0);
  assert.ok(games[0].pgn.includes('[FEN'));
});

test('loadAllPlayers pages through more than a thousand players', async () => {
  const all = Array.from({ length: 1201 }, (_, index) => ({
    id: `p-${index}`,
    name: `Player ${String(index).padStart(4, '0')}`,
  }));
  const offsets: number[] = [];
  const api = {
    queryPlayers: async (input: { limit?: number; offset?: number } = {}) => {
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      offsets.push(offset);
      return {
        items: all.slice(offset, offset + limit) as never,
        total: all.length,
        limit,
        offset,
      };
    },
  };
  const loaded = await loadAllPlayers(api);
  assert.equal(loaded.length, 1201);
  assert.equal(new Set(loaded.map(player => player.id)).size, 1201);
  assert.deepEqual(offsets, [0, 500, 1000], 'each page continues where the previous ended');
  assert.equal(loaded.at(-1)?.name, 'Player 1200');
});
