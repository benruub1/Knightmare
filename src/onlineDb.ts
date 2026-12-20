// Online accounts: the online identities (Lichess, Chess.com) linked to
// existing players.
//
// An account is never a player. It carries no games of its own and never
// appears in the player list; it only says "this player's games live over
// there, under this username". A player may have several accounts, even
// several on the same platform, and each account keeps its own
// synchronisation history.
//
// The transport is the same bridge the rest of the app uses (Tauri IPC in
// the desktop app, HTTP in the browser), so this wrapper works in both
// builds. The UI lives in its own module (Milestone 3); this file is only
// the typed command surface.

import { hasTauriRuntime, invoke, listen } from './bridge';
import type { UnlistenFn } from './bridge';
import type { Invoke } from './libraryDb';

export type OnlinePlatform = 'lichess' | 'chesscom';

export type SyncStatus = 'idle' | 'running' | 'complete' | 'partial' | 'error';

/** Normal sync owns the newest-game checkpoint; backfill owns the oldest one. */
export type SyncMode = 'normal' | 'backfill';

/** Explicit game-retention policy when an online account is removed. */
export type OnlineAccountDeleteMode = 'keep_games' | 'remove_games';

export interface OnlineAccountDeleteInput {
  id: string;
  mode: OnlineAccountDeleteMode;
}

/** Recommended first-run history sizes. `-1` means the whole history. */
export const INITIAL_LIMIT_PRESETS = [1_000, 5_000, 10_000, 25_000, -1] as const;
/** Older-game backfill choices. `-1` means all remaining games. */
export const BACKFILL_LIMIT_PRESETS = [1_000, 5_000, 10_000, -1] as const;
export const DEFAULT_INITIAL_HISTORICAL_LIMIT = 10_000;

export interface OnlineAccount {
  id: string;
  playerId: string;
  platform: OnlinePlatform;
  username: string;
  /** Lower-cased username — the form the unique index compares. */
  usernameNorm: string;
  /** Stable provider id (Lichess user id, Chess.com numeric player id), when known. */
  platformUserId: string | null;
  enabled: boolean;
  /** How much history a normal first run imports. `-1` means all games. */
  initialHistoricalLimit: number;
  createdAt: number;
  modifiedAt: number;
}

/** Where one account's synchronisation stopped, and how it went. */
export interface OnlineSyncState {
  onlineAccountId: string;
  /** Epoch milliseconds of the last run that finished without error. */
  lastSuccessfulSync: number | null;
  /** Newest game timestamp seen (epoch seconds) — the incremental cursor. */
  latestGameTimestamp: number | null;
  /** Provider-specific checkpoint (e.g. the last processed archive month). */
  providerCursor: string | null;
  /** False while the historical import is still running. */
  initialImportComplete: boolean;
  /** True once the configured initial limit (or the whole history) was scanned. */
  initialLimitComplete: boolean;
  /** Games scanned toward the configured initial limit. */
  initialLimitProgress: number;
  /** Oldest committed game (epoch seconds) — the backfill boundary. */
  oldestGameTimestamp: number | null;
  /** Provider-specific oldest checkpoint (a `YYYY-MM` month on Chess.com). */
  oldestProviderCursor: string | null;
  /** True when the provider has no older games left. */
  oldestBackfillComplete: boolean;
  /** True while a backfill is in progress or was interrupted. */
  backfillActive: boolean;
  /** Target of the current or last backfill (`-1` = all remaining). */
  backfillTarget: number | null;
  /** Older games committed toward `backfillTarget`. */
  backfillProgress: number;
  syncStatus: SyncStatus;
  lastError: string | null;
  gamesImported: number;
  updatedAt: number;
}

export interface OnlineAccountWithState extends OnlineAccount {
  sync: OnlineSyncState;
}

/** The provider's canonical answer to "who is this account?". */
export interface OnlineAccountIdentity {
  platform: OnlinePlatform;
  username: string;
  /** Stable provider identifier (Lichess user id, Chess.com numeric player id). */
  platformUserId: string;
}

export interface OnlineAccountVerifyInput {
  platform: OnlinePlatform;
  username: string;
}

/** Fetch one page of an account's games for preview. Nothing is imported. */
export interface OnlineGamesFetchInput {
  accountId: string;
  /** Epoch seconds. */
  since?: number | null;
  /** Epoch seconds. */
  until?: number | null;
  /** Small preview; the backend caps it. */
  max?: number | null;
}

export interface OnlineGamesPreview {
  accountId: string;
  platform: OnlinePlatform;
  username: string;
  platformUserId: string | null;
  since: number | null;
  until: number | null;
  /** Already converted to the game import shape, but not stored. */
  games: OnlineGameInput[];
}

