// Games view behavior: collection rendering, PGN file import orchestration
// (native picker, skip-duplicates flag, destination collection), browse
// table rendering, summary and error reporting. The wire format is exercised
// through the real createLibraryApi wrapper with a fake invoke backend, and
// the shell comes from the real index.html so markup and behavior can't drift.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createLibraryApi,
  type FilterFieldDef,
  type FolderCapabilities,
  type GameQueryRow,
  type GameSourceSummary,
  type Invoke,
  type LibraryTree,
  type LibraryTreeNode,
  type PlayerWithStats,
  type Provider,
} from '../src/libraryDb';
import { initGamesView, type GamesView } from '../src/gamesView';

// --- jsdom environment (must exist before the view module touches it) -----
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
  'File',
] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;

const GAME_1 =
  '[Event "One"]\n[White "Alpha"]\n[Black "Beta"]\n[Result "1-0"]\n\n1. e4 e5 1-0';
const GAME_2 =
  '[Event "Two"]\n[White "Gamma"]\n[Black "Delta"]\n[Result "0-1"]\n\n1. d4 d5 0-1';

const treeNode = (
  key: string,
  label: string,
  nodeType: string,
  gameCount: number,
  filter: LibraryTreeNode['filter'] = {},
  children: LibraryTreeNode[] = [],
  connected: boolean | null = null,
  parentKey: string | null = null,
  menu?: LibraryTreeNode['menu'],
  capabilities?: FolderCapabilities,
): LibraryTreeNode => ({
  key,
  label,
  nodeType,
  parentKey,
  gameCount,
  directGameCount: gameCount,
  filter,
  connected,
  capabilities:
    capabilities ??
    (nodeType === 'all'
      ? { canContainGames: false, canContainSubfolders: false, visible: true }
      : { canContainGames: true, canContainSubfolders: true, visible: true }),
  menu,
  children,
});

const libraryTree = (): LibraryTree => ({
  roots: [
    treeNode('all', 'All games', 'all', 10),
    treeNode('otb', 'OTB', 'group', 2, {}, [
      treeNode('provider:system-otb', 'OTB games', 'provider', 0, {
        classification: 'otb',
        providerIds: ['provider-system-otb'],
      }, [], null, null, {
        kind: 'provider', id: 'provider-system-otb', classification: 'otb', system: true, platform: 'otb',
      }),
      treeNode('provider:otb-club', 'Club games', 'provider', 2, {
        classification: 'otb',
        providerIds: ['otb-club'],
      }, [
        treeNode('collection:c2', 'Opening prep', 'collection', 1, { collectionIds: ['c2'], classification: 'otb', providerIds: ['otb-club'] }, [], null, null,
          { kind: 'collection', id: 'c2', classification: null, system: false, platform: null }),
      ], null, null, {
        kind: 'provider', id: 'otb-club', classification: 'otb', system: false, platform: null,
      }),
      treeNode('provider:otb-empty', 'Empty OTB', 'provider', 0, {
        classification: 'otb',
        providerIds: ['otb-empty'],
      }, [], null, null, {
        kind: 'provider', id: 'otb-empty', classification: 'otb', system: false, platform: null,
      }),
    ], null, null, {
      kind: 'system-collection', id: 'system-collection-otb', classification: 'otb', system: true, platform: null,
    }),
    treeNode('online', 'Online', 'group', 4, {}, [
      treeNode('provider:system-lichess', 'Lichess', 'provider', 3, {
        classification: 'online',
        providerIds: ['provider-system-lichess'],
      }, [
        treeNode('collection:c3', 'Lichess studies', 'collection', 1, { collectionIds: ['c3'], classification: 'online', providerIds: ['provider-system-lichess'] }, [], null, null,
          { kind: 'collection', id: 'c3', classification: null, system: false, platform: null }),
      ], null, null, {
        kind: 'provider', id: 'provider-system-lichess', classification: 'online', system: true, platform: 'lichess',
      }),
      treeNode('provider:system-chesscom', 'Chess.com', 'provider', 1, {
        classification: 'online',
        providerIds: ['provider-system-chesscom'],
      }, [], null, null, {
        kind: 'provider', id: 'provider-system-chesscom', classification: 'online', system: true, platform: 'chesscom',
      }),
    ], null, null, {
      kind: 'system-collection', id: 'system-collection-online', classification: 'online', system: true, platform: null,
    }, { canContainGames: false, canContainSubfolders: true, visible: true }),
    treeNode('collection:c1', 'Club games', 'collection', 2, { collectionIds: ['c1'] }, [
      treeNode('collection:c4', 'Attacking games', 'collection', 1, { collectionIds: ['c4'] }, [], null, null,
        { kind: 'collection', id: 'c4', classification: null, system: false, platform: null }),
    ], null, null, { kind: 'collection', id: 'c1', classification: null, system: false, platform: null }),
  ],
});

const filterSchemaFixture = (): FilterFieldDef[] => [
  {
    id: 'whitePlayer', label: 'White player', dataType: 'entity',
    operators: ['is', 'isNot', 'isEmpty', 'isNotEmpty'],
    options: [], autocomplete: 'player',
  },
  {
    id: 'whiteRating', label: 'White rating', dataType: 'number',
    operators: ['equals', 'greaterThan', 'between', 'isEven', 'isEmpty'],
    options: [], autocomplete: null,
  },
  {
    id: 'opening', label: 'Opening', dataType: 'text',
    operators: ['is', 'contains', 'startsWith', 'isEmpty'],
    options: [], autocomplete: 'opening',
  },
  {
    id: 'moves', label: 'Moves', dataType: 'number',
    operators: ['equals', 'greaterThan', 'lessThan', 'between', 'divisibleBy'],
    options: [], autocomplete: null,
  },
  {
    id: 'date', label: 'Date', dataType: 'date',
    operators: ['on', 'before', 'after', 'between'],
    options: [], autocomplete: null,
  },
  {
    id: 'timeCategory', label: 'Time category', dataType: 'select',
    operators: ['is', 'isNot', 'isOneOf', 'isEmpty'],
    options: ['bullet', 'blitz', 'rapid', 'classical', 'correspondence', 'untimed', 'unknown'],
    autocomplete: null,
  },
  {
    id: 'result', label: 'Result', dataType: 'select',
    operators: ['is', 'isOneOf', 'isEmpty'],
    options: ['1-0', '0-1', '1/2-1/2', '*'],
    autocomplete: null,
  },
];

// --- fake backend ----------------------------------------------------------

class GamesBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  sourceCounts: GameSourceSummary[] = [];
  tree: LibraryTree = libraryTree();
  players: PlayerWithStats[] = [];
  sources: string[] = [];
  games: GameQueryRow[] = [];
  importReport: Record<string, unknown> = {
    totalGamesDetected: 2,
    importedGames: 2,
    duplicateGames: 0,
    failedGames: 0,
    playersCreated: 2,
    playersReused: 0,
    importedIds: ['g1', 'g2'],
    errors: [],
  };
  importError: string | null = null;
  browseError: string | null = null;
  otbName = 'OTB';
  onlineName = 'Online';
  movedGames: { sourceId: string; destinationId: string }[] = [];
  providers: Provider[] = [
    {
      id: 'provider-system-otb',
      name: 'OTB games',
      classification: 'otb',
      isSystem: true,
      gameCount: 0,
      createdAt: 1,
      modifiedAt: 1,
    },
    {
      id: 'provider-system-lichess',
      name: 'Lichess',
      classification: 'online',
      isSystem: true,
      gameCount: 0,
      createdAt: 1,
      modifiedAt: 1,
    },
  ];

  invoke: Invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
    this.calls.push({ cmd, args });
    switch (cmd) {
      case 'db_game_sources':
        return [...this.sources];
      case 'db_game_source_counts':
        return this.sourceCounts.map(source => ({ ...source }));
      case 'db_library_tree':
        return JSON.parse(JSON.stringify(this.tree)) as LibraryTree;
      case 'db_system_collection_list':
        return [
          { id: 'system-collection-otb', name: this.otbName, classification: 'otb', createdAt: 1, modifiedAt: 1 },
          { id: 'system-collection-online', name: this.onlineName, classification: 'online', createdAt: 1, modifiedAt: 1 },
        ];
      case 'db_system_collection_rename': {
        if (args.id === 'system-collection-otb') this.otbName = args.name as string;
        else this.onlineName = args.name as string;
        return { id: args.id, name: args.name, classification: args.id === 'system-collection-otb' ? 'otb' : 'online', createdAt: 1, modifiedAt: 1 };
      }
      case 'db_provider_list':
        return this.providers.map(p => ({ ...p }));
      case 'db_provider_create': {
        const provider: Provider = {
          id: `provider-user-${this.providers.length}`,
          name: args.name as string,
          classification: args.classification as Provider['classification'],
          isSystem: false,
          gameCount: 0,
          createdAt: 1,
          modifiedAt: 1,
        };
        this.providers.push(provider);
        return provider;
      }
      case 'db_provider_rename': {
        const provider = this.providers.find(p => p.id === args.id)!;
        provider.name = args.name as string;
        return { ...provider };
      }
      case 'db_provider_delete': {
        this.providers = this.providers.filter(p => p.id !== args.id);
        return undefined;
      }
      case 'db_provider_move_games': {
        this.movedGames.push({ sourceId: args.sourceId as string, destinationId: args.destinationId as string });
        return 2;
      }
      case 'db_game_query_ids':
        return this.games.map(game => game.id);
      case 'db_game_delete_many':
        for (const id of args.ids as string[]) {
          this.games = this.games.filter(game => game.id !== id);
        }
        return (args.ids as string[]).length;
      case 'db_game_set_destination':
        return (args.ids as string[]).length;
      case 'db_game_folder_delete':
        return { gamesMoved: 0, gamesDeleted: 0, foldersDeleted: 1, childrenPromoted: 0 };
      case 'db_game_folder_create':
        return { id: 'folder-new', name: args.name, description: null, folderId: null, parentId: args.parentId ?? null, classification: null, provider: null, providerId: null, gameCount: 0, createdAt: 1, modifiedAt: 1 };
      case 'db_folder_delete_destination':
      case 'db_folder_delete_container':
        return { gamesMoved: 0, gamesDeleted: 0, foldersDeleted: 1, childrenPromoted: 0 };
      case 'db_game_export':
        return '[Event "Export"]\n\n1. e4 1-0';
      case 'db_collection_set_parent':
      case 'db_collection_add_games':
      case 'db_collection_remove_games':
        return undefined;
      case 'db_player_query': {
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        const limit = (input.limit as number | undefined) ?? 100;
        const offset = (input.offset as number | undefined) ?? 0;
        const search = String(input.search ?? '').trim().toLowerCase();
        const matched = search
          ? this.players.filter(p => p.name.toLowerCase().includes(search))
          : this.players;
        return {
          items: matched.slice(offset, offset + limit).map(p => ({ ...p })),
          total: matched.length,
          limit,
          offset,
        };
      }
      case 'db_game_query': {
        if (this.browseError) throw new Error(this.browseError);
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        const limit = (input.limit as number | undefined) ?? 50;
        const offset = (input.offset as number | undefined) ?? 0;
        return {
          items: this.games.slice(offset, offset + limit).map(g => ({ ...g })),
          total: this.games.length,
          limit,
          offset,
        };
      }
      case 'db_filter_schema':
        return filterSchemaFixture();
      case 'db_game_column_values': {
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        const column = String(input.column ?? '');
        const search = String(input.search ?? '').trim().toLowerCase();
        const values = this.games.map(g => {
          switch (column) {
            case 'event': return g.event ?? '-';
            case 'result': return g.result;
            case 'opening': return g.opening;
            case 'eco': return g.eco;
            case 'timeControl': return g.timeControlRaw;
            case 'sourceDetail': return g.sourceLabel;
            default: return '';
          }
        });
        return [...new Set(values)]
          .filter(v => v && (!search || v.toLowerCase().includes(search)))
          .sort();
      }
      case 'db_game_import': {
        if (this.importError) throw new Error(this.importError);
        return { ...this.importReport };
      }
      case 'db_collection_edit': {
        return {};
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
  backend: GamesBackend;
  view: GamesView;
  shell: HTMLElement;
  importButtonEl: HTMLButtonElement;
  progressEl: HTMLElement;
  errorEl: HTMLElement;
  summaryEl: HTMLElement;
  listEl: HTMLElement;
  searchEl: HTMLInputElement;
  suggestionsEl: HTMLElement;
  colorEl: HTMLSelectElement;
  opponentEl: HTMLInputElement;
  opponentSuggestionsEl: HTMLElement;
  resultEl: HTMLSelectElement;
  locationEl: HTMLElement;
  clearBtn: HTMLButtonElement;
  statusEl: HTMLElement;
  rowsEl: HTMLElement;
  emptyEl: HTMLElement;
  moreEl: HTMLButtonElement;
  selectAllBtn: HTMLButtonElement;
  selectedCountEl: HTMLElement;
  bulkEl: HTMLElement;
  bulkOpenBtn: HTMLButtonElement;
  bulkDeleteBtn: HTMLButtonElement;
  bulkEditBtn: HTMLButtonElement;
  bulkExportBtn: HTMLButtonElement;
  opens: string[];
  openedGroups: string[][];
}

const shell = (): HTMLElement => {
  const fresh = win.document.querySelector<HTMLElement>('.games')!.cloneNode(true) as HTMLElement;
  fresh.remove(); // detach the template; tests append when needed
  return fresh;
};

const harness = (backend = new GamesBackend()): Harness => {
  const root = shell();
  win.document.body.append(root);
  const opens: string[] = [];
  const openedGroups: string[][] = [];
  const view = initGamesView(root, {
    api: createLibraryApi(backend.invoke),
    onOpen: id => opens.push(id),
    onOpenGames: ids => openedGroups.push(ids),
  });
  return {
    backend,
    view,
    shell: root,
    importButtonEl: root.querySelector<HTMLButtonElement>('.games__import-button')!,
    progressEl: root.querySelector<HTMLElement>('.games__progress')!,
    errorEl: root.querySelector<HTMLElement>('.games__error')!,
    summaryEl: root.querySelector<HTMLElement>('.games__summary')!,
    listEl: root.querySelector<HTMLElement>('.games__collection-list')!,
    searchEl: root.querySelector<HTMLInputElement>('.games__browse-search')!,
    suggestionsEl: root.querySelector<HTMLElement>('.games__player-suggestions')!,
    colorEl: root.querySelector<HTMLSelectElement>('.games__browse-color')!,
    opponentEl: root.querySelector<HTMLInputElement>('.games__browse-opponent')!,
    opponentSuggestionsEl: root.querySelector<HTMLElement>('.games__opponent-suggestions')!,
    resultEl: root.querySelector<HTMLSelectElement>('.games__browse-result')!,
    locationEl: root.querySelector<HTMLElement>('.games__browse-location')!,
    clearBtn: root.querySelector<HTMLButtonElement>('.games__browse-clear')!,
    statusEl: root.querySelector<HTMLElement>('.games__browse-status')!,
    rowsEl: root.querySelector<HTMLElement>('.games__browse-rows')!,
    emptyEl: root.querySelector<HTMLElement>('.games__browse-empty')!,
    moreEl: root.querySelector<HTMLButtonElement>('.games__browse-more')!,
    selectAllBtn: root.querySelector<HTMLButtonElement>('.games__select-all')!,
    selectedCountEl: root.querySelector<HTMLElement>('.games__selected-count')!,
    bulkEl: root.querySelector<HTMLElement>('.games__bulk')!,
    bulkOpenBtn: root.querySelector<HTMLButtonElement>('.games__bulk-open')!,
    bulkDeleteBtn: root.querySelector<HTMLButtonElement>('.games__bulk-delete')!,
    bulkEditBtn: root.querySelector<HTMLButtonElement>('.games__bulk-edit')!,
    bulkExportBtn: root.querySelector<HTMLButtonElement>('.games__bulk-export')!,
    opens,
    openedGroups,
  };
};

interface ImportOptions {
  /** Destination node key inside the single-select folder tree. */
  destinationNode?: string;
}

/** Drive the single Import PGN button through the modal. */
const pickFile = async (
  h: Harness,
  text: string,
  name = 'games.pgn',
  options: ImportOptions = {},
): Promise<void> => {
  h.importButtonEl.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  const fileInput = overlay.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new win.File([text], name, { type: 'application/x-chess-pgn' });
  const files = { 0: file, length: 1, item: () => file };
  Object.defineProperty(fileInput, 'files', { value: files, configurable: true });
  fileInput.dispatchEvent(new win.Event('change', { bubbles: true }));

  if (options.destinationNode) {
    overlay
      .querySelector<HTMLButtonElement>(
        `[data-field="destination"] [data-node-key="${options.destinationNode}"]`,
      )!
      .click();
  }
  overlay.querySelector<HTMLButtonElement>('[data-action="import"]')!.click();
  // importFile awaits file.text(); give the microtasks a beat
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
};

// --- tests -----------------------------------------------------------------

const treeButton = (h: Harness, key: string): HTMLButtonElement => {
  const button = h.listEl.querySelector<HTMLButtonElement>(
    `[data-action="select-node"][data-node-key="${key}"]`,
  );
  assert.ok(button, `missing tree node ${key}`);
  return button;
};

test('gamesView: refresh renders the backend hierarchy with counts', async () => {
  const h = harness();
  await h.view.refresh();

  assert.ok(treeButton(h, 'all'));
  assert.ok(treeButton(h, 'provider:system-otb'));
  assert.ok(treeButton(h, 'collection:c1'));
  assert.ok(treeButton(h, 'provider:system-lichess'));
  assert.ok(treeButton(h, 'provider:system-chesscom'));
  assert.ok(treeButton(h, 'collection:c3'), 'provider-level collection');
  assert.equal(h.listEl.textContent?.includes('alice'), false, 'no account usernames in tree');
  assert.equal(h.listEl.textContent?.includes('Custom'), false, 'no Custom category');

  treeButton(h, 'collection:c1').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).collectionIds, ['c1', 'c4']);
  h.shell.remove();
});

test('gamesView: All games is not persistently highlighted', async () => {
  const h = harness();
  await h.view.refresh();
  assert.equal(treeButton(h, 'all').classList.contains('active'), false);
  treeButton(h, 'collection:c1').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(treeButton(h, 'collection:c1').classList.contains('active'), true);
  assert.equal(treeButton(h, 'all').classList.contains('active'), false);
  h.shell.remove();
});

test('gamesView: user collections expose actions through a context menu', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'collection:c1').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  const menu = dom.window.document.querySelector<HTMLElement>('.collection-context-menu')!;
  assert.ok(menu, 'right-click opens a menu');
  assert.match(menu.textContent ?? '', /Edit.*Delete/s);
  assert.equal(menu.querySelector('[data-action="context-move-collection"]'), null, 'collection move action removed');
  const actions = [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(
    item => item.dataset.action,
  );
  assert.deepEqual(actions, ['context-edit-collection', 'context-delete-collection']);
  assert.equal(
    dom.window.document.querySelector('[data-action="rename-collection"]'),
    null,
    'no persistent rename button',
  );
  menu.querySelector<HTMLButtonElement>('[data-action="context-delete-collection"]')!.click();
  assert.equal(dom.window.document.querySelector('.collection-context-menu'), null);
  h.shell.remove();
});

test('gamesView: folders have no visible edit buttons; right-click opens management', async () => {
  const h = harness();
  await h.view.refresh();
  assert.equal(h.listEl.querySelector('[data-action="collection-menu"]'), null);
  assert.equal(h.listEl.querySelector('[data-action="provider-menu"]'), null);
  const folder = treeButton(h, 'collection:c1');
  folder.dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  assert.ok(dom.window.document.querySelector('.collection-context-menu'));
  h.shell.remove();
});

test('gamesView: expanding and collapsing never changes the selected filter', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'collection:c1').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const before = { ...lastQuery(h) };

  const toggle = (): HTMLButtonElement => {
    const button = h.listEl.querySelector<HTMLButtonElement>(
      '[data-action="toggle-node"][data-node-key="provider:system-lichess"]',
    );
    assert.ok(button);
    return button;
  };
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  toggle().click();
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(h.listEl.querySelector('[data-node-key="collection:c3"]'), null);
  assert.deepEqual(lastQuery(h), before, 'no game query was issued by a toggle');

  toggle().click();
  assert.ok(treeButton(h, 'collection:c3'));
  assert.deepEqual(lastQuery(h), before);
  h.shell.remove();
});

