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
  type PlayerStatistics,
  type PlayerWithStats,
} from '../src/libraryDb';
import { initPlayersView, type PlayersView, type PlayersViewOptions } from '../src/playersView';
import type {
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

class PlayersBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  players: PlayerWithStats[] = [];
  games: GameQueryRow[] = [];
  statistics = new Map<string, PlayerStatistics>();
  listError: string | null = null;
  statsError: string | null = null;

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
        this.players.push(created);
        return created;
      }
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
