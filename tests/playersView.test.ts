// Players view behavior: live-aggregate list, profile statistics from
// db_player_statistics, and the perspective game history driven by
// db_game_query. The shell comes from the real index.html and the wire
// format runs through createLibraryApi with a fake invoke backend.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createLibraryApi,
  type GameQueryRow,
  type Invoke,
  type PlayerIdentity,
  type PlayerStatistics,
  type PlayerWithStats,
} from '../src/libraryDb';
import { initPlayersView, type PlayersView, type PlayersViewOptions } from '../src/playersView';
import { createOnlineApi } from '../src/onlineDb';
import type {
  OnlineAccount,
  OnlineAccountWithState,
  OnlineGamesSyncReport,
  OnlinePlayerSyncReport,
  OnlineSyncProgressEvent,
  OnlineSyncState,
} from '../src/onlineDb';

const htmlPath = join(process.cwd(), 'index.html');
assert.ok(existsSync(htmlPath), `index.html missing at ${htmlPath}`);
const dom = new JSDOM(readFileSync(htmlPath, 'utf8'), { url: 'http://localhost/' });
const win = dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'HTMLInputElement',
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

// --- fixtures --------------------------------------------------------------

const stats = (overrides: Partial<PlayerStatistics> = {}): PlayerStatistics => ({
  totalGames: 0,
  whiteGames: 0,
  blackGames: 0,
  wins: 0,
  losses: 0,
  draws: 0,
  unknownGames: 0,
  firstGameDate: null,
  lastGameDate: null,
  ...overrides,
});

const player = (id: string, name: string, overrides: Partial<PlayerWithStats> = {}): PlayerWithStats => ({
  id,
  name,
  nameNorm: name.toLowerCase(),
  notes: null,
  hasBeenInGame: true,
  createdAt: 1,
  modifiedAt: 1,
  ...stats(),
  ...overrides,
});

const row = (id: string, overrides: Partial<GameQueryRow> = {}): GameQueryRow => ({
  id,
  collectionId: null,
  collectionName: null,
  folderName: null,
  whiteId: null,
  blackId: null,
  whiteName: 'Klaas',
  blackName: 'Anna',
  whitePlayerName: null,
  blackPlayerName: null,
  whiteAccountName: null,
  blackAccountName: null,
  result: '1-0',
  date: '2024.03.15',
  event: 'Match',
  eco: 'C50',
  opening: 'Italian',
  source: null,
  classification: 'otb',
  provider: null,
  ...overrides,
});

// --- fake backend ----------------------------------------------------------

const onlineAccount = (
  overrides: Partial<OnlineAccount> = {},
): OnlineAccountWithState => {
  const base: OnlineAccount = {
    id: 'acc-1',
    playerId: 'p1',
    platform: 'lichess',
    username: 'john123',
    usernameNorm: 'john123',
    platformUserId: null,
    enabled: true,
    initialHistoricalLimit: 10_000,
    createdAt: 1,
    modifiedAt: 1,
    ...overrides,
  };
  return { ...base, sync: syncState({ onlineAccountId: base.id }) };
};

class PlayersBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  players: PlayerWithStats[] = [];
  games: GameQueryRow[] = [];
  accounts: OnlineAccountWithState[] = [];
  identities: PlayerIdentity[] = [];
  statistics = new Map<string, PlayerStatistics>();
  listError: string | null = null;
  statsError: string | null = null;
  nextAccount = 1;

  invoke: Invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
    this.calls.push({ cmd, args });
    switch (cmd) {
      case 'db_player_query': {
        if (this.listError) throw new Error(this.listError);
        const input = (args.input as Record<string, unknown> | undefined) ?? {};
        const limit = (input.limit as number | undefined) ?? 100;
        const offset = (input.offset as number | undefined) ?? 0;
        const search = ((input.search as string | null | undefined) ?? '').toLowerCase();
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
      case 'db_player_create': {
        const name = String(args.name ?? '').trim();
        const created = player(`p-${this.players.length + 1}`, name);
        created.notes = (args.notes as string | null | undefined) ?? null;
        this.players.push(created);
        return created;
      }
      case 'db_player_update': {
        const found = this.players.find(p => p.id === args.id);
        if (!found) throw new Error(`unknown player: ${String(args.id)}`);
        if (args.name !== undefined) {
          found.name = String(args.name);
          found.nameNorm = found.name.toLowerCase();
        }
        if (args.notes !== undefined) found.notes = args.notes as string | null;
        return { ...found };
      }
      case 'db_player_delete': {
        const id = args.id as string;
        this.players = this.players.filter(p => p.id !== id);
        if (args.mode === 'remove_games') {
          this.games = this.games.filter(
            game =>
              !(
                (game.whiteId === id && game.blackId === null) ||
                (game.blackId === id && game.whiteId === null)
              ),
          );
        }
        this.accounts = this.accounts.filter(account => account.playerId !== id);
        return null;
      }
      case 'db_online_account_list': {
        const playerId = args.playerId as string | null | undefined;
        return this.accounts
          .filter(account => !playerId || account.playerId === playerId)
          .map(account => ({ ...account }));
      }
      case 'db_online_account_create': {
        const input = args.input as {
          playerId: string;
          platform: 'lichess' | 'chesscom';
          username: string;
        };
        const created = onlineAccount({
          id: `acc-${this.nextAccount++}`,
          playerId: input.playerId,
          platform: input.platform,
          username: input.username,
          usernameNorm: input.username.toLowerCase(),
        });
        this.accounts.push(created);
        return created;
      }
      case 'db_online_account_update': {
        const input = args.input as { id: string; username?: string | null };
        const found = this.accounts.find(account => account.id === input.id);
        if (!found) throw new Error(`unknown account: ${input.id}`);
        if (input.username) {
          found.username = input.username;
          found.usernameNorm = input.username.toLowerCase();
        }
        return { ...found };
      }
      case 'db_online_account_delete': {
        const input = args.input as { id: string };
        this.accounts = this.accounts.filter(account => account.id !== input.id);
        return null;
      }
      case 'db_player_identity_list':
        return this.identities
          .filter(identity => identity.playerId === args.playerId)
          .map(identity => ({ ...identity }));
      case 'db_player_identity_create': {
        const input = args.input as { playerId: string; identityType: 'otb' | 'alias'; name: string };
        const created: PlayerIdentity = {
          id: `id-${this.identities.length + 1}`,
          playerId: input.playerId,
          identityType: input.identityType,
          name: input.name,
          nameNorm: input.name.toLowerCase(),
          createdAt: 1,
          modifiedAt: 1,
        };
        this.identities.push(created);
        return created;
      }
      case 'db_player_identity_delete':
        this.identities = this.identities.filter(identity => identity.id !== args.id);
        return null;
      case 'db_player_merge': {
        const sourceId = args.sourceId as string;
        const targetId = args.targetId as string;
        this.players = this.players.filter(player => player.id !== sourceId);
        const target = this.players.find(player => player.id === targetId)!;
        return { player: { ...target }, participants: 1, identities: 0, accounts: 0 };
      }
      case 'db_player_duplicates':
        return [];
      case 'db_player_finalize_names':
        return true;
      case 'db_player_statistics': {
        if (this.statsError) throw new Error(this.statsError);
        const found = this.statistics.get(args.id as string);
        if (!found) throw new Error(`unknown player: ${String(args.id)}`);
        return { ...found };
      }
      case 'db_game_query': {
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
      default:
        throw new Error(`unexpected command: ${cmd}`);
    }
  }) as Invoke;

  called(cmd: string): Record<string, unknown>[] {
    return this.calls.filter(c => c.cmd === cmd).map(c => c.args);
  }
}

// --- harness ---------------------------------------------------------------

const shell = (): HTMLElement => {
  const fresh = win.document.querySelector<HTMLElement>('.players')!.cloneNode(true) as HTMLElement;
  fresh.remove();
  return fresh;
};

interface Harness {
  backend: PlayersBackend;
  view: PlayersView;
  root: HTMLElement;
  searchEl: HTMLInputElement;
  addEl: HTMLButtonElement;
  listEl: HTMLElement;
  statusEl: HTMLElement;
  moreEl: HTMLButtonElement;
  profileEl: HTMLElement;
  nameEl: HTMLElement;
  statsEl: HTMLElement;
  historyEl: HTMLElement;
  profileStatusEl: HTMLElement;
  historyMoreEl: HTMLButtonElement;
  backEl: HTMLButtonElement;
  updateEl: HTMLButtonElement;
  editEl: HTMLButtonElement;
  syncStatusEl: HTMLElement;
  opens: string[];
}

const settle = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
};

const harness = async (
  backend = new PlayersBackend(),
  opts: Partial<PlayersViewOptions> = {},
): Promise<Harness> => {
  const root = shell();
  win.document.body.append(root);
  const opens: string[] = [];
  const view = initPlayersView(root, {
    api: createLibraryApi(backend.invoke),
    accounts: { api: createOnlineApi(backend.invoke) },
    onOpenGame: id => opens.push(id),
    ...opts,
  });
  await settle();
  return {
    backend,
    view,
    root,
    searchEl: root.querySelector<HTMLInputElement>('.players__search')!,
    addEl: root.querySelector<HTMLButtonElement>('.players__add')!,
    listEl: root.querySelector<HTMLElement>('.players__list')!,
    statusEl: root.querySelector<HTMLElement>('.players__status')!,
    moreEl: root.querySelector<HTMLButtonElement>('.players__more')!,
    profileEl: root.querySelector<HTMLElement>('.players__profile')!,
    nameEl: root.querySelector<HTMLElement>('.players__name')!,
    statsEl: root.querySelector<HTMLElement>('.players__stats')!,
    historyEl: root.querySelector<HTMLElement>('.players__history-rows')!,
    profileStatusEl: root.querySelector<HTMLElement>('.players__profile-status')!,
    historyMoreEl: root.querySelector<HTMLButtonElement>('.players__history-more')!,
    backEl: root.querySelector<HTMLButtonElement>('.players__back')!,
    updateEl: root.querySelector<HTMLButtonElement>('.players__update')!,
    editEl: root.querySelector<HTMLButtonElement>('.players__edit')!,
    syncStatusEl: root.querySelector<HTMLElement>('.players__sync-status')!,
    opens,
  };
};