test('gamesView: parent and provider nodes select their full subtree', async () => {
  const h = harness();
  await h.view.refresh();

  treeButton(h, 'online').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).providerIds, ['provider-system-lichess', 'provider-system-chesscom']);

  treeButton(h, 'provider:system-lichess').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).providerIds, ['provider-system-lichess']);
  h.shell.remove();
});

test('gamesView: refresh keeps a valid selection and falls back for a removed node', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:system-lichess').click();
  await new Promise(resolve => setTimeout(resolve, 0));

  await h.view.refresh();
  assert.deepEqual(lastQuery(h).providerIds, ['provider-system-lichess']);

  treeButton(h, 'collection:c3').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  h.backend.tree = { roots: h.backend.tree.roots.filter(root => root.key !== 'online') };
  await h.view.refresh();
  assert.deepEqual(lastQuery(h).providerIds, null);
  assert.deepEqual(lastQuery(h).collectionIds, null);
  h.shell.remove();
});

test('gamesView: selecting a subfolder alone does not broaden to its provider scope', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'collection:c3').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  // The collection's classification/provider scope must not leak into the
  // query as independent location clauses, or every Lichess/online game
  // would match alongside the subfolder's own games.
  assert.deepEqual(lastQuery(h).collectionIds, ['c3']);
  assert.deepEqual(lastQuery(h).classifications, null);
  assert.deepEqual(lastQuery(h).providerIds, null);
  assert.deepEqual(lastQuery(h).providers, null);
  h.shell.remove();
});

test('gamesView: tree refresh removes a deleted collection', async () => {
  const h = harness();
  await h.view.refresh();
  assert.ok(treeButton(h, 'collection:c1'));

  h.backend.tree = {
    roots: h.backend.tree.roots.filter(root => root.key !== 'collection:c1'),
  };
  await h.view.refresh();
  assert.equal(h.listEl.querySelector('[data-node-key="collection:c1"]'), null);
  assert.ok(treeButton(h, 'provider:system-chesscom'), 'the provider remains visible');
  h.shell.remove();
});

test('gamesView: PGN import sends the selected provider when no folder is chosen', async () => {
  const h = harness();
  await h.view.refresh();
  // Lichess has a subfolder in the fixture and is therefore a container;
  // Chess.com is a plain provider destination.
  await pickFile(h, GAME_1, 'online.pgn', {
    destinationNode: 'provider:system-chesscom',
  });

  const imported = h.backend.called('db_game_import').at(-1)!;
  assert.equal(imported.providerId, 'provider-system-chesscom');
  assert.equal(imported.collectionId, null, 'a provider destination has no collection');
  assert.equal(imported.classification, undefined, 'classification is derived from the provider');
  assert.equal(imported.provider, undefined, 'legacy platform hint is not sent');
  assert.equal(imported.collectionIds, undefined, 'no ordinary collection assignment');
  h.shell.remove();
});

test('gamesView: PGN import files games into the selected folder', async () => {
  const h = harness();
  // The real backend scopes a folder to its provider; mirror that so the
  // single destination selection carries both ids.
  const online = h.backend.tree.roots.find(root => root.key === 'online')!;
  const lichess = online.children.find(child => child.key === 'provider:system-lichess')!;
  const folder = lichess.children.find(child => child.key === 'collection:c3')!;
  folder.filter = {
    ...folder.filter,
    classification: 'online',
    providerIds: ['provider-system-lichess'],
  };
  await h.view.refresh();
  await pickFile(h, GAME_1, 'folder.pgn', {
    destinationNode: 'collection:c3',
  });

  const imported = h.backend.called('db_game_import').at(-1)!;
  assert.equal(imported.providerId, 'provider-system-lichess');
  assert.equal(imported.collectionId, 'c3');
  h.shell.remove();
});

test('gamesView: PGN import is one button with a folder hierarchy destination in a modal', async () => {
  const h = harness();
  await h.view.refresh();
  assert.equal(h.shell.querySelectorAll('.games__import-button').length, 1);
  assert.equal(h.shell.querySelector('.games__file'), null);
  assert.equal(h.shell.querySelector('.games__classification'), null);
  assert.equal(h.shell.querySelector('.games__skip-duplicates'), null);

  h.importButtonEl.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.ok(overlay.querySelector('input[type="file"]'));
  assert.equal(overlay.querySelector('[data-field="classification"]'), null);
  assert.equal(overlay.querySelector('[data-field="collections"]'), null);
  const destinationField = overlay.querySelector<HTMLElement>('[data-field="destination"]')!;
  assert.ok(destinationField);
  assert.ok(destinationField.querySelector('[data-node-key="provider:system-lichess"]'));
  assert.ok(destinationField.querySelector('[data-node-key="provider:system-chesscom"]'));
  assert.ok(destinationField.querySelector('[data-node-key="provider:otb-club"]'));
  assert.ok(
    destinationField.querySelector('[data-node-key="collection:c3"]'),
    'folders are nested under their provider like the library tree',
  );
  assert.ok(
    destinationField.querySelector('[data-node-key="collection:c4"]'),
    'nested folders are shown in the hierarchy',
  );
  assert.ok(overlay.querySelector('[data-action="import"]'));
  assert.ok(overlay.querySelector('[data-action="cancel"]'));
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

test('gamesView: destination selector allows exactly one folder or provider', async () => {
  const h = harness();
  await h.view.refresh();
  h.importButtonEl.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  const field = overlay.querySelector<HTMLElement>('[data-field="destination"]')!;
  field.querySelector<HTMLButtonElement>('[data-node-key="collection:c3"]')!.click();
  field.querySelector<HTMLButtonElement>('[data-node-key="provider:system-chesscom"]')!.click();
  const selected = [
    ...field.querySelectorAll<HTMLElement>('.hierarchy-picker__option[data-state="full"]'),
  ].map(node => node.dataset.nodeKey);
  assert.deepEqual(selected, ['provider:system-chesscom']);
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

test('gamesView: the plus button opens the New folder dialog directly', async () => {
  const h = harness();
  await h.view.refresh();
  assert.equal(h.shell.querySelectorAll('.games__collection-new').length, 1);

  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(overlay.textContent ?? '', /New folder/);
  assert.equal(dom.window.document.querySelector('.add-menu'), null, 'no choice menu');
  assert.equal(overlay.querySelector('[data-field="provider-name"]'), null, 'no Add source form');
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

test('gamesView: system collection edit shows the explanatory note', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'online').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  const menu = dom.window.document.querySelector<HTMLElement>('.collection-context-menu')!;
  assert.deepEqual(
    [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(item => item.dataset.action),
    ['context-edit-system-collection', 'context-delete-system-collection'],
    'the Online folder keeps Delete visible but disabled',
  );
  menu.querySelector<HTMLButtonElement>('[data-action="context-edit-system-collection"]')!.click();
  await tick();
  const prompt = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(
    prompt.textContent ?? '',
    /This folder contains online games, including games from Lichess and Chess.com\./,
  );
  prompt.querySelector<HTMLInputElement>('.cm-input')!.value = 'Web games';
  prompt.querySelector<HTMLButtonElement>('.cm-btn--primary')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_system_collection_rename').at(-1), {
    id: 'system-collection-online',
    name: 'Web games',
  });
  h.shell.remove();
});

test('gamesView: provider context menus show only permitted actions in order', async () => {
  const h = harness();
  await h.view.refresh();
  const actionsFor = (key: string): string[] => {
    treeButton(h, key).dispatchEvent(
      new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
    );
    const menu = dom.window.document.querySelector<HTMLElement>('.provider-context-menu')!;
    assert.ok(menu, `provider menu opened for ${key}`);
    return [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(
      item => item.dataset.action ?? '',
    );
  };

  assert.deepEqual(actionsFor('provider:system-lichess'), ['context-edit-provider', 'context-move-games-provider', 'context-delete-provider']);
  assert.deepEqual(actionsFor('provider:system-chesscom'), ['context-edit-provider', 'context-move-games-provider', 'context-delete-provider']);
  assert.deepEqual(actionsFor('provider:otb-club'), [
    'context-edit-provider',
    'context-move-games-provider',
    'context-delete-provider',
  ]);
  assert.deepEqual(actionsFor('provider:otb-empty'), [
    'context-edit-provider',
    'context-delete-provider',
  ]);
  h.shell.remove();
});

test('gamesView: Lichess edit note explains that sync is unchanged', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:system-lichess').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.provider-context-menu [data-action="context-edit-provider"]')!
    .click();
  await tick();
  const prompt = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(
    prompt.textContent ?? '',
    /Games automatically synchronized from Lichess will continue to be stored in this folder, even after renaming it\. Renaming does not affect connected accounts or synchronization\./,
  );
  prompt.querySelector<HTMLButtonElement>('.cm-btn')!.click();
  h.shell.remove();
});

test('gamesView: collection Edit renames and retypes in one operation with a games destination', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'collection:c1').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.collection-context-menu [data-action="context-edit-collection"]')!
    .click();
  await tick();
  const dialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  const nameInput = dialog.querySelector<HTMLInputElement>('[data-field="folder-name"]')!;
  assert.equal(nameInput.value, 'Club games');
  const typeSelect = dialog.querySelector<HTMLSelectElement>('[data-field="folder-type"]')!;
  assert.equal(typeSelect.value, 'mixed');
  nameInput.value = 'Club archive';
  typeSelect.value = 'organizational';
  typeSelect.dispatchEvent(new win.Event('change', { bubbles: true }));
  const gamesWrap = dialog.querySelector<HTMLElement>('[data-field="games-destination"]')!;
  assert.equal(gamesWrap.hidden, false, 'direct games need a destination when becoming organizational');
  const save = dialog.querySelector<HTMLButtonElement>('[data-action="save-folder"]')!;
  save.click();
  assert.equal(
    dialog.querySelector<HTMLElement>('[data-field="edit-error"]')!.hidden,
    false,
    'saving is blocked until a games destination is selected',
  );
  gamesWrap.querySelector<HTMLButtonElement>('[data-destination-key="collection:c4"]')!.click();
  save.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_collection_edit').at(-1), {
    id: 'c1',
    edit: {
      name: 'Club archive',
      canContainGames: false,
      canContainSubfolders: true,
      gamesDestinationId: 'c4',
      subfoldersDestinationId: null,
    },
  });
  h.shell.remove();
});

