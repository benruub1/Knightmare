// Online accounts management: the panel that lists, adds, enables/disables
// and removes the online accounts of a player. The view is exercised against
// a fake backend (the real OnlineApi shape), so the wire format is the only
// thing mocked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  initOnlineAccountsView,
  openOnlineAccountsDialog,
  type PlayerOption,
} from '../src/onlineAccountsView';
import type {
  OnlineAccount,
  OnlineAccountIdentity,
  OnlineAccountWithState,
  OnlineApi,
  OnlineGameInput,
  OnlineGamesPreview,
  OnlineGamesSyncReport,
  OnlineSyncProgressEvent,
  OnlineSyncState,
} from '../src/onlineDb';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Element', 'Node', 'Event'] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (dom.window as unknown as Record<string, unknown>)[key];
  }
}
(globalThis as Record<string, unknown>).window = dom.window;
(globalThis as Record<string, unknown>).document = dom.window.document;

// --- fake backend ----------------------------------------------------------

const syncState = (overrides: Partial<OnlineSyncState> = {}): OnlineSyncState => ({
  onlineAccountId: 'acc-1',
  lastSuccessfulSync: null,
  latestGameTimestamp: null,
  providerCursor: null,
  initialImportComplete: false,
  initialLimitComplete: false,
  initialLimitProgress: 0,
  oldestGameTimestamp: null,
  oldestProviderCursor: null,
  oldestBackfillComplete: false,
  backfillActive: false,
  backfillTarget: null,
  backfillProgress: 0,
  syncStatus: 'idle',
  lastError: null,
  gamesImported: 0,
  updatedAt: 1,
  ...overrides,
});

const account = (overrides: Partial<OnlineAccount> = {}): OnlineAccount => ({
  id: 'acc-1',
  playerId: 'player-1',
  platform: 'lichess',
  username: 'john123',
  usernameNorm: 'john123',
  platformUserId: null,
  enabled: true,
  initialHistoricalLimit: 10_000,
  createdAt: 1,
  modifiedAt: 2,
  ...overrides,
});

class FakeApi {
  accounts: OnlineAccountWithState[] = [];
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  createError: string | null = null;
  verifyError: string | null = null;
  previewError: string | null = null;
  syncError: string | null = null;
  deleteError: string | null = null;
  syncReport: OnlineGamesSyncReport | null = null;
  identity: OnlineAccountIdentity = {
    platform: 'lichess',
    username: 'john123',
    platformUserId: 'john123',
  };
  previewGames: OnlineGameInput[] = [];
  nextId = 1;

  private record(cmd: string, args: Record<string, unknown>): void {
    this.calls.push({ cmd, args });
  }

  called(cmd: string): Record<string, unknown>[] {
    return this.calls.filter(call => call.cmd === cmd).map(call => call.args);
  }