export interface OnlineAccountCreateInput {
  playerId: string;
  platform: OnlinePlatform;
  username: string;
  platformUserId?: string | null;
  /** Defaults to 10,000 games; `-1` imports the whole history. */
  initialHistoricalLimit?: number;
}

export interface OnlineAccountUpdateInput {
  id: string;
  /** `null` clears the username (the backend rejects an empty one). */
  username?: string | null;
  platformUserId?: string | null;
  enabled?: boolean;
  /** Changing the limit never imports, deletes or moves a checkpoint. */
  initialHistoricalLimit?: number;
}

export interface OnlineSyncStateUpdateInput {
  accountId: string;
  lastSuccessfulSync?: number | null;
  latestGameTimestamp?: number | null;
  providerCursor?: string | null;
  initialImportComplete?: boolean;
  initialLimitComplete?: boolean;
  initialLimitProgress?: number;
  oldestGameTimestamp?: number | null;
  oldestProviderCursor?: string | null;
  oldestBackfillComplete?: boolean;
  backfillActive?: boolean;
  backfillTarget?: number | null;
  backfillProgress?: number;
  syncStatus?: SyncStatus;
  lastError?: string | null;
  gamesImported?: number;
}

/** One game fetched from a platform, normalised but not yet stored. */
export interface OnlineGameInput {
  externalGameId: string;
  /** A complete PGN document (headers + movetext). */
  pgn: string;
  whiteName?: string | null;
  blackName?: string | null;
  /** Which side the account owner played; the opponent is never linked. */
  ownerSide?: 'white' | 'black' | null;
  /** Epoch seconds the game was played. */
  playedAt?: number | null;
  /** Provider-reported variant key hint (backend validates it). */
  variant?: string | null;
}

export interface OnlineGameImportInput {
  accountId: string;
  games: OnlineGameInput[];
  collectionId?: string | null;
  /** Stored in `games.source`; defaults to `<platform>:<username>`. */
  source?: string | null;
}

export interface OnlineImportReport {
  totalGames: number;
  importedGames: number;
  duplicateGames: number;
  failedGames: number;
  importedIds: string[];
  errors: { index: number; error: string }[];
}

/** Fetch a window from an account's platform and import it in one call. */
export interface OnlineGamesSyncInput {
  accountId: string;
  /** Explicit lower bound (epoch seconds); overrides the checkpoint. */
  since?: number | null;
  /** Epoch seconds. */
  until?: number | null;
  /** Games per page. Defaults to 500; the backend caps it at 1000. */
  max?: number | null;
  collectionId?: string | null;
  source?: string | null;
  /** Defaults to `normal`; player-level runs are always normal. */
  mode?: SyncMode;
  /** Selected only for a backfill: 1,000 / 5,000 / 10,000 or `-1`. */
  backfillLimit?: number;
}

/** Start an independent “Import older games” backfill. */
export interface OnlineBackfillInput {
  accountId: string;
  /** 1,000 / 5,000 / 10,000 older games, or `-1` for all remaining. */
  limit: number;
}

/** What a synchronisation run did, plus the checkpoint afterwards. */
export interface OnlineGamesSyncReport {
  accountId: string;
  platform: OnlinePlatform;
  username: string;
  platformUserId: string;
  /** Games returned by the platform, including duplicates. */
  fetchedGames: number;
  /** Pages fetched in this run (boundary repeats included). */
  pages: number;
  /** True when the run continued an interrupted history import. */
  resumed: boolean;
  /** `normal` or `backfill`. */
  mode: SyncMode;
  /** The selected older-game limit, when this was a backfill. */
  backfillLimit: number | null;
  import: OnlineImportReport;
  sync: OnlineSyncState;
}

/** Run the synchronisation of every enabled account of one player. */
export interface OnlinePlayerSyncInput {
  playerId: string;
}

/** What happened to one account in a player-level run. */
export interface OnlinePlayerSyncOutcome {
  accountId: string;
  platform: OnlinePlatform;
  username: string;
  /** The run's report, or null when the account failed. */
  report: OnlineGamesSyncReport | null;
  /** The failure message, or null when the account succeeded. */
  error: string | null;
}

/**
 * Outcome of a player-level run. Only the player's enabled accounts appear,
 * in account-list order; one account's failure does not stop the others.
 */
export interface OnlinePlayerSyncReport {
  playerId: string;
  accounts: OnlinePlayerSyncOutcome[];
}

/** Kinds of background task accepted by the task manager. */
export type SyncTaskKind = 'account' | 'player';

/** Compact lifecycle states shown by the global progress indicator. */
export type SyncTaskState =
  | 'waiting'
  | 'connecting'
  | 'downloading'
  | 'processing'
  | 'saving'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Receipt returned as soon as a background task is accepted. */
export interface SyncTaskReceipt {
  taskId: string;
  kind: SyncTaskKind;
  accountId: string | null;
  playerId: string | null;
  /** `normal` or `backfill`. */
  mode: SyncMode;
}