test('gamesView: move games modal restricts destinations and sends the command', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:otb-club').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.provider-context-menu [data-action="context-move-games-provider"]')!
    .click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.equal(overlay.dataset.dialog, 'move-provider-games');
  assert.match(overlay.textContent ?? '', /Club games · 2 games currently assigned/);
  const field = overlay.querySelector<HTMLElement>('[data-field="destination-provider"]')!;
  const options = [...field.querySelectorAll<HTMLElement>('.hierarchy-picker__option')].map(
    node => node.dataset.nodeKey,
  );
  assert.ok(options.includes('provider:system-otb'));
  assert.ok(!options.includes('provider:otb-club'), 'source cannot be its own destination');
  assert.ok(!options.includes('provider:system-lichess'), 'cross-classification is not offered');
  overlay.querySelector<HTMLButtonElement>('[data-action="move-games"]')!.click();
  await tick();
  assert.deepEqual(h.backend.called('db_provider_move_games').at(-1), {
    sourceId: 'otb-club',
    destinationId: 'provider-system-otb',
  });
  h.shell.remove();
});

test('gamesView: rows select on click; opening is an explicit action', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2', { whiteName: 'Gamma', blackName: 'Delta' })];
  await h.view.refresh();
  const first = h.rowsEl.querySelector<HTMLElement>('.games__browse-row')!;
  assert.equal(first.querySelector('.games__row-select'), null, 'tick boxes are removed');
  assert.equal(first.dataset.selected, 'false');
  first.click();
  assert.equal(first.dataset.selected, 'true');
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  first.click();
  assert.equal(first.dataset.selected, 'false', 'a separate click deselects');
  first.click();
  assert.equal(first.dataset.selected, 'true');
  assert.deepEqual(h.opens, [], 'clicking a row does not open the game');
  assert.equal(h.selectedCountEl.textContent, '1');
  assert.equal(h.bulkEl.hidden, false);
  h.bulkOpenBtn.click();
  assert.deepEqual(h.openedGroups, [['g1']], 'one game uses the same collection path');
  assert.deepEqual(h.opens, []);
  h.shell.remove();
});

test('gamesView: an absent player is shown as Unknown, never as a name', async () => {
  const h = harness();
  h.backend.games = [row('g1', { whiteName: null, blackName: 'Beta' })];
  await h.view.refresh();
  const cells = [...h.rowsEl.querySelectorAll('.games__browse-row td')].map(td => td.textContent);
  assert.equal(cells[1], 'Unknown');
  assert.equal(cells[2], 'Beta');
  const firstRow = h.rowsEl.querySelector<HTMLElement>('.games__browse-row')!;
  assert.match(firstRow.getAttribute('aria-label') ?? '', /^Unknown vs Beta/);
  h.shell.remove();
});

test('gamesView: online games show the account, OTB games the person', async () => {
  const h = harness();
  h.backend.games = [
    row('g1', {
      whiteName: 'chess_master',
      whitePlayerName: 'Klaas de Vries',
      whiteAccountName: 'chess_master',
      sourcePlatform: 'lichess',
    }),
    row('g2', { whiteName: 'K. de Vries', whitePlayerName: 'Klaas de Vries' }),
  ];
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  const cells = (index: number) =>
    [...rows[index]!.querySelectorAll('td')].map(td => td.textContent);
  assert.equal(cells(0)[1], 'chess_master (Klaas de Vries)', 'account first, person second');
  assert.equal(cells(1)[1], 'K. de Vries', 'non-online games show the recorded PGN name');
  assert.match(rows[0]!.getAttribute('aria-label') ?? '', /^chess_master \(Klaas de Vries\) vs/);
  h.shell.remove();
});

test('gamesView: player filters find players beyond the first page', async () => {
  const h = harness();
  h.backend.players = Array.from({ length: 600 }, (_, index) =>
    statsPlayer(`p${index}`, `Player ${String(index).padStart(3, '0')}`),
  );
  h.backend.players.push(statsPlayer('p-zoe', 'Zoe Zebra'));
  await h.view.refresh();
  assert.equal(
    h.searchEl.closest('.games__browse-player-field')?.querySelectorAll('input').length,
    1,
    'the filter is the single player field',
  );
  h.searchEl.value = 'zoe';
  h.searchEl.dispatchEvent(new win.Event('input'));
  const suggestions = [
    ...h.suggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion'),
  ].map(item => item.textContent);
  assert.deepEqual(suggestions, ['Zoe Zebra'], 'the last page of players is searchable');
  h.shell.remove();
});

const headersFrom = (h: Harness): string[] =>
  [...h.shell.querySelectorAll('#games-head-row th')].map(th =>
    th.querySelector('.games__col-sort span')?.textContent?.trim() ?? '',
  );

test('gamesView: columns dialog, header sort arrows and persistence', async () => {
  win.localStorage.removeItem('games.table-columns.v1');
  win.localStorage.removeItem('games.table-sort.v1');
  const h = harness();
  h.backend.games = [row('g1', { event: null, timeControlRaw: null })];
  await h.view.refresh();
  const arrow = (label: string) =>
    [...h.shell.querySelectorAll('#games-head-row th')].find(th =>
      th.textContent?.includes(label),
    )?.querySelector('.games__col-arrow');

  // Current layout is the default, now including the source columns.
  assert.deepEqual(headersFrom(h), [
    'Date',
    'White',
    'Black',
    'Result',
    'Event',
    'ECO',
    'Opening',
    'Folder',
    'Source',
    'Source detail',
  ]);
  // Default ordering: date descending, its arrow active-blue, others grey.
  assert.equal(arrow('Date')?.textContent, '▼');
  assert.ok(arrow('Date')?.classList.contains('is-active'));
  assert.equal(arrow('White')?.textContent, '▼');
  assert.equal(arrow('White')?.classList.contains('is-active'), false);
  // Source + empty-cell rendering.
  const cells = [...h.shell.querySelectorAll('.games__browse-row td')].map(td => td.textContent);
  assert.equal(cells.at(-2), 'PGN');
  assert.equal(cells.at(-1), 'club.pgn');
  assert.ok(cells.includes('—'), 'empty event renders as —');

  // Header click sorts ascending and persists; clicking again reverses.
  const whiteTh = [...h.shell.querySelectorAll('#games-head-row th')].find(th =>
    th.textContent?.includes('White'),
  )!;
  whiteTh.querySelector<HTMLButtonElement>('.games__col-sort')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).sort, 'white');
  assert.equal(lastQuery(h).direction, 'asc');
  assert.equal(arrow('White')?.textContent, '▲');
  assert.ok(arrow('White')?.classList.contains('is-active'));
  assert.equal(arrow('Date')?.classList.contains('is-active'), false);
  whiteTh.querySelector<HTMLButtonElement>('.games__col-sort')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).direction, 'desc');
  assert.equal(arrow('White')?.textContent, '▼');

  // Pencil button in the selection bar opens the columns dialog.
  const pencil = h.shell.querySelector<HTMLButtonElement>('.games__columns-button')!;
  assert.ok(h.shell.querySelector('.games__selection-bar')!.contains(pencil));
  pencil.click();
  const dialog = win.document.querySelector<HTMLElement>('.games-columns-dialog')!;
  assert.ok(dialog, 'dialog opened');
  const dialogRow = (label: string) =>
    [...dialog.querySelectorAll('.games-columns-row')].find(r => r.textContent?.includes(label))!;
  // Enable Moves + Category, and drag within Shown must not cross sections.
  dialogRow('Moves').querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  dialogRow('Time category').querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  assert.deepEqual(headersFrom(h).slice(-2), ['Moves', 'Time category']);
  const shownRows = [...dialog.querySelectorAll('.games-columns-list')][0]!.querySelectorAll(
    '.games-columns-row',
  );
  const firstShown = shownRows[0]!;
  const thirdShown = shownRows[2]!;
  firstShown.dispatchEvent(new win.Event('dragstart', { bubbles: true }));
  thirdShown.dispatchEvent(new win.Event('dragover', { bubbles: true, cancelable: true }));
  thirdShown.dispatchEvent(new win.Event('drop', { bubbles: true, cancelable: true }));
  const shownAfterDrag = [
    ...[...dialog.querySelectorAll('.games-columns-list')][0]!.querySelectorAll(
      '.games-columns-row',
    ),
  ].map(r => r.textContent);
  assert.ok(shownAfterDrag[0]?.includes('White'), 'drag reordered within Shown');
  assert.ok(shownAfterDrag[2]?.includes('Date'), 'dragged row landed on the target slot');
  // Dropping a Shown drag onto Not shown is a no-op (boundary).
  const hiddenFirst = [...dialog.querySelectorAll('.games-columns-list')][1]!
    .querySelectorAll('.games-columns-row')[0]!;
  firstShown.dispatchEvent(new win.Event('dragstart', { bubbles: true }));
  hiddenFirst.dispatchEvent(new win.Event('drop', { bubbles: true, cancelable: true }));
  assert.ok(headersFrom(h).includes('Date'), 'cross-section drop changed nothing');
  dialog.querySelector<HTMLButtonElement>('.cm-btn--primary')!.click();

  // Missing time control renders category as '—', not 'unknown'.
  const categoryCell = h.shell.querySelector<HTMLElement>('.games__browse-time-category');
  assert.equal(categoryCell?.textContent, '—');

  // Persistence: sort + columns survive a fresh view.
  assert.ok(win.localStorage.getItem('games.table-columns.v1')!.includes('"moves"'));
  assert.ok(win.localStorage.getItem('games.table-sort.v1')!.includes('"white"'));
  h.shell.remove();
  const h2 = harness();
  h2.backend.games = [row('g1')];
  await h2.view.refresh();
  assert.deepEqual(headersFrom(h2).slice(-2), ['Moves', 'Time category']);
  assert.equal(lastQuery(h2).sort, 'white');
  assert.equal(lastQuery(h2).direction, 'desc');
  win.localStorage.removeItem('games.table-columns.v1');
  win.localStorage.removeItem('games.table-sort.v1');
  h2.shell.remove();
});



