// Save Game metadata rules: optional ratings, real dates (with leap years),
// and the single folder picker that owns both provider and folder selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { renderFolderPicker, defaultFolderSelection } from '../src/folderPicker';
import { createCollectionDialog } from '../src/collectionDialog';
import { folderEditDialog } from '../src/folderEditDialog';
import { selectableProviders } from '../src/providerPicker';
import { gameFormDialog, todayGameDate, validGameDate, withPgnHeaders } from '../src/saveTree';
import type { FolderCapabilities, LibraryTree } from '../src/libraryDb';

const caps = (patch: Partial<FolderCapabilities> = {}): FolderCapabilities => ({
  canContainGames: true,
  canContainSubfolders: true,
  visible: true,
  ...patch,
});

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
(globalThis as Record<string, unknown>).document = dom.window.document;
(globalThis as Record<string, unknown>).window = dom.window;

const tree = (): LibraryTree => ({
  roots: [
    {
      key: 'all', label: 'All games', nodeType: 'all', parentKey: null, gameCount: 4,
      filter: {}, connected: null,
      capabilities: caps({ canContainGames: false, canContainSubfolders: false }),
      children: [],
    },
    {
      // Mirrors the real tree: the OTB provider node is hidden and the OTB
      // group is itself a (mixed) destination.
      key: 'otb', label: 'OTB', nodeType: 'group', parentKey: null, gameCount: 1,
      filter: { providerIds: ['provider-system-otb'] }, connected: null,
      capabilities: caps(),
      children: [],
    },
    {
      key: 'online', label: 'Online', nodeType: 'group', parentKey: null, gameCount: 3,
      filter: {}, connected: null,
      capabilities: caps({ canContainGames: false }),
      children: [
        {
          key: 'provider:provider-system-lichess', label: 'Lichess', nodeType: 'provider',
          parentKey: 'online', gameCount: 2,
          filter: { classification: 'online', providerIds: ['provider-system-lichess'] },
          connected: null,
          capabilities: caps(),
          children: [
            {
              key: 'collection:c1', label: 'Studies', nodeType: 'collection',
              parentKey: 'provider:provider-system-lichess', gameCount: 1,
              filter: { collectionIds: ['c1'], providerIds: ['provider-system-lichess'] },
              connected: null, capabilities: caps(), children: [],
            },
          ],
        },
      ],
    },
  ],
});

test('dates accept real leap days and reject impossible ones', () => {
  assert.equal(validGameDate(''), true);
  assert.equal(validGameDate('2024.02.29'), true, '2024 is a leap year');
  assert.equal(validGameDate('2026.02.29'), false, '2026 is not a leap year');
  assert.equal(validGameDate('2024.13.01'), false);
  assert.equal(validGameDate('2024.04.31'), false);
  assert.equal(validGameDate('2024-01-01'), false, 'the placeholder format is YYYY.MM.DD');
  // An existing partial imported date survives an unrelated edit.
  assert.equal(validGameDate('2024.??.??', '2024.??.??'), true);
  assert.equal(validGameDate('2024.??.??', '2023.01.01'), false);
});

test('the folder picker defaults to OTB and stores provider plus folder', () => {
  const defaultSelection = defaultFolderSelection(tree());
  assert.deepEqual(defaultSelection, { providerId: 'provider-system-otb', collectionIds: [] });

  const host = dom.window.document.createElement('div');
  dom.window.document.body.append(host);
  const picker = renderFolderPicker(host, tree());
  assert.deepEqual(picker.value(), { providerId: 'provider-system-otb', collectionIds: [] });

  // The Lichess provider folder is mixed (explicit capability): games can
  // be stored directly in it even though it has a subfolder. Selecting it
  // stores the provider with no folder.
  const lichess = host.querySelector<HTMLButtonElement>(
    '[data-node-key="provider:provider-system-lichess"]',
  )!;
  assert.equal(lichess.tagName, 'BUTTON', 'mixed provider remains a selectable destination');
  assert.equal(lichess.disabled, false);
  lichess.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-lichess',
    collectionIds: [],
  });

  const folder = host.querySelector<HTMLButtonElement>('[data-node-key="collection:c1"]')!;
  folder.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-lichess',
    collectionIds: ['c1'],
  });
  assert.equal(host.querySelectorAll('[data-state="full"]').length, 2, 'one folder tick');
});