const click = (el: Element): void => {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
};

// --- tests -----------------------------------------------------------------

test('playersView: lists players with live records and an honest empty state', async () => {
  const backend = new PlayersBackend();
  backend.players = [
    player('p1', 'Klaas', { totalGames: 5, wins: 3, draws: 1, losses: 1 }),
    player('p2', 'Anna', { totalGames: 4, wins: 0, draws: 0, losses: 3, unknownGames: 1 }),
  ];
  const h = await harness(backend);

  const items = [...h.listEl.querySelectorAll('.players__item')];
  assert.equal(items.length, 2);
  assert.equal(items[0].querySelector('.players__item-name')?.textContent, 'Klaas');
  assert.equal(items[0].querySelector('.players__item-record')?.textContent, '5 games · 3W 1D 1L');
  assert.equal(h.statusEl.textContent, 'Showing 2 of 2');
  assert.equal(h.profileEl.hidden, true);
  h.root.remove();

  const empty = await harness(new PlayersBackend());
  assert.ok(empty.listEl.textContent?.includes('No players yet'), 'empty copy');
  empty.root.remove();
});

test('playersView: a new player can be added before any games exist', async () => {
  const h = await harness(new PlayersBackend());
  click(h.addEl);

  const overlay = win.document.querySelector<HTMLElement>('.cm-overlay')!;
  assert.ok(overlay, 'the add dialog is shown');
  const input = overlay.querySelector<HTMLInputElement>('.cm-input')!;
  input.value = 'Future Champion';
  const create = [...overlay.querySelectorAll<HTMLButtonElement>('button')].find(
    button => button.textContent === 'Add player',
  )!;
  create.click();
  await settle();

  assert.deepEqual(h.backend.called('db_player_create'), [
    { name: 'Future Champion', notes: null },
  ]);
  assert.match(h.listEl.textContent ?? '', /Future Champion/);
  assert.equal(h.profileEl.hidden, false, 'the new player opens ready for account linking');
  assert.equal(h.nameEl.textContent, 'Future Champion');
  assert.match(h.statusEl.textContent ?? '', /Link an online account/);
  h.root.remove();
});

test('playersView: adding a player can link multiple online accounts', async () => {
  const backend = new PlayersBackend();
  const h = await harness(backend);
  click(h.addEl);

  const overlay = win.document.querySelector<HTMLElement>('.cm-overlay')!;
  overlay.querySelector<HTMLInputElement>('.player-dialog__name')!.value = 'Alice';
  const platform = overlay.querySelector<HTMLSelectElement>('.player-dialog__platform')!;
  const username = overlay.querySelector<HTMLInputElement>('.player-dialog__username')!;
  const addAccount = overlay.querySelector<HTMLButtonElement>('.player-dialog__add-account')!;

  platform.value = 'lichess';
  username.value = 'alice';
  addAccount.click();
  platform.value = 'chesscom';
  username.value = 'alice-cc';
  addAccount.click();

  assert.equal(
    overlay.querySelectorAll('.player-dialog__account').length,
    2,
    'both accounts are queued in the form',
  );

  overlay.querySelector<HTMLButtonElement>('.player-dialog__save')!.click();
  await settle();

  assert.deepEqual(backend.called('db_player_create'), [
    { name: 'Alice', notes: null },
  ]);
  const created = backend.players.find(playerRow => playerRow.name === 'Alice')!;
  assert.deepEqual(
    backend.called('db_online_account_create').map(args => args.input),
    [
      { playerId: created.id, platform: 'lichess', username: 'alice' },
      { playerId: created.id, platform: 'chesscom', username: 'alice-cc' },
    ],
  );
  assert.equal(h.profileEl.hidden, false);
  assert.equal(h.nameEl.textContent, 'Alice');
  assert.equal(h.statusEl.textContent, 'Added Alice and linked 2 online accounts.');
  h.root.remove();
});

const openPlayerContextMenu = (h: Harness, playerId: string): HTMLElement => {
  const item = [...h.listEl.querySelectorAll<HTMLElement>('.players__item')].find(
    row => row.dataset.id === playerId,
  )!;
  item.dispatchEvent(
    new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
  );
  return win.document.querySelector<HTMLElement>('.player-context-menu')!;
};