test('gamesView: a saved column config without Folder restores the Folder column', async () => {
  win.localStorage.setItem(
    'games.table-columns.v1',
    JSON.stringify({
      visible: ['date', 'white', 'black', 'result', 'event', 'eco', 'opening'],
      hidden: ['moves'],
      widths: { folder: '0px', date: '90px' },
    }),
  );
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  // Folder was missing from the saved config entirely: it rejoins the
  // default layout after Opening instead of staying hidden, and a stored
  // zero width does not squeeze it away.
  assert.ok(headersFrom(h).includes('Folder'), `headers: ${headersFrom(h).join(', ')}`);
  win.localStorage.removeItem('games.table-columns.v1');
  h.shell.remove();
});

test('gamesView: funnel filter row applies exact column filters with suggestions', async () => {
  win.localStorage.removeItem('games.table-columns.v1');
  win.localStorage.removeItem('games.table-sort.v1');
  const h = harness();
  h.backend.games = [row('g1', { event: 'Test' }), row('g2', { event: 'Other' })];
  await h.view.refresh();
  const funnel = h.shell.querySelector<HTMLButtonElement>('.games__filter-button')!;
  const badge = funnel.querySelector<HTMLElement>('.games__filter-badge')!;
  const doneBtn = h.shell.querySelector<HTMLButtonElement>('.games__filter-done')!;
  const clearBtn = h.shell.querySelector<HTMLButtonElement>('.games__clear-column-filters')!;
  assert.equal(badge.hidden, true);
  assert.equal(doneBtn.hidden, true);
  assert.equal(clearBtn.hidden, true);
  assert.equal(h.shell.querySelector('.games__filter-row'), null);

  funnel.click();
  const inputs = h.shell.querySelectorAll<HTMLInputElement>('.games__filter-input');
  assert.ok(inputs.length >= 8, 'one input per visible column');
  assert.equal(doneBtn.hidden, false, 'Done appears while the row is open');

  const eventInput = [...inputs].find(i => i.dataset.column === 'event')!;
  eventInput.focus();
  eventInput.dispatchEvent(new win.Event('focus'));
  eventInput.value = 'te';
  eventInput.dispatchEvent(new win.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 250));
  // Suggestions from the backend, then picking one applies it exactly.
  const suggestion = eventInput.parentElement!.querySelector<HTMLElement>(
    '.games__filter-suggestion',
  );
  assert.equal(suggestion?.textContent, 'Test');
  suggestion!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(eventInput.value, 'Test');
  assert.deepEqual((lastQuery(h).columnFilters as unknown[]), [
    { column: 'event', value: 'Test' },
  ]);
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '1');
  assert.ok(funnel.classList.contains('is-active'), 'funnel is blue with an active filter');
  assert.equal(clearBtn.hidden, false);

  // Done hides the row but keeps the filter (and the badge).
  doneBtn.click();
  assert.equal(h.shell.querySelector('.games__filter-row'), null);
  assert.equal(doneBtn.hidden, true);
  assert.equal(badge.textContent, '1');

  // Clear filters removes them all.
  clearBtn.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).columnFilters, []);
  assert.equal(badge.hidden, true);
  assert.equal(funnel.classList.contains('is-active'), false);
  h.shell.remove();
});

test('gamesView: advanced dialog builds, validates and applies conditions', async () => {
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  const button = h.shell.querySelector<HTMLButtonElement>('.games__advanced-button')!;
  assert.equal(button.textContent, 'Advanced filters');
  const dialog = () => win.document.querySelector<HTMLElement>('.advanced-filter-dialog');
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(dialog(), 'dialog opened');
  // Opening starts with one ready-to-edit row instead of an empty state.
  assert.equal(dialog()!.querySelector('.advanced-filter__empty'), null);
  assert.equal(dialog()!.querySelectorAll('.advanced-filter__row').length, 1);
  const addButton = dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-add"]')!;
  assert.equal(addButton.textContent, '+');
  assert.equal(
    dialog()!.querySelector<HTMLElement>('.advanced-filter__rows')!.nextElementSibling,
    addButton,
    'the + button sits directly under the rows',
  );

  let rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row')!;
  const field = rowEl.querySelector<HTMLSelectElement>('.advanced-filter__field')!;
  assert.deepEqual(
    [...field.options].map(option => option.textContent),
    filterSchemaFixture().map(def => def.label),
    'fields come from the backend schema',
  );
  field.value = 'whiteRating';
  field.dispatchEvent(new win.Event('change'));
  rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row')!;
  const operator = rowEl.querySelector<HTMLSelectElement>('.advanced-filter__operator')!;
  assert.deepEqual(
    [...operator.options].map(option => option.value),
    ['equals', 'greaterThan', 'between', 'isEven', 'isEmpty'],
    'operators follow the field type',
  );
  operator.value = 'greaterThan';
  operator.dispatchEvent(new win.Event('change'));
  rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row')!;
  const value = rowEl.querySelector<HTMLInputElement>('.advanced-filter__single')!;
  value.value = '1800';
  value.dispatchEvent(new win.Event('input'));
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dialog(), null, 'apply closes the dialog');
  assert.deepEqual(lastQuery(h).advanced, {
    logic: 'and',
    conditions: [{ field: 'whiteRating', operator: 'greaterThan', value: 1800 }],
  });
  assert.equal(button.textContent, 'Advanced filters (1)');
  assert.ok(button.classList.contains('is-active'));

  // Between requires ordered values; an invalid draft does not apply.
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dialog()!.querySelectorAll('.advanced-filter__row').length, 1, 'applied row is seeded');
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-add"]')!.click();
  assert.equal(dialog()!.querySelectorAll('.advanced-filter__row').length, 2, '+ adds another row');
  rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row[data-index="1"]')!;
  const field2 = rowEl.querySelector<HTMLSelectElement>('.advanced-filter__field')!;
  field2.value = 'moves';
  field2.dispatchEvent(new win.Event('change'));
  rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row[data-index="1"]')!;
  const op2 = rowEl.querySelector<HTMLSelectElement>('.advanced-filter__operator')!;
  op2.value = 'between';
  op2.dispatchEvent(new win.Event('change'));
  rowEl = dialog()!.querySelector<HTMLElement>('.advanced-filter__row[data-index="1"]')!;
  const [from, to] = [...rowEl.querySelectorAll<HTMLInputElement>('.advanced-filter__value input')];
  from!.value = '60';
  from!.dispatchEvent(new win.Event('input'));
  to!.value = '30';
  to!.dispatchEvent(new win.Event('input'));
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-apply"]')!.click();
  assert.ok(dialog(), 'invalid conditions keep the dialog open');
  const error = dialog()!.querySelector<HTMLElement>(
    '.advanced-filter__row[data-index="1"] .advanced-filter__error',
  )!;
  assert.equal(error.hidden, false);
  assert.match(error.textContent ?? '', /minimum exceeds/);
  // Cancel discards the draft; the applied filter is unchanged.
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-cancel"]')!.click();
  assert.equal(button.textContent, 'Advanced filters (1)');
  h.shell.remove();
});

test('gamesView: advanced entity selection stores ids and clear all stays separate', async () => {
  const h = harness();
  h.backend.players = [statsPlayer('p1', 'Klaas de Vries'), statsPlayer('p2', 'Other')];
  h.backend.games = [row('g1')];
  await h.view.refresh();
  const button = h.shell.querySelector<HTMLButtonElement>('.games__advanced-button')!;
  const dialog = () => win.document.querySelector<HTMLElement>('.advanced-filter-dialog');
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dialog()!.querySelectorAll('.advanced-filter__row').length, 1, 'first row is ready');
  const entity = dialog()!.querySelector<HTMLInputElement>('.advanced-filter__entity')!;
  entity.dispatchEvent(new win.Event('focus'));
  entity.value = 'kla';
  entity.dispatchEvent(new win.Event('input'));
  const suggestion = dialog()!.querySelector<HTMLElement>('.advanced-filter__suggestion')!;
  assert.equal(suggestion.textContent, 'Klaas de Vries');
  suggestion.click();
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(
    (lastQuery(h).advanced as { conditions: unknown[] }).conditions,
    [{ field: 'whitePlayer', operator: 'is', value: { playerId: 'p1', name: 'Klaas de Vries' } }],
  );

  // Reopen, clear advanced filters: one blank input row remains (the same
  // state as opening), and Cancel still keeps the applied condition.
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const clearAdvanced = dialog()!.querySelector<HTMLButtonElement>(
    '[data-action="advanced-clear"]',
  )!;
  assert.equal(clearAdvanced.textContent, 'Clear advanced filters');
  clearAdvanced.click();
  assert.equal(dialog()!.querySelectorAll('.advanced-filter__row').length, 1);
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-cancel"]')!.click();
  assert.equal(button.textContent, 'Advanced filters (1)');

  // Reopen, clear all, apply: advanced filters clear but basic filters stay.
  h.searchEl.value = 'kept';
  h.searchEl.dispatchEvent(new win.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 230));
  button.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-clear"]')!.click();
  dialog()!.querySelector<HTMLButtonElement>('[data-action="advanced-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).advanced, null);
  assert.equal(lastQuery(h).search, 'kept', 'clearing advanced never clears basic filters');
  assert.equal(button.textContent, 'Advanced filters');
  h.shell.remove();
});

