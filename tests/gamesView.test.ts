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
): LibraryTreeNode => ({
  key,
  label,
  nodeType,
  parentKey,
  gameCount,
  filter,
  connected,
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
        treeNode('collection:c2', 'Opening prep', 'collection', 1, { collectionIds: ['c2'] }, [], null, null,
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
        treeNode('collection:c3', 'Lichess studies', 'collection', 1, { collectionIds: ['c3'] }, [], null, null,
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
    }),
    treeNode('collection:c1', 'Club games', 'collection', 2, { collectionIds: ['c1'] }, [
      treeNode('collection:c4', 'Attacking games', 'collection', 1, { collectionIds: ['c4'] }, [], null, null,
        { kind: 'collection', id: 'c4', classification: null, system: false, platform: null }),
    ], null, null, { kind: 'collection', id: 'c1', classification: null, system: false, platform: null }),
  ],
});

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
        return {
          items: this.players.slice(offset, offset + limit).map(p => ({ ...p })),
          total: this.players.length,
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
      case 'db_game_import': {
        if (this.importError) throw new Error(this.importError);
        return { ...this.importReport };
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
  exportFilteredBtn: HTMLButtonElement;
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
  sortEl: HTMLSelectElement;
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
    exportFilteredBtn: root.querySelector<HTMLButtonElement>('.games__browse-export')!,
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
    sortEl: root.querySelector<HTMLSelectElement>('.games__browse-sort')!,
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
  assert.match(menu.textContent ?? '', /Rename.*Delete/s);
  assert.equal(menu.querySelector('[data-action="context-move-collection"]'), null, 'collection move action removed');
  const actions = [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(
    item => item.dataset.action,
  );
  assert.deepEqual(actions, ['context-rename-collection', 'context-delete-collection']);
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
  await pickFile(h, GAME_1, 'online.pgn', {
    destinationNode: 'provider:system-lichess',
  });

  const imported = h.backend.called('db_game_import').at(-1)!;
  assert.equal(imported.providerId, 'provider-system-lichess');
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

test('gamesView: system collection rename shows the explanatory note', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'online').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  const menu = dom.window.document.querySelector<HTMLElement>('.collection-context-menu')!;
  assert.deepEqual(
    [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(item => item.dataset.action),
    ['context-rename-system-collection', 'context-delete-system-collection'],
    'the Online folder keeps Delete visible but disabled',
  );
  menu.querySelector<HTMLButtonElement>('[data-action="context-rename-system-collection"]')!.click();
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

  assert.deepEqual(actionsFor('provider:system-lichess'), ['context-rename-provider', 'context-move-games-provider', 'context-delete-provider']);
  assert.deepEqual(actionsFor('provider:system-chesscom'), ['context-rename-provider', 'context-move-games-provider', 'context-delete-provider']);
  assert.deepEqual(actionsFor('provider:otb-club'), [
    'context-rename-provider',
    'context-move-games-provider',
    'context-delete-provider',
  ]);
  assert.deepEqual(actionsFor('provider:otb-empty'), [
    'context-rename-provider',
    'context-delete-provider',
  ]);
  h.shell.remove();
});

test('gamesView: Lichess rename note explains that sync is unchanged', async () => {
  const h = harness();
  await h.view.refresh();
  treeButton(h, 'provider:system-lichess').dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
  );
  dom.window.document
    .querySelector<HTMLButtonElement>('.provider-context-menu [data-action="context-rename-provider"]')!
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

test('gamesView: filtered PGN export asks the backend', async () => {
  const h = harness();
  await h.view.refresh();
  h.exportFilteredBtn.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(h.backend.called('db_game_export').length, 1);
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
  assert.equal(cells(1)[1], 'Klaas de Vries', 'OTB display unchanged');
  assert.match(rows[0]!.getAttribute('aria-label') ?? '', /^chess_master \(Klaas de Vries\) vs/);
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
  overlay.querySelector<HTMLElement>('[data-node-key="provider:system-lichess"]')!.click();
  overlay.querySelector<HTMLButtonElement>('[data-action="apply-destination"]')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_game_set_destination').at(-1), {
    ids: ['g1', 'g2'],
    providerId: 'provider-system-lichess',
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

  h.sortEl.value = 'white:asc';
  h.sortEl.dispatchEvent(new win.Event('change'));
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

test('gamesView: collection picker and hierarchy share backend collections', async () => {
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();

  const before = { ...lastQuery(h) };
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  const all = h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(all.textContent?.trim(), 'All folders');
  assert.equal(all.querySelector('.hierarchy-picker__bullet')?.getAttribute('data-state'), 'empty');
  const option = h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!;
  assert.equal(option.dataset.state, 'empty');

  option.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h), before, 'pending selection does not query');
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-cancel"]')!.click();
  assert.deepEqual(lastQuery(h), before, 'cancel discards pending selection');

  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!.click();
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(lastQuery(h).collectionIds, ['c1', 'c4']);
  assert.ok(
    h.locationEl.querySelector<HTMLElement>('[data-action="filter-dropdown-toggle"]')?.textContent?.includes('2'),
    'applied filter count is shown',
  );
  h.shell.remove();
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
