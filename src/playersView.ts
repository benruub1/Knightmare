// Players view: search the player database with live aggregates, then open a
// profile with career statistics and the player's game history. Every number
// is computed by SQLite on read (db_player_query / db_player_statistics) —
// never a maintained counter — and the history is a server-side
// db_game_query page filtered by player id, so the view only holds the rows
// the user asked for. Game rows open on the analysis board exactly like the
// Games browse (read-only: the PGN loads, nothing is written back).
import { promptDialog } from './dialogs';
import {
  library,
  type GameQueryRow,
  type LibraryApi,
  type PlayerStatistics,
  type PlayerWithStats,
} from './libraryDb';
import {
  initOnlineAccountsView,
  type OnlineAccountsView,
  type OnlineAccountsViewOptions,
} from './onlineAccountsView';
import {
  listenSyncProgress,
  online,
  type OnlinePlayerSyncReport,
  type OnlineSyncProgressEvent,
} from './onlineDb';

export interface PlayersViewOptions {
  api?: LibraryApi;
  /** Open a game from the history on the analysis board. */
  onOpenGame?: (gameId: string) => void;
  /** The online-account management panel shown in the player profile. */
  accounts?: OnlineAccountsViewOptions;
  /** Open the standalone online-account manager (every account). */
  onOpenAccountManager?: () => void;
  /**
   * Update every enabled online account of one player. Injectable so tests
   * (and embedded hosts) can drive the action without the real transport.
   */
  syncPlayer?: (playerId: string) => Promise<OnlinePlayerSyncReport>;
  /** Subscribe to the per-account progress of a player update. */
  listenProgress?: (
    handler: (progress: OnlineSyncProgressEvent) => void,
  ) => Promise<() => void>;
}

export interface PlayersView {
  root: HTMLElement;
  /** Reload the player list and (when open) the selected profile. */
  refresh(): Promise<void>;
}

const PAGE_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 200;

