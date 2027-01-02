// Explorer panel behavior: anchoring at the analysis position, isolated
// historical navigation, explicit-only transfer to the editable tree,
// scope filters, empty/skipped/error states, and stale-response guards.
// The shell comes from the real index.html and the wire format runs through
// createLibraryApi with a fake invoke backend.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createLibraryApi,
  type ExplorerMove,
  type ExplorerResponse,
  type GameQueryRow,
  type Invoke,
  type LibraryTree,
  type PlayerWithStats,
} from '../src/libraryDb';
import { initExplorerView, type ExplorerView } from '../src/explorerView';
import { LS_KEYS } from '../src/settings';

const htmlPath = join(process.cwd(), 'index.html');
assert.ok(existsSync(htmlPath), `index.html missing at ${htmlPath}`);
const dom = new JSDOM(readFileSync(htmlPath, 'utf8'), { url: 'http://localhost/' });
const win = dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'Element',
  'Node',
  'Event',
] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;

const INITIAL_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_E4_E5 = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

const move = (overrides: Partial<ExplorerMove> = {}): ExplorerMove => ({
  uci: 'e2e4',
  san: 'e4',
  fenAfter: AFTER_E4,
  games: 0,
  whiteWins: 0,
  draws: 0,
  blackWins: 0,
  unknown: 0,
  percentage: 0,
  ...overrides,
});

const response = (overrides: Partial<ExplorerResponse> = {}): ExplorerResponse => ({
  position: 'initial',
  totalGames: 0,
  skippedGames: 0,
  moves: [],
  ...overrides,
});

const player = (id: string, name: string): PlayerWithStats => ({
  id,
  name,
  nameNorm: name.toLowerCase(),
  notes: null,
  hasBeenInGame: true,
  createdAt: 1,
  modifiedAt: 1,
  totalGames: 0,
  whiteGames: 0,
  blackGames: 0,
  wins: 0,
  losses: 0,
  draws: 0,
  unknownGames: 0,
  firstGameDate: null,
  lastGameDate: null,
});

const gameRow = (overrides: Partial<GameQueryRow> = {}): GameQueryRow => ({
  id: 'g1',
  collectionId: null,
  collectionName: null,
  folderName: null,
  whiteId: null,
  blackId: null,
  whiteName: 'Alice',
  blackName: 'Bob',
  whitePlayerName: null,
  blackPlayerName: null,
  whiteAccountName: null,
  blackAccountName: null,
  result: '1-0',
  date: '2024.01.01',
  event: null,
  eco: null,
  opening: null,
  source: null,
  classification: 'otb',
  provider: null,
  ...overrides,
});

const collectionTree = (names: string[]): LibraryTree => ({
  roots: [
    {
      key: 'all',
      label: 'All games',
      nodeType: 'all',
      parentKey: null,
      gameCount: 0,
      filter: {},
      connected: null,
      children: [],
    },
    {
      key: 'otb',
      label: 'OTB',
      nodeType: 'group',
      parentKey: null,
      gameCount: 0,
      filter: {},
      connected: null,
      children: [
        {
          key: 'otb:games',
          label: 'OTB games',
          nodeType: 'classification',
          parentKey: 'otb',
          gameCount: 0,
          filter: { classification: 'otb' },
          connected: null,
          children: [],
        },
      ],
    },
    {
      key: 'online',
      label: 'Online',
      nodeType: 'group',
      parentKey: null,
      gameCount: 0,
      filter: {},
      connected: null,
      children: [
        {
          key: 'online:lichess',
          label: 'Lichess',
          nodeType: 'provider',
          parentKey: 'online',
          gameCount: 0,
          filter: { classification: 'online', provider: 'lichess' },
          connected: null,
          children: [],
        },
        {
          key: 'online:chesscom',
          label: 'Chess.com',
          nodeType: 'provider',
          parentKey: 'online',
          gameCount: 0,
          filter: { classification: 'online', provider: 'chesscom' },
          connected: null,
          children: [],
        },
      ],
    },
    {
      key: 'custom',
      label: 'Custom',
      nodeType: 'group',
      parentKey: null,
      gameCount: names.length,
      filter: { custom: true },
      connected: null,
      children: [
        {
          key: 'custom:uncollected',
          label: 'Unassigned games',
          nodeType: 'custom',
          parentKey: 'custom',
          gameCount: 0,
          filter: { custom: true },
          connected: null,
          children: [],
        },
        ...names.map((name, index) => ({
          key: `collection:c${index + 1}`,
          label: name,
          nodeType: 'collection',
          parentKey: 'custom',
          gameCount: 1,
          filter: { collectionIds: [`c${index + 1}`] },
          connected: null,
          children: [],
        })),
      ],
    },
  ],
});

// --- fake backend ----------------------------------------------------------

class ExplorerBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  sources: string[] = [];
  tree: LibraryTree = collectionTree([]);
  players: PlayerWithStats[] = [];
  responses = new Map<string, ExplorerResponse | Error>();
  fallback = response();
  lastInput: Record<string, unknown> | null = null;
  games: GameQueryRow[] = [];
  gameTotal: number | null = null;
  lastGameInput: Record<string, unknown> | null = null;
  /** When set, positionFen queries only return the mapped game ids. */
  positionMatches: Map<string, string[]> | null = null;

  invoke: Invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
    this.calls.push({ cmd, args });
    switch (cmd) {
      case 'db_game_sources':
        return [...this.sources];
      case 'db_library_tree':
        return JSON.parse(JSON.stringify(this.tree)) as LibraryTree;
      case 'db_player_query': {
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        const limit = (input.limit as number | undefined) ?? 100;
        const offset = (input.offset as number | undefined) ?? 0;
        return {
          items: this.players.slice(offset, offset + limit).map(p => ({ ...p })),
          total: this.players.length,
          limit,
          offset,
        };
      }
      case 'db_explorer_query': {
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        this.lastInput = input;
        if (input.matchNone === true) {
          return { position: '', totalGames: 0, skippedGames: 0, moves: [] };
        }
        const fen = String(input.fen);
        const found = this.responses.get(fen) ?? this.fallback;
        if (found instanceof Error) throw found;
        return { ...found, moves: found.moves.map(m => ({ ...m })) };
      }
      case 'db_game_query': {
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        this.lastGameInput = input;
        const limit = (input.limit as number | undefined) ?? 50;
        const offset = (input.offset as number | undefined) ?? 0;
        const positionFen =
          typeof input.positionFen === 'string' && input.positionFen ? input.positionFen : null;
        const matched =
          input.matchNone === true
            ? []
            : positionFen && this.positionMatches
              ? this.games.filter(game => this.positionMatches!.get(positionFen)?.includes(game.id))
              : this.games;
        return {
          items: matched.slice(offset, offset + limit).map(row => ({ ...row })),
          total: this.gameTotal ?? matched.length,
          limit,
          offset,
        };
      }
      default:
        throw new Error(`unexpected command: ${cmd}`);
    }
  }) as Invoke;

  called(cmd: string): Record<string, unknown>[] {
    return this.calls.filter(c => c.cmd === cmd).map(c => c.args);
  }
}

// --- harness ---------------------------------------------------------------

interface Harness {
  backend: ExplorerBackend;
  view: ExplorerView;
  shell: HTMLElement;
  filterShell: HTMLElement;
  locationEl: HTMLElement;
  playerEl: HTMLInputElement;
  playerOptionsEl: HTMLUListElement;
  colorEl: HTMLSelectElement;
  fromEl: HTMLInputElement;
  toEl: HTMLInputElement;
  advancedEl: HTMLButtonElement;
  clearFiltersEl: HTMLButtonElement;
  openEl: HTMLButtonElement;
  positionEl: HTMLButtonElement;
  dialogEl: HTMLElement;
  applyEl: HTMLButtonElement;
  cancelEl: HTMLButtonElement;
  countEl: HTMLElement;
  filtersSummaryEl: HTMLElement;
  gameSectionEl: HTMLElement;
  gameListEl: HTMLOListElement;
  gameStatusEl: HTMLElement;
  gameEmptyEl: HTMLElement;
  gameMoreEl: HTMLButtonElement;
  badgeEl: HTMLElement;
  backEl: HTMLButtonElement;
  lineEl: HTMLElement;
  summaryEl: HTMLElement;
  loadingEl: HTMLElement;
  movesEl: HTMLElement;
  emptyEl: HTMLElement;
  errorEl: HTMLElement;
  analyzed: string[][];
  movesChanged: Array<{ fen: string; moves: readonly ExplorerMove[] }>;
  openedGames: string[];
}

const shell = (): { explorer: HTMLElement; filters: HTMLElement } => {
  const explorer = win.document
    .querySelector<HTMLElement>('.analyse__explorer')!
    .cloneNode(true) as HTMLElement;
  const filters = win.document
    .querySelector<HTMLElement>('.analysis-filter')!
    .cloneNode(true) as HTMLElement;
  explorer.remove();
  filters.remove();
  return { explorer, filters };
};

const harness = (backend = new ExplorerBackend(), withAnalyze = true): Harness => {
  const { explorer: root, filters: filterRoot } = shell();
  win.document.body.append(root, filterRoot);
  const analyzed: string[][] = [];
  const movesChanged: Array<{ fen: string; moves: readonly ExplorerMove[] }> = [];
  const openedGames: string[] = [];
  const view = initExplorerView(root, {
    filterRoot,
    api: createLibraryApi(backend.invoke),
    ...(withAnalyze ? { onAnalyze: (ucis: string[]) => analyzed.push([...ucis]) } : {}),
    onMovesChanged: (fen, moves) => movesChanged.push({ fen, moves }),
    onOpenGame: gameId => openedGames.push(gameId),
  });
  return {
    backend,
    view,
    shell: root,
    filterShell: filterRoot,
    locationEl: filterRoot.querySelector<HTMLElement>('.explorer__location')!,
    playerEl: filterRoot.querySelector<HTMLInputElement>('.explorer__player')!,
    playerOptionsEl: filterRoot.querySelector<HTMLUListElement>('.explorer__player-options')!,
    colorEl: filterRoot.querySelector<HTMLSelectElement>('.explorer__color')!,
    fromEl: filterRoot.querySelector<HTMLInputElement>('.explorer__from')!,
    toEl: filterRoot.querySelector<HTMLInputElement>('.explorer__to')!,
    advancedEl: filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__advanced')!,
    clearFiltersEl: filterRoot.querySelector<HTMLButtonElement>('.explorer__clear-filters')!,
    openEl: filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__open')!,
    positionEl: filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__position')!,
    dialogEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__dialog')!,
    applyEl: filterRoot.querySelector<HTMLButtonElement>('.explorer__apply')!,
    cancelEl: filterRoot.querySelector<HTMLButtonElement>('.explorer__cancel')!,
    countEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__count')!,
    filtersSummaryEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__summary')!,
    gameSectionEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__games')!,
    gameListEl: filterRoot.querySelector<HTMLOListElement>('.analysis-filter__game-list')!,
    gameStatusEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__games-status')!,
    gameEmptyEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__games-empty')!,
    gameMoreEl: filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__games-more')!,
    badgeEl: filterRoot.querySelector<HTMLElement>('.analysis-filter__badge')!,
    backEl: root.querySelector<HTMLButtonElement>('.explorer__back')!,
    lineEl: root.querySelector<HTMLElement>('.explorer__line')!,
    summaryEl: root.querySelector<HTMLElement>('.explorer__summary')!,
    loadingEl: root.querySelector<HTMLElement>('.explorer__loading')!,
    movesEl: root.querySelector<HTMLElement>('.explorer__moves')!,
    emptyEl: root.querySelector<HTMLElement>('.explorer__empty')!,
    errorEl: root.querySelector<HTMLElement>('.explorer__error')!,
    analyzed,
    movesChanged,
    openedGames,
  };
};