  readonly api: OnlineApi = {
    createAccount: async input => {
      this.record('createAccount', { input });
      if (this.createError) throw new Error(this.createError);
      const created: OnlineAccountWithState = {
        ...account({
          id: `acc-${this.nextId++}`,
          playerId: input.playerId,
          platform: input.platform,
          username: input.username,
        }),
        sync: syncState({ onlineAccountId: `acc-${this.nextId}` }),
      };
      this.accounts.push(created);
      return created;
    },
    listAccounts: async playerId => {
      this.record('listAccounts', { playerId });
      return playerId ? this.accounts.filter(a => a.playerId === playerId) : this.accounts;
    },
    getAccount: async id => {
      this.record('getAccount', { id });
      const found = this.accounts.find(a => a.id === id);
      if (!found) throw new Error('not found');
      return found;
    },
    updateAccount: async input => {
      this.record('updateAccount', { input });
      const found = this.accounts.find(a => a.id === input.id);
      if (!found) throw new Error('not found');
      if (input.enabled !== undefined) found.enabled = input.enabled;
      if (input.username !== undefined && input.username !== null) found.username = input.username;
      if (input.platformUserId !== undefined) found.platformUserId = input.platformUserId;
      if (input.initialHistoricalLimit !== undefined) {
        found.initialHistoricalLimit = input.initialHistoricalLimit;
      }
      return found;
    },
    deleteAccount: async input => {
      this.record('deleteAccount', { input });
      if (this.deleteError) throw new Error(this.deleteError);
      this.accounts = this.accounts.filter(a => a.id !== input.id);
    },
    getSyncState: async accountId => {
      this.record('getSyncState', { accountId });
      return syncState({ onlineAccountId: accountId });
    },
    updateSyncState: async input => {
      this.record('updateSyncState', { input });
      return syncState({ onlineAccountId: input.accountId });
    },
    verifyAccount: async input => {
      this.record('verifyAccount', { input });
      if (this.verifyError) throw new Error(this.verifyError);
      return { ...this.identity, platform: input.platform, username: input.username };
    },
    previewGames: async input => {
      this.record('previewGames', { input });
      if (this.previewError) throw new Error(this.previewError);
      const preview: OnlineGamesPreview = {
        accountId: input.accountId,
        platform: 'lichess',
        username: 'john123',
        platformUserId: 'john123',
        since: input.since ?? null,
        until: input.until ?? null,
        games: this.previewGames,
      };
      return preview;
    },
    importGames: async () => {
      this.record('importGames', {});
      return {
        totalGames: 0,
        importedGames: 0,
        duplicateGames: 0,
        failedGames: 0,
        importedIds: [],
        errors: [],
      };
    },
    syncGames: async input => {
      this.record('syncGames', { input });
      if (this.syncError) throw new Error(this.syncError);
      const report =
        this.syncReport ??
        ({
          accountId: input.accountId,
          platform: 'lichess',
          username: 'john123',
          platformUserId: 'john123',
          fetchedGames: 0,
          pages: 0,
          resumed: false,
          mode: 'normal',
          backfillLimit: null,
          import: {
            totalGames: 0,
            importedGames: 0,
            duplicateGames: 0,
            failedGames: 0,
            importedIds: [],
            errors: [],
          },
          sync: syncState({ onlineAccountId: input.accountId }),
        } satisfies OnlineGamesSyncReport);
      const found = this.accounts.find(a => a.id === input.accountId);
      if (found) found.sync = report.sync;
      return report;
    },
    syncPlayer: async input => {
      this.record('syncPlayer', { input });
      return { playerId: input.playerId, accounts: [] };
    },
    cancelSync: async accountId => {
      this.record('cancelSync', { accountId });
      return true;
    },
    startAccountTask: async input => {
      this.record('startAccountTask', { input });
      return {
        taskId: 'task-1',
        kind: 'account',
        accountId: input.accountId,
        playerId: null,
        mode: input.mode ?? 'normal',
      };
    },
    startBackfillTask: async input => {
      this.record('startBackfillTask', { input });
      return {
        taskId: 'task-backfill-1',
        kind: 'account',
        accountId: input.accountId,
        playerId: null,
        mode: 'backfill',
      };
    },
    startPlayerTask: async input => {
      this.record('startPlayerTask', { input });
      return {
        taskId: 'task-player-1',
        kind: 'player',
        accountId: null,
        playerId: input.playerId,
        mode: 'normal',
      };
    },
    taskStatus: async taskId => {
      this.record('taskStatus', { taskId });
      return null;
    },
    listTasks: async () => {
      this.record('listTasks', {});
      return [];
    },
    cancelTask: async taskId => {
      this.record('cancelTask', { taskId });
      return true;
    },
  };
}

const setup = async (scope: string | null = 'player-1', name = 'John') => {
  const backend = new FakeApi();
  backend.accounts = [
    { ...account(), sync: syncState({ gamesImported: 12, syncStatus: 'complete' }) },
    {
      ...account({ id: 'acc-2', platform: 'chesscom', username: 'johnsmith' }),
      sync: syncState({ onlineAccountId: 'acc-2', syncStatus: 'idle' }),
    },
  ];
  const container = document.createElement('div');
  document.body.append(container);
  const view = initOnlineAccountsView(container, { api: backend.api });
  await view.setScope(scope, name);
  return { backend, container, view };
};

const rows = (container: HTMLElement): HTMLElement[] =>
  [...container.querySelectorAll<HTMLElement>('.accounts__item')];