test('playersView: right-click offers Open, Edit and Remove', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice')];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);

  const menu = openPlayerContextMenu(h, 'p1');
  const items = [...menu.querySelectorAll('.cm-context-menu__item')];
  assert.deepEqual(
    items.map(item => item.textContent),
    ['Open', 'Edit', 'Merge into…', 'Remove'],
  );
  click(items[0]);
  await settle();
  assert.equal(h.profileEl.hidden, false, 'Open behaves like a left click');
  assert.equal(h.nameEl.textContent, 'Alice');
  h.root.remove();
});

test('playersView: the edit icon opens the pre-filled form and saves every change', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice')];
  backend.statistics.set('p1', stats());
  backend.accounts = [
    onlineAccount({ id: 'acc-1', playerId: 'p1', username: 'alice' }),
    onlineAccount({
      id: 'acc-2',
      playerId: 'p1',
      platform: 'chesscom',
      username: 'alice-cc',
      usernameNorm: 'alice-cc',
    }),
  ];
  const h = await harness(backend);

  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  click(h.editEl);
  await settle();

  const overlay = win.document.querySelector<HTMLElement>('.cm-overlay')!;
  const nameInput = overlay.querySelector<HTMLInputElement>('.player-dialog__name')!;
  assert.equal(nameInput.value, 'Alice', 'the form is pre-filled');
  const rows = [...overlay.querySelectorAll<HTMLElement>('.player-dialog__account')];
  assert.equal(rows.length, 2);
  assert.equal(
    rows[0].querySelector<HTMLInputElement>('.player-dialog__account-username')!.value,
    'alice',
  );

  nameInput.value = 'Alice B';
  rows[0].querySelector<HTMLInputElement>('.player-dialog__account-username')!.value = 'alice2';
  rows[0]
    .querySelector<HTMLInputElement>('.player-dialog__account-username')!
    .dispatchEvent(new win.Event('input'));
  rows[1].querySelector<HTMLButtonElement>('.player-dialog__remove-account')!.click();

  const platform = overlay.querySelector<HTMLSelectElement>('.player-dialog__platform')!;
  const username = overlay.querySelector<HTMLInputElement>('.player-dialog__username')!;
  platform.value = 'lichess';
  username.value = 'alice-alt';
  overlay.querySelector<HTMLButtonElement>('.player-dialog__add-account')!.click();

  overlay.querySelector<HTMLButtonElement>('.player-dialog__save')!.click();
  await settle();

  assert.deepEqual(backend.called('db_player_update'), [
    { id: 'p1', name: 'Alice B', notes: null },
  ]);
  assert.deepEqual(backend.called('db_online_account_update').map(args => args.input), [
    { id: 'acc-1', username: 'alice2' },
  ]);
  assert.deepEqual(backend.called('db_online_account_delete').map(args => args.input), [
    { id: 'acc-2', mode: 'keep_games' },
  ]);
  assert.deepEqual(backend.called('db_online_account_create').map(args => args.input), [
    { playerId: 'p1', platform: 'lichess', username: 'alice-alt' },
  ]);
  assert.equal(h.nameEl.textContent, 'Alice B', 'the open profile follows the rename');
  assert.match(h.listEl.textContent ?? '', /Alice B/);
  assert.equal(h.statusEl.textContent, 'Updated Alice B.');
  h.root.remove();
});

test('playersView: removing a player can keep all games', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  backend.statistics.set('p1', stats());
  backend.statistics.set('p2', stats());
  const h = await harness(backend);
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();

  click(openPlayerContextMenu(h, 'p1').querySelector('[data-action="player-remove"]')!);
  const dialog = win.document.querySelector<HTMLElement>('.player-remove-dialog')!;
  assert.match(dialog.textContent ?? '', /Are you sure you want to remove 'Alice'\?/);
  assert.deepEqual(
    [...dialog.querySelectorAll('.cm-btn')].map(button => button.textContent),
    ['Cancel', 'Remove and keep games', 'Remove and remove games'],
  );

  dialog.querySelector<HTMLButtonElement>('[data-action="remove-player-keep-games"]')!.click();
  await settle();

  assert.deepEqual(backend.called('db_player_delete'), [{ id: 'p1', mode: 'keep_games' }]);
  assert.equal(h.profileEl.hidden, true);
  assert.doesNotMatch(h.listEl.textContent ?? '', /Alice/);
  assert.match(h.listEl.textContent ?? '', /Bob/);
  assert.equal(h.statusEl.textContent, 'Removed Alice; their games were kept.');
  h.root.remove();
});

