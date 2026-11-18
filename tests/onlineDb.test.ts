// Online accounts: the typed command surface and its wire format.
//
// The wrapper is exercised through a fake backend (like the library tests),
// and the command names are checked against the Rust side: every command the
// frontend calls must exist in BOTH registrations — `tauri::generate_handler!`
// (desktop) and the `web.rs` dispatch (browser). A command that exists in
// only one of them works in one build and 404s in the other.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  createOnlineApi,
  listenSyncProgress,
  listenSyncTasks,
  SYNC_EVENT,
  SYNC_TASK_EVENT,
  type OnlineAccount,
  type OnlineAccountWithState,
  type OnlineGamesSyncReport,
  type OnlineImportReport,
  type OnlineSyncProgressEvent,
  type OnlineSyncState,
  type SyncTaskStatus,
} from '../src/onlineDb';

const COMMANDS = [
  'db_online_account_create',
  'db_online_account_list',
  'db_online_account_get',
  'db_online_account_update',
  'db_online_account_delete',
  'db_online_account_sync_state',
  'db_online_account_sync_state_update',
  'db_online_games_import',
  'db_online_account_verify',
  'db_online_games_preview',
  'db_online_games_sync',
  'db_online_player_sync',
  'db_online_sync_cancel',
  'db_online_sync_start_account',
  'db_online_sync_start_backfill',
  'db_online_sync_start_player',
  'db_online_sync_task_status',
  'db_online_sync_task_list',
  'db_online_sync_task_cancel',
];

const ACCOUNT: OnlineAccount = {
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
};

const SYNC: OnlineSyncState = {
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
  updatedAt: 3,
};

const WITH_STATE: OnlineAccountWithState = { ...ACCOUNT, sync: SYNC };

const TASK: SyncTaskStatus = {
  taskId: 'account-1-1',
  kind: 'account',
  accountId: 'acc-1',
  playerId: null,
  mode: 'normal',
  status: 'downloading',
  progress: {
    stage: 'downloading',
    rawStage: 'receiving',
    pages: 2,
    fetchedGames: 1000,
    processedGames: 900,
    importedGames: 5,
    duplicateGames: 1,
    failedGames: 0,
    message: null,
  },
  createdAt: 10,
  startedAt: 11,
  finishedAt: null,
  error: null,
  report: null,
  playerReport: null,
  childTaskIds: [],
};

// --- fake backend ----------------------------------------------------------

class FakeBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  report: OnlineImportReport = {
    totalGames: 0,
    importedGames: 0,
    duplicateGames: 0,
    failedGames: 0,
    importedIds: [],
    errors: [],
  };

  readonly invoke = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    this.calls.push({ cmd, args });
    if (cmd === 'db_online_account_list' || cmd === 'db_online_account_get') {
      return [WITH_STATE] as unknown as T;
    }
    if (cmd === 'db_online_account_create' || cmd === 'db_online_account_update') {
      return ACCOUNT as unknown as T;
    }
    if (cmd === 'db_online_account_sync_state' || cmd === 'db_online_account_sync_state_update') {
      return SYNC as unknown as T;
    }
    if (cmd === 'db_online_games_import') {
      return this.report as unknown as T;
    }
    if (cmd === 'db_online_sync_cancel') {
      return true as unknown as T;
    }
    if (cmd === 'db_online_account_verify') {
      return {
        platform: 'lichess',
        username: 'john123',
        platformUserId: 'john123',
      } as unknown as T;
    }
    if (cmd === 'db_online_games_preview') {
      return {
        accountId: 'acc-1',
        platform: 'lichess',
        username: 'john123',
        platformUserId: 'john123',
        since: null,
        until: null,
        games: [],
      } as unknown as T;
    }
    if (cmd === 'db_online_games_sync') {
      const report: OnlineGamesSyncReport = {
        accountId: 'acc-1',
        platform: 'lichess',
        username: 'john123',
        platformUserId: 'john123',
        fetchedGames: 0,
        pages: 0,
        resumed: false,
        mode: 'normal',
        backfillLimit: null,
        import: this.report,
        sync: SYNC,
      };
      return report as unknown as T;
    }
    if (cmd === 'db_online_player_sync') {
      const input = args.input as { playerId: string };
      return {
        playerId: input.playerId,
        accounts: [
          {
            accountId: 'acc-1',
            platform: 'lichess',
            username: 'john123',
            report: {
              accountId: 'acc-1',
              platform: 'lichess',
              username: 'john123',
              platformUserId: 'john123',
              fetchedGames: 0,
              pages: 0,
              resumed: false,
              mode: 'normal',
              backfillLimit: null,
              import: this.report,
              sync: SYNC,
            },
            error: null,
          },
        ],
      } as unknown as T;
    }
    if (
      cmd === 'db_online_sync_start_account' ||
      cmd === 'db_online_sync_start_backfill' ||
      cmd === 'db_online_sync_start_player'
    ) {
      return {
        taskId: 'account-1-1',
        kind: cmd === 'db_online_sync_start_player' ? 'player' : 'account',
        accountId: cmd === 'db_online_sync_start_player' ? null : 'acc-1',
        playerId: cmd === 'db_online_sync_start_player' ? 'player-1' : null,
        mode: cmd === 'db_online_sync_start_backfill' ? 'backfill' : 'normal',
      } as unknown as T;
    }
    if (cmd === 'db_online_sync_task_status') return TASK as unknown as T;
    if (cmd === 'db_online_sync_task_list') return [TASK] as unknown as T;
    if (cmd === 'db_online_sync_task_cancel') return true as unknown as T;
    return undefined as T;
  };
}