const flush = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
};

const rows = (h: Harness): HTMLElement[] =>
  [...h.movesEl.querySelectorAll<HTMLElement>('.explorer__move')];

const mainButton = (h: Harness, index = 0): HTMLButtonElement =>
  rows(h)[index].querySelector<HTMLButtonElement>('.explorer__move-main')!;

const typePlayer = async (h: Harness, text: string): Promise<void> => {
  h.playerEl.focus();
  h.playerEl.value = text;
  h.playerEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  h.playerEl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
};

const applyCollectionFilter = (h: Harness, key: string): void => {
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  // Start from "all folders" and narrow to just the requested leaf.
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>(`[data-node-key="${key}"]`)!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
};

const openFilters = (h: Harness): void => {
  h.openEl.click();
};

const applyFilters = async (h: Harness): Promise<void> => {
  h.applyEl.click();
  await flush();
};

/** Apply a collection filter so explorer queries are allowed to run. */
const arm = async (h: Harness): Promise<void> => {
  h.backend.tree = collectionTree(['Club games']);
  await h.view.refresh();
  openFilters(h);
  applyCollectionFilter(h, 'collection:c1');
  await applyFilters(h);
};

// --- tests -----------------------------------------------------------------

test('explorer: anchors at the analysis position and renders aggregates', async () => {
  const h = harness();
  h.backend.responses.set(
    INITIAL_FEN,
    response({
      totalGames: 5,
      moves: [
        move({ san: 'e4', games: 3, whiteWins: 1, draws: 1, blackWins: 1, percentage: 60 }),
        move({
          san: 'd4',
          uci: 'd2d4',
          fenAfter: AFTER_E4_E5,
          games: 2,
          whiteWins: 1,
          unknown: 1,
          percentage: 40,
        }),
      ],
    }),
  );

  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);

  assert.equal(h.backend.called('db_explorer_query').length, 1);
  assert.equal(h.backend.lastInput?.fen, INITIAL_FEN);
  assert.ok(h.summaryEl.textContent?.includes('5 games'));
  assert.equal(rows(h).length, 2);
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e4');
  assert.equal(rows(h)[0].querySelector('.explorer__pct')?.textContent, '60%');
  assert.equal(rows(h)[0].querySelector('.explorer__count')?.textContent, '3');
  assert.equal(rows(h)[0].querySelectorAll('.explorer__bar i').length, 3);
  assert.deepEqual(
    [...rows(h)[0].querySelectorAll('.explorer__outcome')].map(el => el.textContent),
    ['W 33%', 'D 33%', 'B 33%'],
  );
  assert.equal(rows(h)[1].querySelector('.explorer__san')?.textContent, 'd4');
  assert.deepEqual(
    [...rows(h)[1].querySelectorAll('.explorer__outcome')].map(el => el.textContent),
    ['W 50%', 'D 0%', 'B 0%', 'U 50%'],
  );
  assert.equal(h.lineEl.textContent, 'Current position');
  assert.equal(h.backEl.hidden, true);
  assert.equal(h.loadingEl.hidden, true);
  const changed = h.movesChanged.at(-1)!;
  assert.equal(changed.fen, INITIAL_FEN);
  assert.deepEqual(
    changed.moves.map(move => move.san),
    ['e4', 'd4'],
  );
  h.shell.remove();
});

test('explorer: without a board callback, moves fall back to panel navigation', async () => {
  const h = harness(new ExplorerBackend(), false);
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  h.backend.responses.set(
    AFTER_E4,
    response({
      totalGames: 1,
      moves: [
        move({
          san: 'e5',
          uci: 'e7e5',
          fenAfter: AFTER_E4_E5,
          games: 1,
          percentage: 100,
        }),
      ],
    }),
  );

  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  mainButton(h).click();
  await flush();

  assert.equal(h.backend.lastInput?.fen, AFTER_E4);
  assert.equal(h.lineEl.textContent, 'e4');
  assert.equal(h.backEl.hidden, false);
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e5');
  assert.deepEqual(h.analyzed, [], 'plain navigation must not touch the analysis tree');
  h.shell.remove();
});

test('explorer: back and reset return to the anchor without touching analysis', async () => {
  const h = harness(new ExplorerBackend(), false);
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  h.backend.responses.set(
    AFTER_E4,
    response({
      totalGames: 1,
      moves: [move({ san: 'e5', uci: 'e7e5', fenAfter: AFTER_E4_E5, games: 1, percentage: 100 })],
    }),
  );

  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  mainButton(h).click();
  await flush();
  h.backEl.click();
  await flush();
  assert.equal(h.backend.lastInput?.fen, INITIAL_FEN);
  assert.equal(h.lineEl.textContent, 'Current position');
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e4');

  h.shell.remove();
});