test('playersView: removing a player and their games uses the explicit mode', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  backend.statistics.set('p1', stats());
  backend.statistics.set('p2', stats());
  backend.statistics.set('p3', stats());
  backend.players.push(player('p3', 'Carol'));
  backend.games = [row('g1', { whiteId: 'p1', blackId: null })];
  const h = await harness(backend);

  click(openPlayerContextMenu(h, 'p1').querySelector('[data-action="player-remove"]')!);
  const dialog = win.document.querySelector<HTMLElement>('.player-remove-dialog')!;
  dialog.querySelector<HTMLButtonElement>('[data-action="remove-player-remove-games"]')!.click();
  await settle();

  assert.deepEqual(backend.called('db_player_delete'), [{ id: 'p1', mode: 'remove_games' }]);
  assert.equal(backend.games.length, 0, 'the player-only game is gone');
  assert.equal(h.statusEl.textContent, 'Removed Alice and their games.');
  h.root.remove();
});

test('playersView: selecting a player loads statistics and perspective history', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Klaas', { totalGames: 2, wins: 1, losses: 1 })];
  backend.statistics.set('p1', stats({ totalGames: 2, whiteGames: 1, blackGames: 1, wins: 1, losses: 1 }));
  backend.games = [
    row('g1', { whiteId: 'p1', blackId: 'p2', whiteName: 'Klaas', blackName: 'Anna', result: '1-0' }),
    row('g2', { whiteId: 'p2', blackId: 'p1', whiteName: 'Anna', blackName: 'Klaas', result: '1-0', date: '2025.02.14' }),
  ];
  const h = await harness(backend);

  click(h.listEl.querySelector('.players__item-button')!);
  await settle();

  assert.equal(h.profileEl.hidden, false);
  assert.equal(h.nameEl.textContent, 'Klaas');
  const statPairs = [...h.statsEl.querySelectorAll('.players__stat')].map(el => [
    el.querySelector('dt')?.textContent,
    el.querySelector('dd')?.textContent,
  ]);
  assert.deepEqual(statPairs, [
    ['Games', '2'],
    ['As White', '1'],
    ['As Black', '1'],
    ['Wins', '1'],
    ['Draws', '0'],
    ['Losses', '1'],
    ['Unfinished', '0'],
    ['First game', '—'],
    ['Last game', '—'],
  ]);

  const history = [...h.historyEl.querySelectorAll('.players__history-row')];
  assert.equal(history.length, 2);
  const read = (tr: Element): string[] => [
    tr.querySelector('.players__history-opponent')?.textContent ?? '',
    tr.querySelector('.players__history-color')?.textContent ?? '',
    tr.querySelector('.players__history-outcome')?.textContent ?? '',
  ];
  assert.deepEqual(read(history[0]), ['Anna', 'White', 'Win']);
  assert.deepEqual(read(history[1]), ['Anna', 'Black', 'Loss']);
  assert.equal(h.profileStatusEl.textContent, 'Showing 2 of 2');

  const statsCall = backend.called('db_player_statistics').at(-1)!;
  assert.equal(statsCall.id, 'p1');
  const historyCall = backend.called('db_game_query').at(-1)!.input as Record<string, unknown>;
  assert.equal(historyCall.playerId, 'p1');
  assert.equal(historyCall.sort, 'date');
  assert.equal(historyCall.direction, 'desc');
  h.root.remove();
});

test('playersView: history rows open the game (click and Enter)', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Klaas')];
  backend.statistics.set('p1', stats());
  backend.games = [row('g1', { whiteId: 'p1' }), row('g2', { whiteId: 'p1' })];
  const h = await harness(backend);
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();

  const rows = h.historyEl.querySelectorAll<HTMLElement>('.players__history-row');
  click(rows[0]);
  rows[1].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(h.opens, ['g1', 'g2']);
  h.root.remove();
});

test('playersView: search debounces and Load more appends the next page', async () => {
  const backend = new PlayersBackend();
  backend.players = Array.from({ length: 60 }, (_, i) => player(`p${i}`, `Player ${String(i).padStart(2, '0')}`));
  const h = await harness(backend);
  assert.equal(h.listEl.querySelectorAll('.players__item').length, 50, 'first page is 50');
  assert.equal(h.moreEl.hidden, false);

  click(h.moreEl);
  await settle();
  assert.equal(h.listEl.querySelectorAll('.players__item').length, 60);
  assert.equal(h.moreEl.hidden, true);
  assert.equal(h.statusEl.textContent, 'Showing 60 of 60');

  const before = backend.called('db_player_query').length;
  h.searchEl.value = 'player 1';
  h.searchEl.dispatchEvent(new win.Event('input'));
  assert.equal(backend.called('db_player_query').length, before, 'no request before debounce');
  await new Promise(resolve => setTimeout(resolve, 230));
  const last = backend.called('db_player_query').at(-1)!.input as Record<string, unknown>;
  assert.equal(last.search, 'player 1');
  assert.equal(last.offset, 0);
  h.root.remove();
});