/** Pollable counters for one task. No percentage is computed or invented. */
export interface SyncTaskProgress {
  stage: SyncTaskState;
  /** Provider/retrieval stage for diagnostics, e.g. `saving_batch`. */
  rawStage: string | null;
  pages: number;
  fetchedGames: number;
  processedGames: number;
  importedGames: number;
  duplicateGames: number;
  failedGames: number;
  message: string | null;
}

/** Pollable state of one background synchronisation. */
export interface SyncTaskStatus {
  taskId: string;
  kind: SyncTaskKind;
  accountId: string | null;
  playerId: string | null;
  /** `normal` or `backfill`. */
  mode: SyncMode;
  status: SyncTaskState;
  progress: SyncTaskProgress;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  /** Present when an account task finished successfully. */
  report: OnlineGamesSyncReport | null;
  /** Present when a player task finished; one outcome per account. */
  playerReport: OnlinePlayerSyncReport | null;
  /** Child account task ids of a player task, in run order. */
  childTaskIds: string[];
}

/** Retrieval measurements attached to the terminal sync progress event. */
export interface OnlineSyncMetrics {
  connectMs: number;
  firstGameMs: number | null;
  downloadMs: number;
  parseMs: number;
  insertMs: number;
  totalMs: number;
  peakBufferBytes: number;
  requests: number;
}

/** Progress emitted while an account is synchronising. */
export interface OnlineSyncProgressEvent {
  accountId: string;
  playerId: string;
  platform: OnlinePlatform;
  username: string;
  /** `importing` after each page, `done` at the end, `error` on failure. */
  phase: 'importing' | 'done' | 'error';
  /** Finer retrieval stage; absent on events from older app versions. */
  stage?: string;
  /** 1-based page number in this run; 0 for an error before any page. */
  page: number;
  pages: number;
  /** Games received from the provider, including malformed records. */
  fetchedGames: number;
  /** Games parsed and handed to the importer. */
  processedGames?: number;
  importedGames: number;
  duplicateGames: number;
  /** The scan reached the end of the window. */
  finished: boolean;
  /** This run continued an interrupted history import. */
  resumed: boolean;
  /** Error text for `phase: 'error'`; null otherwise. */
  message: string | null;
  /** Present on the terminal event of a streaming run. */
  metrics?: OnlineSyncMetrics | null;
}

/** The event name the backend emits during synchronisation. */
export const SYNC_EVENT = 'online://sync';

/** A listener seam with the same shape as the bridge's `listen`. */
export type SyncProgressListener = (
  event: string,
  handler: (event: { payload: OnlineSyncProgressEvent }) => void,
) => Promise<UnlistenFn>;

/**
 * Subscribe to synchronisation progress. Outside the desktop app and outside
 * a browser with `EventSource`, this is a no-op: views and tests that do not
 * need progress must still work without an event transport.
 */
export async function listenSyncProgress(
  handler: (progress: OnlineSyncProgressEvent) => void,
  listener?: SyncProgressListener,
): Promise<UnlistenFn> {
  if (!listener) {
    // The default transport needs either Tauri IPC or a browser with
    // Server-Sent Events. Everywhere else (node tests, embedded hosts) the
    // subscription is a no-op rather than an exception.
    if (!hasTauriRuntime() && typeof EventSource === 'undefined') {
      return () => {};
    }
    listener = listen as SyncProgressListener;
  }
  return listener(SYNC_EVENT, event => handler(event.payload));
}

/** The event name the backend emits when a background task changes. */
export const SYNC_TASK_EVENT = 'online://sync-task';

export type SyncTaskListener = (
  event: string,
  handler: (event: { payload: SyncTaskStatus }) => void,
) => Promise<UnlistenFn>;

/**
 * Subscribe to background task changes. The subscription is transport-only:
 * closing a listener never cancels a task, and tasks continue across views.
 */
export async function listenSyncTasks(
  handler: (task: SyncTaskStatus) => void,
  listener?: SyncTaskListener,
): Promise<UnlistenFn> {
  if (!listener) {
    if (!hasTauriRuntime() && typeof EventSource === 'undefined') {
      return () => {};
    }
    listener = listen as SyncTaskListener;
  }
  return listener(SYNC_TASK_EVENT, event => handler(event.payload));
}