test('every account command is sent with the documented payload', async () => {
  const backend = new FakeBackend();
  const api = createOnlineApi(backend.invoke);

  await api.createAccount({
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
  });
  await api.listAccounts('player-1');
  await api.listAccounts();
  await api.getAccount('acc-1');
  await api.updateAccount({ id: 'acc-1', enabled: false });
  await api.deleteAccount({ id: 'acc-1', mode: 'keep_games' });
  await api.getSyncState('acc-1');
  await api.updateSyncState({ accountId: 'acc-1', syncStatus: 'running' });
  await api.importGames({
    accountId: 'acc-1',
    games: [{ externalGameId: 'abc123', pgn: '1. e4 e5 1-0' }],
  });
  await api.verifyAccount({ platform: 'lichess', username: 'john123' });
  await api.previewGames({ accountId: 'acc-1', max: 5 });
  await api.syncGames({ accountId: 'acc-1' });
  await api.syncPlayer({ playerId: 'player-1' });
  await api.cancelSync('acc-1');
  await api.startAccountTask({ accountId: 'acc-1' });
  await api.startBackfillTask({ accountId: 'acc-1', limit: 5_000 });
  await api.startPlayerTask({ playerId: 'player-1' });
  await api.taskStatus('account-1-1');
  await api.listTasks();
  await api.cancelTask('account-1-1');

  assert.deepEqual(
    [...new Set(backend.calls.map(call => call.cmd))],
    COMMANDS,
  );
  assert.deepEqual(backend.calls[0]!.args, {
    input: { playerId: 'player-1', platform: 'lichess', username: 'john123' },
  });
  assert.deepEqual(backend.calls[1]!.args, { playerId: 'player-1' });
  assert.deepEqual(backend.calls[2]!.args, { playerId: null });
  assert.deepEqual(backend.calls[3]!.args, { id: 'acc-1' });
  assert.deepEqual(backend.calls[4]!.args, { input: { id: 'acc-1', enabled: false } });
  assert.deepEqual(backend.calls[5]!.args, {
    input: { id: 'acc-1', mode: 'keep_games' },
  });
  assert.deepEqual(backend.calls[6]!.args, { accountId: 'acc-1' });
  assert.deepEqual(backend.calls[7]!.args, {
    input: { accountId: 'acc-1', syncStatus: 'running' },
  });
  assert.deepEqual(backend.calls[8]!.args, {
    input: {
      accountId: 'acc-1',
      games: [{ externalGameId: 'abc123', pgn: '1. e4 e5 1-0' }],
    },
  });
  assert.deepEqual(backend.calls[9]!.args, {
    input: { platform: 'lichess', username: 'john123' },
  });
  assert.deepEqual(backend.calls[10]!.args, {
    input: { accountId: 'acc-1', max: 5 },
  });
  assert.deepEqual(backend.calls[11]!.args, {
    input: { accountId: 'acc-1' },
  });
  assert.deepEqual(backend.calls[12]!.args, {
    input: { playerId: 'player-1' },
  });
  assert.deepEqual(backend.calls[13]!.args, { accountId: 'acc-1' });
  assert.deepEqual(backend.calls[14]!.args, { input: { accountId: 'acc-1' } });
  assert.deepEqual(backend.calls[15]!.args, {
    input: { accountId: 'acc-1', limit: 5_000 },
  });
  assert.deepEqual(backend.calls[16]!.args, { input: { playerId: 'player-1' } });
  assert.deepEqual(backend.calls[17]!.args, { taskId: 'account-1-1' });
  assert.deepEqual(backend.calls[18]!.args, {});
  assert.deepEqual(backend.calls[19]!.args, { taskId: 'account-1-1' });
});

