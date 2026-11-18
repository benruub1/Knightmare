// Online accounts management.
//
// Online accounts (Lichess, Chess.com) are linked to players, but they are
// NOT players: they never appear in the player list, they carry no
// statistics of their own, and deleting one keeps the games it imported.
// This module is the separate management interface for them:
//
//   • inside a player profile, scoped to that player — add an account,
//     enable/disable it, remove it;
//   • in a standalone dialog that lists every account in the library.
//
// Milestone 5 turned the preview into a real import: "Import" fetches the
// newest games from the platform, stores them through the bulk importer and
// shows what happened. Milestone 6 makes that a full synchronisation: the
// action pages through the whole history oldest-first, saves a checkpoint
// after every page, resumes an interrupted run, and fetches only the new
// games (plus a small overlap) on later runs. Duplicates are skipped by the
// database, the account's player is linked on the side they played, and an
// unknown opponent is never turned into a player. The preview stays read-only:
// it is a look before you import.
//
// The list is read from the database on every change — there is no local
// cache to fall out of date — and the rows show the account's
// synchronisation checkpoint so the user can see at a glance which account
// has been synced and how many games it brought in.

import { confirmDialog, dialogShell } from './dialogs';
import {
  BACKFILL_LIMIT_PRESETS,
  INITIAL_LIMIT_PRESETS,
  listenSyncProgress,
  online,
  type OnlineAccountDeleteMode,
  type OnlineAccountWithState,
  type OnlineApi,
  type OnlineGamesSyncReport,
  type OnlinePlatform,
  type OnlineSyncProgressEvent,
} from './onlineDb';

export interface PlayerOption {
  id: string;
  name: string;
}

export interface OnlineAccountsViewOptions {
  api?: OnlineApi;
  /** Called after every change so the host can refresh its own views. */
  onChange?: () => void;
  /** Players offered by the add form when the view is not scoped to one. */
  listPlayers?: () => Promise<PlayerOption[]>;
  /**
   * Subscribe to synchronisation progress. Injectable so tests (and hosts
   * without an event transport) can observe the same stream.
   */
  listenProgress?: (
    handler: (progress: OnlineSyncProgressEvent) => void,
  ) => Promise<() => void>;
}

export interface OnlineAccountsView {
  root: HTMLElement;
  /**
   * Scope the view to one player (null = every account in the library).
   * Scoped views hide the player picker: the account belongs to the player
   * whose profile is open.
   */
  setScope(playerId: string | null, playerName?: string): Promise<void>;
  refresh(): Promise<void>;
  /**
   * Reflect progress from a run started elsewhere (the player-level update)
   * without subscribing again. Updates the matching row; when the account
   * finishes, the list is reloaded from the database so its checkpoint is
   * authoritative. Events for accounts outside this view are ignored.
   */
  applyProgress(progress: OnlineSyncProgressEvent): void;
}

const PLATFORM_LABELS: Record<OnlinePlatform, string> = {
  lichess: 'Lichess',
  chesscom: 'Chess.com',
};

const STATUS_LABELS: Record<string, string> = {
  idle: 'Never synced',
  running: 'Syncing…',
  complete: 'Up to date',
  partial: 'Partly synced',
  error: 'Failed',
};

const platformLabel = (platform: string): string =>
  PLATFORM_LABELS[platform as OnlinePlatform] ?? platform;

const statusLabel = (status: string): string => STATUS_LABELS[status] ?? status;

/** What the per-row synchronisation button should say. */
function syncActionLabel(account: OnlineAccountWithState): string {
  if (account.sync.syncStatus === 'error') return 'Retry';
  if (account.sync.syncStatus === 'running' || account.sync.providerCursor) {
    return 'Continue';
  }
  return 'Sync';
}

const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

const historyLimitLabel = (limit: number): string =>
  limit === -1 ? 'All games' : plural(limit, 'game');

const backfillLimitLabel = (limit: number): string =>
  limit === -1 ? 'All remaining' : plural(limit, 'game');

