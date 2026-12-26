// Save Game metadata rules: optional ratings, real dates (with leap years),
// and the single folder picker that owns both provider and folder selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { renderFolderPicker, defaultFolderSelection } from '../src/folderPicker';
import { gameFormDialog, todayGameDate, validGameDate, withPgnHeaders } from '../src/saveTree';
import type { LibraryTree } from '../src/libraryDb';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
(globalThis as Record<string, unknown>).document = dom.window.document;
(globalThis as Record<string, unknown>).window = dom.window;

const tree = (): LibraryTree => ({
  roots: [
    {
      key: 'all', label: 'All games', nodeType: 'all', parentKey: null, gameCount: 4,
      filter: {}, connected: null, children: [],
    },
    {
      // Mirrors the real tree: the OTB provider node is hidden and the OTB
      // group is itself the destination; only subfolders appear below it.
      key: 'otb', label: 'OTB', nodeType: 'group', parentKey: null, gameCount: 1,
      filter: { providerIds: ['provider-system-otb'] }, connected: null,
      children: [],
    },
    {
      key: 'online', label: 'Online', nodeType: 'group', parentKey: null, gameCount: 3,
      filter: {}, connected: null,
      children: [
        {
          key: 'provider:provider-system-lichess', label: 'Lichess', nodeType: 'provider',
          parentKey: 'online', gameCount: 2,
          filter: { classification: 'online', providerIds: ['provider-system-lichess'] },
          connected: null,
          children: [
            {
              key: 'collection:c1', label: 'Studies', nodeType: 'collection',
              parentKey: 'provider:provider-system-lichess', gameCount: 1,
              filter: { collectionIds: ['c1'], providerIds: ['provider-system-lichess'] },
              connected: null, children: [],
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

  // A provider with subfolders is a container: it cannot receive games, only
  // its subfolders can.
  const lichess = host.querySelector<HTMLButtonElement>(
    '[data-node-key="provider:provider-system-lichess"]',
  )!;
  assert.equal(lichess.disabled, true, 'provider with subfolders is locked');
  lichess.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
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

test('OTB with a subfolder is locked out and the subfolder is the default', () => {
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
    children: [],
  });

  // Saving directly in OTB is no longer offered; the subfolder is.
  assert.deepEqual(defaultFolderSelection(withSubfolder), {
    providerId: 'provider-system-otb',
    collectionIds: ['club'],
  });
  const host = dom.window.document.createElement('div');
  dom.window.document.body.append(host);
  const picker = renderFolderPicker(host, withSubfolder);
  const otbOption = host.querySelector<HTMLButtonElement>('[data-node-key="otb"]')!;
  assert.equal(otbOption.disabled, true);
  assert.match(otbOption.title, /subfolders/);
  const club = host.querySelector<HTMLButtonElement>('[data-node-key="collection:club"]')!;
  assert.equal(club.disabled, false);
  club.click();
  assert.deepEqual(picker.value(), {
    providerId: 'provider-system-otb',
    collectionIds: ['club'],
  });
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
