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
        this.movedGames.push({ sourceId: args.source_id as string, destinationId: args.destination_id as string });
        return 2;
      }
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
  playerEl: HTMLSelectElement;
  colorEl: HTMLSelectElement;
  opponentEl: HTMLSelectElement;
  resultEl: HTMLSelectElement;
  locationEl: HTMLElement;
  sortEl: HTMLSelectElement;
  clearBtn: HTMLButtonElement;
  statusEl: HTMLElement;
  rowsEl: HTMLElement;
  emptyEl: HTMLElement;
  moreEl: HTMLButtonElement;
  opens: string[];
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
  const view = initGamesView(root, {
    api: createLibraryApi(backend.invoke),
    onOpen: id => opens.push(id),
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
    playerEl: root.querySelector<HTMLSelectElement>('.games__browse-player')!,
    colorEl: root.querySelector<HTMLSelectElement>('.games__browse-color')!,
    opponentEl: root.querySelector<HTMLSelectElement>('.games__browse-opponent')!,
    resultEl: root.querySelector<HTMLSelectElement>('.games__browse-result')!,
    locationEl: root.querySelector<HTMLElement>('.games__browse-location')!,
    sortEl: root.querySelector<HTMLSelectElement>('.games__browse-sort')!,
    clearBtn: root.querySelector<HTMLButtonElement>('.games__browse-clear')!,
    statusEl: root.querySelector<HTMLElement>('.games__browse-status')!,
    rowsEl: root.querySelector<HTMLElement>('.games__browse-rows')!,
    emptyEl: root.querySelector<HTMLElement>('.games__browse-empty')!,
    moreEl: root.querySelector<HTMLButtonElement>('.games__browse-more')!,
    opens,
  };
};

interface ImportOptions {
  /** Provider node key inside the single-select provider tree. */
  providerNode?: string;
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