export interface OnlineApi {
  /** Link an online account to an existing player. */
  createAccount(input: OnlineAccountCreateInput): Promise<OnlineAccount>;
  /** Every account, or the accounts of one player, with their checkpoints. */
  listAccounts(playerId?: string | null): Promise<OnlineAccountWithState[]>;
  getAccount(id: string): Promise<OnlineAccountWithState>;
  /** Rename an account, attach its platform id, or enable/disable it. */
  updateAccount(input: OnlineAccountUpdateInput): Promise<OnlineAccount>;
  /** Remove an account with an explicit keep/remove policy for its games. */
  deleteAccount(input: OnlineAccountDeleteInput): Promise<void>;
  getSyncState(accountId: string): Promise<OnlineSyncState>;
  updateSyncState(input: OnlineSyncStateUpdateInput): Promise<OnlineSyncState>;
  /**
   * Validate a username against the platform. No account has to exist yet;
   * the add form can call this before creating one.
   */
  verifyAccount(input: OnlineAccountVerifyInput): Promise<OnlineAccountIdentity>;
  /**
   * Fetch a small window of an account's games and convert them to the
   * import shape, without storing anything.
   */
  previewGames(input: OnlineGamesFetchInput): Promise<OnlineGamesPreview>;
  /**
   * Store a batch of games fetched from a platform. Duplicates are rejected
   * by the database (external id, then content hash); the account's player
   * is linked, the opponent never becomes one.
   */
  importGames(input: OnlineGameImportInput): Promise<OnlineImportReport>;
  /**
   * Synchronise the account: verify once, page through its platform from the
   * saved checkpoint, store every page, and return the run totals. A first
   * run imports the whole history; later runs fetch only the new games plus
   * a small overlap; an interrupted run resumes where it stopped.
   */
  syncGames(input: OnlineGamesSyncInput): Promise<OnlineGamesSyncReport>;
  /**
   * Update every enabled account of one player, one after another. Only that
   * player's accounts are visited; each keeps its own checkpoint and a
   * failing account does not stop the others.
   */
  syncPlayer(input: OnlinePlayerSyncInput): Promise<OnlinePlayerSyncReport>;
  /**
   * Ask a running synchronisation for this account to stop. Already committed
   * batches and their checkpoints are kept, so the next run resumes safely.
   */
  cancelSync(accountId: string): Promise<boolean>;
  /** Start one account task and return immediately with its id. */
  startAccountTask(input: OnlineGamesSyncInput): Promise<SyncTaskReceipt>;
  /** Start an older-games backfill task without waiting for its report. */
  startBackfillTask(input: OnlineBackfillInput): Promise<SyncTaskReceipt>;
  /** Start one player task and return immediately with its id. */
  startPlayerTask(input: OnlinePlayerSyncInput): Promise<SyncTaskReceipt>;
  /** Poll one task from any page or component. */
  taskStatus(taskId: string): Promise<SyncTaskStatus | null>;
  /** Snapshot of every live and recently finished task. */
  listTasks(): Promise<SyncTaskStatus[]>;
  /** Explicitly cancel one task by id. */
  cancelTask(taskId: string): Promise<boolean>;
}

export function createOnlineApi(inv: Invoke): OnlineApi {
  return {
    createAccount: input =>
      inv<OnlineAccount>('db_online_account_create', { input }),
    listAccounts: (playerId = null) =>
      inv<OnlineAccountWithState[]>('db_online_account_list', { playerId }),
    getAccount: id => inv<OnlineAccountWithState>('db_online_account_get', { id }),
    updateAccount: input =>
      inv<OnlineAccount>('db_online_account_update', { input }),
    deleteAccount: input => inv<void>('db_online_account_delete', { input }),
    getSyncState: accountId =>
      inv<OnlineSyncState>('db_online_account_sync_state', { accountId }),
    updateSyncState: input =>
      inv<OnlineSyncState>('db_online_account_sync_state_update', { input }),
    verifyAccount: input =>
      inv<OnlineAccountIdentity>('db_online_account_verify', { input }),
    previewGames: input =>
      inv<OnlineGamesPreview>('db_online_games_preview', { input }),
    importGames: input =>
      inv<OnlineImportReport>('db_online_games_import', { input }),
    syncGames: input =>
      inv<OnlineGamesSyncReport>('db_online_games_sync', { input }),
    syncPlayer: input =>
      inv<OnlinePlayerSyncReport>('db_online_player_sync', { input }),
    cancelSync: accountId =>
      inv<boolean>('db_online_sync_cancel', { accountId }),
    startAccountTask: input =>
      inv<SyncTaskReceipt>('db_online_sync_start_account', { input }),
    startBackfillTask: input =>
      inv<SyncTaskReceipt>('db_online_sync_start_backfill', { input }),
    startPlayerTask: input =>
      inv<SyncTaskReceipt>('db_online_sync_start_player', { input }),
    taskStatus: taskId =>
      inv<SyncTaskStatus | null>('db_online_sync_task_status', { taskId }),
    listTasks: () => inv<SyncTaskStatus[]>('db_online_sync_task_list', {}),
    cancelTask: taskId => inv<boolean>('db_online_sync_task_cancel', { taskId }),
  };
}

export const online: OnlineApi = createOnlineApi(invoke);