/** "3 games · last sync 12 Sep 2026" — the parts that are known. */
function metaText(account: OnlineAccountWithState): string {
  const parts = [plural(account.sync.gamesImported, 'game')];
  if (account.sync.initialLimitProgress > 0 && !account.sync.initialLimitComplete) {
    const target = account.initialHistoricalLimit;
    parts.push(
      target === -1
        ? `${plural(account.sync.initialLimitProgress, 'game')} scanned`
        : `${account.sync.initialLimitProgress}/${target} history`,
    );
  }
  if (account.sync.backfillActive) {
    const target = account.sync.backfillTarget ?? -1;
    parts.push(
      target === -1
        ? `${plural(account.sync.backfillProgress, 'older game')} scanned`
        : `${account.sync.backfillProgress}/${target} older`,
    );
  }
  if (account.sync.lastSuccessfulSync) {
    const when = new Date(account.sync.lastSuccessfulSync).toLocaleDateString();
    parts.push(`last sync ${when}`);
  }
  return parts.join(' · ');
}

export function initOnlineAccountsView(
  root: HTMLElement,
  opts: OnlineAccountsViewOptions = {},
): OnlineAccountsView {
  const api = opts.api ?? online;
  const listenProgress = opts.listenProgress ?? listenSyncProgress;

  let scope: string | null = null;
  let scopeName = '';
  let accounts: OnlineAccountWithState[] = [];
  let players: PlayerOption[] = [];
  let seq = 0;
  // Progress text for a run started elsewhere (the player-level update).
  // `load()` clears it, because the reloaded checkpoint is authoritative.
  // `liveStatus` overrides the badge without mutating the loaded account.
  const liveMeta = new Map<string, string>();
  const liveStatus = new Map<string, string>();

  // --- markup ------------------------------------------------------------

  const head = document.createElement('div');
  head.className = 'accounts__head';
  const title = document.createElement('h3');
  title.className = 'accounts__title';
  title.textContent = 'Online accounts';
  const scopeEl = document.createElement('p');
  scopeEl.className = 'accounts__scope';
  head.append(title, scopeEl);

  const errorEl = document.createElement('div');
  errorEl.className = 'accounts__error';
  errorEl.setAttribute('role', 'status');

  const showError = (message: string): void => {
    errorEl.dataset.kind = 'error';
    errorEl.textContent = message;
  };
  const showNotice = (message: string): void => {
    errorEl.dataset.kind = 'ok';
    errorEl.textContent = message;
  };
  const clearMessage = (): void => {
    delete errorEl.dataset.kind;
    errorEl.textContent = '';
  };

  const listEl = document.createElement('ul');
  listEl.className = 'accounts__list';

  const form = document.createElement('form');
  form.className = 'accounts__form';

  const playerSelect = document.createElement('select');
  playerSelect.className = 'accounts__player';
  playerSelect.setAttribute('aria-label', 'Player');

  const platformSelect = document.createElement('select');
  platformSelect.className = 'accounts__platform';
  platformSelect.setAttribute('aria-label', 'Platform');
  for (const [value, label] of Object.entries(PLATFORM_LABELS)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    platformSelect.append(option);
  }

  const usernameInput = document.createElement('input');
  usernameInput.className = 'accounts__username';
  usernameInput.type = 'text';
  usernameInput.placeholder = 'Username';
  usernameInput.setAttribute('aria-label', 'Username');
  usernameInput.autocomplete = 'off';
  usernameInput.spellcheck = false;

  const addBtn = document.createElement('button');
  addBtn.type = 'submit';
  addBtn.className = 'accounts__add';
  addBtn.textContent = 'Add account';

  form.append(playerSelect, platformSelect, usernameInput, addBtn);

  const hint = document.createElement('p');
  hint.className = 'accounts__hint';
  hint.textContent =
    'Online accounts belong to a player; they are not players themselves. Verify checks a username, Fetch latest previews games without storing them, and Sync imports the configured initial history (or resumes it). Change the per-account limit at any time without touching saved games or checkpoints. Import older games is a separate backfill with its own checkpoint. Duplicates are skipped and opponents are never created.';

  root.classList.add('accounts');
  root.append(head, errorEl, listEl, form, hint);

  // --- rendering ---------------------------------------------------------

  const renderScope = (): void => {
    scopeEl.textContent = scopeName
      ? `Linked to ${scopeName}`
      : 'Every account in the library';
    playerSelect.hidden = Boolean(scope);
    form.classList.toggle('accounts__form--scoped', Boolean(scope));
  };

  const renderList = (): void => {
    listEl.innerHTML = '';
    if (!accounts.length) {
      const empty = document.createElement('li');
      empty.className = 'accounts__empty';
      empty.textContent = scope
        ? 'No online accounts linked to this player yet.'
        : 'No online accounts yet.';
      listEl.append(empty);
      return;
    }
    for (const account of accounts) {
      const item = document.createElement('li');
      item.className = 'accounts__item';
      item.dataset.id = account.id;
      item.dataset.platform = account.platform;

      const platform = document.createElement('span');
      platform.className = 'accounts__platform-badge';
      platform.dataset.platform = account.platform;
      platform.textContent = platformLabel(account.platform);

      const username = document.createElement('span');
      username.className = 'accounts__username-label';
      username.textContent = account.username;

      const status = document.createElement('span');
      status.className = 'accounts__status';
      const syncStatus = liveStatus.get(account.id) ?? account.sync.syncStatus;
      status.dataset.status = syncStatus;
      status.textContent = statusLabel(syncStatus);
      if (!account.enabled) {
        status.dataset.status = 'disabled';
        status.textContent = 'Disabled';
      }

      const meta = document.createElement('span');
      meta.className = 'accounts__meta';
      meta.textContent = liveMeta.get(account.id) ?? metaText(account);

      // Historical limits are per account and purely configuration: changing
      // the value never imports, deletes or moves a checkpoint. Backfill is a
      // separate explicit action with its own independent checkpoint.
      const history = document.createElement('span');
      history.className = 'accounts__history';

      const limitWrap = document.createElement('label');
      limitWrap.className = 'accounts__history-field';
      const limitSelect = document.createElement('select');
      limitSelect.className = 'accounts__limit';
      limitSelect.dataset.action = 'initial-limit';
      limitSelect.setAttribute('aria-label', `Initial history limit for ${account.username}`);
      for (const value of INITIAL_LIMIT_PRESETS) {
        const option = document.createElement('option');
        option.value = String(value);
        option.textContent = historyLimitLabel(value);
        limitSelect.append(option);
      }
      const customOption = document.createElement('option');
      customOption.value = 'custom';
      customOption.textContent = 'Custom…';
      limitSelect.append(customOption);
      const isPreset = (INITIAL_LIMIT_PRESETS as readonly number[]).includes(
        account.initialHistoricalLimit,
      );
      limitSelect.value = isPreset ? String(account.initialHistoricalLimit) : 'custom';

      const customLimit = document.createElement('input');
      customLimit.className = 'accounts__limit-custom';
      customLimit.type = 'number';
      customLimit.min = '1';
      customLimit.step = '1';
      customLimit.placeholder = 'Games';
      customLimit.setAttribute('aria-label', `Custom history limit for ${account.username}`);
      customLimit.value = isPreset ? '' : String(account.initialHistoricalLimit);

      const saveLimit = document.createElement('button');
      saveLimit.type = 'button';
      saveLimit.className = 'accounts__action accounts__action--save';
      saveLimit.dataset.action = 'save-limit';
      saveLimit.textContent = 'Save limit';

      const showCustomLimit = (): void => {
        const custom = limitSelect.value === 'custom';
        customLimit.hidden = !custom;
        saveLimit.hidden = !custom;
      };
      showCustomLimit();
      limitSelect.addEventListener('change', () => {
        showCustomLimit();
        if (limitSelect.value === 'custom') return;
        void setInitialLimit(account, Number(limitSelect.value));
      });
      saveLimit.addEventListener('click', () => {
        const value = Number(customLimit.value);
        if (!Number.isSafeInteger(value) || value <= 0) {
          showError('Enter a positive whole number of games for the history limit.');
          return;
        }
        void setInitialLimit(account, value);
      });
      limitWrap.append(limitSelect, customLimit, saveLimit);

      const backfillWrap = document.createElement('label');
      backfillWrap.className = 'accounts__history-field';
      const backfillSelect = document.createElement('select');
      backfillSelect.className = 'accounts__backfill-limit';
      backfillSelect.dataset.action = 'backfill-limit';
      backfillSelect.setAttribute('aria-label', `Older games to import for ${account.username}`);
      const choose = document.createElement('option');
      choose.value = '';
      choose.textContent = 'Import older games…';
      backfillSelect.append(choose);
      for (const value of BACKFILL_LIMIT_PRESETS) {
        const option = document.createElement('option');
        option.value = String(value);
        option.textContent = backfillLimitLabel(value);
        backfillSelect.append(option);
      }
      const backfill = document.createElement('button');
      backfill.type = 'button';
      backfill.className = 'accounts__action accounts__action--backfill';
      backfill.dataset.action = 'backfill';
      backfill.textContent = 'Import older';
      backfill.addEventListener('click', () => {
        if (!backfillSelect.value) {
          showError('Choose how many older games to import.');
          return;
        }
        void startBackfill(account, Number(backfillSelect.value), backfill);
      });
      backfillWrap.append(backfillSelect, backfill);
      history.append(limitWrap, backfillWrap);

      const actions = document.createElement('span');
      actions.className = 'accounts__actions';

      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.className = 'accounts__action';
      importBtn.dataset.action = 'sync';
      importBtn.textContent = syncActionLabel(account);
      importBtn.addEventListener('click', () => void syncAccount(account, importBtn));

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'accounts__action';
      toggle.dataset.action = 'toggle';
      toggle.textContent = account.enabled ? 'Disable' : 'Enable';
      toggle.addEventListener('click', () => void toggleAccount(account));

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'accounts__action accounts__action--danger';
      remove.dataset.action = 'remove';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => void removeAccount(account));

      actions.append(importBtn, toggle, remove);
      item.append(platform, username, status, meta, history, actions);
      listEl.append(item);
    }
  };

  /**
   * Update only the two live fields of a row. Progress arrives in batches, and
   * rebuilding the whole list per event destroys every button in the panel;
   * that churn is a significant part of the "clicks do nothing" symptom on a
   * large import. The next authoritative `load()` re-creates the rows.
   */
  const updateProgressRow = (accountId: string): void => {
    const account = accounts.find(row => row.id === accountId);
    const item = Array.from(
      listEl.querySelectorAll<HTMLElement>('.accounts__item'),
    ).find(element => element.dataset.id === accountId);
    const status = item?.querySelector<HTMLElement>('.accounts__status');
    const meta = item?.querySelector<HTMLElement>('.accounts__meta');
    if (!account || !status || !meta) return;
    const syncStatus = liveStatus.get(account.id) ?? account.sync.syncStatus;
    status.dataset.status = account.enabled ? syncStatus : 'disabled';
    status.textContent = account.enabled ? statusLabel(syncStatus) : 'Disabled';
    meta.textContent = liveMeta.get(account.id) ?? metaText(account);
  };

  const renderPlayers = (): void => {
    playerSelect.innerHTML = '';
    for (const player of players) {
      const option = document.createElement('option');
      option.value = player.id;
      option.textContent = player.name;
      playerSelect.append(option);
    }
  };

  /** First of the two removal dialogs: choose what happens to imported games. */
  const chooseRemovalMode = (): Promise<OnlineAccountDeleteMode | null> =>
    new Promise(resolve => {
      const { overlay, panel } = dialogShell();
      panel.setAttribute('aria-label', 'Remove account?');
      const title = document.createElement('h3');
      title.className = 'cm-dialog-title';
      title.textContent = 'Remove account?';
      const actions = document.createElement('div');
      actions.className = 'cm-actions';

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'cm-btn';
      cancel.dataset.action = 'cancel-remove';
      cancel.textContent = 'Cancel';

      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'cm-btn';
      keep.dataset.action = 'keep-games';
      keep.textContent = 'Keep imported games';

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'cm-btn cm-btn--danger';
      remove.dataset.action = 'remove-games';
      remove.textContent = 'Remove imported games';

      actions.append(cancel, keep, remove);
      panel.append(title, actions);

      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      const done = (value: OnlineAccountDeleteMode | null): void => {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(value);
      };
      document.addEventListener('keydown', onKey, true);
      cancel.addEventListener('click', () => done(null));
      keep.addEventListener('click', () => done('keep_games'));
      remove.addEventListener('click', () => done('remove_games'));
    });

  // --- actions -----------------------------------------------------------

  const load = async (failure?: string): Promise<void> => {
    const mine = ++seq;
    try {
      const rows = await api.listAccounts(scope);
      if (mine !== seq) return;
      accounts = rows;
      liveMeta.clear();
      liveStatus.clear();
      // A reload is authoritative for the checkpoint, but a failure that
      // happened outside this view (the player-level run) must stay visible.
      if (failure) showError(failure);
      else clearMessage();
      renderList();
    } catch (e) {
      if (mine === seq) showError(String(e));
    }
  };

  /**
   * Persist a new configured first-run limit. This is deliberately NOT a sync
   * action: the backend only changes the account row, leaving games, cursors
   * and backfill progress exactly where they were.
   */
  const setInitialLimit = async (
    account: OnlineAccountWithState,
    limit: number,
  ): Promise<void> => {
    try {
      await api.updateAccount({ id: account.id, initialHistoricalLimit: limit });
      await load();
      showNotice(
        `${platformLabel(account.platform)} initial history limit set to ${historyLimitLabel(limit)}.`,
      );
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    }
  };

  /** Start an older-game import; the global task panel owns its live progress. */
  const startBackfill = async (
    account: OnlineAccountWithState,
    limit: number,
    button: HTMLButtonElement,
  ): Promise<void> => {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Starting…';
    try {
      const receipt = await api.startBackfillTask({ accountId: account.id, limit });
      const select = button.parentElement?.querySelector<HTMLSelectElement>(
        '.accounts__backfill-limit',
      );
      if (select) select.value = '';
      showNotice(
        `${platformLabel(account.platform)} older-game import started for ${backfillLimitLabel(limit)} · task ${receipt.taskId}.`,
      );
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  };

  const toggleAccount = async (account: OnlineAccountWithState): Promise<void> => {
    try {
      await api.updateAccount({ id: account.id, enabled: !account.enabled });
      await load();
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    }
  };

  const removeAccount = async (account: OnlineAccountWithState): Promise<void> => {
    const mode = await chooseRemovalMode();
    if (!mode) return;
    const message =
      mode === 'keep_games'
        ? 'Are you sure you want to remove this account and keep its imported games?'
        : 'Are you sure you want to remove this account and remove its imported games?';
    if (!(await confirmDialog(message, 'Remove account'))) return;
    try {
      await api.deleteAccount({ id: account.id, mode });
      await load();
      showNotice(
        mode === 'keep_games'
          ? 'Account removed; imported games were kept in the library.'
          : 'Account and its exclusively imported games were removed.',
      );
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    }
  };

  /** Synchronise an account, resuming from its checkpoint when needed. */
  const syncAccount = async (
    account: OnlineAccountWithState,
    button: HTMLButtonElement,
  ): Promise<void> => {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Syncing…';
    let unsubscribe: (() => void) | null = null;

    try {
      // Progress is best-effort: a host without an event transport must not
      // stop the synchronisation, so a failed subscription is ignored.
      try {
        unsubscribe = await listenProgress(progress => {
          if (progress.accountId !== account.id) return;
          if (progress.phase === 'error') {
            if (progress.message) showError(progress.message);
            return;
          }
          const verb = progress.phase === 'done' ? 'Synced' : 'Syncing';
          showNotice(
            `${verb} ${platformLabel(account.platform)} · ` +
              `${plural(progress.pages, 'page')} · ` +
              `${plural(progress.importedGames, 'new game')}, ` +
              `${progress.duplicateGames} already known` +
              (progress.finished ? ' · history complete' : '…'),
          );
        });
      } catch {
        unsubscribe = null;
      }

      const report = await api.syncGames({ accountId: account.id });
      const { importedGames, duplicateGames, failedGames } = report.import;
      await load();
      showNotice(
        `Synced ${platformLabel(account.platform)} · ${plural(report.pages, 'page')} · ` +
          `${plural(importedGames, 'new game')} (${duplicateGames} already known, ` +
          `${failedGames} failed)${report.sync.initialImportComplete ? '' : ' · more history to import'}.`,
      );
      openSyncReportDialog(report, account);
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    } finally {
      unsubscribe?.();
      button.disabled = false;
      button.textContent = label;
    }
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    void addAccount();
  });

  const addAccount = async (): Promise<void> => {
    const username = usernameInput.value.trim();
    if (!username) {
      showError('Enter a username.');
      usernameInput.focus();
      return;
    }
    const playerId = scope ?? playerSelect.value;
    if (!playerId) {
      showError('Choose a player first.');
      return;
    }
    const platform = platformSelect.value as OnlinePlatform;
    try {
      await api.createAccount({ playerId, platform, username });
      usernameInput.value = '';
      await load();
      showNotice(`${platformLabel(platform)} account ${username} added.`);
      opts.onChange?.();
    } catch (e) {
      showError(String(e));
    }
  };

  // --- scope -------------------------------------------------------------

  const setScope = async (
    playerId: string | null,
    playerName = '',
  ): Promise<void> => {
    scope = playerId;
    scopeName = playerName;
    renderScope();
    if (!scope && opts.listPlayers) {
      try {
        players = await opts.listPlayers();
        renderPlayers();
      } catch (e) {
        showError(String(e));
      }
    }
    await load();
  };

  const refresh = async (): Promise<void> => {
    await load();
  };

  /**
   * Progress from a player-level run. The rows are rebuilt from the local
   * account list so the status badge flips to "Syncing…" immediately; the
   * list is then reloaded when the account ends so the checkpoint and the
   * game count come from the database, never from the event.
   */
  const applyProgress = (progress: OnlineSyncProgressEvent): void => {
    const account = accounts.find(row => row.id === progress.accountId);
    // An account of another player (or a stale row): the player-level run
    // only ever sends this player's accounts, but ignoring is safer than
    // inventing a row.
    if (!account) return;

    if (progress.phase === 'error') {
      if (progress.message) showError(progress.message);
      liveMeta.set(
        account.id,
        progress.message ? `Failed: ${progress.message}` : 'Failed',
      );
      liveStatus.set(account.id, 'error');
    } else {
      const verb = progress.phase === 'done' ? 'Synced' : 'Syncing';
      liveMeta.set(
        account.id,
        `${verb} · ${plural(progress.pages, 'page')} · ` +
          `${plural(progress.importedGames, 'new game')}, ` +
          `${progress.duplicateGames} already known` +
          (progress.finished ? '' : '…'),
      );
      liveStatus.set(account.id, 'running');
    }
    updateProgressRow(account.id);
    if (progress.phase !== 'importing') {
      void load(
        progress.phase === 'error'
          ? progress.message
            ? `Failed: ${progress.message}`
            : 'Failed'
          : undefined,
      );
    }
  };

  renderScope();

  return { root, setScope, refresh, applyProgress };
}

