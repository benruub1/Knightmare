// Players view: search the player database with live aggregates, then open a
// profile with career statistics and the player's game history. Every number
// is computed by SQLite on read (db_player_query / db_player_statistics) —
// never a maintained counter — and the history is a server-side
// db_game_query page filtered by player id, so the view only holds the rows
// the user asked for. Game rows open on the analysis board exactly like the
// Games browse (read-only: the PGN loads, nothing is written back).
import { dialogShell } from './dialogs';
import { participantLabels } from './gameDisplay';
import { matchesPlayerSearch, normalizePlayerSearch } from './playerSearch';
import {
  library,
  loadAllPlayers,
  type GameQueryRow,
  type LibraryApi,
  type DuplicatePlayerName,
  type PlayerDeleteMode,
  type PlayerIdentity,
  type PlayerStatistics,
  type PlayerWithStats,
} from './libraryDb';
import { openPlayerDialog } from './playerDialog';
import {
  initOnlineAccountsView,
  type OnlineAccountsView,
  type OnlineAccountsViewOptions,
} from './onlineAccountsView';
import {
  listenSyncProgress,
  online,
  type OnlineAccountWithState,
  type OnlinePlayerSyncReport,
  type OnlineSyncProgressEvent,
} from './onlineDb';

export interface PlayersViewOptions {
  api?: LibraryApi;
  /** Open a game from the history on the analysis board. */
  onOpenGame?: (gameId: string) => void;
  /** The online-account management panel shown in the player profile. */
  accounts?: OnlineAccountsViewOptions;
  /**
   * Update every enabled online account of one player. Injectable so tests
   * (and embedded hosts) can drive the action without the real transport.
   */
  syncPlayer?: (playerId: string) => Promise<OnlinePlayerSyncReport>;
  /** Subscribe to the per-account progress of a player update. */
  listenProgress?: (
    handler: (progress: OnlineSyncProgressEvent) => void,
  ) => Promise<() => void>;
  /** Called after a player is created, edited or removed. */
  onChange?: () => void;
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
  const labels = participantLabels(row);
  const opponent = asWhite ? labels.black : labels.white;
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
  const onlineApi = opts.accounts?.api ?? online;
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
  const editBtn = root.querySelector<HTMLButtonElement>('.players__edit')!;
  const updateBtn = root.querySelector<HTMLButtonElement>('.players__update')!;
  const duplicatesEl = root.querySelector<HTMLElement>('.players__duplicates')!;
  const syncStatusEl = root.querySelector<HTMLElement>('.players__sync-status')!;
  const statsEl = root.querySelector<HTMLElement>('.players__stats')!;
  const profileErrorEl = root.querySelector<HTMLElement>('.players__profile-error')!;
  const profileStatusEl = root.querySelector<HTMLElement>('.players__profile-status')!;
  const historyEl = root.querySelector<HTMLElement>('.players__history-rows')!;
  const historyMoreBtn = root.querySelector<HTMLButtonElement>('.players__history-more')!;
  const addBtn = root.querySelector<HTMLButtonElement>('.players__add')!;
  const accountsEl = root.querySelector<HTMLElement>('.players__accounts');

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
      li.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        openPlayerMenu({ x: event.clientX, y: event.clientY }, player);
      });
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
      if (!append) void refreshDuplicates();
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

  /** Close the open profile without touching the selected player's data. */
  const closeProfile = (): void => {
    selected = null;
    stats = null;
    history = [];
    historyTotal = 0;
    profileEl.hidden = true;
    renderList();
    // No player is open, so the panel lists nothing of theirs.
    void accountsView?.setScope(null);
  };

  /** The right-click menu on a player row: open, edit or remove. */
  const openPlayerMenu = (
    point: { x: number; y: number },
    player: PlayerWithStats,
  ): void => {
    document.querySelectorAll('.cm-context-menu').forEach(existing => existing.remove());
    const menu = document.createElement('div');
    menu.className = 'cm-context-menu player-context-menu';
    menu.setAttribute('role', 'menu');
    menu.style.left = `${Math.min(point.x, Math.max(0, window.innerWidth - 200))}px`;
    menu.style.top = `${Math.min(point.y, Math.max(0, window.innerHeight - 150))}px`;
    document.body.append(menu);

    const close = (): void => {
      menu.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => document.addEventListener('click', close, { once: true }), 0);

    const item = (
      action: 'open' | 'edit' | 'merge' | 'remove',
      label: string,
      run: () => void,
    ): void => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-context-menu__item';
      button.dataset.action = `player-${action}`;
      button.dataset.playerId = player.id;
      button.textContent = label;
      button.addEventListener('click', event => {
        event.stopPropagation();
        close();
        run();
      });
      menu.append(button);
    };

    item('open', 'Open', () => void selectPlayer(player));
    item('edit', 'Edit', () => void openEditPlayer(player));
    item('merge', 'Merge into…', () => void openMergePlayer(player));
    item('remove', 'Remove', () => void removePlayer(player));
  };

  /** Ask what happens to the player's games before removing them. */
  const chooseRemovalMode = (name: string): Promise<PlayerDeleteMode | null> =>
    new Promise(resolve => {
      const { overlay, panel } = dialogShell();
      panel.classList.add('player-remove-dialog');
      panel.setAttribute('aria-label', 'Remove player?');
      const title = document.createElement('h3');
      title.className = 'cm-dialog-title';
      title.textContent = 'Remove player?';
      const text = document.createElement('p');
      text.className = 'player-remove-dialog__text';
      text.textContent = `Are you sure you want to remove '${name}'?`;
      const note = document.createElement('p');
      note.className = 'cm-dialog-note';
      note.textContent =
        'Removing games deletes only this player’s own games. Games played against another player in the list are kept as part of that player’s history.';
      const actions = document.createElement('div');
      actions.className = 'cm-actions';

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'cm-btn';
      cancel.dataset.action = 'cancel-remove-player';
      cancel.textContent = 'Cancel';

      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'cm-btn';
      keep.dataset.action = 'remove-player-keep-games';
      keep.textContent = 'Remove and keep games';

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'cm-btn cm-btn--danger';
      remove.dataset.action = 'remove-player-remove-games';
      remove.textContent = 'Remove and remove games';

      actions.append(cancel, keep, remove);
      panel.append(title, text, note, actions);

      const done = (mode: PlayerDeleteMode | null): void => {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(mode);
      };
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
          event.preventDefault();
          done(null);
        }
      };
      document.addEventListener('keydown', onKey, true);
      cancel.addEventListener('click', () => done(null));
      keep.addEventListener('click', () => done('keep_games'));
      remove.addEventListener('click', () => done('remove_games'));
    });

  /** Merge one player into another; everything moves, the source disappears. */
  const openMergePlayer = async (player: PlayerWithStats): Promise<void> => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('player-merge-dialog');
    panel.setAttribute('aria-label', 'Merge player');
    const title = document.createElement('h3');
    title.className = 'cm-dialog-title';
    title.textContent = 'Merge player';
    const text = document.createElement('p');
    text.className = 'cm-dialog-note';
    text.textContent = `Merge '${player.name}' into another player. Games, names and online accounts move; '${player.name}' is removed.`;
    const field = document.createElement('label');
    field.className = 'cm-field';
    field.textContent = 'Merge into';
    // Typeable dropdown, following the Games player selectors: the input
    // stays a plain text field and the suggestions open right under it.
    const fieldWrap = document.createElement('div');
    fieldWrap.className = 'player-merge-dialog__field';
    const input = document.createElement('input');
    input.className = 'cm-input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'Player name';
    input.dataset.field = 'merge-target';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    const matchesEl = document.createElement('ul');
    matchesEl.className = 'player-merge-dialog__suggestions';
    matchesEl.setAttribute('role', 'listbox');
    matchesEl.setAttribute('aria-label', 'Player suggestions');
    matchesEl.hidden = true;
    fieldWrap.append(input, matchesEl);
    const errorEl = document.createElement('p');
    errorEl.className = 'cm-error player-merge-dialog__error';
    errorEl.hidden = true;
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'cm-btn cm-btn--primary';
    confirm.textContent = 'Merge';
    actions.append(cancel, confirm);
    field.append(fieldWrap);
    panel.append(title, text, field, errorEl, actions);

    const done = (): void => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!matchesEl.hidden) {
          hideMatches();
          return;
        }
        done();
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', done);

    let allPlayers: PlayerWithStats[] = [];
    try {
      allPlayers = await loadAllPlayers(api);
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
      errorEl.hidden = false;
    }

    // Suggestions follow the same exact normalized substring rule as the
    // resolution below: lowercase, whitespace removed, contiguous match only.
    const suggestions = (): PlayerWithStats[] =>
      allPlayers
        .filter(candidate => candidate.id !== player.id)
        .filter(candidate => matchesPlayerSearch(candidate.name, input.value))
        .slice(0, 100);
    const hideMatches = (): void => {
      matchesEl.hidden = true;
      matchesEl.replaceChildren();
      input.setAttribute('aria-expanded', 'false');
    };
    const renderMatches = (): void => {
      matchesEl.replaceChildren();
      for (const candidate of suggestions()) {
        const option = document.createElement('li');
        option.className = 'player-merge-dialog__suggestion';
        option.setAttribute('role', 'option');
        option.dataset.playerId = candidate.id;
        option.textContent = candidate.name;
        option.addEventListener('mousedown', event => event.preventDefault());
        option.addEventListener('click', () => {
          input.value = candidate.name;
          hideMatches();
          input.focus();
        });
        matchesEl.append(option);
      }
      const show = allPlayers.length > 0 && matchesEl.children.length > 0;
      matchesEl.hidden = !show;
      input.setAttribute('aria-expanded', String(show));
    };
    input.addEventListener('focus', renderMatches);
    input.addEventListener('input', renderMatches);
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        hideMatches();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const first = matchesEl.querySelector<HTMLElement>('.player-merge-dialog__suggestion');
        if (first && !matchesEl.hidden) first.click();
        else submit();
      }
    });
    input.addEventListener('blur', () => window.setTimeout(hideMatches, 120));

    const resolveTarget = async (typed: string): Promise<string> => {
      if (!normalizePlayerSearch(typed)) {
        throw new Error('Enter the name of the player to merge into.');
      }
      // The same matcher decides what is listed; the exact normalized name
      // then picks the single target.
      const found = allPlayers.filter(candidate =>
        matchesPlayerSearch(candidate.name, typed),
      );
      const exact = found.filter(
        candidate =>
          normalizePlayerSearch(candidate.name) === normalizePlayerSearch(typed),
      );
      if (exact.length === 0) {
        throw new Error(`No player named '${typed.trim()}' exists. Merge into an existing player.`);
      }
      if (exact.length > 1) {
        throw new Error(`Several players are named '${typed.trim()}'. Rename them first.`);
      }
      if (exact[0]!.id === player.id) throw new Error('A player cannot be merged into itself.');
      return exact[0]!.id;
    };

    const submit = (): void => {
      errorEl.hidden = true;
      confirm.disabled = true;
      void resolveTarget(input.value)
        .then(targetId =>
          api.mergePlayers(player.id, targetId).then(async () => {
            done();
            if (selected?.id === player.id) closeProfile();
            await loadList(false);
            await refreshDuplicates();
            opts.onChange?.();
            statusEl.textContent = `Merged ${player.name}.`;
          }),
        )
        .catch((e: unknown) => {
          errorEl.textContent = e instanceof Error ? e.message : String(e);
          errorEl.hidden = false;
          confirm.disabled = false;
        });
    };
    confirm.addEventListener('click', submit);
    input.focus();
  };

  /** Legacy duplicate normalized names must be resolved by the user before the
   *  unique-name constraint can be applied. */
  const refreshDuplicates = async (): Promise<void> => {
    duplicatesEl.replaceChildren();
    let groups: DuplicatePlayerName[] = [];
    try {
      groups = await api.playerDuplicates();
    } catch {
      duplicatesEl.hidden = true;
      return;
    }
    duplicatesEl.hidden = groups.length === 0;
    if (!groups.length) {
      await api.finalizePlayerNames().catch(() => false);
      return;
    }
    const label = document.createElement('span');
    label.textContent = `${groups.length} name${groups.length === 1 ? '' : 's'} shared by several players.`;
    const resolve = document.createElement('button');
    resolve.type = 'button';
    resolve.className = 'players__duplicates-resolve';
    resolve.textContent = 'Resolve';
    resolve.addEventListener('click', () => void openDuplicateResolver(groups));
    duplicatesEl.append(label, resolve);
  };

  /** One dialog for every duplicate group: keep one player and merge the rest
   *  into it, or rename through the normal edit dialog. */
  const openDuplicateResolver = async (groups: DuplicatePlayerName[]): Promise<void> => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('player-duplicates-dialog');
    panel.setAttribute('aria-label', 'Duplicate player names');
    const title = document.createElement('h3');
    title.className = 'cm-dialog-title';
    title.textContent = 'Duplicate player names';
    const note = document.createElement('p');
    note.className = 'cm-dialog-note';
    note.textContent =
      'These players share a normalized name. Keep one and merge the others into it, or rename a player so they stay separate people.';
    const body = document.createElement('div');
    body.className = 'player-duplicates-dialog__groups';
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cm-btn';
    close.textContent = 'Close';
    actions.append(close);
    panel.append(title, note, body, actions);

    const done = (): void => overlay.remove();
    close.addEventListener('click', done);

    for (const group of groups) {
      const section = document.createElement('section');
      section.className = 'player-duplicates-dialog__group';
      const head = document.createElement('h4');
      head.textContent = group.players[0]?.name ?? group.nameNorm;
      section.append(head);
      for (const player of group.players) {
        const row = document.createElement('div');
        row.className = 'player-duplicates-dialog__row';
        const name = document.createElement('span');
        name.textContent = player.name;
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'cm-btn';
        rename.textContent = 'Rename';
        rename.addEventListener('click', () => {
          done();
          void openEditPlayer(player);
        });
        const keep = document.createElement('button');
        keep.type = 'button';
        keep.className = 'cm-btn cm-btn--primary';
        keep.textContent = 'Keep this one';
        keep.addEventListener('click', () => {
          keep.disabled = true;
          void (async () => {
            try {
              for (const other of group.players) {
                if (other.id === player.id) continue;
                await api.mergePlayers(other.id, player.id);
              }
              await api.finalizePlayerNames();
              done();
              await loadList(false);
              await refreshDuplicates();
              opts.onChange?.();
            } catch (e) {
              keep.disabled = false;
              head.textContent = `${head.textContent}: ${e instanceof Error ? e.message : String(e)}`;
            }
          })();
        });
        row.append(name, rename, keep);
        section.append(row);
      }
      body.append(section);
    }
  };

  const removePlayer = async (player: PlayerWithStats): Promise<void> => {
    const mode = await chooseRemovalMode(player.name);
    if (!mode) return;
    try {
      await api.deletePlayer(player.id, mode);
      if (selected?.id === player.id) closeProfile();
      await loadList(false);
      statusEl.textContent =
        mode === 'remove_games'
          ? `Removed ${player.name} and their games.`
          : `Removed ${player.name}; their games were kept.`;
      opts.onChange?.();
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
    }
  };

  const openEditPlayer = async (
    player: Pick<PlayerWithStats, 'id' | 'name' | 'notes'>,
  ): Promise<void> => {
    let accounts: OnlineAccountWithState[] = [];
    let identities: PlayerIdentity[] = [];
    try {
      [accounts, identities] = await Promise.all([
        onlineApi.listAccounts(player.id),
        api.listPlayerIdentities(player.id),
      ]);
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
      return;
    }
    let savedPlayer: Pick<PlayerWithStats, 'id' | 'name' | 'notes'> | null = null;
    const saved = await openPlayerDialog({
      mode: 'edit',
      name: player.name,
      notes: player.notes,
      accounts,
      identities,
      onSubmit: async values => {
        const updated = await api.updatePlayer(player.id, {
          name: values.name,
          notes: values.notes,
        });
        for (const id of values.removedIdentityIds) {
          await api.deletePlayerIdentity(id);
        }
        for (const identity of values.addedIdentities) {
          await api.createPlayerIdentity({
            playerId: player.id,
            identityType: identity.identityType,
            name: identity.name,
          });
        }
        for (const id of values.removedAccountIds) {
          await onlineApi.deleteAccount({ id, mode: 'keep_games' });
        }
        for (const account of values.renamedAccounts) {
          await onlineApi.updateAccount({ id: account.id, username: account.username });
        }
        for (const account of values.addedAccounts) {
          await onlineApi.createAccount({
            playerId: player.id,
            platform: account.platform,
            username: account.username,
          });
        }
        savedPlayer = { ...player, ...updated };
      },
    });
    // Both values are assigned inside the dialog callback, so they are read
    // through functions: control-flow narrowing would otherwise treat them as
    // still-null.
    const savedValues = (): Pick<PlayerWithStats, 'id' | 'name' | 'notes'> | null => savedPlayer;
    const edited = savedValues();
    if (!saved || !edited) return;
    await loadList(false);
    const currentPlayer = (): PlayerWithStats | null => selected;
    const current = currentPlayer();
    if (current && current.id === player.id) {
      const next = { ...current, ...edited };
      selected = next;
      nameEl.textContent = next.name;
      await accountsView?.refresh();
      await loadProfile(next);
    }
    statusEl.textContent = `Updated ${edited.name}.`;
    opts.onChange?.();
  };

  /** Create a player before any games exist, with optional online accounts. */
  const addPlayer = async (): Promise<void> => {
    let created: PlayerWithStats | null = null;
    let linkedAccounts = 0;
    const saved = await openPlayerDialog({
      mode: 'create',
      onSubmit: async values => {
        const player = await api.createPlayer(values.name, values.notes);
        for (const account of values.addedAccounts) {
          await onlineApi.createAccount({
            playerId: player.id,
            platform: account.platform,
            username: account.username,
          });
        }
        linkedAccounts = values.addedAccounts.length;
        created = {
          ...player,
          totalGames: 0,
          whiteGames: 0,
          blackGames: 0,
          wins: 0,
          losses: 0,
          draws: 0,
          unknownGames: 0,
          firstGameDate: null,
          lastGameDate: null,
        };
      },
    });
    if (!saved || !created) return;
    const newPlayer = created as PlayerWithStats;
    await loadList(false);
    await selectPlayer(newPlayer);
    statusEl.textContent = linkedAccounts
      ? `Added ${newPlayer.name} and linked ${plural(linkedAccounts, 'online account')}.`
      : `Added ${newPlayer.name}. Link an online account to load games.`;
    opts.onChange?.();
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
  editBtn.addEventListener('click', () => {
    if (selected) void openEditPlayer(selected);
  });
  backBtn.addEventListener('click', closeProfile);

  void loadList(false);

  return { root, refresh };
}