test('explorer: reset clears filters, pinned games and results', async () => {
  const h = harness();
  h.backend.games = [gameRow()];
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.showGames(['g1']);
  await flush();
  assert.equal(h.gameSectionEl.hidden, false, 'pinned games are visible before the reset');

  await h.view.reset();
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.equal(h.dialogEl.hidden, true, 'the filter dialog closes');
  assert.equal(h.openEl.getAttribute('aria-expanded'), 'false');
  assert.equal(h.countEl.hidden, true);
  assert.equal(h.lineEl.textContent, 'Current position');
  assert.equal(rows(h).length, 0, 'the explorer move list is empty');
  assert.equal(
    h.gameSectionEl.hidden,
    false,
    'after reset the all-folders default keeps the (cleared) list section open',
  );
  assert.equal(h.gameListEl.children.length, 0);
  assert.deepEqual(
    h.movesChanged.at(-1),
    { fen: INITIAL_FEN, moves: [] },
    'the board loses its explorer arrows',
  );
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: clicking a move plays it on the analysis board', async () => {
  const h = harness();
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  h.backend.responses.set(
    AFTER_E4,
    response({
      totalGames: 1,
      moves: [move({ san: 'e5', uci: 'e7e5', fenAfter: AFTER_E4_E5, games: 1, percentage: 100 })],
    }),
  );

  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  mainButton(h).click();
  await flush();
  assert.deepEqual(h.analyzed, [['e2e4']]);
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e4');
  assert.equal(
    rows(h)[0].querySelector('.explorer__analyze'),
    null,
    'the whole row is the action; no separate Analyze button remains',
  );
  h.shell.remove();
});

test('explorer: analysis moves re-anchor and clear the explorer line', async () => {
  const h = harness(new ExplorerBackend(), false);
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  h.backend.responses.set(
    AFTER_E4,
    response({
      totalGames: 1,
      moves: [move({ san: 'e5', uci: 'e7e5', fenAfter: AFTER_E4_E5, games: 1, percentage: 100 })],
    }),
  );

  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  mainButton(h).click();
  await flush();
  assert.equal(h.lineEl.textContent, 'e4');

  // A non-navigational redraw passes the same FEN: keep the explorer line.
  await h.view.onAnalysisMoved(INITIAL_FEN);
  assert.equal(h.lineEl.textContent, 'e4');
  assert.equal(h.backend.lastInput?.fen, AFTER_E4);

  // A real board move re-anchors and clears the line.
  await h.view.onAnalysisMoved(AFTER_E4);
  assert.equal(h.lineEl.textContent, 'Current position');
  assert.equal(h.backend.lastInput?.fen, AFTER_E4);
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e5');
  h.shell.remove();
});

test('explorer: basic filters are sent and reset the line', async () => {
  const h = harness(new ExplorerBackend(), false);
  h.backend.tree = collectionTree(['Club games']);
  h.backend.players = [player('p1', 'Alice')];
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 1, moves: [move({ games: 1, percentage: 100 })] }),
  );
  h.backend.responses.set(
    AFTER_E4,
    response({ totalGames: 1, moves: [move({ san: 'e5', games: 1, percentage: 100 })] }),
  );

  await h.view.refresh();
  const gameQueriesAfterRefresh = h.backend.called('db_game_query').length;
  openFilters(h);
  assert.equal(h.dialogEl.hidden, false, 'the funnel opens the filter dialog');
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  assert.ok(h.locationEl.textContent?.includes('All folders'));
  const toggle = h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!;
  assert.ok(toggle.textContent?.includes('Club games'));
  assert.equal(toggle.dataset.state, 'full', 'all folders are selected by default');
  // Clear every folder, then choose just Club games.
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  assert.equal(
    h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.dataset.state,
    'empty',
  );
  toggle.click();
  assert.equal(
    h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.dataset.state,
    'full',
  );
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  assert.equal(
    h.backend.called('db_game_query').length,
    gameQueriesAfterRefresh,
    'folder changes stay in the dialog until Apply',
  );
  await applyFilters(h);
  assert.equal(h.dialogEl.hidden, true);
  assert.deepEqual(
    (h.backend.lastGameInput as { collectionIds?: string[] } | null)?.collectionIds,
    ['c1'],
  );
  await h.view.onAnalysisMoved(INITIAL_FEN);
  mainButton(h).click();
  await flush();
  assert.equal(h.lineEl.textContent, 'e4');

  openFilters(h);
  await typePlayer(h, 'Alice');
  assert.equal(h.playerEl.value, 'Alice');
  assert.equal(h.colorEl.disabled, false);
  assert.equal(h.backend.lastInput?.playerId ?? null, null, 'selecting a player is a draft edit');
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.playerId, 'p1');

  openFilters(h);
  h.colorEl.value = 'white';
  h.colorEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.color, 'white');

  openFilters(h);
  h.fromEl.value = '2024-01-01';
  h.fromEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.dateFrom, '2024-01-01');
  assert.equal(h.backend.lastInput?.includeUndated, true);

  openFilters(h);
  h.toEl.value = '2024-12-31';
  h.toEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.dateTo, '2024-12-31');

  openFilters(h);
  h.playerEl.focus();
  h.playerEl.value = '';
  h.playerEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.equal(h.colorEl.disabled, true);
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.color, null);

  const beforeClear = h.backend.called('db_explorer_query').length;
  openFilters(h);
  h.clearFiltersEl.click();
  await applyFilters(h);
  assert.ok(
    h.backend.called('db_explorer_query').length > beforeClear,
    'clearing back to all folders selected queries every game, unfiltered',
  );
  assert.ok(h.backend.lastInput?.collectionIds == null, 'no folder restriction when all folders are selected');
  assert.ok(h.backend.lastInput?.classifications == null);
  assert.ok(h.backend.lastInput?.providerIds == null);
  assert.equal(h.clearFiltersEl.disabled, true);
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.ok(!(h.emptyEl.textContent ?? '').includes('Choose a PGN folder'));
  assert.equal(h.emptyEl.hidden, true, 'the unfiltered explorer response renders its moves');
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: clicking outside the open folder picker applies the staged folders', async () => {
  const h = harness(new ExplorerBackend(), false);
  h.backend.tree = collectionTree(['Club games']);
  await h.view.refresh();
  openFilters(h);
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.click();
  assert.equal(
    h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.dataset.state,
    'full',
  );

  // Clicking elsewhere in the filter dialog is an outside click for the folder
  // popup: it should commit the selection like pressing Filter, not cancel it.
  h.dialogEl.querySelector<HTMLElement>('.analysis-filter__panel')!.click();
  assert.equal(
    h.locationEl.querySelector<HTMLElement>('.filter-dropdown__popup')!.hidden,
    true,
    'outside click closes the folder picker',
  );
  assert.match(
    h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.textContent ?? '',
    /1/,
    'the selected folder count is kept on the Folders button',
  );

  await applyFilters(h);
  assert.deepEqual(
    (h.backend.lastGameInput as { collectionIds?: string[] } | null)?.collectionIds,
    ['c1'],
    'the outside click kept the folder selection for the dialog Apply',
  );
  h.shell.remove();
});