test('OTB stays selectable with a subfolder (mixed folder) and the subfolder is offered too', () => {
  const withSubfolder = tree();
  const otb = withSubfolder.roots.find(root => root.key === 'otb')!;
  otb.children.push({
    key: 'collection:club',
    label: 'Club games',
    nodeType: 'collection',
    parentKey: 'otb',
    gameCount: 1,
    filter: { collectionIds: ['club'], providerIds: ['provider-system-otb'] },
    connected: null,
    capabilities: caps(),
    children: [],
  });

  // OTB is a mixed destination: it remains the default even with a
  // subfolder, and the subfolder is selectable as well. Selectability comes
  // from the explicit capability, not from having no children.
  assert.deepEqual(defaultFolderSelection(withSubfolder), {
    providerId: 'provider-system-otb',
    collectionIds: [],
  });
  const host = dom.window.document.createElement('div');
  dom.window.document.body.append(host);
  const picker = renderFolderPicker(host, withSubfolder);
  const otbOption = host.querySelector<HTMLButtonElement>('[data-node-key="otb"]')!;
  assert.equal(otbOption.tagName, 'BUTTON');
  assert.equal(otbOption.disabled, false);
  const club = host.querySelector<HTMLButtonElement>('[data-node-key="collection:club"]')!;
  assert.equal(club.disabled, false);
  club.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
    collectionIds: ['club'],
  });
  otbOption.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
    collectionIds: [],
  });
});

test('only games-capable folders are destinations, at any depth', () => {
  const collection = (
    id: string,
    label: string,
    parentKey: string,
    providerId: string,
    capabilities: FolderCapabilities,
    children: LibraryTree['roots'][number]['children'] = [],
  ) => ({
    key: `collection:${id}`,
    label,
    nodeType: 'collection',
    parentKey,
    gameCount: 1,
    filter: { collectionIds: [id], providerIds: [providerId] },
    connected: null,
    capabilities,
    children,
  });
  const deep: LibraryTree = {
    roots: [
      {
        key: 'otb', label: 'OTB', nodeType: 'group', parentKey: null, gameCount: 3,
        filter: { providerIds: ['provider-system-otb'] }, connected: null,
        capabilities: caps(),
        children: [
          collection('a', 'A organizational', 'otb', 'provider-system-otb',
            caps({ canContainGames: false }), [
              collection('b', 'B mixed', 'collection:a', 'provider-system-otb', caps(), [
                collection('c', 'C organizational', 'collection:b', 'provider-system-otb',
                  caps({ canContainGames: false }), [
                    collection('d', 'D games', 'collection:c', 'provider-system-otb',
                      caps({ canContainSubfolders: false })),
                  ]),
              ]),
            ]),
        ],
      },
      {
        key: 'online', label: 'Online', nodeType: 'group', parentKey: null, gameCount: 1,
        filter: {}, connected: null,
        capabilities: caps({ canContainGames: false }),
        children: [
          {
            key: 'provider:provider-system-lichess', label: 'Lichess', nodeType: 'provider',
            parentKey: 'online', gameCount: 1,
            filter: { classification: 'online', providerIds: ['provider-system-lichess'] },
            connected: null, capabilities: caps(),
            children: [
              collection('hidden', 'chess.com:alice', 'provider:provider-system-lichess',
                'provider-system-lichess', caps({ visible: false })),
            ],
          },
        ],
      },
    ],
  };

  const host = dom.window.document.createElement('div');
  dom.window.document.body.append(host);
  const picker = renderFolderPicker(host, deep);
  const buttonKeys = [
    ...host.querySelectorAll<HTMLButtonElement>('.hierarchy-picker__option'),
  ].map(button => button.dataset.nodeKey);
  assert.deepEqual(
    buttonKeys,
    ['otb', 'collection:b', 'collection:d', 'provider:provider-system-lichess'],
    'mixed and game folders are options at every depth; organizational folders and Online are headings',
  );
  assert.equal(
    host.querySelector('[data-node-key="collection:hidden"]'),
    null,
    'hidden internal storage is never shown',
  );
  assert.deepEqual(picker.value(), { providerId: 'provider-system-otb', collectionIds: [] });

  host.querySelector<HTMLButtonElement>('[data-node-key="collection:d"]')!.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
    collectionIds: ['d'],
  });
  // Headings are not options: clicking one changes nothing.
  host.querySelector<HTMLElement>('[data-node-key="collection:a"]')!.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
    collectionIds: ['d'],
  });
});