const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : pluralForm}`;

/** A one-line result for the player-level update. */
function playerSyncSummary(report: OnlinePlayerSyncReport): string {
  if (!report.accounts.length) {
    return 'No enabled online accounts for this player.';
  }
  let imported = 0;
  let duplicates = 0;
  let failed = 0;
  let moreHistory = false;
  for (const outcome of report.accounts) {
    if (!outcome.report) {
      failed += 1;
      continue;
    }
    imported += outcome.report.import.importedGames;
    duplicates += outcome.report.import.duplicateGames;
    moreHistory ||= !outcome.report.sync.initialImportComplete;
  }
  const succeeded = report.accounts.length - failed;
  const parts = [
    `Updated ${succeeded} of ${plural(report.accounts.length, 'account')}`,
    `${plural(imported, 'new game')} (${duplicates} already known)`,
  ];
  if (failed > 0) parts.push(`${failed} failed`);
  if (moreHistory) parts.push('more history to import');
  return `${parts.join(' · ')}.`;
}

/** How a game reads from one player's side of the board. */
function perspective(row: GameQueryRow, playerId: string): {
  color: 'White' | 'Black';
  opponent: string;
  outcome: 'Win' | 'Loss' | 'Draw' | 'Unfinished';
} {
  const asWhite = row.whiteId === playerId;
  const opponent = (asWhite ? row.blackName : row.whiteName) ?? 'Unknown';
  const outcome =
    row.result === '1/2-1/2'
      ? 'Draw'
      : row.result === '*'
        ? 'Unfinished'
        : (row.result === '1-0') === asWhite
          ? 'Win'
          : 'Loss';
  return { color: asWhite ? 'White' : 'Black', opponent, outcome };
}

export function initPlayersView(root: HTMLElement, opts: PlayersViewOptions = {}): PlayersView {
  const api = opts.api ?? library;
  const syncPlayer = opts.syncPlayer ?? ((playerId: string) => online.syncPlayer({ playerId }));
  const listenProgress = opts.listenProgress ?? listenSyncProgress;

  const searchEl = root.querySelector<HTMLInputElement>('.players__search')!;
  const errorEl = root.querySelector<HTMLElement>('.players__error')!;
  const loadingEl = root.querySelector<HTMLElement>('.players__loading')!;
  const statusEl = root.querySelector<HTMLElement>('.players__status')!;
  const listEl = root.querySelector<HTMLElement>('.players__list')!;
  const moreBtn = root.querySelector<HTMLButtonElement>('.players__more')!;

  const profileEl = root.querySelector<HTMLElement>('.players__profile')!;
  const backBtn = root.querySelector<HTMLButtonElement>('.players__back')!;
  const nameEl = root.querySelector<HTMLElement>('.players__name')!;
  const updateBtn = root.querySelector<HTMLButtonElement>('.players__update')!;
  const syncStatusEl = root.querySelector<HTMLElement>('.players__sync-status')!;
  const statsEl = root.querySelector<HTMLElement>('.players__stats')!;
  const profileErrorEl = root.querySelector<HTMLElement>('.players__profile-error')!;
  const profileStatusEl = root.querySelector<HTMLElement>('.players__profile-status')!;
  const historyEl = root.querySelector<HTMLElement>('.players__history-rows')!;
  const historyMoreBtn = root.querySelector<HTMLButtonElement>('.players__history-more')!;
  const addBtn = root.querySelector<HTMLButtonElement>('.players__add')!;
  const accountsEl = root.querySelector<HTMLElement>('.players__accounts');
  const accountsBtn = root.querySelector<HTMLButtonElement>('.players__accounts-btn');

  // The online accounts of the open player. They are not players: they live
  // in their own panel inside the profile, never in the player list.
  const accountsView: OnlineAccountsView | undefined = accountsEl
    ? initOnlineAccountsView(accountsEl, opts.accounts)
    : undefined;

  let players: PlayerWithStats[] = [];
  let total = 0;
  let query = '';
  let selected: PlayerWithStats | null = null;
  let stats: PlayerStatistics | null = null;
  let history: GameQueryRow[] = [];
  let historyTotal = 0;
  let listSeq = 0;
  let profileSeq = 0;
  let updating = false;
  let searchDebounce: ReturnType<typeof setTimeout> | undefined;

  const renderList = (): void => {
    listEl.innerHTML = '';
    if (!players.length) {
      const empty = document.createElement('li');
      empty.className = 'players__empty';
      empty.textContent = query.trim() ? 'No players match.' : 'No players yet — import a PGN to discover them.';
      listEl.append(empty);
      return;
    }
    for (const player of players) {
      const li = document.createElement('li');
      li.className = 'players__item';
      li.dataset.id = player.id;
      li.classList.toggle('active', selected?.id === player.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'players__item-button';
      const name = document.createElement('span');
      name.className = 'players__item-name';
      name.textContent = player.name;
      const record = document.createElement('span');
      record.className = 'players__item-record';
      record.textContent =
        player.totalGames > 0
          ? `${player.totalGames} games · ${player.wins}W ${player.draws}D ${player.losses}L`
          : 'No games';
      btn.append(name, record);
      btn.addEventListener('click', () => void selectPlayer(player));
      li.append(btn);
      listEl.append(li);
    }
  };

  const statRow = (label: string, value: string): HTMLElement => {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    const wrap = document.createElement('div');
    wrap.className = 'players__stat';
    wrap.append(dt, dd);
    return wrap;
  };

  const renderStats = (): void => {
    statsEl.innerHTML = '';
    if (!selected || !stats) return;
    statsEl.append(
      statRow('Games', String(stats.totalGames)),
      statRow('As White', String(stats.whiteGames)),
      statRow('As Black', String(stats.blackGames)),
      statRow('Wins', String(stats.wins)),
      statRow('Draws', String(stats.draws)),
      statRow('Losses', String(stats.losses)),
      statRow('Unfinished', String(stats.unknownGames)),
      statRow('First game', stats.firstGameDate ?? '—'),
      statRow('Last game', stats.lastGameDate ?? '—'),
    );
  };

  const renderHistory = (): void => {
    historyEl.innerHTML = '';
    if (!history.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.className = 'players__history-empty';
      td.colSpan = 6;
      td.textContent = 'No games recorded for this player.';
      tr.append(td);
      historyEl.append(tr);
      return;
    }
    for (const row of history) {
      const view = perspective(row, selected!.id);
      const tr = document.createElement('tr');
      tr.className = 'players__history-row';
      tr.dataset.id = row.id;
      tr.tabIndex = 0;
      tr.setAttribute('role', 'link');
      tr.setAttribute('aria-label', `Open game versus ${view.opponent}`);
      const cell = (text: string, className: string): HTMLTableCellElement => {
        const td = document.createElement('td');
        td.className = className;
        td.textContent = text;
        return td;
      };
      tr.append(
        cell(view.opponent, 'players__history-opponent'),
        cell(view.color, 'players__history-color'),
        cell(view.outcome, `players__history-outcome players__history-outcome--${view.outcome.toLowerCase()}`),
        cell(row.date ?? '—', 'players__history-date'),
        cell(row.event ?? '—', 'players__history-event'),
        cell(row.opening ?? '—', 'players__history-opening'),
      );
      const open = (): void => opts.onOpenGame?.(row.id);
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
      historyEl.append(tr);
    }
  };

  const renderProfileStatus = (): void => {
    profileStatusEl.textContent =
      historyTotal > 0 ? `Showing ${history.length} of ${historyTotal}` : '';
    historyMoreBtn.hidden = history.length >= historyTotal;
  };

  const loadList = async (append: boolean): Promise<void> => {
    const mine = ++listSeq;
    errorEl.textContent = '';
    loadingEl.hidden = false;
    try {
      const result = await api.queryPlayers({
        search: query.trim() || null,
        limit: PAGE_LIMIT,
        offset: append ? players.length : 0,
      });
      if (mine !== listSeq) return;
      total = result.total;
      players = append ? [...players, ...result.items] : result.items;
      renderList();
      statusEl.textContent = total > 0 ? `Showing ${players.length} of ${total}` : '';
      moreBtn.hidden = players.length >= total;
    } catch (e) {
      if (mine === listSeq) errorEl.textContent = String(e);
    } finally {
      if (mine === listSeq) loadingEl.hidden = true;
    }
  };

  const loadProfile = async (player: PlayerWithStats): Promise<void> => {
    const mine = ++profileSeq;
    profileErrorEl.textContent = '';
    try {
      const [nextStats, page] = await Promise.all([
        api.getPlayerStatistics(player.id),
        api.queryGames({ playerId: player.id, sort: 'date', direction: 'desc', limit: PAGE_LIMIT, offset: 0 }),
      ]);
      if (mine !== profileSeq) return;
      stats = nextStats;
      history = page.items;
      historyTotal = page.total;
      renderStats();
      renderHistory();
      renderProfileStatus();
    } catch (e) {
      if (mine === profileSeq) profileErrorEl.textContent = String(e);
    }
  };

  const selectPlayer = async (player: PlayerWithStats): Promise<void> => {
    selected = player;
    stats = null;
    history = [];
    historyTotal = 0;
    profileEl.hidden = false;
    nameEl.textContent = player.name;
    statsEl.innerHTML = '';
    historyEl.innerHTML = '';
    profileStatusEl.textContent = '';
    syncStatusEl.textContent = '';
    delete syncStatusEl.dataset.kind;
    // A run keeps the button disabled until it finishes, even if the user
    // opens another profile meanwhile; its result belongs to the old player.
    updateBtn.disabled = updating;
    updateBtn.textContent = updating ? 'Updating…' : 'Update player';
    renderList();
    // The profile's account panel follows the open player.
    void accountsView?.setScope(player.id, player.name);
    await loadProfile(player);
  };

  /**
   * Update every enabled online account of the open player. The backend
   * selects by player id, so this can never synchronise another player's
   * accounts; the run continues past a failing account and the report says
   * which one failed.
   */
  const updatePlayer = async (): Promise<void> => {
    const player = selected;
    if (!player || updating) return;
    updating = true;
    updateBtn.disabled = true;
    updateBtn.textContent = 'Updating…';
    syncStatusEl.dataset.kind = 'running';
    syncStatusEl.textContent = 'Updating online accounts…';
    let unsubscribe: (() => void) | null = null;
    try {
      // Progress is best-effort: a host without an event transport must not
      // stop the update. Events are account-level, filtered to this player.
      try {
        unsubscribe = await listenProgress(progress => {
          if (progress.playerId !== player.id || selected?.id !== player.id) return;
          accountsView?.applyProgress(progress);
          const verb = progress.phase === 'done' ? 'Updated' : 'Updating';
          syncStatusEl.textContent =
            `${verb} ${progress.username} · ${plural(progress.pages, 'page')} · ` +
            `${plural(progress.importedGames, 'new game')}` +
            (progress.phase === 'error' && progress.message
              ? ` · ${progress.message}`
              : '');
        });
      } catch {
        unsubscribe = null;
      }

      const report = await syncPlayer(player.id);
      if (selected?.id !== player.id) return;
      syncStatusEl.dataset.kind = report.accounts.some(outcome => outcome.error)
        ? 'partial'
        : 'ok';
      syncStatusEl.textContent = playerSyncSummary(report);
      // Imported games change statistics and history; the accounts' own
      // checkpoints changed too. Reload both from the database.
      await Promise.all([loadProfile(player), accountsView?.refresh() ?? Promise.resolve()]);
      await loadList(false);
    } catch (e) {
      if (selected?.id === player.id) {
        syncStatusEl.dataset.kind = 'error';
        syncStatusEl.textContent = String(e);
      }
    } finally {
      unsubscribe?.();
      updating = false;
      updateBtn.disabled = false;
      updateBtn.textContent = 'Update player';
    }
  };

  const loadMoreHistory = async (): Promise<void> => {
    if (!selected) return;
    const mine = ++profileSeq;
    try {
      const page = await api.queryGames({
        playerId: selected.id,
        sort: 'date',
        direction: 'desc',
        limit: PAGE_LIMIT,
        offset: history.length,
      });
      if (mine !== profileSeq) return;
      history = [...history, ...page.items];
      historyTotal = page.total;
      renderHistory();
      renderProfileStatus();
    } catch (e) {
      if (mine === profileSeq) profileErrorEl.textContent = String(e);
    }
  };

  const refresh = async (): Promise<void> => {
    await loadList(false);
    if (selected) await loadProfile(selected);
  };

  /** Create a player before any games exist, so an account can be linked first. */
  const addPlayer = async (): Promise<void> => {
    const name = await promptDialog('New player name', '', 'Add player');
    if (!name) return;
    try {
      const created = await api.createPlayer(name);
      await loadList(false);
      await selectPlayer({
        ...created,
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
      statusEl.textContent = `Added ${created.name}. Link an online account to load games.`;
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
    }
  };

  searchEl.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      query = searchEl.value;
      void loadList(false);
    }, SEARCH_DEBOUNCE_MS);
  });
  addBtn.addEventListener('click', () => void addPlayer());
  moreBtn.addEventListener('click', () => void loadList(true));
  historyMoreBtn.addEventListener('click', () => void loadMoreHistory());
  updateBtn.addEventListener('click', () => void updatePlayer());
  backBtn.addEventListener('click', () => {
    selected = null;
    stats = null;
    history = [];
    historyTotal = 0;
    profileEl.hidden = true;
    renderList();
    // No player is open, so the panel lists nothing of theirs.
    void accountsView?.setScope(null);
  });
  accountsBtn?.addEventListener('click', () => opts.onOpenAccountManager?.());

  void loadList(false);

  return { root, refresh };
}