test('explorer: library lists filtered games and opens the chosen PGN', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Alice')];
  h.backend.games = [
    gameRow(),
    gameRow({
      id: 'g2',
      whiteName: 'Carol',
      blackName: 'Dave',
      result: '0-1',
      date: '2023.05.05',
    }),
  ];
  await h.view.refresh();

  assert.equal(
    h.gameSectionEl.hidden,
    false,
    'all folders selected by default: every game is listed without any filter',
  );
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  assert.ok(h.backend.called('db_game_query').length > 0);
  assert.ok(h.backend.lastGameInput?.playerId == null, 'no player restriction in the all-folders default');

  openFilters(h);
  await typePlayer(h, 'Alice');
  await applyFilters(h);
  assert.equal(h.backend.lastGameInput?.playerId, 'p1');
  assert.equal(h.gameSectionEl.hidden, false);
  const games = [...h.gameListEl.querySelectorAll<HTMLElement>('.analysis-filter__game')];
  assert.equal(games.length, 2);
  assert.equal(games[0].dataset.id, 'g1');
  assert.equal(games[0].querySelector('.analysis-filter__game-player--white')?.textContent, 'Alice');
  assert.equal(games[0].querySelector('.analysis-filter__game-player--black')?.textContent, 'Bob');
  assert.equal(games[0].querySelector('.analysis-filter__game-result')?.textContent, '1-0');
  assert.equal(games[0].querySelector('.analysis-filter__game-date')?.textContent, '2024.01.01');
  assert.equal(games[1].querySelector('.analysis-filter__game-player--white')?.textContent, 'Carol');
  assert.equal(games[1].querySelector('.analysis-filter__game-player--black')?.textContent, 'Dave');
  assert.equal(games[1].querySelector('.analysis-filter__game-result')?.textContent, '0-1');
  assert.equal(h.gameStatusEl.textContent, 'Showing 2 of 2');
  assert.equal(h.gameMoreEl.hidden, true);

  games[0].click();
  games[1].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(h.openedGames, ['g1', 'g2']);

  openFilters(h);
  h.clearFiltersEl.click();
  await applyFilters(h);
  assert.equal(h.gameSectionEl.hidden, false, 'clearing back to all folders shows every game again');
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: showGames loads a specific set of library games', async () => {
  const h = harness();
  h.backend.games = [
    gameRow(),
    gameRow({ id: 'g2', whiteName: 'Carol', blackName: 'Dave', result: '0-1', date: '2023.05.05' }),
  ];
  await h.view.refresh();
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.showGames(['g1', 'g2']);
  await flush();
  assert.equal(h.gameSectionEl.hidden, false, 'the games section opens without filters');
  assert.deepEqual(h.backend.lastGameInput?.gameIds, ['g1', 'g2']);
  assert.deepEqual(h.backend.lastInput?.gameIds, ['g1', 'g2'], 'explorer statistics use the same games');
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: manually opened games bypass active filters until filters are applied again', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Alice')];
  h.backend.games = [
    gameRow(),
    gameRow({ id: 'g2', whiteName: 'Carol', blackName: 'Dave', result: '0-1', date: '2023.05.05' }),
  ];
  await h.view.refresh();
  await h.view.onAnalysisMoved(INITIAL_FEN);

  // An active player filter scopes both queries...
  openFilters(h);
  await typePlayer(h, 'Alice');
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.playerId, 'p1');
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active');

  // ...but games opened manually from the library bypass it entirely:
  // only the chosen games are in scope, for the list and the explorer.
  h.positionEl.click();
  await flush();
  await h.view.showGames(['g2']);
  await flush();
  assert.deepEqual(h.backend.lastGameInput?.gameIds, ['g2']);
  assert.ok(h.backend.lastGameInput?.playerId == null, 'pinned games ignore the player filter');
  assert.ok(h.backend.lastGameInput?.collectionIds == null);
  assert.ok(h.backend.lastGameInput?.classifications == null);
  assert.equal(h.backend.lastGameInput?.positionFen ?? null, null, 'pinned games ignore position narrowing');
  assert.deepEqual(h.backend.lastInput?.gameIds, ['g2']);
  assert.ok(h.backend.lastInput?.playerId == null);
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active', 'the filters themselves are kept');

  // Applying filters again clears the pins and filters as before.
  openFilters(h);
  await applyFilters(h);
  assert.ok(h.backend.lastInput?.gameIds == null, 'applying filters drops the pinned games');
  assert.equal(h.backend.lastInput?.playerId, 'p1');
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: the position toggle persists and narrows only the library list', async () => {
  const key = LS_KEYS.analysisPositionFilter;
  win.localStorage.removeItem(key);
  const h = harness();
  h.backend.tree = collectionTree(['Club games']);
  h.backend.players = [player('p1', 'Alice')];
  h.backend.games = [
    gameRow(),
    gameRow({ id: 'g2', whiteName: 'Carol', blackName: 'Dave', result: '0-1', date: '2023.05.05' }),
  ];
  h.backend.positionMatches = new Map([
    [INITIAL_FEN, ['g1']],
    [AFTER_E4, ['g2']],
  ]);
  await h.view.refresh();
  await h.view.onAnalysisMoved(INITIAL_FEN);

  assert.equal(
    h.positionEl.nextElementSibling,
    h.openEl,
    'the position toggle sits immediately left of the funnel button',
  );
  assert.equal(h.positionEl.getAttribute('aria-pressed'), 'false');
  assert.ok(h.positionEl.querySelector('.analysis-filter__loop'));

  openFilters(h);
  await typePlayer(h, 'Alice');
  await applyFilters(h);
  assert.equal(h.backend.lastGameInput?.positionFen, null);
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  const explorerCalls = h.backend.called('db_explorer_query').length;
  const explorerInput = { ...(h.backend.lastInput ?? {}) };

  h.positionEl.click();
  await flush();
  assert.equal(h.positionEl.getAttribute('aria-pressed'), 'true');
  assert.equal(win.localStorage.getItem(key), 'true');
  assert.equal(h.backend.lastGameInput?.positionFen, INITIAL_FEN);
  assert.deepEqual(
    [...h.gameListEl.querySelectorAll<HTMLElement>('.analysis-filter__game')].map(
      row => row.dataset.id,
    ),
    ['g1'],
  );
  assert.equal(h.backend.called('db_explorer_query').length, explorerCalls);
  assert.deepEqual(h.backend.lastInput, explorerInput, 'the explorer query is untouched');
  assert.equal('positionFen' in (h.backend.lastInput ?? {}), false);
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active');
  assert.equal(h.countEl.textContent, '1', 'the applied filter count is unchanged');

  await h.view.onAnalysisMoved(AFTER_E4);
  assert.equal(h.backend.lastGameInput?.positionFen, AFTER_E4);
  assert.equal(h.backend.lastInput?.fen, AFTER_E4);
  assert.deepEqual(
    [...h.gameListEl.querySelectorAll<HTMLElement>('.analysis-filter__game')].map(
      row => row.dataset.id,
    ),
    ['g2'],
    'playing a move refreshes the position-filtered list',
  );

  h.positionEl.click();
  await flush();
  assert.equal(h.positionEl.getAttribute('aria-pressed'), 'false');
  assert.equal(win.localStorage.getItem(key), 'false');
  assert.equal(h.backend.lastGameInput?.positionFen, null);
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  h.shell.remove();
  h.filterShell.remove();

  // A fresh view restores the persisted toggle state for the next session.
  h.positionEl.click();
  assert.equal(win.localStorage.getItem(key), 'true');
  const next = harness();
  assert.equal(next.positionEl.getAttribute('aria-pressed'), 'true');
  next.positionEl.click();
  assert.equal(win.localStorage.getItem(key), 'false');
  next.shell.remove();
  next.filterShell.remove();
  win.localStorage.removeItem(key);
});