test('playersView: profile errors surface without wiping the list', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Klaas')];
  backend.statsError = 'database is locked';
  const h = await harness(backend);
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();

  const error = h.root.querySelector<HTMLElement>('.players__profile-error')!;
  assert.ok(error.textContent?.includes('database is locked'));
  assert.equal(h.listEl.querySelectorAll('.players__item').length, 1, 'list survives');
  h.root.remove();
});

// --- update player ---------------------------------------------------------

const syncState = (overrides: Partial<OnlineSyncState> = {}): OnlineSyncState => ({
  onlineAccountId: 'acc-1',
  lastSuccessfulSync: null,
  latestGameTimestamp: null,
  providerCursor: null,
  initialImportComplete: true,
  initialLimitComplete: true,
  initialLimitProgress: 0,
  oldestGameTimestamp: null,
  oldestProviderCursor: null,
  oldestBackfillComplete: false,
  backfillActive: false,
  backfillTarget: null,
  backfillProgress: 0,
  syncStatus: 'complete',
  lastError: null,
  gamesImported: 0,
  updatedAt: 1,
  ...overrides,
});

const accountReport = (
  overrides: Partial<OnlineGamesSyncReport> = {},
): OnlineGamesSyncReport => ({
  accountId: 'acc-1',
  platform: 'lichess',
  username: 'john123',
  platformUserId: 'john123',
  fetchedGames: 5,
  pages: 1,
  resumed: false,
  mode: 'normal',
  backfillLimit: null,
  import: {
    totalGames: 5,
    importedGames: 3,
    duplicateGames: 2,
    failedGames: 0,
    importedIds: [],
    errors: [],
  },
  sync: syncState(),
  ...overrides,
});

const progressEvent = (
  overrides: Partial<OnlineSyncProgressEvent> = {},
): OnlineSyncProgressEvent => ({
  accountId: 'acc-1',
  playerId: 'p1',
  platform: 'lichess',
  username: 'john123',
  phase: 'importing',
  page: 1,
  pages: 2,
  fetchedGames: 10,
  importedGames: 1,
  duplicateGames: 0,
  finished: false,
  resumed: false,
  ...overrides,
  message: overrides.message ?? null,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test('playersView: Update player syncs only the open player and reports the run', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'John'), player('p2', 'Peter')];
  backend.statistics.set('p1', stats());
  backend.statistics.set('p2', stats());

  const pending = deferred<OnlinePlayerSyncReport>();
  const syncCalls: string[] = [];
  let handler: ((progress: OnlineSyncProgressEvent) => void) | null = null;
  let released = false;

  const h = await harness(backend, {
    syncPlayer: async playerId => {
      syncCalls.push(playerId);
      return pending.promise;
    },
    listenProgress: async callback => {
      handler = callback;
      return () => {
        released = true;
      };
    },
  });

  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  assert.equal(h.nameEl.textContent, 'John');

  click(h.updateEl);
  await settle();
  assert.equal(h.updateEl.disabled, true);
  assert.equal(h.updateEl.textContent, 'Updating…');
  assert.equal(h.syncStatusEl.textContent, 'Updating online accounts…');
  assert.deepEqual(syncCalls, ['p1'], 'the open player is the only subject');
  assert.ok(handler, 'progress is subscribed for the run');
  const emit = handler as unknown as (progress: OnlineSyncProgressEvent) => void;

  emit(progressEvent());
  assert.match(h.syncStatusEl.textContent ?? '', /Updating john123 · 2 pages · 1 new game/);

  // Peter's progress never leaks into John's profile.
  const before = h.syncStatusEl.textContent;
  emit(progressEvent({ accountId: 'acc-2', playerId: 'p2', username: 'peter123' }));
  assert.equal(h.syncStatusEl.textContent, before);

  pending.resolve({
    playerId: 'p1',
    accounts: [
      {
        accountId: 'acc-1',
        platform: 'lichess',
        username: 'john123',
        report: accountReport(),
        error: null,
      },
      {
        accountId: 'acc-3',
        platform: 'chesscom',
        username: 'johnsmith',
        report: null,
        error: 'rate limited',
      },
    ],
  });
  await settle();

  assert.equal(released, true, 'the progress subscription is released');
  assert.equal(h.updateEl.disabled, false);
  assert.equal(h.updateEl.textContent, 'Update player');
  assert.equal(h.syncStatusEl.dataset.kind, 'partial');
  assert.equal(
    h.syncStatusEl.textContent,
    'Updated 1 of 2 accounts · 3 new games (2 already known) · 1 failed.',
  );
  assert.deepEqual(syncCalls, ['p1'], 'Peter is never synchronised');
  // The profile reloads from the database instead of trusting the report.
  assert.equal(backend.called('db_player_statistics').at(-1)!.id, 'p1');
  h.root.remove();
});