  if (options.providerNode) {
    overlay
      .querySelector<HTMLButtonElement>(
        `[data-field="provider"] [data-node-key="${options.providerNode}"]`,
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

test('gamesView: a three-dot menu opens collection actions on touch-style devices', async () => {
  const h = harness();
  await h.view.refresh();
  h.listEl.querySelector<HTMLButtonElement>('[data-action="collection-menu"]')!.click();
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

test('gamesView: PGN import sends exactly the selected provider and no collections', async () => {
  const h = harness();
  await h.view.refresh();
  await pickFile(h, GAME_1, 'online.pgn', {
    providerNode: 'provider:system-lichess',
  });

  const imported = h.backend.called('db_game_import').at(-1)!;
  assert.equal(imported.providerId, 'provider-system-lichess');
  assert.equal(imported.collectionId, null, 'imports are not auto-assigned to a collection');
  assert.equal(imported.classification, undefined, 'classification is derived from the provider');
  assert.equal(imported.provider, undefined, 'legacy platform hint is not sent');
  assert.equal(imported.collectionIds, undefined, 'no ordinary collection assignment');
  h.shell.remove();
});

test('gamesView: PGN import is one button with only file and provider in a modal', async () => {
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
  const providerField = overlay.querySelector<HTMLElement>('[data-field="provider"]')!;
  assert.ok(providerField);
  assert.ok(providerField.querySelector('[data-node-key="provider:system-lichess"]'));
  assert.ok(providerField.querySelector('[data-node-key="provider:system-chesscom"]'));
  assert.ok(providerField.querySelector('[data-node-key="provider:otb-club"]'));
  assert.ok(overlay.querySelector('[data-action="import"]'));
  assert.ok(overlay.querySelector('[data-action="cancel"]'));
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

test('gamesView: provider selector allows exactly one provider', async () => {
  const h = harness();
  await h.view.refresh();
  h.importButtonEl.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  const field = overlay.querySelector<HTMLElement>('[data-field="provider"]')!;
  field.querySelector<HTMLButtonElement>('[data-node-key="provider:system-lichess"]')!.click();
  field.querySelector<HTMLButtonElement>('[data-node-key="provider:system-chesscom"]')!.click();
  const selected = [
    ...field.querySelectorAll<HTMLElement>('.hierarchy-picker__option[data-state="full"]'),
  ].map(node => node.dataset.nodeKey);
  assert.deepEqual(selected, ['provider:system-chesscom']);
  overlay.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  h.shell.remove();
});

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

test('gamesView: the single plus button offers add collection and add provider', async () => {
  const h = harness();
  await h.view.refresh();
  assert.equal(h.shell.querySelector('.games__providers-manage'), null, 'no separate provider button');
  assert.equal(h.shell.querySelectorAll('.games__collection-new').length, 1);

  h.shell.querySelector<HTMLButtonElement>('.games__collection-new')!.click();
  const menu = dom.window.document.querySelector<HTMLElement>('.add-menu')!;
  assert.ok(menu, 'plus button opens a compact menu');
  assert.deepEqual(
    [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].map(item => item.dataset.action),
    ['add-collection', 'add-provider'],
  );

  menu.querySelector<HTMLButtonElement>('[data-action="add-provider"]')!.click();
  const overlay = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.equal(overlay.dataset.dialog, 'add-provider');
  overlay.querySelector<HTMLInputElement>('[data-field="provider-name"]')!.value = 'Club games';
  overlay.querySelector<HTMLSelectElement>('[data-field="provider-classification"]')!.value = 'online';
  overlay.querySelector<HTMLButtonElement>('[data-action="create-provider"]')!.click();
  await tick();
  await tick();
  assert.deepEqual(h.backend.called('db_provider_create').at(-1), {
    name: 'Club games',
    classification: 'online',
  });
  assert.equal(h.backend.called('db_collection_create').length, 0, 'no collection is created');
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
    ['context-rename-system-collection'],
    'system collections can only be renamed',
  );
  menu.querySelector<HTMLButtonElement>('[data-action="context-rename-system-collection"]')!.click();
  await tick();
  const prompt = [...dom.window.document.querySelectorAll<HTMLElement>('.cm-overlay')].at(-1)!;
  assert.match(
    prompt.textContent ?? '',
    /This collection contains online games, including games from Lichess and Chess.com\./,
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

  assert.deepEqual(actionsFor('provider:system-lichess'), ['context-rename-provider']);
  assert.deepEqual(actionsFor('provider:system-chesscom'), ['context-rename-provider']);
  assert.deepEqual(actionsFor('provider:otb-club'), [
    'context-rename-provider',
    'context-move-games-provider',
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
    /Renaming it does not change the connected platform or account synchronization\./,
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
    source_id: 'otb-club',
    destination_id: 'provider-system-otb',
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

test('gamesView: bulk add uses selected games and the chosen collection', async () => {
  const h = harness();
  h.backend.games = [row('g1'), row('g2')];
  await h.view.refresh();
  const checkbox = h.shell.querySelector<HTMLInputElement>('.games__row-select')!;
  checkbox.checked = true;
  checkbox.dispatchEvent(new win.Event('change'));
  h.shell.querySelector<HTMLSelectElement>('.games__bulk-collection')!.value = 'c1';
  h.shell.querySelector<HTMLButtonElement>('.games__bulk-add')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(h.backend.called('db_collection_add_games').at(-1), {
    collectionId: 'c1',
    gameIds: ['g1'],
  });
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

test('gamesView: browse renders rows, status, and opens a game on click or Enter', async () => {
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

  first.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(h.opens, ['g1']);

  const second = h.rowsEl.querySelectorAll<HTMLElement>('.games__browse-row')[1];
  second.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(h.opens, ['g1', 'g2']);
  h.shell.remove();
});

const lastQuery = (h: Harness): Record<string, unknown> =>
  (h.backend.called('db_game_query').at(-1)!.input ?? {}) as Record<string, unknown>;

test('gamesView: browse filters reach the backend with camelCase args', async () => {
  const h = harness();
  h.backend.players = [statsPlayer('p1', 'Alice'), statsPlayer('p2', 'Boris')];
  await h.view.refresh();

  assert.equal(h.colorEl.disabled, true, 'color requires a player');
  h.playerEl.value = 'p1';
  h.playerEl.dispatchEvent(new win.Event('change'));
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

test('gamesView: collection picker and hierarchy share backend collections', async () => {
  const h = harness();
  h.backend.games = [row('g1')];
  await h.view.refresh();

  const before = { ...lastQuery(h) };
  h.locationEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!.click();
  const all = h.locationEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(all.textContent?.trim(), 'All collections');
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