test('new-folder dialog offers only subfolder-capable parents and returns the chosen type', async () => {
  const dialogTree: LibraryTree = {
    roots: [
      {
        key: 'otb', label: 'OTB', nodeType: 'group', parentKey: null, gameCount: 0,
        filter: { providerIds: ['provider-system-otb'] }, connected: null,
        capabilities: caps(),
        children: [
          {
            key: 'collection:club', label: 'Club', nodeType: 'collection', parentKey: 'otb',
            gameCount: 0, filter: { collectionIds: ['club'] }, connected: null,
            capabilities: caps(), children: [],
          },
        ],
      },
      {
        key: 'online', label: 'Online', nodeType: 'group', parentKey: null, gameCount: 0,
        filter: {}, connected: null,
        capabilities: caps({ canContainGames: false }),
        children: [
          {
            key: 'provider:provider-system-lichess', label: 'Lichess', nodeType: 'provider',
            parentKey: 'online', gameCount: 0,
            filter: { classification: 'online', providerIds: ['provider-system-lichess'] },
            connected: null, capabilities: caps(),
            children: [
              {
                key: 'collection:studies', label: 'Studies', nodeType: 'collection',
                parentKey: 'provider:provider-system-lichess', gameCount: 0,
                filter: { collectionIds: ['studies'], providerIds: ['provider-system-lichess'] },
                connected: null,
                capabilities: caps({ canContainSubfolders: false }),
                children: [],
              },
            ],
          },
        ],
      },
    ],
  };
  const pending = createCollectionDialog(dialogTree);
  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  const parentKeys = [
    ...overlay.querySelectorAll<HTMLElement>('[data-parent-key]'),
  ].map(row => row.dataset.parentKey);
  assert.deepEqual(
    parentKeys,
    ['otb', 'collection:club', 'online', 'provider:provider-system-lichess'],
    'games-only folders are not offered as parents',
  );
  overlay.querySelector<HTMLInputElement>('[data-field="collection-name"]')!.value = 'League';
  overlay.querySelector<HTMLSelectElement>('[data-field="collection-type"]')!.value =
    'organizational';
  overlay.querySelector<HTMLButtonElement>('[data-action="create-collection"]')!.click();
  const values = await pending;
  assert.ok(values);
  assert.equal(values.name, 'League');
  assert.equal(values.canContainGames, false);
  assert.equal(values.canContainSubfolders, true);
  assert.equal(document.querySelector('.cm-overlay'), null, 'the dialog closes');
});

test('editing a game restores its selected folder', () => {
  const host = dom.window.document.createElement('div');
  const picker = renderFolderPicker(host, tree(), {
    providerId: 'provider-system-lichess',
    collectionIds: ['c1'],
  });
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-lichess',
    collectionIds: ['c1'],
  });
  const selected = host.querySelector<HTMLElement>('[data-node-key="collection:c1"]')!;
  assert.equal(selected.dataset.state, 'full');
});

test('save-game player fields suggest the library players and still accept a new name', async () => {
  const pending = gameFormDialog(
    {
      whiteName: 'Alice',
      blackName: '?',
      result: '*',
      date: '',
      event: '',
      providerId: null,
    },
    tree(),
    ['Boris', 'Alice', 'alice', 'Alice', '  '].map(name => ({ id: `p-${name}`, name })),
  );

  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  const white = overlay.querySelector<HTMLInputElement>('[data-field="white"]')!;
  const black = overlay.querySelector<HTMLInputElement>('[data-field="black"]')!;
  assert.equal(black.value, '', 'a ? default is an empty field, not editable text');
  const listId = white.getAttribute('list');
  assert.ok(listId, 'the white name field is linked to a suggestion list');
  assert.equal(black.getAttribute('list'), listId, 'both sides share the list');
  const list = overlay.querySelector<HTMLDataListElement>(`#${listId}`)!;
  assert.ok(list, 'the datalist is part of the dialog');
  const values = [...list.querySelectorAll('option')].map(option => option.value);
  assert.deepEqual(
    values,
    ['Alice', 'alice', 'Boris'].sort((a, b) => a.localeCompare(b)),
    'names are de-duplicated, trimmed and sorted',
  );

  // The field is still ordinary text: a player who is not in the library can
  // be saved without choosing a suggestion.
  white.value = 'Brand New Player';
  assert.equal(white.value, 'Brand New Player');

  const cancel = [...overlay.querySelectorAll<HTMLButtonElement>('.cm-btn')].find(
    button => button.textContent === 'Cancel',
  )!;
  cancel.click();
  assert.equal(await pending, null);
  assert.equal(document.querySelector('.cm-overlay'), null, 'the dialog closes');
});