/**
 * Show the outcome of one synchronisation run. This is deliberately a report,
 * not an error dialog: a run can succeed while some games were duplicates or
 * were rejected by the importer, and a run can stop before the history ends.
 */
function openSyncReportDialog(
  report: OnlineGamesSyncReport,
  account: OnlineAccountWithState,
): void {
  const overlay = document.createElement('div');
  overlay.className = 'cm-overlay';
  const panel = document.createElement('div');
  panel.className = 'cm-dialog cm-dialog--wide';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Synchronisation report');

  const title = document.createElement('h3');
  title.className = 'accounts__preview-title';
  title.textContent =
    report.mode === 'backfill'
      ? `Older-game import with ${platformLabel(report.platform)}`
      : `Sync with ${platformLabel(report.platform)}`;

  const note = document.createElement('p');
  note.className = 'accounts__preview-note';
  note.textContent =
    `${report.username} · fetched ${plural(report.fetchedGames, 'game')} ` +
    `in ${plural(report.pages, 'page')}${report.resumed ? ' · resumed' : ''}.`;

  const summary = document.createElement('p');
  summary.className = 'accounts__report-summary';
  summary.textContent =
    `${report.import.importedGames} new · ` +
    `${report.import.duplicateGames} already in the library · ` +
    `${report.import.failedGames} failed`;
  summary.dataset.kind = report.import.failedGames > 0 ? 'partial' : 'ok';

  const history = document.createElement('p');
  history.className = 'accounts__preview-note';
  history.dataset.kind =
    report.sync.initialImportComplete || report.sync.initialLimitComplete ? 'ok' : 'partial';
  history.textContent = report.sync.initialImportComplete
    ? 'The full history has been imported.'
    : report.sync.initialLimitComplete
      ? `The initial ${historyLimitLabel(account.initialHistoricalLimit)} have been imported. Older games remain; use Import older games to continue back.`
      : 'The history import is not finished; Sync again to continue from the saved checkpoint.';

  panel.append(title, note, summary, history);

  if (report.fetchedGames === 0) {
    const empty = document.createElement('p');
    empty.className = 'accounts__preview-note';
    empty.textContent = 'The platform returned no games for this window.';
    panel.append(empty);
  } else if (report.import.duplicateGames > 0 && report.import.importedGames === 0) {
    const duplicateNote = document.createElement('p');
    duplicateNote.className = 'accounts__preview-note';
    duplicateNote.textContent = 'Every fetched game is already in the library.';
    panel.append(duplicateNote);
  }

  if (report.import.errors.length) {
    const errors = document.createElement('ul');
    errors.className = 'accounts__report-errors';
    for (const failure of report.import.errors) {
      const item = document.createElement('li');
      item.textContent = `Game ${failure.index + 1}: ${failure.error}`;
      errors.append(item);
    }
    panel.append(errors);
  }

  const hint = document.createElement('p');
  hint.className = 'accounts__preview-note';
  hint.textContent =
    'Duplicates are skipped by the database and an interrupted sync resumes from its checkpoint. The account owner is linked on their side; opponents are never turned into players.';
  panel.append(hint);

  const actions = document.createElement('div');
  actions.className = 'cm-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'cm-btn';
  close.dataset.action = 'close-report';
  close.textContent = 'Close';
  actions.append(close);
  panel.append(actions);

  overlay.append(panel);
  document.body.append(overlay);

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    }
  };
  document.addEventListener('keydown', onKey, true);

  let closed = false;
  const closeDialog = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
  };
  close.addEventListener('click', closeDialog);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) closeDialog();
  });
  close.focus();
}

// ------------------------------------------------------------- the dialog

export interface OnlineAccountsDialogOptions extends OnlineAccountsViewOptions {
  /** Players offered by the add form. */
  listPlayers?: () => Promise<PlayerOption[]>;
}

/**
 * The standalone manager: every account in the library, in a modal over the
 * app. Returns a function that closes it again.
 */
export function openOnlineAccountsDialog(
  opts: OnlineAccountsDialogOptions = {},
): () => void {
  const overlay = document.createElement('div');
  overlay.className = 'cm-overlay';
  const panel = document.createElement('div');
  panel.className = 'cm-dialog cm-dialog--wide';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Online accounts');

  const body = document.createElement('div');
  body.className = 'accounts accounts--dialog';

  const actions = document.createElement('div');
  actions.className = 'cm-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'cm-btn';
  close.textContent = 'Close';
  actions.append(close);

  panel.append(body, actions);
  overlay.append(panel);
  document.body.append(overlay);

  const view = initOnlineAccountsView(body, opts);
  void view.setScope(null);

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    }
  };
  document.addEventListener('keydown', onKey, true);

  let closed = false;
  const closeDialog = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
  };
  close.addEventListener('click', closeDialog);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) closeDialog();
  });

  return closeDialog;
}