test('the panel lists the accounts of the player with their status', async () => {
  const { container } = await setup();
  assert.equal(rows(container).length, 2);

  const first = rows(container)[0]!;
  assert.equal(first.querySelector('.accounts__platform-badge')?.textContent, 'Lichess');
  assert.equal(first.querySelector('.accounts__username-label')?.textContent, 'john123');
  assert.equal(first.querySelector('.accounts__status')?.textContent, 'Up to date');
  assert.match(first.querySelector('.accounts__meta')?.textContent ?? '', /12 games/);
});

test('the action follows the checkpoint: Sync, Continue or Retry', async () => {
  const { container, backend, view } = await setup();
  const action = (): string | null =>
    rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.textContent;
  assert.equal(action(), 'Sync');

  backend.accounts[0]!.sync = syncState({
    syncStatus: 'running',
    providerCursor: '1788000123',
  });
  await view.refresh();
  assert.equal(action(), 'Continue');

  backend.accounts[0]!.sync = syncState({ syncStatus: 'error', lastError: 'rate limited' });
  await view.refresh();
  assert.equal(action(), 'Retry');
});

test('a month cursor also offers Continue', async () => {
  // Chess.com checkpoints are `YYYY-MM` rather than epoch seconds; the label
  // must not assume the cursor is numeric.
  const { container, backend, view } = await setup();
  const action = (): string | null =>
    rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.textContent;

  backend.accounts[0]!.sync = syncState({
    syncStatus: 'running',
    providerCursor: '2026-09',
  });
  await view.refresh();
  assert.equal(action(), 'Continue');
});

test('the scope follows the player and is shown in the header', async () => {
  const { container, view } = await setup();
  assert.equal(container.querySelector('.accounts__scope')?.textContent, 'Linked to John');
  // The player picker is hidden while the panel is scoped to one player.
  assert.equal((container.querySelector('.accounts__player') as HTMLSelectElement).hidden, true);

  await view.setScope(null);
  assert.equal(container.querySelector('.accounts__scope')?.textContent, 'Every account in the library');
  assert.equal((container.querySelector('.accounts__player') as HTMLSelectElement).hidden, false);
});

test('adding an account stores it and refreshes the list', async () => {
  const { container, backend } = await setup();
  const input = container.querySelector<HTMLInputElement>('.accounts__username')!;
  input.value = '  john_alt  ';
  container.querySelector<HTMLFormElement>('.accounts__form')!.dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }),
  );
  await new Promise(resolve => setTimeout(resolve, 0));

  const created = backend.calls.find(call => call.cmd === 'createAccount');
  assert.deepEqual(created?.args, {
    input: { playerId: 'player-1', platform: 'lichess', username: 'john_alt' },
  });
  assert.equal(rows(container).length, 3);
  assert.equal(input.value, '', 'the username field is cleared');
});

test('an empty username is refused before the backend is called', async () => {
  const { container, backend } = await setup();
  container.querySelector<HTMLFormElement>('.accounts__form')!.dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }),
  );
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(backend.calls.filter(call => call.cmd === 'createAccount').length, 0);
  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /username/i);
});

test('a backend refusal is shown to the user', async () => {
  const { container, backend } = await setup();
  backend.createError = 'this lichess account is already linked to Peter';
  container.querySelector<HTMLInputElement>('.accounts__username')!.value = 'john123';
  container.querySelector<HTMLFormElement>('.accounts__form')!.dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }),
  );
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /already linked to Peter/,
  );
});

test('an account can be disabled and enabled again', async () => {
  const { container, backend } = await setup();
  const toggle = rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="toggle"]')!;
  toggle.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const update = backend.calls.find(call => call.cmd === 'updateAccount');
  assert.deepEqual(update?.args, { input: { id: 'acc-1', enabled: false } });
  assert.equal(rows(container)[0]!.querySelector('.accounts__status')?.textContent, 'Disabled');
  assert.equal(
    rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="toggle"]')?.textContent,
    'Enable',
  );
});

const confirmRemovalDialog = (): void => {
  const overlays = [...document.querySelectorAll<HTMLElement>('.cm-overlay')];
  const overlay = overlays.at(-1)!;
  const ok = [...overlay.querySelectorAll<HTMLButtonElement>('button')].find(
    button => button.textContent === 'Remove account',
  );
  assert.ok(ok, 'the second dialog has an explicit remove button');
  ok.click();
};