test('save-game defaults: today, empty names, Unknown on save and event suggestions', async () => {
  const pending = gameFormDialog(
    {
      whiteName: '?',
      blackName: '',
      result: '*',
      date: '',
      event: 'Wij',
      providerId: null,
    },
    tree(),
    [],
    ['Wijk aan Zee', 'Berlin', 'Wijk aan Zee'],
  );

  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  const white = overlay.querySelector<HTMLInputElement>('[data-field="white"]')!;
  const black = overlay.querySelector<HTMLInputElement>('[data-field="black"]')!;
  const date = overlay.querySelector<HTMLInputElement>('[data-field="date"]')!;
  const event = overlay.querySelector<HTMLInputElement>('[data-field="event"]')!;
  assert.equal(white.value, '', 'a ? default is an empty field');
  assert.equal(date.value, todayGameDate(), "a new game starts on today's date");

  const eventListId = event.getAttribute('list');
  assert.ok(eventListId, 'the event field is linked to a suggestion list');
  const events = [...overlay.querySelectorAll<HTMLOptionElement>(`#${eventListId} option`)].map(
    option => option.value,
  );
  assert.deepEqual(events, ['Berlin', 'Wijk aan Zee'], 'events are unique and sorted');

  // Saving without names records absence (null), never an Unknown identity.
  white.value = '  ';
  black.value = '';
  const save = [...overlay.querySelectorAll<HTMLButtonElement>('.cm-btn')].find(
    button => button.textContent === 'Save game',
  )!;
  save.click();
  const values = await pending;
  assert.ok(values, 'the dialog resolves');
  assert.equal(values.whiteName, null);
  assert.equal(values.blackName, null);
});

test('save-game dialog prefills and returns the game comments field', async () => {
  const pending = gameFormDialog(
    {
      whiteName: 'Alice',
      blackName: 'Bob',
      result: '*',
      date: '',
      event: '',
      comments: 'Existing game note',
      providerId: null,
    },
    tree(),
  );
  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  const comments = overlay.querySelector<HTMLTextAreaElement>('[data-field="comments"]')!;
  assert.equal(comments.value, 'Existing game note');
  comments.value = '  Updated line one\nline two  ';
  const save = [...overlay.querySelectorAll<HTMLButtonElement>('.cm-btn')].find(
    button => button.textContent === 'Save game',
  )!;
  save.click();
  const values = await pending;
  assert.ok(values);
  assert.equal(values.comments, 'Updated line one\nline two');
});

test('an absent saved name reopens as an empty field', async () => {
  // The library passes a null name as '' (game.whiteName ?? '').
  const pending = gameFormDialog(
    { whiteName: '', blackName: 'Magnus Carlsen', result: '*', date: '', event: '', providerId: null },
    tree(),
  );
  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  assert.equal(overlay.querySelector<HTMLInputElement>('[data-field="white"]')!.value, '');
  assert.equal(
    overlay.querySelector<HTMLInputElement>('[data-field="black"]')!.value,
    'Magnus Carlsen',
  );
  const cancel = [...overlay.querySelectorAll<HTMLButtonElement>('.cm-btn')].find(
    button => button.textContent === 'Cancel',
  )!;
  cancel.click();
  assert.equal(await pending, null);
});

test('new-folder dialog resolves a parent selected at any depth', async () => {
  const pending = createCollectionDialog(tree());
  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  // Studies sits two levels down (Online > Lichess > Studies); selecting it
  // as the parent must keep it as the parent, not fall back to top level.
  overlay
    .querySelector<HTMLElement>('[data-parent-key="collection:c1"]')!
    .click();
  overlay.querySelector<HTMLInputElement>('[data-field="collection-name"]')!.value = 'Nested';
  overlay.querySelector<HTMLButtonElement>('[data-action="create-collection"]')!.click();
  const values = await pending;
  assert.ok(values);
  assert.equal(values.parentId, 'c1');
  assert.equal(values.providerId, 'provider-system-lichess');
  assert.equal(document.querySelector('.cm-overlay'), null, 'the dialog closes');
});