test('the import report comes back with its counters', async () => {
  const backend = new FakeBackend();
  backend.report = {
    totalGames: 3,
    importedGames: 2,
    duplicateGames: 1,
    failedGames: 0,
    importedIds: ['g1', 'g2'],
    errors: [],
  };
  const api = createOnlineApi(backend.invoke);
  const report = await api.importGames({ accountId: 'acc-1', games: [] });
  assert.equal(report.importedGames, 2);
  assert.equal(report.duplicateGames, 1);
  assert.deepEqual(report.importedIds, ['g1', 'g2']);
});

test('a player-level run comes back with one outcome per account', async () => {
  const backend = new FakeBackend();
  const api = createOnlineApi(backend.invoke);
  const report = await api.syncPlayer({ playerId: 'player-1' });

  assert.equal(report.playerId, 'player-1');
  assert.equal(report.accounts.length, 1);
  assert.equal(report.accounts[0]!.accountId, 'acc-1');
  assert.equal(report.accounts[0]!.error, null);
  assert.ok(report.accounts[0]!.report);
});

test('sync progress is unwrapped from the documented event', async () => {
  const progress: OnlineSyncProgressEvent = {
    accountId: 'acc-1',
    playerId: 'player-1',
    platform: 'lichess',
    username: 'john123',
    phase: 'importing',
    page: 2,
    pages: 2,
    fetchedGames: 1000,
    importedGames: 980,
    duplicateGames: 20,
    finished: false,
    resumed: true,
    message: null,
  };
  const received: OnlineSyncProgressEvent[] = [];
  let registered: {
    event: string;
    handler: (event: { payload: OnlineSyncProgressEvent }) => void;
  } | null = null;
  let unsubscribed = false;

  const unlisten = await listenSyncProgress(
    event => received.push(event),
    async (event, handler) => {
      registered = { event, handler };
      return () => {
        unsubscribed = true;
      };
    },
  );

  assert.equal(registered!.event, SYNC_EVENT);
  registered!.handler({ payload: progress });
  assert.deepEqual(received, [progress]);

  unlisten();
  assert.equal(unsubscribed, true);
});

test('sync progress is a no-op without an event transport', async () => {
  const unlisten = await listenSyncProgress(() => {
    throw new Error('no progress event should arrive');
  });
  assert.equal(typeof unlisten, 'function');
  unlisten();
});

test('background tasks can be started, polled and cancelled by id', async () => {
  const backend = new FakeBackend();
  const api = createOnlineApi(backend.invoke);

  const receipt = await api.startAccountTask({ accountId: 'acc-1' });
  assert.equal(receipt.taskId, 'account-1-1');
  assert.equal(receipt.kind, 'account');

  const status = await api.taskStatus(receipt.taskId);
  assert.equal(status?.status, 'downloading');
  assert.equal(status?.progress.processedGames, 900);
  assert.equal((await api.listTasks()).length, 1);
  assert.equal(await api.cancelTask(receipt.taskId), true);

  const player = await api.startPlayerTask({ playerId: 'player-1' });
  assert.equal(player.kind, 'player');
  assert.equal(player.playerId, 'player-1');
});

test('task events are unwrapped and are independent of progress listeners', async () => {
  const received: SyncTaskStatus[] = [];
  let registered: {
    event: string;
    handler: (event: { payload: SyncTaskStatus }) => void;
  } | null = null;
  let unsubscribed = false;

  const unlisten = await listenSyncTasks(
    task => received.push(task),
    async (event, handler) => {
      registered = { event, handler };
      return () => {
        unsubscribed = true;
      };
    },
  );

  assert.equal(registered!.event, SYNC_TASK_EVENT);
  registered!.handler({ payload: TASK });
  assert.deepEqual(received, [TASK]);
  unlisten();
  assert.equal(unsubscribed, true);
});

test('task event subscription is a no-op without an event transport', async () => {
  const unlisten = await listenSyncTasks(() => {
    throw new Error('no task event should arrive');
  });
  assert.equal(typeof unlisten, 'function');
  unlisten();
});

test('every command is registered in the desktop and the browser build', () => {
  const main = readFileSync(join(process.cwd(), 'src-tauri/src/main.rs'), 'utf8');
  const web = readFileSync(join(process.cwd(), 'src-tauri/src/web.rs'), 'utf8');
  for (const command of COMMANDS) {
    assert.match(main, new RegExp(`db::${command}\\b`), `${command} missing in main.rs`);
    assert.match(web, new RegExp(`"${command}"`), `${command} missing in web.rs`);
  }
});