test('gamesView: the three clear buttons clear only their own scope', async () => {
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  const tableClear = h.shell.querySelector<HTMLButtonElement>(
    '.games__clear-column-filters',
  )!;
  assert.equal(tableClear.textContent, 'Clear table filters');
  const basicClear = h.shell.querySelector<HTMLButtonElement>('.games__browse-clear')!;
  assert.equal(basicClear.textContent, 'Clear filters');
  const advancedButton = h.shell.querySelector<HTMLButtonElement>(
    '.games__advanced-button',
  )!;

  const setTableFilter = async (): Promise<void> => {
    h.shell.querySelector<HTMLButtonElement>('.games__filter-button')!.click();
    const input = h.shell.querySelector<HTMLInputElement>(
      '.games__filter-input[data-column="event"]',
    )!;
    input.value = 'Test';
    input.dispatchEvent(new win.Event('input'));
    await new Promise(resolve => setTimeout(resolve, 250));
  };
  const applyAdvanced = async (): Promise<void> => {
    advancedButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const dialog = win.document.querySelector<HTMLElement>('.advanced-filter-dialog')!;
    const field = dialog.querySelector<HTMLSelectElement>('.advanced-filter__field')!;
    field.value = 'whiteRating';
    field.dispatchEvent(new win.Event('change'));
    const op = dialog.querySelector<HTMLSelectElement>('.advanced-filter__operator')!;
    op.value = 'greaterThan';
    op.dispatchEvent(new win.Event('change'));
    const value = dialog.querySelector<HTMLInputElement>('.advanced-filter__single')!;
    value.value = '1800';
    value.dispatchEvent(new win.Event('input'));
    dialog.querySelector<HTMLButtonElement>('[data-action="advanced-apply"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(advancedButton.textContent, 'Advanced filters (1)');
  };
  const typeBasicSearch = async (): Promise<void> => {
    h.searchEl.value = 'alpha';
    h.searchEl.dispatchEvent(new win.Event('input'));
    await new Promise(resolve => setTimeout(resolve, 230));
  };

  await setTableFilter();
  await applyAdvanced();
  await typeBasicSearch();
  assert.equal((lastQuery(h).columnFilters as unknown[]).length, 1);
  assert.ok(lastQuery(h).advanced);
  assert.equal(lastQuery(h).search, 'alpha');

  // Clear table filters: table inputs empty and collapsed; the rest stays.
  tableClear.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).columnFilters, []);
  assert.equal(h.shell.querySelector('.games__filter-row'), null, 'filter row collapsed');
  assert.ok(lastQuery(h).advanced, 'advanced filters kept');
  assert.equal(advancedButton.textContent, 'Advanced filters (1)');
  assert.equal(lastQuery(h).search, 'alpha', 'basic filters kept');

  // Clear filters (basic): basic + advanced cleared, table filters kept.
  await setTableFilter();
  assert.equal((lastQuery(h).columnFilters as unknown[]).length, 1);
  basicClear.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).search, null);
  assert.equal(lastQuery(h).advanced, null);
  assert.equal(advancedButton.textContent, 'Advanced filters');
  assert.equal(
    (lastQuery(h).columnFilters as unknown[]).length,
    1,
    'table filters survive the basic clear',
  );
  assert.ok(
    h.shell.querySelector('.games__filter-row'),
    'the table filter row stays open',
  );
  h.shell.remove();
});

test('gamesView: emptying the folder filter matches no games', async () => {
  win.localStorage.removeItem('games.folder-filter.v1');
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  assert.equal(lastQuery(h).matchNone, null, 'all folders is not a filter');
  const toggle = () =>
    h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!;
  toggle().click();
  // "All folders" is full by default; clicking it clears every selection.
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).matchNone, true, 'nothing selected matches nothing');
  // Clearing filters restores all folders (no match-none).
  h.shell.querySelector<HTMLButtonElement>('.games__browse-clear')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).matchNone, null);
  win.localStorage.removeItem('games.folder-filter.v1');
  h.shell.remove();
});

test('gamesView: column width editing supports drag, undo/redo, reset and save', async () => {
  win.localStorage.removeItem('games.table-columns.v1');
  win.localStorage.removeItem('games.table-sort.v1');
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  h.shell.querySelector<HTMLButtonElement>('.games__filter-button')!.click();
  h.shell.querySelector<HTMLButtonElement>('.games__columns-button')!.click();
  const dialog = win.document.querySelector<HTMLElement>('.games-columns-dialog')!;
  dialog.querySelector<HTMLButtonElement>('.games-columns-widths-btn')!.click();
  const bar = win.document.querySelector<HTMLElement>('.games-widths-bar')!;
  assert.ok(bar, 'width header bar opened under the navigation');
  assert.ok(win.document.querySelector('.games-widths-overlay'), 'page greyed out');
  assert.ok(h.shell.classList.contains('is-width-editing'));
  const colWidth = () =>
    (h.shell.querySelector('#games-colgroup')!.children[0] as HTMLElement).style.width;
  const handle = h.shell.querySelector<HTMLElement>('.games__col-resize-handle')!;
  assert.ok(handle, 'resize handle on the first column');
  const columnId = handle.dataset.column!;
  const columnHandles = [
    ...h.shell.querySelectorAll<HTMLElement>(
      `.games__col-resize-handle[data-column="${columnId}"]`,
    ),
  ];
  assert.ok(columnHandles.length > 1, 'the column has handles in header, rows and filter row');
  columnHandles[0]!.dispatchEvent(new win.MouseEvent('pointerenter'));
  assert.ok(
    columnHandles.every(peer => peer.classList.contains('is-hovered')),
    'hovering one handle highlights the whole column separator',
  );
  columnHandles[0]!.dispatchEvent(new win.MouseEvent('pointerleave'));
  assert.ok(
    columnHandles.every(peer => !peer.classList.contains('is-hovered')),
    'leaving clears every handle on the column',
  );
  const drag = (from: number, to: number) => {
    handle.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientX: from }));
    win.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: to }));
    win.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true, clientX: to }));
  };
  assert.ok(
    h.shell.querySelector('.games__browse-row .games__col-resize-handle'),
    'resize handles exist in body cells, not only the header',
  );
  assert.ok(
    h.shell.querySelector('.games__filter-row .games__col-resize-handle'),
    'resize handles also exist in the open filter row',
  );
  const cellHandle = h.shell.querySelector<HTMLElement>(
    '.games__browse-row .games__col-resize-handle',
  )!;
  cellHandle.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientX: 100 }));
  win.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, clientX: 190 }));
  assert.ok(win.document.querySelector('.games-widths-guide'), 'guide line during drag');
  win.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true, clientX: 190 }));
  assert.equal(colWidth(), '90px');
  // Ctrl+Z undoes, Ctrl+Y redoes.
  win.document.dispatchEvent(
    new win.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
  );
  assert.equal(colWidth(), '0px', 'undo restores the frozen pre-drag widths');
  win.document.dispatchEvent(
    new win.KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true }),
  );
  assert.equal(colWidth(), '90px');
  // Reset returns to the widths at entry, then a fresh drag + Save persists.
  bar.querySelectorAll('button')[2]!.click(); // Reset
  assert.equal(colWidth(), '');
  drag(100, 150);
  assert.equal(colWidth(), '50px');
  bar.querySelector('.games-widths-save')!.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(win.document.querySelector('.games-widths-bar'), null);
  assert.ok(win.localStorage.getItem('games.table-columns.v1')!.includes('"date":"50px"'));
  win.localStorage.removeItem('games.table-columns.v1');
  win.localStorage.removeItem('games.table-sort.v1');
  h.shell.remove();
});

test('gamesView: the Folder column shows the folder directory', async () => {
  const h = harness();
  h.backend.games = [
    row('g1', { folderPath: 'Online/Chess.com/Team' }),
    row('g2', { folderPath: 'OTB' }),
    row('g3', { folderPath: null, source: 'club.pgn' }),
  ];
  await h.view.refresh();
  const folders = [...h.shell.querySelectorAll('.games__browse-collection')].map(
    cell => cell.textContent,
  );
  assert.deepEqual(folders, ['Online/Chess.com/Team', 'OTB', 'club.pgn']);
  h.shell.remove();
});

test('gamesView: a fast double-click opens the row', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2', { whiteName: 'Gamma', blackName: 'Delta' })];
  await h.view.refresh();
  const first = h.rowsEl.querySelector<HTMLElement>('.games__browse-row')!;
  // Native double-click: two clicks (which cancel out) plus dblclick.
  first.click();
  first.click();
  first.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
  assert.deepEqual(h.openedGroups, [['g1']], 'the double-clicked game opens');
  assert.deepEqual(h.opens, [], 'one game uses the collection path');
  h.shell.remove();
});

test('gamesView: select all selects every matching game with a compact count', async () => {
  const h = harness();
  h.backend.games = Array.from({ length: 1200 }, (_, index) => row(`g${index}`));
  await h.view.refresh();
  assert.equal(h.bulkEl.hidden, true, 'actions hidden with no selection');
  assert.equal(h.selectAllBtn.hidden, false, 'Select All is always present');

  h.selectAllBtn.click();
  await tick();
  assert.equal(h.selectedCountEl.textContent, '1.2k');
  assert.equal(h.bulkEl.hidden, false);
  assert.equal(
    h.rowsEl.querySelectorAll('.games__browse-row[data-selected="true"]').length,
    50,
    'only the loaded page is rendered as selected',
  );

  h.selectAllBtn.click();
  await tick();
  assert.equal(h.selectedCountEl.textContent, '0');
  assert.equal(h.bulkEl.hidden, true);
  h.shell.remove();
});

test('gamesView: selecting several games opens them as a group', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2')];
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  rows[0].click();
  rows[1].click();
  assert.equal(h.selectedCountEl.textContent, '2');
  h.bulkOpenBtn.click();
  assert.deepEqual(h.opens, []);
  assert.deepEqual(h.openedGroups, [['g1', 'g2']]);
  h.shell.remove();
});

test('gamesView: delete asks for confirmation with the selected count', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2'), row('g3')];
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  rows[0].click();
  rows[1].click();
  h.bulkDeleteBtn.click();
  await tick();
  const dialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(dialog.textContent ?? '', /Are you sure you want to delete 2 games\?/);
  dialog.querySelector<HTMLButtonElement>('.cm-btn--danger')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_game_delete_many').at(-1), { ids: ['g1', 'g2'] });
  assert.equal(h.selectedCountEl.textContent, '0');
  h.shell.remove();
});

test('gamesView: bulk edit moves games to a provider destination', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2')];
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  rows[0].click();
  rows[1].click();
  h.bulkEditBtn.click();
  await tick();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.equal(overlay.dataset.dialog, 'bulk-destination');
  assert.match(overlay.textContent ?? '', /2 games selected/);
  assert.ok(overlay.querySelector('[data-field="destination"]'), 'folder hierarchy destination');
  // Lichess is a container (it has a subfolder); Chess.com is selectable.
  overlay.querySelector<HTMLElement>('[data-node-key="provider:system-chesscom"]')!.click();
  overlay.querySelector<HTMLButtonElement>('[data-action="apply-destination"]')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_game_set_destination').at(-1), {
    ids: ['g1', 'g2'],
    providerId: 'provider-system-chesscom',
    collectionIds: [],
  });
  h.shell.remove();
});