test('playersView: a player without enabled accounts is a clean no-op', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'John')];
  backend.statistics.set('p1', stats());
  const calls: string[] = [];

  const h = await harness(backend, {
    syncPlayer: async playerId => {
      calls.push(playerId);
      return { playerId, accounts: [] };
    },
    listenProgress: async () => () => {},
  });
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  click(h.updateEl);
  await settle();

  assert.deepEqual(calls, ['p1']);
  assert.equal(h.syncStatusEl.dataset.kind, 'ok');
  assert.equal(h.syncStatusEl.textContent, 'No enabled online accounts for this player.');
  assert.equal(h.updateEl.disabled, false);
  h.root.remove();
});

test('playersView: a failed update surfaces the error and re-enables the button', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'John')];
  backend.statistics.set('p1', stats());

  const h = await harness(backend, {
    syncPlayer: async () => {
      throw new Error('network down');
    },
    listenProgress: async () => () => {},
  });
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  click(h.updateEl);
  await settle();

  assert.equal(h.syncStatusEl.dataset.kind, 'error');
  assert.match(h.syncStatusEl.textContent ?? '', /network down/);
  assert.equal(h.updateEl.disabled, false);
  assert.equal(h.updateEl.textContent, 'Update player');
  h.root.remove();
});

test('playersView: OTB names and aliases are managed from the player form', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice')];
  backend.statistics.set('p1', stats());
  backend.identities = [
    {
      id: 'i1',
      playerId: 'p1',
      identityType: 'otb',
      name: 'A. van Dijk',
      nameNorm: 'a. van dijk',
      createdAt: 1,
      modifiedAt: 1,
    },
  ];
  const h = await harness(backend);
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  click(h.editEl);
  await settle();

  const overlay = win.document.querySelector<HTMLElement>('.cm-overlay')!;
  assert.equal(
    overlay.querySelector('.player-dialog__identity-label')?.textContent,
    'A. van Dijk',
    'the existing OTB name is listed',
  );
  overlay.querySelector<HTMLButtonElement>('.player-dialog__remove-identity')!.click();
  const type = overlay.querySelector<HTMLSelectElement>('.player-dialog__identity-type')!;
  const name = overlay.querySelector<HTMLInputElement>('.player-dialog__identity-name')!;
  type.value = 'alias';
  name.value = 'Ally';
  overlay.querySelector<HTMLButtonElement>('.player-dialog__add-identity')!.click();
  overlay.querySelector<HTMLButtonElement>('.player-dialog__save')!.click();
  await settle();

  assert.deepEqual(backend.called('db_player_identity_delete'), [{ id: 'i1' }]);
  assert.deepEqual(backend.called('db_player_identity_create').map(args => args.input), [
    { playerId: 'p1', identityType: 'alias', name: 'Ally' },
  ]);
  h.root.remove();
});

test('playersView: merge search reaches players beyond the first page', async () => {
  const backend = new PlayersBackend();
  backend.players = [
    ...Array.from({ length: 600 }, (_, index) => player(`p${index}`, `Player ${index}`)),
    player('p-zoe', 'Zoe Zebra'),
  ];
  const h = await harness(backend);
  // The source is on the first rendered page; the target is not.
  click(
    [...openPlayerContextMenu(h, 'p0').querySelectorAll<HTMLElement>('.cm-context-menu__item')].find(
      item => item.textContent?.includes('Merge'),
    )!,
  );
  await settle();
  const dialog = win.document.querySelector<HTMLElement>('.player-merge-dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('[data-field="merge-target"]')!;
  input.value = 'player 500';
  input.dispatchEvent(new win.Event('input'));
  assert.deepEqual(
    [...dialog.querySelectorAll<HTMLElement>('.player-merge-dialog__suggestion')].map(item => item.textContent),
    ['Player 500'],
    'a player on the second page is found',
  );
  [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'Cancel')!
    .click();
  h.root.remove();
});

test('playersView: merge suggestions are a dropdown attached to the input', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Source'), player('p2', 'Alpha'), player('p3', 'Beta')];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);
  click(
    [...openPlayerContextMenu(h, 'p1').querySelectorAll<HTMLElement>('.cm-context-menu__item')].find(
      item => item.textContent?.includes('Merge'),
    )!,
  );
  await settle();
  const dialog = win.document.querySelector<HTMLElement>('.player-merge-dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('[data-field="merge-target"]')!;
  const list = dialog.querySelector<HTMLUListElement>('.player-merge-dialog__suggestions')!;
  const names = () =>
    [...list.querySelectorAll<HTMLElement>('.player-merge-dialog__suggestion')].map(
      item => item.textContent,
    );

  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hidden, false, 'the dropdown opens with the input');
  assert.deepEqual(names(), ['Alpha', 'Beta'], 'every player except the source');

  input.value = 'bet';
  input.dispatchEvent(new win.Event('input'));
  assert.deepEqual(names(), ['Beta'], 'the dropdown follows the typed search');

  names()[0] && list.querySelector<HTMLElement>('.player-merge-dialog__suggestion')!.click();
  assert.equal(input.value, 'Beta', 'a suggestion fills the field');
  assert.equal(list.hidden, true, 'selecting closes the dropdown');

  input.value = '';
  input.dispatchEvent(new win.Event('input'));
  assert.equal(list.hidden, false);
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(list.hidden, true, 'Escape closes the dropdown');
  [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'Cancel')!
    .click();
  h.root.remove();
});