test('removing an account asks for a mode first, and cancel keeps it', async () => {
  const { container, backend } = await setup();
  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="remove"]')!.click();

  const overlay = document.querySelector<HTMLElement>('.cm-overlay')!;
  assert.ok(overlay, 'the first dialog is shown');
  assert.equal(overlay.querySelector('h3')?.textContent, 'Remove account?');
  assert.ok(overlay.querySelector('[data-action="keep-games"]'));
  assert.ok(overlay.querySelector('[data-action="remove-games"]'));
  assert.equal(backend.calls.filter(call => call.cmd === 'deleteAccount').length, 0);

  overlay.querySelector<HTMLButtonElement>('[data-action="cancel-remove"]')!.click();
  assert.equal(backend.calls.filter(call => call.cmd === 'deleteAccount').length, 0);
  assert.equal(rows(container).length, 2);
});

test('keep-games removal needs the second confirmation and sends the mode', async () => {
  const { container, backend } = await setup();
  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="remove"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-action="keep-games"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const confirmText = document.querySelector<HTMLElement>('.cm-overlay p')?.textContent;
  assert.equal(
    confirmText,
    'Are you sure you want to remove this account and keep its imported games?',
  );
  assert.equal(backend.calls.filter(call => call.cmd === 'deleteAccount').length, 0);

  confirmRemovalDialog();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(backend.called('deleteAccount'), [
    { input: { id: 'acc-1', mode: 'keep_games' } },
  ]);
  assert.equal(rows(container).length, 1);
});

test('remove-games removal needs the second confirmation and sends the mode', async () => {
  const { container, backend } = await setup();
  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="remove"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-action="remove-games"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const confirmText = document.querySelector<HTMLElement>('.cm-overlay p')?.textContent;
  assert.equal(
    confirmText,
    'Are you sure you want to remove this account and remove its imported games?',
  );
  confirmRemovalDialog();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(backend.called('deleteAccount'), [
    { input: { id: 'acc-1', mode: 'remove_games' } },
  ]);
});

test('a failed account deletion surfaces the error and keeps the row', async () => {
  const { container, backend } = await setup();
  backend.deleteError = 'database is locked';
  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="remove"]')!.click();
  document.querySelector<HTMLButtonElement>('[data-action="keep-games"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  confirmRemovalDialog();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /database is locked/);
  assert.equal(rows(container).length, 2);
});

test('account rows no longer offer Verify or Fetch latest', async () => {
  const { container } = await setup();
  const row = rows(container)[0]!;
  assert.equal(row.querySelector('[data-action="verify"]'), null);
  assert.equal(row.querySelector('[data-action="preview"]'), null);
  assert.ok(row.querySelector('[data-action="sync"]'));
});

test('syncing stores games, reports the result and refreshes the row', async () => {
  const { container, backend } = await setup();
  backend.syncReport = {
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
      importedGames: 2,
      duplicateGames: 3,
      failedGames: 0,
      importedIds: ['g1', 'g2'],
      errors: [],
    },
    sync: syncState({
      onlineAccountId: 'acc-1',
      gamesImported: 14,
      syncStatus: 'complete',
      initialImportComplete: true,
      lastSuccessfulSync: 1_788_000_000_000,
    }),
  };

  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const call = backend.calls.find(entry => entry.cmd === 'syncGames');
  assert.deepEqual(call?.args, { input: { accountId: 'acc-1' } });
  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /2 new games/,
  );
  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /3 already known/,
  );
  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /1 page/,
  );
  assert.match(
    rows(container)[0]!.querySelector('.accounts__meta')?.textContent ?? '',
    /14 games/,
    'the row shows the refreshed checkpoint',
  );

  const dialog = document.querySelector<HTMLElement>('.cm-overlay .cm-dialog--wide')!;
  assert.ok(dialog, 'the sync opens a report');
  assert.match(dialog.querySelector('.accounts__report-summary')?.textContent ?? '', /2 new/);
  assert.match(dialog.textContent ?? '', /3 already in the library/);
  assert.match(dialog.textContent ?? '', /The full history has been imported/);
  assert.match(dialog.textContent ?? '', /opponents are never turned into players/);

  dialog.querySelector<HTMLButtonElement>('[data-action="close-report"]')!.click();
  assert.equal(document.querySelector('.cm-overlay'), null, 'Close dismisses the report');
});