test('gamesView: bulk edit files games into a folder destination', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2')];
  // The real backend scopes a folder to its provider; mirror that so the
  // single destination selection carries both ids.
  const online = h.backend.tree.roots.find(root => root.key === 'online')!;
  const lichess = online.children.find(child => child.key === 'provider:system-lichess')!;
  const folder = lichess.children.find(child => child.key === 'collection:c3')!;
  folder.filter = {
    ...folder.filter,
    classification: 'online',
    providerIds: ['provider-system-lichess'],
  };
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  rows[0].click();
  rows[1].click();
  h.bulkEditBtn.click();
  await tick();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  overlay.querySelector<HTMLElement>('[data-node-key="collection:c3"]')!.click();
  overlay.querySelector<HTMLButtonElement>('[data-action="apply-destination"]')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_game_set_destination').at(-1), {
    ids: ['g1', 'g2'],
    providerId: 'provider-system-lichess',
    collectionIds: ['c3'],
  });
  h.shell.remove();
});

test('gamesView: export selected sends the selected ids', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2'), row('g3')];
  await h.view.refresh();
  const rows = [...h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')];
  rows[0].click();
  rows[2].click();
  h.bulkExportBtn.click();
  await tick();
  const input = h.backend.called('db_game_export').at(-1)!.input as Record<string, unknown>;
  assert.deepEqual(input.gameIds, ['g1', 'g3']);
  h.shell.remove();
});

test('gamesView: choosing a file imports through the wire with source and dedup', async () => {
  const h = harness();
  await h.view.refresh();
  await pickFile(h, `${GAME_1}\n\n${GAME_2}`, 'my-games.pgn');

  const imports = h.backend.called('db_game_import');
  assert.equal(imports.length, 1);
  assert.equal(imports[0].collectionId, null);
  assert.equal(imports[0].source, 'my-games.pgn');
  assert.equal(imports[0].skipDuplicates, true);
  const games = imports[0].games as { pgn: string }[];
  assert.equal(games.length, 2, 'both parsed games are sent');

  assert.equal(h.summaryEl.hidden, false);
  assert.ok(h.summaryEl.textContent?.includes('2 imported'));
  assert.ok(h.summaryEl.textContent?.includes('0 duplicates skipped'));
  assert.equal(h.errorEl.hidden, true);
  assert.equal(h.progressEl.hidden, true, 'spinner cleared');
  h.shell.remove();
});

test('gamesView: duplicate detection is always enabled', async () => {
  const h = harness();
  await h.view.refresh();
  await pickFile(h, GAME_1);
  const imports = h.backend.called('db_game_import');
  assert.equal(imports[0].skipDuplicates, true);
  assert.equal(
    dom.window.document.querySelector('.games__skip-duplicates'),
    null,
    'the duplicate toggle was removed from the UI',
  );
  h.shell.remove();
});

test('gamesView: a backend failure surfaces in the error element, not the summary', async () => {
  const h = harness();
  h.backend.importError = 'database is locked';
  await h.view.refresh();
  await pickFile(h, GAME_1);
  assert.equal(h.errorEl.hidden, false);
  assert.ok(h.errorEl.textContent?.includes('database is locked'));
  assert.equal(h.summaryEl.hidden, true);
  assert.equal(h.progressEl.hidden, true);
  h.shell.remove();
});

test('gamesView: an all-broken file reports failures without calling the backend', async () => {
  const h = harness();
  await h.view.refresh();
  await pickFile(h, '[White "X"]\n[Result "*"]\n\n1. e5 *', 'broken.pgn');
  assert.equal(h.backend.called('db_game_import').length, 0);
  assert.equal(h.summaryEl.hidden, false);
  assert.ok(h.summaryEl.textContent?.includes('0 imported'));
  assert.ok(h.summaryEl.textContent?.includes('1 failed'));
  h.shell.remove();
});

test('gamesView: import refreshes the library tree afterwards', async () => {
  const h = harness();
  h.backend.tree.roots[0].gameCount = 10;
  await h.view.refresh();
  assert.equal(treeButton(h, 'all').querySelector('.games__collection-count')?.textContent, '10');
  h.backend.tree.roots[0].gameCount = 12;
  await pickFile(h, `${GAME_1}\n\n${GAME_2}`);
  // refresh() ran after the import; counts come from the (updated) backend
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(
    treeButton(h, 'all').querySelector('.games__collection-count')?.textContent,
    '12',
    'post-import refresh picked up the new count',
  );
  h.shell.remove();
});

// --- browse ----------------------------------------------------------------

const row = (id: string, overrides: Partial<GameQueryRow> = {}): GameQueryRow => ({
  id,
  collectionId: null,
  collectionName: null,
  folderName: null,
  whiteId: null,
  blackId: null,
  whiteName: 'Alpha',
  blackName: 'Beta',
  whitePlayerName: null,
  blackPlayerName: null,
  whiteAccountName: null,
  blackAccountName: null,
  result: '1-0',
  date: '2024.01.02',
  event: 'Test',
  eco: 'C20',
  opening: 'King Pawn',
  source: null,
  classification: 'otb',
  provider: null,
  plyCount: 2,
  moveCount: 1,
  whiteElo: 2450,
  blackElo: null,
  timeControlRaw: '300+3',
  timeControlBaseSeconds: 300,
  timeControlIncrementSeconds: 3,
  timeControlCategory: 'blitz',
  sourceKind: 'pgn',
  sourceLabel: 'club.pgn',
  ...overrides,
});

const statsPlayer = (id: string, name: string): PlayerWithStats => ({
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

test('gamesView: exporting a large selection is chunked', async () => {
  const h = harness();
  h.backend.games = Array.from({ length: 1100 }, (_, index) => row(`g${index}`));
  await h.view.refresh();
  h.selectAllBtn.click();
  await tick();
  h.bulkExportBtn.click();
  await tick();
  const calls = h.backend.called('db_game_export');
  assert.equal(calls.length, 3);
  assert.equal(
    ((calls[0].input as Record<string, unknown>).gameIds as string[]).length,
    500,
  );
  assert.equal(
    ((calls[2].input as Record<string, unknown>).gameIds as string[]).length,
    100,
  );
  h.shell.remove();
});

test('gamesView: browse renders rows and status; Enter toggles selection', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2', { whiteName: 'Gamma', blackName: 'Delta', result: '0-1' })];
  await h.view.refresh();

  assert.equal(h.rowsEl.querySelectorAll('.games__browse-row').length, 2);
  assert.equal(h.statusEl.textContent, 'Showing 2 of 2');
  assert.equal(h.emptyEl.hidden, true);
  const first = h.rowsEl.querySelector<HTMLElement>('.games__browse-row')!;
  assert.equal(first.querySelector('.games__browse-white')?.textContent, 'Alpha');
  assert.equal(first.querySelector('.games__browse-event')?.textContent, 'Test');
  assert.equal(first.dataset.id, 'g1');

  first.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(first.dataset.selected, 'true');
  assert.deepEqual(h.opens, [], 'keyboard selection does not open the game');

  const second = h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')[1];
  second.dispatchEvent(new win.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  assert.equal(second.dataset.selected, 'true');
  assert.equal(h.selectedCountEl.textContent, '2');
  h.shell.remove();
});

const lastQuery = (h: Harness): Record<string, unknown> =>
  (h.backend.called('db_game_query').at(-1)!.input ?? {}) as Record<string, unknown>;

test('gamesView: protected folders keep Delete visible but disabled', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:system-lichess').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
  );
  const remove = dom.window.document.querySelector<HTMLButtonElement>(
    '.provider-context-menu [data-action="context-delete-provider"]',
  )!;
  assert.equal(remove.disabled, true);
  assert.match(remove.title, /required for automatically synchronized Lichess games/);
  h.shell.remove();
});

test('gamesView: deleting a user folder uses its stable folder id', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'collection:c1').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.collection-context-menu [data-action="context-delete-collection"]')!
    .click();
  await tick();
  const dialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  const option = dialog.querySelector<HTMLSelectElement>('[data-field="delete-option"]')!;
  option.value = 'delete_games';
  option.dispatchEvent(new win.Event('change'));
  dialog.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click();
  await tick();
  const finalDialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  finalDialog.querySelector<HTMLButtonElement>('.cm-btn--danger')!.click();
  await tick();
  assert.deepEqual(h.backend.called('db_game_folder_delete').at(-1), {
    folderId: 'c1',
    folderKind: 'collection',
    mode: 'delete_games',
    destinationId: null,
  });
  h.shell.remove();
});

test('gamesView: deleting a populated destination offers move or permanent delete', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:otb-club').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.provider-context-menu [data-action="context-delete-provider"]')!
    .click();
  const dialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.equal(dialog.dataset.dialog, 'delete-folder');
  const options = [...dialog.querySelectorAll<HTMLOptionElement>('[data-field="delete-option"] option')];
  assert.deepEqual(options.map(o => o.value), ['move', 'delete_games']);
  assert.equal(options[0].selected, true, 'moving games is suggested by default');
  dialog.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click();
  await tick();
  const finalDialog = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  finalDialog.querySelector<HTMLButtonElement>('.cm-btn--danger')!.click();
  await tick();
  assert.deepEqual(h.backend.called('db_game_folder_delete').at(-1), {
    folderId: 'otb-club',
    folderKind: 'provider',
    mode: 'move',
    destinationId: 'provider-system-otb',
  });
  h.shell.remove();
});