test('explorer: the position toggle alone lists games at the board position', async () => {
  const key = LS_KEYS.analysisPositionFilter;
  win.localStorage.removeItem(key);
  const h = harness();
  h.backend.games = [gameRow(), gameRow({ id: 'g2', whiteName: 'Carol', blackName: 'Dave' })];
  h.backend.positionMatches = new Map([[AFTER_E4, ['g2']]]);
  await h.view.refresh();
  await h.view.onAnalysisMoved(INITIAL_FEN);
  assert.equal(
    h.gameSectionEl.hidden,
    false,
    'all folders selected: every game is listed before any filter',
  );
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);

  const explorerCallsBeforeToggle = h.backend.called('db_explorer_query').length;
  h.positionEl.click();
  await flush();
  assert.equal(
    h.backend.called('db_explorer_query').length,
    explorerCallsBeforeToggle,
    'the position toggle never seeds the explorer by itself',
  );
  await h.view.onAnalysisMoved(AFTER_E4);
  await flush();
  assert.equal(h.gameSectionEl.hidden, false);
  assert.equal(h.backend.lastGameInput?.positionFen, AFTER_E4);
  assert.deepEqual(
    [...h.gameListEl.querySelectorAll<HTMLElement>('.analysis-filter__game')].map(
      row => row.dataset.id,
    ),
    ['g2'],
  );
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');

  h.positionEl.click();
  await flush();
  assert.equal(
    h.gameSectionEl.hidden,
    false,
    'turning it off returns to the all-folders list of every game',
  );
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);
  h.shell.remove();
  h.filterShell.remove();
  win.localStorage.removeItem(key);
});