test('an unfinished history says it will continue from the checkpoint', async () => {
  const { container, backend } = await setup();
  backend.syncReport = {
    accountId: 'acc-1',
    platform: 'lichess',
    username: 'john123',
    platformUserId: 'john123',
    fetchedGames: 500,
    pages: 1,
    resumed: false,
    mode: 'normal',
    backfillLimit: null,
    import: {
      totalGames: 500,
      importedGames: 500,
      duplicateGames: 0,
      failedGames: 0,
      importedIds: [],
      errors: [],
    },
    sync: syncState({
      onlineAccountId: 'acc-1',
      gamesImported: 512,
      syncStatus: 'running',
      providerCursor: '1788000123',
      initialImportComplete: false,
    }),
  };

  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /more history to import/,
  );
  const dialog = document.querySelector<HTMLElement>('.cm-overlay .cm-dialog--wide')!;
  assert.match(dialog.textContent ?? '', /not finished/);
  assert.match(dialog.textContent ?? '', /continue from the saved checkpoint/);
  dialog.querySelector<HTMLButtonElement>('[data-action="close-report"]')!.click();
});

test('a running sync streams page progress into the notice', async () => {
  const backend = new FakeApi();
  backend.accounts = [
    { ...account(), sync: syncState({ gamesImported: 12, syncStatus: 'complete' }) },
  ];
  backend.syncReport = {
    accountId: 'acc-1',
    platform: 'lichess',
    username: 'john123',
    platformUserId: 'john123',
    fetchedGames: 1000,
    pages: 2,
    resumed: true,
    mode: 'normal',
    backfillLimit: null,
    import: {
      totalGames: 1000,
      importedGames: 990,
      duplicateGames: 10,
      failedGames: 0,
      importedIds: [],
      errors: [],
    },
    sync: syncState({
      onlineAccountId: 'acc-1',
      gamesImported: 1002,
      syncStatus: 'complete',
      initialImportComplete: true,
    }),
  };

  let emit: ((progress: OnlineSyncProgressEvent) => void) | null = null;
  let released = false;
  const api: OnlineApi = {
    ...backend.api,
    syncGames: async input => {
      await new Promise<void>(resolve => {
        const wait = (): void => {
          if (released) resolve();
          else setTimeout(wait, 0);
        };
        wait();
      });
      return backend.api.syncGames(input);
    },
  };

  const container = document.createElement('div');
  document.body.append(container);
  const view = initOnlineAccountsView(container, {
    api,
    listenProgress: async handler => {
      emit = handler;
      return () => {
        emit = null;
      };
    },
  });
  await view.setScope('player-1', 'John');

  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  emit!({
    accountId: 'acc-1',
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
    phase: 'importing',
    page: 2,
    pages: 2,
    fetchedGames: 1000,
    importedGames: 990,
    duplicateGames: 10,
    finished: false,
    resumed: true,
    message: null,
  });
  assert.match(
    container.querySelector('.accounts__error')?.textContent ?? '',
    /Syncing Lichess · 2 pages · 990 new games, 10 already known/,
  );

  released = true;
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(emit, null, 'the progress subscription is released');
  const dialog = document.querySelector<HTMLElement>('.cm-overlay .cm-dialog--wide')!;
  assert.ok(dialog);
  assert.match(dialog.textContent ?? '', /resumed/);
  dialog.querySelector<HTMLButtonElement>('[data-action="close-report"]')!.click();
});