test('folder edit dialog offers subfolder destinations outside the subtree and defaults to top level', async () => {
  const editTree: LibraryTree = {
    roots: [
      {
        key: 'otb', label: 'OTB', nodeType: 'group', parentKey: null, gameCount: 0,
        filter: { providerIds: ['provider-system-otb'] }, connected: null,
        capabilities: caps(),
        children: [
          {
            key: 'collection:folder', label: 'Folder', nodeType: 'collection', parentKey: 'otb',
            gameCount: 0, filter: { collectionIds: ['folder'] }, connected: null,
            capabilities: caps(),
            children: [
              {
                key: 'collection:child', label: 'Child', nodeType: 'collection',
                parentKey: 'collection:folder', gameCount: 0,
                filter: { collectionIds: ['child'] }, connected: null,
                capabilities: caps(), children: [],
              },
            ],
          },
          {
            key: 'collection:games-only', label: 'Games only', nodeType: 'collection',
            parentKey: 'otb', gameCount: 0,
            filter: { collectionIds: ['games-only'] }, connected: null,
            capabilities: caps({ canContainSubfolders: false }), children: [],
          },
        ],
      },
    ],
  };
  const pending = folderEditDialog(editTree, {
    key: 'collection:folder',
    name: 'Folder',
    canEditType: true,
    capabilities: caps(),
    directGameCount: 0,
    hasSubfolders: true,
  });
  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  const typeSelect = overlay.querySelector<HTMLSelectElement>('[data-field="folder-type"]')!;
  typeSelect.value = 'game';
  typeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  const wrap = overlay.querySelector<HTMLElement>('[data-field="subfolders-destination"]')!;
  assert.equal(wrap.hidden, false, 'subfolders need a destination when becoming a game folder');
  const keys = [...wrap.querySelectorAll<HTMLElement>('[data-destination-key]')].map(
    row => row.dataset.destinationKey,
  );
  assert.deepEqual(
    keys,
    [''],
    'only the top-level fallback is offered: subtree and games-only folders are excluded',
  );
  overlay.querySelector<HTMLButtonElement>('[data-action="save-folder"]')!.click();
  const values = await pending;
  assert.ok(values);
  assert.equal(values.folderType, 'game');
  assert.equal(
    values.subfoldersDestinationId,
    undefined,
    'no destination chosen: the folder moves to the top level with contents preserved',
  );
});

test('provider picker excludes providers without the games capability', () => {
  const withOrg = tree();
  const online = withOrg.roots.find(root => root.key === 'online')!;
  online.children.push({
    key: 'provider:org-provider', label: 'Org provider', nodeType: 'provider',
    parentKey: 'online', gameCount: 0,
    filter: { classification: 'online', providerIds: ['org-provider'] },
    connected: null,
    capabilities: caps({ canContainGames: false }),
    children: [],
  });
  const keys = selectableProviders(withOrg).map(node => node.key);
  assert.ok(keys.includes('provider:provider-system-lichess'));
  assert.equal(keys.includes('provider:org-provider'), false, 'organizational providers are not game destinations');
});

test('withPgnHeaders upserts names and removes an absent player header', () => {
  const pgn = '[Event "Test"]\n[White "?"]\n[Black "Magnus"]\n\n1. e4 *';
  const patched = withPgnHeaders(pgn, {
    White: null,
    Black: 'Magnus Carlsen',
    Date: '2026.12.16',
  });
  assert.equal(
    patched,
    '[Event "Test"]\n[Black "Magnus Carlsen"]\n[Date "2026.12.16"]\n\n1. e4 *',
    'a null name removes the header instead of storing a fake player',
  );
  assert.equal(withPgnHeaders(pgn, { White: null }), '[Event "Test"]\n[Black "Magnus"]\n\n1. e4 *');
  const escaped = withPgnHeaders(pgn, { Comments: 'line one\n"quoted"' });
  assert.equal(escaped, '[Event "Test"]\n[White "?"]\n[Black "Magnus"]\n[Comments "line one \\"quoted\\""]\n\n1. e4 *');
});