test('gamesView: New folder dialog has a folder tree and no location mode selector', async () => {
  const h = harness();
  await h.view.refresh();
  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.equal(overlay.querySelector('[data-field="collection-location"]'), null);
  assert.match(overlay.textContent ?? '', /Not choosing a location creates another top-level folder\./);
  const tree = overlay.querySelector<HTMLElement>('[data-field="folder-location"]')!;
  const labels = [...tree.querySelectorAll<HTMLElement>('.hierarchy-picker__option')].map(o => o.textContent);
  assert.deepEqual([...labels].sort(), [
    'Attacking games',
    'Chess.com',
    'Club games',
    'Club games',
    'Empty OTB',
    'Lichess',
    'Lichess studies',
    'OTB',
    'OTB games',
    'Online',
    'Opening prep',
  ]);
  assert.ok(!labels.some(label => label?.includes('All games')));
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

test('gamesView: selecting a parent folder in the dialog creates a child', async () => {
  const h = harness();
  await h.view.refresh();
  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  overlay.querySelector<HTMLInputElement>('[data-field="collection-name"]')!.value = 'Child';
  const parent = overlay.querySelector<HTMLElement>(
    '[data-field="folder-location"] [data-parent-key="collection:c1"]',
  )!;
  parent.click();
  const selected = overlay.querySelector<HTMLElement>(
    '[data-field="folder-location"] [data-parent-key="collection:c1"]',
  )!;
  assert.equal(selected.dataset.selected, 'true');
  overlay.querySelector<HTMLButtonElement>('[data-action="create-collection"]')!.click();
  await tick();
  assert.deepEqual(h.backend.called('db_game_folder_create').at(-1), {
    name: 'Child',
    parentId: 'c1',
    classification: null,
    providerId: null,
    canContainGames: true,
    canContainSubfolders: true,
  });
  h.shell.remove();
});

test('gamesView: the OTB group is a classification parent, not a provider destination', async () => {
  const h = harness();
  await h.view.refresh();
  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  overlay.querySelector<HTMLInputElement>('[data-field="collection-name"]')!.value = 'Club night';
  overlay
    .querySelector<HTMLElement>('[data-field="folder-location"] [data-parent-key="otb"]')!
    .click();
  overlay.querySelector<HTMLButtonElement>('[data-action="create-collection"]')!.click();
  await tick();
  // Creating under the OTB heading must not be blocked by games already filed
  // in the OTB provider, so it is scoped to the classification instead.
  assert.deepEqual(h.backend.called('db_game_folder_create').at(-1), {
    name: 'Club night',
    parentId: null,
    classification: 'otb',
    providerId: null,
    canContainGames: true,
    canContainSubfolders: true,
  });
  h.shell.remove();
});

test('gamesView: New folder creates a folder without creating a source', async () => {
  const h = harness();
  await h.view.refresh();
  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(overlay.textContent ?? '', /New folder/);
  overlay.querySelector<HTMLInputElement>('[data-field="collection-name"]')!.value = 'Favourites';
  overlay.querySelector<HTMLButtonElement>('[data-action="create-collection"]')!.click();
  await tick();
  assert.deepEqual(h.backend.called('db_game_folder_create').at(-1), {
    name: 'Favourites',
    parentId: null,
    classification: null,
    providerId: null,
    canContainGames: true,
    canContainSubfolders: true,
  });
  assert.equal(h.backend.called('db_provider_create').length, 0);
  h.shell.remove();
});

test('gamesView: browse filters reach the backend with camelCase args', async () => {
  const h = harness();
  h.backend.players = [statsPlayer('p1', 'Alice'), statsPlayer('p2', 'Boris')];
  await h.view.refresh();

  assert.equal(h.colorEl.disabled, true, 'color requires a player');
  h.searchEl.value = 'Ali';
  h.searchEl.dispatchEvent(new win.Event('focus'));
  [...h.suggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion')]
    .find(option => option.textContent === 'Alice')!
    .click();
  assert.equal(h.colorEl.disabled, false);
  assert.equal(lastQuery(h).playerId, 'p1');
  assert.equal(lastQuery(h).color, null);
  assert.equal(lastQuery(h).sort, 'date');
  assert.equal(lastQuery(h).direction, 'desc');
  assert.equal(lastQuery(h).limit, 50);
  assert.equal(lastQuery(h).offset, 0);

  h.colorEl.value = 'white';
  h.colorEl.dispatchEvent(new win.Event('change'));
  assert.equal(lastQuery(h).color, 'white');

  [...h.shell.querySelectorAll('#games-head-row th')]
    .find(th => th.querySelector('.games__col-sort span')?.textContent?.trim() === 'White')!
    .querySelector<HTMLButtonElement>('.games__col-sort')!
    .click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(lastQuery(h).sort, 'white');
  assert.equal(lastQuery(h).direction, 'asc');

  treeButton(h, 'collection:c1').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).collectionIds, ['c1', 'c4']);

  h.searchEl.value = 'ali';
  h.searchEl.dispatchEvent(new win.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.equal(lastQuery(h).search, 'ali');
  h.shell.remove();
});

test('gamesView: one player field suggests names and offers Any player first', async () => {
  const h = harness();
  h.backend.players = [statsPlayer('p1', 'Alice'), statsPlayer('p2', 'Boris')];
  await h.view.refresh();
  assert.equal(h.shell.querySelectorAll('.games__browse-player').length, 0, 'no second player menu');

  h.searchEl.dispatchEvent(new win.Event('focus'));
  assert.deepEqual(
    [...h.suggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion')].map(o => o.textContent),
    ['Any player', 'Alice', 'Boris'],
  );

  h.searchEl.value = 'any';
  h.searchEl.dispatchEvent(new win.Event('input'));
  assert.deepEqual(
    [...h.suggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion')].map(o => o.textContent),
    ['Any player'],
    'Any player is searchable',
  );

  h.searchEl.value = 'Bo';
  h.searchEl.dispatchEvent(new win.Event('input'));
  const suggestions = [...h.suggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion')];
  assert.deepEqual(suggestions.map(o => o.textContent), ['Boris']);
  suggestions[0].click();
  assert.equal(lastQuery(h).playerId, 'p2');
  // The pending keystroke must not turn the committed player name into a
  // free-text search after the debounce fires.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(lastQuery(h).playerId, 'p2');
  assert.equal(lastQuery(h).search, null);

  h.searchEl.value = '';
  h.searchEl.dispatchEvent(new win.Event('focus'));
  h.suggestionsEl.querySelector<HTMLElement>('[data-player-id=""]')!.click();
  assert.equal(lastQuery(h).playerId, null);
  h.shell.remove();
});

test('gamesView: an opponent field matches names and commits the picked player', async () => {
  const h = harness();
  h.backend.players = [statsPlayer('p1', 'Alice'), statsPlayer('p2', 'Boris')];
  await h.view.refresh();

  h.opponentEl.dispatchEvent(new win.Event('focus'));
  assert.deepEqual(
    [...h.opponentSuggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion')].map(
      option => option.textContent,
    ),
    ['Any opponent', 'Alice', 'Boris'],
    'the same combobox pattern as the player field',
  );

  h.opponentEl.value = 'bo';
  h.opponentEl.dispatchEvent(new win.Event('input'));
  const matches = [
    ...h.opponentSuggestionsEl.querySelectorAll<HTMLElement>('.games__player-suggestion'),
  ];
  assert.deepEqual(
    matches.map(option => option.textContent),
    ['Boris'],
    'a partial, case-insensitive name narrows the suggestions',
  );
  matches[0]!.click();
  assert.equal(h.opponentEl.value, 'Boris');
  assert.equal(lastQuery(h).opponentPlayerId, 'p2');

  // Free text that was never picked is not a filter; leaving the field puts
  // the committed player's name back.
  h.opponentEl.value = 'Bor';
  h.opponentEl.dispatchEvent(new win.Event('input'));
  h.opponentEl.dispatchEvent(new win.Event('blur'));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(h.opponentEl.value, 'Boris');
  assert.equal(lastQuery(h).opponentPlayerId, 'p2');

  h.opponentEl.value = '';
  h.opponentEl.dispatchEvent(new win.Event('focus'));
  h.opponentSuggestionsEl.querySelector<HTMLElement>('[data-player-id=""]')!.click();
  assert.equal(lastQuery(h).opponentPlayerId, null);
  assert.equal(h.opponentEl.value, '', 'Any opponent restores the prompt');
  h.shell.remove();
});

test('gamesView: folder filter starts with all folders and remembers changes', async () => {
  win.localStorage.removeItem('games.folder-filter.v1');
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();
  const toggle = () =>
    h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!;
  toggle().click();
  const all = h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(all.textContent?.trim(), 'All folders');
  assert.equal(
    all.querySelector('.hierarchy-picker__bullet')?.getAttribute('data-state'),
    'full',
    'default: all folders selected',
  );
  const c1 = () => h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!;
  assert.equal(c1().dataset.state, 'full');

  // Clicking a filled circle removes it (and its subtree); cancel restores.
  c1().click();
  assert.equal(c1().dataset.state, 'empty');
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-cancel"]')!.click();
  toggle().click();
  assert.equal(c1().dataset.state, 'full', 'cancel discards pending changes');

  // Removing a folder really excludes it from the query.
  c1().click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const ids = lastQuery(h).collectionIds as string[];
  assert.ok(!ids.includes('c1') && !ids.includes('c4'), 'removed folders excluded');
  assert.ok(ids.includes('c2') && ids.includes('c3'), 'other folders remain included');
  assert.ok(toggle().textContent?.includes(String(win.localStorage.getItem('games.folder-filter.v1') ? JSON.parse(win.localStorage.getItem('games.folder-filter.v1')!).length : '')), 'applied filter count shown');

  // The choice is remembered for the next start.
  assert.ok(win.localStorage.getItem('games.folder-filter.v1'));
  h.shell.remove();
  const h2 = harness();
  await h2.view.refresh();
  h2.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  assert.equal(
    h2.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.dataset.state,
    'empty',
    'last selection restored on start',
  );
  win.localStorage.removeItem('games.folder-filter.v1');
  h2.shell.remove();
});

test('gamesView: Load more appends the next page and hides at the end', async () => {
  const h = harness();
  h.backend.games = Array.from({ length: 62 }, (_, index) => row(`g${index + 1}`));
  await h.view.refresh();

  assert.equal(h.rowsEl.querySelectorAll('.games__browse-row').length, 50);
  assert.equal(h.statusEl.textContent, 'Showing 50 of 62');
  assert.equal(h.moreEl.hidden, false);

  h.moreEl.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(h.rowsEl.querySelectorAll('.games__browse-row').length, 62);
  assert.equal(h.statusEl.textContent, 'Showing 62 of 62');
  assert.equal(h.moreEl.hidden, true);
  assert.equal(lastQuery(h).offset, 50);
  h.shell.remove();
});

test('gamesView: browse empty state offers Clear filters only when filters are set', async () => {
  win.localStorage.removeItem('games.folder-filter.v1');
  const h = harness();
  h.backend.games = [];
  await h.view.refresh();
  assert.equal(h.emptyEl.hidden, false);
  assert.equal(h.emptyEl.textContent, 'No games yet — import a PGN above.');

  h.searchEl.value = 'nothing';
  h.searchEl.dispatchEvent(new win.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.ok(h.emptyEl.textContent?.includes('No games match.'), 'filtered empty message');
  const clear = h.emptyEl.querySelector<HTMLButtonElement>('.games__browse-clear-filters')!;
  assert.ok(clear, 'clear-filters shortcut present');

  clear.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.equal(h.searchEl.value, '');
  assert.equal(lastQuery(h).search, null);
  h.shell.remove();
});