test('a player-level run streams into the account row and reloads on completion', async () => {
  const { container, backend, view } = await setup();
  const row = (): HTMLElement => rows(container)[0]!;
  const status = (): string | null =>
    row().querySelector('.accounts__status')?.textContent ?? null;
  const meta = (): string => row().querySelector('.accounts__meta')?.textContent ?? '';

  const progress = (
    overrides: Partial<OnlineSyncProgressEvent> = {},
  ): OnlineSyncProgressEvent => ({
    accountId: 'acc-1',
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
    phase: 'importing',
    page: 2,
    pages: 3,
    fetchedGames: 700,
    importedGames: 5,
    duplicateGames: 1,
    finished: false,
    resumed: false,
    ...overrides,
    message: overrides.message ?? null,
  });

  const lists = backend.called('listAccounts').length;
  view.applyProgress(progress());
  assert.equal(status(), 'Syncing…');
  assert.match(meta(), /Syncing · 3 pages · 5 new games, 1 already known…/);
  assert.equal(
    backend.called('listAccounts').length,
    lists,
    'a page does not reload the list',
  );

  // The database is authoritative when the account ends.
  backend.accounts[0]!.sync = syncState({ gamesImported: 17, syncStatus: 'complete' });
  view.applyProgress(progress({ phase: 'done', finished: true }));
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(backend.called('listAccounts').length, lists + 1);
  assert.equal(status(), 'Up to date');
  assert.match(meta(), /17 games/);
});

test('progress updates the matching row in place instead of rebuilding the list', async () => {
  const { container, view } = await setup();
  const row = rows(container)[0]!;
  const meta = row.querySelector<HTMLElement>('.accounts__meta')!;

  view.applyProgress({
    accountId: 'acc-1',
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
    phase: 'importing',
    page: 1,
    pages: 1,
    fetchedGames: 20,
    importedGames: 7,
    duplicateGames: 0,
    finished: false,
    resumed: false,
    message: null,
  });

  assert.equal(rows(container)[0], row, 'the row element survives progress');
  assert.equal(
    row.querySelector<HTMLElement>('.accounts__meta'),
    meta,
    'the live text node is updated in place',
  );
  assert.match(meta.textContent ?? '', /7 new games/);
});

test('a player-level failure marks the row failed and shows the reason', async () => {
  const { container, backend, view } = await setup();
  backend.accounts[0]!.sync = syncState({ syncStatus: 'error', lastError: 'rate limited' });

  view.applyProgress({
    accountId: 'acc-1',
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
    phase: 'error',
    page: 0,
    pages: 0,
    fetchedGames: 0,
    importedGames: 0,
    duplicateGames: 0,
    finished: false,
    resumed: false,
    message: 'rate limited',
  });
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(rows(container)[0]!.querySelector('.accounts__status')?.textContent, 'Failed');
  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /rate limited/);
});

test('a player-level event for an account outside the view is ignored', async () => {
  const { container, view } = await setup();
  const before = container.querySelector('.accounts__list')?.textContent;

  view.applyProgress({
    accountId: 'some-other-account',
    playerId: 'player-2',
    platform: 'chesscom',
    username: 'someone',
    phase: 'importing',
    page: 1,
    pages: 1,
    fetchedGames: 1,
    importedGames: 1,
    duplicateGames: 0,
    finished: false,
    resumed: false,
    message: null,
  });

  assert.equal(container.querySelector('.accounts__list')?.textContent, before);
});

test('a sync that only finds known games says nothing new was stored', async () => {
  const { container, backend } = await setup();
  backend.syncReport = {
    accountId: 'acc-1',
    platform: 'lichess',
    username: 'john123',
    platformUserId: 'john123',
    fetchedGames: 4,
    pages: 1,
    resumed: false,
    mode: 'normal',
    backfillLimit: null,
    import: {
      totalGames: 4,
      importedGames: 0,
      duplicateGames: 4,
      failedGames: 0,
      importedIds: [],
      errors: [],
    },
    sync: syncState({
      onlineAccountId: 'acc-1',
      gamesImported: 12,
      syncStatus: 'complete',
      initialImportComplete: true,
    }),
  };

  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  const dialog = document.querySelector<HTMLElement>('.cm-overlay .cm-dialog--wide')!;
  assert.match(dialog.textContent ?? '', /Every fetched game is already in the library/);
  dialog.querySelector<HTMLButtonElement>('[data-action="close-report"]')!.click();
});