test('explorer: no folders selected matches no games even with the position toggle on', async () => {
  const key = LS_KEYS.analysisPositionFilter;
  win.localStorage.removeItem(key);
  const h = harness();
  h.backend.tree = collectionTree(['Club games']);
  h.backend.games = [
    gameRow(),
    gameRow({ id: 'g2', whiteName: 'Carol', blackName: 'Dave', result: '0-1', date: '2023.05.05' }),
  ];
  h.backend.positionMatches = new Map([
    [INITIAL_FEN, ['g1']],
    [AFTER_E4, ['g2']],
  ]);
  await h.view.refresh();
  await h.view.onAnalysisMoved(INITIAL_FEN);
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.equal(
    h.gameSectionEl.hidden,
    false,
    'all folders selected is no location filter and shows every game',
  );
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 2);

  // Clear every folder: an empty folder selection is itself an active filter.
  openFilters(h);
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  const all = () => h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(all().dataset.state, 'full', 'all folders start selected');
  all().click();
  assert.equal(all().dataset.state, 'empty');
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await applyFilters(h);
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active');
  assert.equal(h.backend.lastInput?.matchNone, true, 'the explorer also matches no games');
  assert.equal(h.backend.lastGameInput?.matchNone, true);
  assert.equal(h.gameSectionEl.hidden, false);
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 0);

  // Turning the position filter on and playing moves cannot bypass the empty
  // folder selection: it stays an intersection with zero matches.
  h.positionEl.click();
  await flush();
  assert.equal(h.positionEl.getAttribute('aria-pressed'), 'true');
  assert.equal(h.backend.lastGameInput?.matchNone, true);
  assert.equal(h.backend.lastGameInput?.positionFen, INITIAL_FEN);
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 0);
  await h.view.onAnalysisMoved(AFTER_E4);
  await flush();
  assert.equal(h.backend.lastGameInput?.matchNone, true);
  assert.equal(h.backend.lastGameInput?.positionFen, AFTER_E4);
  assert.equal(h.gameListEl.querySelectorAll('.analysis-filter__game').length, 0);

  // Selecting all folders again removes the location filter; the position
  // toggle alone then lists the games that reached the board.
  openFilters(h);
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  all().click();
  assert.equal(all().dataset.state, 'full');
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await applyFilters(h);
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.equal(h.backend.lastGameInput?.matchNone, null);
  assert.equal(h.backend.lastGameInput?.positionFen, AFTER_E4);
  assert.deepEqual(
    [...h.gameListEl.querySelectorAll<HTMLElement>('.analysis-filter__game')].map(
      row => row.dataset.id,
    ),
    ['g2'],
  );

  h.positionEl.click();
  await flush();
  h.shell.remove();
  h.filterShell.remove();
  win.localStorage.removeItem(key);
});

test('explorer: the funnel opens a dialog and only Apply commits filters', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Alice')];
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.refresh();
  assert.equal(h.dialogEl.hidden, true);
  assert.equal(h.openEl.getAttribute('aria-expanded'), 'false');
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.equal(h.countEl.hidden, true);

  openFilters(h);
  assert.equal(h.dialogEl.hidden, false);
  assert.equal(h.openEl.getAttribute('aria-expanded'), 'true');
  assert.notEqual(win.document.activeElement, h.playerEl, 'opening does not focus the player search');
  assert.equal(h.playerOptionsEl.hidden, true, 'the player suggestions stay closed');

  await typePlayer(h, 'Alice');
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied', 'the draft is not applied yet');
  assert.equal(h.countEl.hidden, true);

  h.cancelEl.click();
  assert.equal(h.dialogEl.hidden, true);
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied', 'cancel discards the draft');

  openFilters(h);
  await typePlayer(h, 'Alice');
  await applyFilters(h);
  assert.equal(h.dialogEl.hidden, true);
  assert.equal(h.openEl.getAttribute('aria-expanded'), 'false');
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active');
  assert.equal(h.countEl.hidden, false);
  assert.equal(h.countEl.textContent, '1');

  // Reopening with an applied player keeps the field quiet: no focus ring,
  // no highlighted text and no open suggestion list.
  openFilters(h);
  assert.notEqual(win.document.activeElement, h.playerEl, 'the player search stays unfocused');
  assert.equal(h.playerEl.selectionStart, h.playerEl.selectionEnd, 'no text is selected');
  assert.equal(h.playerOptionsEl.hidden, true, 'the player suggestions do not pop open');
  h.clearFiltersEl.click();
  assert.equal(h.clearFiltersEl.disabled, true);
  await applyFilters(h);
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  assert.equal(h.countEl.hidden, true);
  assert.ok(
    !(h.emptyEl.textContent ?? '').includes('Choose a PGN folder'),
    'all folders selected: the library queries every game instead of resting empty',
  );
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: player search suggests while typing and selects with Enter', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Alice'), player('p2', 'Pietje')];
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.refresh();
  const baseline = h.backend.called('db_explorer_query').length;

  openFilters(h);
  h.playerEl.focus();
  h.playerEl.value = 'Pie';
  h.playerEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  const labels = [...h.playerOptionsEl.querySelectorAll<HTMLElement>('.player-combo__option')]
    .map(el => el.textContent);
  assert.deepEqual(labels, ['Any player', 'Pietje']);
  assert.equal(
    h.backend.called('db_explorer_query').length,
    baseline,
    'typing alone does not query',
  );

  h.playerEl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  assert.equal(h.playerEl.value, 'Pietje');
  assert.equal(
    h.backend.called('db_explorer_query').length,
    baseline,
    'selecting a player waits for Apply',
  );
  await applyFilters(h);
  assert.equal(h.backend.lastInput?.playerId, 'p2');
  assert.equal(h.backend.called('db_explorer_query').length, baseline + 1);
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: a typed partial player name filters without picking a player', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Pim'), player('p2', 'Tim'), player('p3', 'Jim')];
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.refresh();

  openFilters(h);
  h.playerEl.focus();
  h.playerEl.value = 'im';
  h.playerEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.equal(h.playerEl.value, 'im', 'free text is kept');
  const labels = [...h.playerOptionsEl.querySelectorAll<HTMLElement>('.player-combo__option')]
    .map(el => el.textContent);
  assert.deepEqual(labels, ['Any player', 'Pim', 'Tim', 'Jim']);

  await applyFilters(h);
  assert.equal(h.backend.lastInput?.playerId ?? null, null, 'no player had to be chosen');
  assert.equal(h.backend.lastInput?.search, 'im');
  assert.equal(h.backend.lastGameInput?.search, 'im', 'the library list uses the same text');
  assert.equal(h.countEl.textContent, '1');
  assert.equal(h.filtersSummaryEl.textContent, '1 filter active');

  const queries = h.backend.called('db_explorer_query').length;
  openFilters(h);
  h.playerEl.focus();
  h.playerEl.value = '';
  h.playerEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  await applyFilters(h);
  assert.equal(h.playerEl.value, '');
  assert.equal(
    h.backend.called('db_explorer_query').length,
    queries + 1,
    'clearing the text removes the only filter and queries every game (all folders selected)',
  );
  assert.ok(h.backend.lastInput?.search == null, 'no player-name restriction remains');
  assert.equal(h.filtersSummaryEl.textContent, 'No filters applied');
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: advanced filters apply opponent/result/opening/ECO', async () => {
  const h = harness();
  h.backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  await h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.refresh();
  openFilters(h);
  await typePlayer(h, 'Alice');

  h.advancedEl.click();
  await flush();
  const dialog = win.document.querySelector<HTMLElement>('.analysis-advanced');
  assert.ok(dialog, 'advanced dialog opens');

  const opponent = dialog!.querySelector<HTMLInputElement>('[data-field="opponent"]')!;
  opponent.focus();
  opponent.value = 'Bob';
  opponent.dispatchEvent(new win.Event('input', { bubbles: true }));
  opponent.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

  const result = dialog!.querySelector<HTMLSelectElement>('[data-field="result"]')!;
  assert.equal(result.disabled, false);
  result.value = 'win';

  dialog!.querySelector<HTMLInputElement>('[data-field="opening"]')!.value = 'Italian';
  dialog!.querySelector<HTMLInputElement>('[data-field="eco"]')!.value = 'C50';
  const undated = dialog!.querySelector<HTMLInputElement>('[data-field="include-undated"]')!;
  undated.checked = false;

  [...dialog!.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'Apply filters')!
    .click();
  await flush();

  assert.equal(
    h.backend.lastInput?.opponentPlayerId ?? null,
    null,
    'advanced values are still a draft',
  );
  assert.equal(h.badgeEl.hidden, false);
  assert.equal(h.badgeEl.textContent, '5');

  await applyFilters(h);
  assert.equal(h.backend.lastInput?.opponentPlayerId, 'p2');
  assert.equal(h.backend.lastInput?.result, 'win');
  assert.equal(h.backend.lastInput?.opening, 'Italian');
  assert.equal(h.backend.lastInput?.eco, 'C50');
  assert.equal(h.backend.lastInput?.includeUndated, false);
  assert.equal(h.countEl.textContent, '6');
  assert.equal(h.filtersSummaryEl.textContent, '6 filters active');
  h.shell.remove();
  h.filterShell.remove();
});