test('playersView: no duplicate banner when there are no duplicate groups', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice')];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);
  const banner = h.root.querySelector<HTMLElement>('.players__duplicates')!;
  assert.equal(banner.hidden, true);
  assert.equal(banner.textContent, '');
  h.root.remove();
});

test('playersView: merging two players calls the transactional merge', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);
  const menu = openPlayerContextMenu(h, 'p1');
  click(
    [...menu.querySelectorAll<HTMLElement>('.cm-context-menu__item')].find(item =>
      item.textContent?.includes('Merge'),
    )!,
  );
  await settle();
  const dialog = win.document.querySelector<HTMLElement>('.player-merge-dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('[data-field="merge-target"]')!;
  const suggestions = () =>
    [...dialog.querySelectorAll<HTMLElement>('.player-merge-dialog__suggestion')].map(
      item => item.textContent,
    );

  input.value = 'bo';
  input.dispatchEvent(new win.Event('input'));
  assert.deepEqual(suggestions(), ['Bob'], 'only the other players are suggested');

  // A name that does not exist is refused: the target must be a real player.
  input.value = 'Nobody';
  input.dispatchEvent(new win.Event('input'));
  [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'Merge')!
    .click();
  await settle();
  assert.match(dialog.querySelector('.cm-error')!.textContent!, /No player named 'Nobody'/);
  assert.deepEqual(backend.called('db_player_merge'), []);

  input.value = 'bob';
  input.dispatchEvent(new win.Event('input'));
  dialog.querySelector<HTMLElement>('.player-merge-dialog__suggestion')!.click();
  assert.equal(input.value, 'Bob', 'clicking a suggestion fills the field');
  [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === 'Merge')!
    .click();
  await settle();
  assert.deepEqual(backend.called('db_player_merge'), [{ sourceId: 'p1', targetId: 'p2' }]);
  h.root.remove();
});

test('playersView: merge suggestions use exact normalized substring matching', async () => {
  const backend = new PlayersBackend();
  backend.players = [
    player('p1', 'Source Player'),
    player('p2', 'Jan Dijke'),
    player('p3', 'Jan van Dijk'),
    player('p4', 'Jan van Dijke'),
    player('p5', 'Jan van Dijkman'),
  ];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);
  click(
    [...openPlayerContextMenu(h, 'p1').querySelectorAll<HTMLElement>('.cm-context-menu__item')].find(
      item => item.textContent?.includes('Merge'),
    )!,
  );
  await settle();
  const dialog = win.document.querySelector<HTMLElement>('.player-merge-dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('[data-field="merge-target"]')!;
  const names = () =>
    [...dialog.querySelectorAll<HTMLElement>('.player-merge-dialog__suggestion')].map(
      item => item.textContent,
    );

  for (const query of ['Dijke', 'dijke', 'D I J K E']) {
    input.value = query;
    input.dispatchEvent(new win.Event('input'));
    assert.deepEqual(names(), ['Jan Dijke', 'Jan van Dijke'], `query ${JSON.stringify(query)}`);
  }
  input.value = 'JanDijke';
  input.dispatchEvent(new win.Event('input'));
  assert.deepEqual(names(), ['Jan Dijke'], 'no whitespace in the query: contiguous only');
  input.value = 'Dijk';
  input.dispatchEvent(new win.Event('input'));
  // Substring matching: every name that literally contains 'dijk'.
  assert.deepEqual(names(), ['Jan Dijke', 'Jan van Dijk', 'Jan van Dijke', 'Jan van Dijkman']);
  input.value = 'van Dijk';
  input.dispatchEvent(new win.Event('input'));
  assert.deepEqual(names(), ['Jan van Dijk', 'Jan van Dijke', 'Jan van Dijkman']);
  h.root.remove();
});

test('playersView: the profile page has no merge button, only the context menu', async () => {
  const backend = new PlayersBackend();
  backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  backend.statistics.set('p1', stats());
  const h = await harness(backend);
  click(h.listEl.querySelector('.players__item-button')!);
  await settle();
  assert.equal(h.profileEl.hidden, false);
  assert.equal(h.root.querySelector('.players__merge'), null);
  const menu = openPlayerContextMenu(h, 'p1');
  assert.ok(
    [...menu.querySelectorAll('.cm-context-menu__item')].some(item =>
      item.textContent?.includes('Merge'),
    ),
    'the context menu keeps Merge into…',
  );
  h.root.remove();
});