test('a failed sync reports the platform error instead of opening a report', async () => {
  const { container, backend } = await setup();
  backend.syncError = 'Lichess rate limit reached; try again in 42 seconds';

  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /rate limit/);
  assert.equal(document.querySelector('.cm-overlay'), null, 'no report for a failed run');
  assert.equal(
    rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="sync"]')?.disabled,
    false,
    'the action is available again',
  );
});

test('the per-account history limit is saved as configuration only', async () => {
  const { container, backend } = await setup();
  const row = rows(container)[0]!;
  const select = row.querySelector<HTMLSelectElement>('[data-action="initial-limit"]')!;
  assert.equal(select.value, '10000', 'the recommended default is selected');

  select.value = '1000';
  select.dispatchEvent(new dom.window.Event('change'));
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(backend.called('updateAccount').at(-1), {
    input: { id: 'acc-1', initialHistoricalLimit: 1000 },
  });
  assert.equal(backend.accounts[0]!.initialHistoricalLimit, 1000);
  assert.equal(backend.called('syncGames').length, 0, 'saving a limit imports nothing');
  assert.equal(backend.called('startAccountTask').length, 0);
  assert.equal(backend.called('startBackfillTask').length, 0);
});

test('a custom history limit is validated before it is saved', async () => {
  const { container, backend } = await setup();
  const row = rows(container)[0]!;
  const select = row.querySelector<HTMLSelectElement>('[data-action="initial-limit"]')!;
  const custom = row.querySelector<HTMLInputElement>('.accounts__limit-custom')!;
  const save = row.querySelector<HTMLButtonElement>('[data-action="save-limit"]')!;

  select.value = 'custom';
  select.dispatchEvent(new dom.window.Event('change'));
  custom.value = '0';
  save.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(backend.called('updateAccount').length, 0);
  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /positive/);

  custom.value = '725';
  save.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(backend.called('updateAccount').at(-1), {
    input: { id: 'acc-1', initialHistoricalLimit: 725 },
  });
  assert.equal(backend.accounts[0]!.initialHistoricalLimit, 725);
});

test('Import older games starts an independent backfill task', async () => {
  const { container, backend } = await setup();
  const row = rows(container)[0]!;
  const select = row.querySelector<HTMLSelectElement>('[data-action="backfill-limit"]')!;
  select.value = '5000';
  row.querySelector<HTMLButtonElement>('[data-action="backfill"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.deepEqual(backend.called('startBackfillTask'), [
    { input: { accountId: 'acc-1', limit: 5_000 } },
  ]);
  assert.equal(backend.called('startAccountTask').length, 0);
  assert.equal(select.value, '', 'the choice resets after the task is accepted');
  const notice = container.querySelector<HTMLElement>('.accounts__error')!;
  assert.equal(notice.dataset.kind, 'ok');
  assert.match(notice.textContent ?? '', /older-game import started.*task-backfill-1/);
});

test('Import older games requires a choice', async () => {
  const { container, backend } = await setup();
  rows(container)[0]!.querySelector<HTMLButtonElement>('[data-action="backfill"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(backend.called('startBackfillTask').length, 0);
  assert.match(container.querySelector('.accounts__error')?.textContent ?? '', /Choose how many/);
});

test('the standalone manager lists every account and closes again', async () => {
  const backend = new FakeApi();
  backend.accounts = [
    { ...account(), sync: syncState() },
    { ...account({ id: 'acc-2', playerId: 'player-2' }), sync: syncState({ onlineAccountId: 'acc-2' }) },
  ];
  const players: PlayerOption[] = [
    { id: 'player-1', name: 'John' },
    { id: 'player-2', name: 'Peter' },
  ];

  const close = openOnlineAccountsDialog({
    api: backend.api,
    listPlayers: async () => players,
  });
  await new Promise(resolve => setTimeout(resolve, 0));

  const dialog = document.querySelector<HTMLElement>('.cm-overlay .accounts')!;
  assert.ok(dialog, 'the manager opens a dialog');
  assert.equal(dialog.querySelectorAll('.accounts__item').length, 2);
  assert.equal(dialog.querySelectorAll('.accounts__player option').length, 2);

  dom.window.document.dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  assert.equal(document.querySelector('.cm-overlay'), null, 'Escape closes the manager');
  close();
});