test('explorer: empty and skipped games are visible', async () => {
  const h = harness();
  h.backend.responses.set(
    INITIAL_FEN,
    response({ totalGames: 0, skippedGames: 2, moves: [] }),
  );
  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  assert.equal(h.emptyEl.hidden, false);
  assert.ok(h.emptyEl.textContent?.includes('No games'));
  assert.ok(h.summaryEl.textContent?.includes('2 skipped'));
  h.shell.remove();
});

test('explorer: backend failures surface and clear on the next success', async () => {
  const h = harness();
  h.backend.responses.set(INITIAL_FEN, new Error('database is locked'));
  await arm(h);
  await h.view.onAnalysisMoved(INITIAL_FEN);
  assert.equal(h.errorEl.hidden, false);
  assert.ok(h.errorEl.textContent?.includes('database is locked'));
  assert.equal(h.loadingEl.hidden, true);

  h.backend.responses.set(INITIAL_FEN, response({ totalGames: 1, moves: [move({ games: 1 })] }));
  await h.view.refresh();
  assert.equal(h.errorEl.hidden, true);
  assert.equal(rows(h).length, 1);
  h.shell.remove();
});

test('explorer: a stale response cannot overwrite a newer anchor', async () => {
  const h = harness();
  let releaseInitial: (value: ExplorerResponse) => void = () => {};
  const slow = new Promise<ExplorerResponse>(resolve => {
    releaseInitial = resolve;
  });
  const original = h.backend.invoke;
  h.backend.invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === 'db_explorer_query') {
      const input = (args.input as Record<string, unknown> | undefined) ?? {};
      if (String(input.fen) === INITIAL_FEN) return slow;
    }
    return original(cmd, args);
  }) as Invoke;
  h.backend.responses.set(
    AFTER_E4,
    response({
      totalGames: 1,
      moves: [move({ san: 'e5', uci: 'e7e5', fenAfter: AFTER_E4_E5, games: 1 })],
    }),
  );

  await arm(h);
  const first = h.view.onAnalysisMoved(INITIAL_FEN);
  await h.view.onAnalysisMoved(AFTER_E4);
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e5');

  releaseInitial(response({ totalGames: 9, moves: [move({ san: 'stale', games: 9 })] }));
  await first;
  assert.equal(rows(h)[0].querySelector('.explorer__san')?.textContent, 'e5');
  h.shell.remove();
});
