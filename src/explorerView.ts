// Read-only opening explorer for the Analysis view.
//
// Clicking a move plays it on the analysis board through the caller's
// move-tree API; the board jump re-anchors the panel at the new position. The
// internal line/back/reset path remains only as a fallback when no board
// callback is supplied (and while an editable study is open), so the explorer
// can still be browsed without editing a study. Each row also exposes the
// White/draw/Black outcome split, not just the move-frequency percentage.
//
// Filters live above the move tree in the left column, while the explorer
// results live under the engine in the right column. Both use the same
// server-side WHERE builder as the game library, so an aggregate can never
// include games the library would not show for the same filters.
import {
  library,
  loadAllPlayers,
  type ExplorerMove,
  type ExplorerQuery,
  type ExplorerResponse,
  type GameQuery,
  type GameQueryRow,
  type LibraryApi,
  type Player,
} from './libraryDb';
import { dialogShell } from './dialogs';
import { filterFromTree, flattenLeaves } from './hierarchyPicker';
import { renderCollectionFilterDropdown } from './collectionFilterDropdown';
import type { LibraryTree } from './libraryDb';
import { participantLabels } from './gameDisplay';
import { LS_KEYS, type KeyValueStore } from './settings';

export interface ExplorerViewOptions {
  api?: LibraryApi;
  /** Where the filter panel lives; defaults to the explorer root. */
  filterRoot?: HTMLElement;
  /** Persistence for the board-position filter toggle; defaults to localStorage. */
  store?: KeyValueStore | null;
  /** Transfer an explorer line onto the editable analysis tree. */
  onAnalyze?: (ucis: string[]) => void;
  /** Report the continuations currently rendered for the anchored position. */
  onMovesChanged?: (fen: string, moves: readonly ExplorerMove[]) => void;
  /** Open a filtered game's PGN on the analysis board. */
  onOpenGame?: (gameId: string) => void;
}

export interface ExplorerView {
  root: HTMLElement;
  /** Re-anchor at the analysis position and clear the explorer line. */
  onAnalysisMoved(fen: string): Promise<void>;
  /** Reload filter options and the current position's statistics. */
  refresh(): Promise<void>;
  /** Hide the Analyze transfer while an editable study is open. */
  setStudyMode(on: boolean): void;
  /** Show a specific set of games (used when several library games are opened). */
  showGames(gameIds: string[]): Promise<void>;
  /** Reset every filter and clear the explorer line and results. */
  reset(): Promise<void>;
}

const GAME_LIMIT = 50;

const browserStore = (): KeyValueStore | null => {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Storage may be blocked in a sandboxed context.
  }
  try {
    if (typeof window !== 'undefined') return window.localStorage;
  } catch {
    // Same for the window-scoped handle.
  }
  return null;
};

const readStoredBool = (store: KeyValueStore | null, key: string): boolean =>
  store?.getItem(key) === 'true';

interface ExplorerStep {
  uci: string;
  san: string;
  fenAfter: string;
}

type ExplorerColor = '' | 'white' | 'black';

interface Filters {
  filterKeys: string[];
  playerId: string;
  /** Free-text player-name filter; applies without choosing a player. */
  playerName: string;
  color: ExplorerColor;
  dateFrom: string;
  dateTo: string;
  includeUndated: boolean;
  opponentPlayerId: string;
  result: string;
  opening: string;
  eco: string;
}

const freshFilters = (): Filters => ({
  filterKeys: [],
  playerId: '',
  playerName: '',
  color: '',
  dateFrom: '',
  dateTo: '',
  includeUndated: true,
  opponentPlayerId: '',
  result: '',
  opening: '',
  eco: '',
});

const advancedFilterCount = (filters: Filters): number =>
  (filters.opponentPlayerId ? 1 : 0) +
  (filters.result ? 1 : 0) +
  (filters.opening.trim() ? 1 : 0) +
  (filters.eco.trim() ? 1 : 0) +
  (filters.includeUndated ? 0 : 1);

/**
 * The folder selection is a filter unless every selectable folder is chosen.
 * Choosing none is still a filter (it matches no game), distinct from "all
 * folders" which leaves the library unfiltered.
 */
const folderFilterActive = (
  keys: readonly string[],
  leaves: readonly string[],
): boolean => {
  if (leaves.length === 0) return false;
  if (keys.length === 0) return true;
  const selected = new Set(keys);
  return !leaves.every(key => selected.has(key));
};

const activeFilterCount = (filters: Filters, leaves: readonly string[]): number =>
  (folderFilterActive(filters.filterKeys, leaves) ? 1 : 0) +
  (filters.playerId || filters.playerName.trim() ? 1 : 0) +
  (filters.color ? 1 : 0) +
  (filters.dateFrom.trim() ? 1 : 0) +
  (filters.dateTo.trim() ? 1 : 0) +
  advancedFilterCount(filters);

const hasAnyFilter = (filters: Filters, leaves: readonly string[]): boolean =>
  activeFilterCount(filters, leaves) > 0;

const percentageLabel = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  const rounded = Math.round(value);
  return rounded === 0 ? '<1%' : `${rounded}%`;
};

interface PlayerComboConfig {
  root: HTMLElement;
  input: HTMLInputElement;
  toggle: HTMLButtonElement;
  list: HTMLUListElement;
  players: () => Player[];
  selectedId: () => string;
  onSelect: (id: string) => void;
  anyLabel: string;
  /** Free text to show when no player is selected (partial-name filtering). */
  text?: () => string;
  /** Called on every keystroke; enables filtering by a name that is not picked. */
  onText?: (text: string) => void;
}

interface PlayerCombo {
  sync(): void;
  close(): void;
  destroy(): void;
}

/**
 * Accessible typeahead player picker. Typing narrows the loaded player list
 * (matching anywhere in the name, case-insensitive); the arrow toggles the
 * full list. Selection is what applies the filter — merely typing never
 * issues a query, so the explorer does not jump around while searching.
 */
function initPlayerCombo(config: PlayerComboConfig): PlayerCombo {
  const { root, input, toggle, list } = config;
  let open = false;
  let active = -1;
  let options: Array<{ id: string; name: string }> = [];

  const selectedName = (): string =>
    config.players().find(player => player.id === config.selectedId())?.name ?? '';

  const filtered = (): Array<{ id: string; name: string }> => {
    const typed = input.value.trim();
    const selected = selectedName();
    const showAll = typed === '' || typed === selected;
    const needle = typed.toLowerCase();
    const matches = config
      .players()
      .filter(player => showAll || player.name.toLowerCase().includes(needle))
      .slice(0, 100)
      .map(player => ({ id: player.id, name: player.name }));
    return [{ id: '', name: config.anyLabel }, ...matches];
  };

  const highlight = (): void => {
    [...list.querySelectorAll<HTMLElement>('.player-combo__option')].forEach((el, index) => {
      el.classList.toggle('is-active', index === active);
    });
    const el = list.children[active] as HTMLElement | undefined;
    el?.scrollIntoView?.({ block: 'nearest' });
  };

  const render = (): void => {
    options = filtered();
    list.innerHTML = '';
    if (options.length <= 1) {
      const empty = document.createElement('li');
      empty.className = 'player-combo__empty';
      empty.textContent = 'No matching player';
      list.append(empty);
    }
    for (const [index, option] of options.entries()) {
      const item = document.createElement('li');
      item.className = 'player-combo__option';
      item.setAttribute('role', 'option');
      item.dataset.id = option.id;
      item.setAttribute('aria-selected', String(option.id === config.selectedId()));
      item.textContent = option.name;
      if (index === active) item.classList.add('is-active');
      item.addEventListener('pointerdown', event => event.preventDefault());
      item.addEventListener('click', () => choose(option.id));
      list.append(item);
    }
    if (active >= options.length) active = options.length - 1;
    highlight();
  };

  const openList = (): void => {
    open = true;
    options = filtered();
    const selectedId = config.selectedId();
    const selected = selectedId ? options.findIndex(option => option.id === selectedId) : -1;
    active =
      selected >= 0
        ? selected
        : input.value.trim() && options.length > 1
          ? 1
          : 0;
    render();
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-expanded', 'true');
  };

  const closeList = (): void => {
    open = false;
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-expanded', 'false');
  };

  const sync = (): void => {
    input.value = selectedName() || config.text?.() || '';
    if (open) render();
  };

  const choose = (id: string): void => {
    closeList();
    config.onSelect(id);
    sync();
  };

  input.addEventListener('focus', () => {
    if (!open) openList();
  });

  input.addEventListener('input', () => {
    active = 0;
    openList();
    config.onText?.(input.value);
    if (input.value.trim() === '') {
      config.onSelect('');
    }
  });

  input.addEventListener('keydown', event => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        openList();
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      active = Math.min(options.length - 1, active + 1);
      highlight();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      active = Math.max(0, active - 1);
      highlight();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = options[active];
      if (option) choose(option.id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeList();
      sync();
      input.blur();
    } else if (event.key === 'Tab') {
      closeList();
    }
  });

  input.addEventListener('blur', () => {
    window.setTimeout(() => {
      if (!root.contains(document.activeElement)) {
        closeList();
        sync();
      }
    }, 0);
  });

  toggle.addEventListener('click', () => {
    if (open) {
      closeList();
      sync();
    } else {
      input.focus();
      openList();
    }
  });

  const onOutside = (event: Event): void => {
    if (!root.contains(event.target as Node)) {
      closeList();
      sync();
    }
  };
  document.addEventListener('pointerdown', onOutside, true);

  return {
    sync,
    close: closeList,
    destroy: () => {
      closeList();
      document.removeEventListener('pointerdown', onOutside, true);
    },
  };
}

interface AdvancedValues {
  opponentPlayerId: string;
  result: string;
  opening: string;
  eco: string;
  includeUndated: boolean;
}

/** Advanced filters dialog: same semantics as the game library, minus the
 *  player/color/date controls already visible in the basic panel. */
function advancedFiltersDialog(
  filters: Filters,
  players: Player[],
  hasPlayer: boolean,
): Promise<AdvancedValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('analysis-advanced');

    const title = document.createElement('h2');
    title.className = 'cm-dialog-title';
    title.textContent = 'Advanced filters';

    const hint = document.createElement('p');
    hint.className = 'analysis-advanced__hint';
    hint.textContent = hasPlayer
      ? 'Narrow the selected player’s games further.'
      : 'Select a player in the library panel to use result filters.';

    const grid = document.createElement('div');
    grid.className = 'analysis-advanced__grid';

    const field = (labelText: string, wide = false): HTMLElement => {
      const label = document.createElement('label');
      label.className = wide ? 'cm-field cm-field--wide' : 'cm-field';
      label.textContent = labelText;
      grid.append(label);
      return label;
    };

    const opponentField = field('Opponent');
    opponentField.setAttribute('for', 'advanced-opponent');
    const combo = document.createElement('div');
    combo.className = 'player-combo';
    const opponentInput = document.createElement('input');
    opponentInput.id = 'advanced-opponent';
    opponentInput.className = 'player-combo__input';
    opponentInput.type = 'text';
    opponentInput.autocomplete = 'off';
    opponentInput.spellcheck = false;
    opponentInput.placeholder = 'Any opponent';
    opponentInput.dataset.field = 'opponent';
    opponentInput.setAttribute('role', 'combobox');
    opponentInput.setAttribute('aria-autocomplete', 'list');
    opponentInput.setAttribute('aria-expanded', 'false');
    const opponentToggle = document.createElement('button');
    opponentToggle.type = 'button';
    opponentToggle.className = 'player-combo__toggle';
    opponentToggle.setAttribute('aria-label', 'Show opponents');
    opponentToggle.setAttribute('aria-expanded', 'false');
    opponentToggle.textContent = '▾';
    const opponentList = document.createElement('ul');
    opponentList.className = 'player-combo__options';
    opponentList.setAttribute('role', 'listbox');
    opponentList.hidden = true;
    combo.append(opponentInput, opponentToggle, opponentList);
    opponentField.append(combo);

    let opponentId = filters.opponentPlayerId;
    const opponentCombo = initPlayerCombo({
      root: combo,
      input: opponentInput,
      toggle: opponentToggle,
      list: opponentList,
      players: () => players,
      selectedId: () => opponentId,
      onSelect: id => {
        opponentId = id;
        opponentInput.value = players.find(player => player.id === id)?.name ?? '';
      },
      anyLabel: 'Any opponent',
    });
    opponentCombo.sync();

    const resultField = field('Result');
    const resultSelect = document.createElement('select');
    resultSelect.dataset.field = 'result';
    resultSelect.innerHTML =
      '<option value="">Any result</option>' +
      '<option value="win">Player won</option>' +
      '<option value="loss">Player lost</option>' +
      '<option value="draw">Draw</option>' +
      '<option value="unknown">Unfinished</option>';
    resultSelect.value = filters.result;
    resultSelect.disabled = !hasPlayer;
    resultField.append(resultSelect);

    const openingField = field('Opening name', true);
    const openingInput = document.createElement('input');
    openingInput.type = 'text';
    openingInput.dataset.field = 'opening';
    openingInput.className = 'cm-input';
    openingInput.placeholder = 'e.g. Italian Game';
    openingInput.value = filters.opening;
    openingField.append(openingInput);

    const ecoField = field('ECO');
    const ecoInput = document.createElement('input');
    ecoInput.type = 'text';
    ecoInput.dataset.field = 'eco';
    ecoInput.className = 'cm-input';
    ecoInput.placeholder = 'e.g. C50';
    ecoInput.value = filters.eco;
    ecoField.append(ecoInput);

    const undatedField = field('Date', true);
    undatedField.classList.add('cm-field--check');
    const undated = document.createElement('input');
    undated.type = 'checkbox';
    undated.dataset.field = 'include-undated';
    undated.checked = filters.includeUndated;
    undatedField.append(undated, document.createTextNode('Include games without a date'));
    undatedField.prepend(undated);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'cm-btn';
    clear.textContent = 'Clear advanced';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'cm-btn cm-btn--primary';
    apply.textContent = 'Apply filters';
    const spacer = document.createElement('span');
    spacer.style.flex = '1';
    actions.append(clear, spacer, cancel, apply);

    panel.append(title, hint, grid, actions);

    let detach: () => void;
    const done = (value: AdvancedValues | null): void => {
      opponentCombo.destroy();
      detach();
      overlay.remove();
      resolve(value);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        done(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    detach = () => document.removeEventListener('keydown', onKey, true);

    clear.addEventListener('click', () => {
      opponentId = '';
      opponentInput.value = '';
      resultSelect.value = '';
      openingInput.value = '';
      ecoInput.value = '';
      undated.checked = true;
    });
    cancel.addEventListener('click', () => done(null));
    apply.addEventListener('click', () =>
      done({
        opponentPlayerId: opponentId,
        result: resultSelect.value,
        opening: openingInput.value.trim(),
        eco: ecoInput.value.trim(),
        includeUndated: undated.checked,
      }),
    );
    apply.focus();
  });
}

export function initExplorerView(
  root: HTMLElement,
  opts: ExplorerViewOptions = {},
): ExplorerView {
  const api = opts.api ?? library;
  const filterRoot = opts.filterRoot ?? root;
  const store = opts.store === undefined ? browserStore() : opts.store;

  const locationEl = filterRoot.querySelector<HTMLElement>('.explorer__location')!;
  const playerInput = filterRoot.querySelector<HTMLInputElement>('.explorer__player')!;
  const playerToggle = filterRoot.querySelector<HTMLButtonElement>('.explorer__player-toggle')!;
  const playerList = filterRoot.querySelector<HTMLUListElement>('.explorer__player-options')!;
  const playerComboRoot = playerInput.closest<HTMLElement>('.player-combo') ?? playerInput;
  const colorEl = filterRoot.querySelector<HTMLSelectElement>('.explorer__color')!;
  const fromEl = filterRoot.querySelector<HTMLInputElement>('.explorer__from')!;
  const toEl = filterRoot.querySelector<HTMLInputElement>('.explorer__to')!;
  const clearEl = filterRoot.querySelector<HTMLButtonElement>('.explorer__clear-filters')!;
  const advancedEl = filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__advanced')!;
  const badgeEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__badge')!;
  const activeEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__active')!;
  const openEl = filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__open')!;
  const positionEl = filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__position')!;
  const countEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__count')!;
  const dialogEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__dialog')!;
  const dialogPanelEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__panel')!;
  const applyEl = filterRoot.querySelector<HTMLButtonElement>('.explorer__apply')!;
  const cancelEl = filterRoot.querySelector<HTMLButtonElement>('.explorer__cancel')!;
  const filtersSummaryEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__summary')!;
  const gameSectionEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__games')!;
  const gameListEl = filterRoot.querySelector<HTMLOListElement>('.analysis-filter__game-list')!;
  const gameStatusEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__games-status')!;
  const gameEmptyEl = filterRoot.querySelector<HTMLElement>('.analysis-filter__games-empty')!;
  const gameMoreEl = filterRoot.querySelector<HTMLButtonElement>('.analysis-filter__games-more')!;
  const backEl = root.querySelector<HTMLButtonElement>('.explorer__back')!;
  const lineEl = root.querySelector<HTMLElement>('.explorer__line')!;
  const statusEl = root.querySelector<HTMLElement>('.explorer__status')!;
  const summaryEl = root.querySelector<HTMLElement>('.explorer__summary')!;
  const loadingEl = root.querySelector<HTMLElement>('.explorer__loading')!;
  const movesEl = root.querySelector<HTMLElement>('.explorer__moves')!;
  const emptyEl = root.querySelector<HTMLElement>('.explorer__empty')!;
  const errorEl = root.querySelector<HTMLElement>('.explorer__error')!;

  let anchorFen = '';
  let steps: ExplorerStep[] = [];
  let filters = freshFilters();
  /** Uncommitted filter values while the funnel dialog is open. */
  let draft = freshFilters();
  let dialogOpen = false;
  /** Games opened explicitly from the library; cleared on any filter change. */
  let pinnedGameIds: string[] = [];
  let response: ExplorerResponse | null = null;
  let loading = false;
  let seq = 0;
  let error: string | null = null;
  let tree: LibraryTree | null = null;
  let folderSelectionReady = false;
  let players: Player[] = [];
  let games: GameQueryRow[] = [];
  let gameTotal = 0;
  let gameLoading = false;
  let gameError: string | null = null;
  let gameSeq = 0;
  let studyMode = false;
  let trackPosition = readStoredBool(store, LS_KEYS.analysisPositionFilter);

  const folderLeaves = (): string[] => (tree ? flattenLeaves(tree.roots) : []);
  const freshFiltersForTree = (): Filters => ({
    ...freshFilters(),
    filterKeys: folderLeaves(),
  });

  const playerCombo = initPlayerCombo({
    root: playerComboRoot,
    input: playerInput,
    toggle: playerToggle,
    list: playerList,
    players: () => players,
    selectedId: () => (dialogOpen ? draft.playerId : filters.playerId),
    text: () => (dialogOpen ? draft.playerName : filters.playerName),
    onText: text => {
      const target = dialogOpen ? draft : filters;
      const selected = players.find(player => player.id === target.playerId);
      if (selected && selected.name !== text.trim()) {
        target.playerId = '';
        target.color = '';
        target.result = '';
        if (dialogOpen) {
          colorEl.value = '';
          colorEl.disabled = true;
        }
      }
      target.playerName = text;
      renderDialogMeta();
    },
    onSelect: id => {
      const target = dialogOpen ? draft : filters;
      target.playerName = '';
      if (target.playerId === id) return;
      target.playerId = id;
      if (!id) {
        target.color = '';
        target.result = '';
      }
      if (!dialogOpen) {
        applyFilterChange();
        return;
      }
      colorEl.value = target.color;
      colorEl.disabled = target.playerId === '';
      renderDialogMeta();
    },
    anyLabel: 'Any player',
  });

  const currentFen = (): string =>
    steps.length ? steps[steps.length - 1].fenAfter : anchorFen;

  /** Every folder selected (the default once the tree has loaded): the
   *  library is active and unfiltered, showing every game. */
  const allFoldersSelected = (): boolean => {
    if (!folderSelectionReady) return false;
    const leaves = folderLeaves();
    if (leaves.length === 0) return false;
    const selected = new Set(filters.filterKeys);
    return leaves.every(key => selected.has(key));
  };

  const anyGamesFilter = (): boolean =>
    hasAnyFilter(filters, folderLeaves()) ||
    pinnedGameIds.length > 0 ||
    allFoldersSelected();
  const positionFilterActive = (): boolean => trackPosition && anchorFen !== '';
  /** The game list opens for explicit filters/pins, the board-position
   *  toggle, or the all-folders-selected default (every game). */
  const showsGames = (): boolean => anyGamesFilter() || positionFilterActive();

  const scopeFilters = (): Omit<ExplorerQuery, 'fen'> => {
    // Games opened manually from the library bypass the active filters
    // entirely: only the chosen games are in scope. The filters themselves
    // are kept untouched and re-apply (clearing the pins) as soon as the
    // user applies filters again.
    if (pinnedGameIds.length > 0) {
      return { includeUndated: true, gameIds: [...pinnedGameIds] };
    }
    const query: Omit<ExplorerQuery, 'fen'> = {
      includeUndated: filters.includeUndated,
    };
    if (tree && folderFilterActive(filters.filterKeys, folderLeaves())) {
      if (filters.filterKeys.length === 0) {
        query.matchNone = true;
      } else {
        const selected = filterFromTree(tree, filters.filterKeys);
        query.classifications = selected.classifications.length ? selected.classifications : null;
        query.providers = selected.providers.length ? selected.providers : null;
        query.providerIds = selected.providerIds.length ? selected.providerIds : null;
        query.onlineAccountIds = selected.onlineAccountIds.length ? selected.onlineAccountIds : null;
        query.onlineAccountKeys = selected.onlineAccountKeys.length ? selected.onlineAccountKeys : null;
        query.collectionIds = selected.collectionIds.length ? selected.collectionIds : null;
        query.custom = selected.custom || null;
      }
    }
    if (filters.playerId) {
      query.playerId = filters.playerId;
      if (filters.color) query.color = filters.color;
      if (filters.result) query.result = filters.result;
    } else if (filters.playerName.trim()) {
      // Typing a name without picking a player narrows to every game where
      // either side matches the substring ("im" → Pim, Tim, Jim).
      query.search = filters.playerName.trim();
    }
    if (filters.opponentPlayerId) query.opponentPlayerId = filters.opponentPlayerId;
    if (filters.dateFrom) query.dateFrom = filters.dateFrom;
    if (filters.dateTo) query.dateTo = filters.dateTo;
    if (filters.opening.trim()) query.opening = filters.opening.trim();
    if (filters.eco.trim()) query.eco = filters.eco.trim();
    return query;
  };

  const scope = (): ExplorerQuery => ({ fen: currentFen(), ...scopeFilters() });

  const gameQuery = (offset: number): GameQuery => ({
    ...scopeFilters(),
    // Pinned (manually opened) games bypass every filter, including the
    // board-position narrowing.
    positionFen:
      pinnedGameIds.length > 0 ? null : positionFilterActive() ? anchorFen : null,
    sort: 'date',
    direction: 'desc',
    limit: GAME_LIMIT,
    offset,
  });

  const renderDialogMeta = (): void => {
    advancedEl.title = 'More filters: opponent, result, opening, ECO, undated games';
    const advanced = advancedFilterCount(draft);
    badgeEl.hidden = advanced === 0;
    badgeEl.textContent = String(advanced);
    clearEl.disabled = !hasAnyFilter(draft, folderLeaves());
    const total = activeFilterCount(draft, folderLeaves());
    activeEl.textContent = total ? `${total} filter${total === 1 ? '' : 's'} active` : '';
  };

  const renderFolderFilter = (source: Filters): void => {
    if (!tree) return;
    renderCollectionFilterDropdown(locationEl, tree, source.filterKeys, keys => {
      draft.filterKeys = keys;
      renderFolderFilter(draft);
      renderDialogMeta();
    });
  };

  const renderDialogFields = (): void => {
    renderFolderFilter(draft);
    playerCombo.sync();
    colorEl.value = draft.color;
    colorEl.disabled = draft.playerId === '';
    if (!draft.playerId) {
      draft.color = '';
      colorEl.value = '';
    }
    fromEl.value = draft.dateFrom;
    toEl.value = draft.dateTo;
    renderDialogMeta();
  };

  function renderFilters(): void {
    if (filters.playerId && !players.some(player => player.id === filters.playerId)) {
      filters.playerId = '';
      filters.color = '';
      filters.result = '';
    }
    if (dialogOpen) {
      if (draft.playerId && !players.some(player => player.id === draft.playerId)) {
        draft.playerId = '';
        draft.color = '';
        draft.result = '';
      }
      renderDialogFields();
    } else {
      playerCombo.sync();
    }

    const total = activeFilterCount(filters, folderLeaves());
    filtersSummaryEl.textContent = total
      ? `${total} filter${total === 1 ? '' : 's'} active`
      : 'No filters applied';
    countEl.hidden = total === 0;
    countEl.textContent = String(total);
    filterRoot.classList.toggle('has-filters', total > 0);
  }

  const renderPositionToggle = (): void => {
    positionEl.setAttribute('aria-pressed', String(trackPosition));
  };

  const openDialog = (): void => {
    draft = { ...filters, filterKeys: [...filters.filterKeys] };
    dialogOpen = true;
    renderDialogFields();
    // Inside the layout's stacking context the fixed overlay would paint
    // below the site header; host it at body level like dialogShell's modals.
    if (dialogEl.parentElement !== document.body) document.body.append(dialogEl);
    dialogEl.hidden = false;
    openEl.setAttribute('aria-expanded', 'true');
    // Focus the panel itself: focusing the player field would highlight its
    // text and pop the player suggestions open immediately.
    playerCombo.close();
    dialogPanelEl.focus();
  };

  const closeDialog = (): void => {
    dialogOpen = false;
    dialogEl.hidden = true;
    openEl.setAttribute('aria-expanded', 'false');
    playerCombo.close();
  };

  const renderGame = (game: GameQueryRow): HTMLElement => {
    const item = document.createElement('li');
    item.className = 'analysis-filter__game';
    item.dataset.id = game.id;
    item.tabIndex = 0;
    item.setAttribute('role', 'link');
    const { white, black } = participantLabels(game);
    item.setAttribute(
      'aria-label',
      `Open ${white} vs ${black}, ${game.result}, ${game.date ?? 'no date'}`,
    );
    item.title = `${white} vs ${black} · ${game.result} · ${game.date ?? 'no date'}`;

    const players = document.createElement('span');
    players.className = 'analysis-filter__game-players';
    const player = (name: string | null, color: 'white' | 'black'): HTMLElement => {
      const el = document.createElement('span');
      el.className = `analysis-filter__game-player analysis-filter__game-player--${color}`;
      el.textContent = name ?? 'Unknown';
      return el;
    };
    players.append(player(white, 'white'), player(black, 'black'));

    const meta = document.createElement('span');
    meta.className = 'analysis-filter__game-meta';
    const result = document.createElement('span');
    result.className = 'analysis-filter__game-result';
    result.textContent = game.result;
    const date = document.createElement('span');
    date.className = 'analysis-filter__game-date';
    date.textContent = game.date ?? '—';
    meta.append(result, date);

    item.append(players, meta);
    const open = (): void => opts.onOpenGame?.(game.id);
    item.addEventListener('click', open);
    item.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    return item;
  };

  const renderGames = (): void => {
    const filtered = showsGames();
    gameSectionEl.hidden = !filtered;
    gameListEl.innerHTML = '';
    gameEmptyEl.hidden = true;
    gameEmptyEl.textContent = '';
    if (!filtered) {
      gameStatusEl.textContent = '';
      gameMoreEl.hidden = true;
      gameListEl.hidden = true;
      return;
    }
    if (gameError) {
      gameStatusEl.textContent = '';
      gameEmptyEl.textContent = gameError;
      gameEmptyEl.hidden = false;
    } else {
      gameStatusEl.textContent = gameLoading
        ? 'Loading…'
        : gameTotal > 0
          ? `Showing ${games.length} of ${gameTotal}`
          : '';
      if (!gameLoading && games.length === 0) {
        gameEmptyEl.textContent = 'No games match these filters.';
        gameEmptyEl.hidden = false;
      }
    }
    for (const game of games) gameListEl.append(renderGame(game));
    gameListEl.hidden = games.length === 0;
    gameMoreEl.hidden = gameError !== null || games.length >= gameTotal || gameTotal === 0;
    gameMoreEl.disabled = gameLoading;
  };

  const resetGames = (): void => {
    gameSeq += 1;
    games = [];
    gameTotal = 0;
    gameLoading = false;
    gameError = null;
    renderGames();
  };

  const loadGames = async (append = false): Promise<void> => {
    if (!showsGames()) {
      resetGames();
      return;
    }
    const mine = ++gameSeq;
    const offset = append ? games.length : 0;
    gameLoading = true;
    gameError = null;
    renderGames();
    try {
      const result = await api.queryGames(gameQuery(offset));
      if (mine !== gameSeq) return;
      gameTotal = result.total;
      games = append ? [...games, ...result.items] : result.items;
    } catch (e) {
      if (mine !== gameSeq) return;
      games = [];
      gameTotal = 0;
      gameError = e instanceof Error ? e.message : String(e);
    } finally {
      if (mine === gameSeq) {
        gameLoading = false;
        renderGames();
      }
    }
  };

  const renderLine = (): void => {
    lineEl.textContent = steps.length ? steps.map(step => step.san).join(' ') : 'Current position';
    backEl.hidden = steps.length === 0;
  };

  const renderSummary = (): void => {
    summaryEl.innerHTML = '';
    emptyEl.hidden = true;
    emptyEl.textContent = '';
    if (!response) {
      if (!loading && !error && !anyGamesFilter()) {
        emptyEl.textContent = 'Choose a PGN folder or filter to explore games.';
        emptyEl.hidden = false;
      }
      return;
    }
    const strong = document.createElement('strong');
    strong.textContent = String(response.totalGames);
    summaryEl.append(strong, document.createTextNode(` game${response.totalGames === 1 ? '' : 's'}`));
    if (response.skippedGames > 0) {
      const skipped = document.createElement('span');
      skipped.className = 'explorer__skipped';
      skipped.textContent = ` · ${response.skippedGames} skipped`;
      summaryEl.append(skipped);
    }
    if (response.totalGames === 0) {
      emptyEl.textContent = 'No games in this position.';
      emptyEl.hidden = false;
    } else if (response.moves.length === 0) {
      emptyEl.textContent = 'No recorded continuation.';
      emptyEl.hidden = false;
    }
  };

  const renderMove = (move: ExplorerMove): HTMLElement => {
    const row = document.createElement('li');
    row.className = 'explorer__move';

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'explorer__move-main';
    const pct = percentageLabel(move.percentage);
    main.setAttribute(
      'aria-label',
      `Play ${move.san} on the board, ${move.games} games, ${pct}; ` +
        `${move.whiteWins} White wins, ${move.draws} draws, ${move.blackWins} Black wins`,
    );

    const san = document.createElement('span');
    san.className = 'explorer__san';
    san.textContent = move.san;
    const percentage = document.createElement('span');
    percentage.className = 'explorer__pct';
    percentage.textContent = pct;
    const count = document.createElement('span');
    count.className = 'explorer__count';
    count.textContent = String(move.games);
    count.title = `${move.games} game${move.games === 1 ? '' : 's'}`;

    const total = move.games || 1;
    const bar = document.createElement('span');
    bar.className = 'explorer__bar';
    for (const [kind, amount] of [
      ['w', move.whiteWins],
      ['d', move.draws],
      ['b', move.blackWins],
      ['u', move.unknown],
    ] as const) {
      if (amount <= 0) continue;
      const segment = document.createElement('i');
      segment.className = kind;
      segment.style.width = `${(amount / total) * 100}%`;
      bar.append(segment);
    }

    const outcomes = document.createElement('span');
    outcomes.className = 'explorer__outcomes';
    const outcome = (kind: 'w' | 'd' | 'b' | 'u', label: string, amount: number): HTMLElement => {
      const el = document.createElement('span');
      el.className = `explorer__outcome explorer__outcome--${kind}`;
      el.textContent = `${label} ${percentageLabel((amount / total) * 100)}`;
      el.title =
        `${amount} ${kind === 'w' ? 'White win' : kind === 'b' ? 'Black win' : kind === 'd' ? 'draw' : 'unfinished'}` +
        `${amount === 1 ? '' : 's'}`;
      return el;
    };
    outcomes.append(
      outcome('w', 'W', move.whiteWins),
      outcome('d', 'D', move.draws),
      outcome('b', 'B', move.blackWins),
    );
    if (move.unknown > 0) outcomes.append(outcome('u', 'U', move.unknown));

    main.append(san, percentage, count, bar, outcomes);
    main.addEventListener('click', () => {
      const step = { uci: move.uci, san: move.san, fenAfter: move.fenAfter };
      if (opts.onAnalyze && !studyMode) {
        const line = [...steps, step];
        steps = [];
        opts.onAnalyze(line.map(item => item.uci));
      } else {
        steps.push(step);
        void query();
      }
    });
    row.append(main);
    return row;
  };

  const render = (): void => {
    renderLine();
    renderSummary();
    loadingEl.hidden = !loading;
    statusEl.textContent = loading
      ? 'Loading…'
      : response
        ? ''
        : anyGamesFilter()
          ? '—'
          : 'Select a folder or filter';
    errorEl.hidden = !error;
    errorEl.textContent = error ?? '';
    movesEl.innerHTML = '';
    if (response) {
      for (const move of response.moves) movesEl.append(renderMove(move));
    }
  };

  const notifyMoves = (fen: string, moves: readonly ExplorerMove[]): void => {
    opts.onMovesChanged?.(fen, moves);
  };

  const query = async (): Promise<void> => {
    if (!anchorFen) return;
    if (!anyGamesFilter()) {
      seq += 1;
      response = null;
      loading = false;
      error = null;
      notifyMoves(currentFen(), []);
      render();
      return;
    }
    const mine = ++seq;
    const queryFen = currentFen();
    loading = true;
    error = null;
    notifyMoves(queryFen, []);
    render();
    try {
      const result = await api.queryExplorer(scope());
      if (mine !== seq) return;
      response = result;
      notifyMoves(queryFen, result.moves);
    } catch (e) {
      if (mine !== seq) return;
      response = null;
      error = e instanceof Error ? e.message : String(e);
      notifyMoves(queryFen, []);
    }
    loading = false;
    render();
  };

  const loadOptions = async (): Promise<void> => {
    try {
      const [nextTree, playerList] = await Promise.all([
        api.libraryTree(),
        loadAllPlayers(api),
      ]);
      tree = nextTree;
      players = playerList;
      const leaves = folderLeaves();
      if (!folderSelectionReady) {
        filters.filterKeys = [...leaves];
        draft.filterKeys = [...leaves];
        folderSelectionReady = true;
      } else {
        const valid = new Set(leaves);
        filters.filterKeys = filters.filterKeys.filter(key => valid.has(key));
        draft.filterKeys = draft.filterKeys.filter(key => valid.has(key));
      }
      renderFilters();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      render();
    }
  };

  const applyFilterChange = (): void => {
    pinnedGameIds = [];
    renderFilters();
    steps = [];
    void query();
    void loadGames();
  };

  openEl.addEventListener('click', openDialog);
  positionEl.addEventListener('click', () => {
    trackPosition = !trackPosition;
    store?.setItem(LS_KEYS.analysisPositionFilter, String(trackPosition));
    renderPositionToggle();
    // The position toggle only narrows the Library list; the explorer's
    // filters and totals stay untouched.
    if (showsGames()) void loadGames();
    else resetGames();
  });
  renderPositionToggle();
  gameMoreEl.addEventListener('click', () => void loadGames(true));
  cancelEl.addEventListener('click', () => {
    closeDialog();
    renderFilters();
  });
  applyEl.addEventListener('click', () => {
    filters = { ...draft, filterKeys: [...draft.filterKeys] };
    closeDialog();
    applyFilterChange();
  });
  dialogEl.addEventListener('click', event => {
    if (event.target !== dialogEl) return;
    closeDialog();
    renderFilters();
  });
  dialogEl.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    closeDialog();
    renderFilters();
  });
  backEl.addEventListener('click', () => {
    if (steps.length === 0) return;
    steps.pop();
    void query();
  });
  colorEl.addEventListener('change', () => {
    if (!dialogOpen) return;
    draft.color = colorEl.value as ExplorerColor;
    renderDialogMeta();
  });
  fromEl.addEventListener('change', () => {
    if (!dialogOpen) return;
    draft.dateFrom = fromEl.value;
    renderDialogMeta();
  });
  toEl.addEventListener('change', () => {
    if (!dialogOpen) return;
    draft.dateTo = toEl.value;
    renderDialogMeta();
  });
  clearEl.addEventListener('click', () => {
    draft = freshFiltersForTree();
    renderDialogFields();
  });
  advancedEl.addEventListener('click', () => {
    void (async () => {
      const values = await advancedFiltersDialog(draft, players, draft.playerId !== '');
      if (!values) return;
      draft.opponentPlayerId = values.opponentPlayerId;
      draft.result = values.result;
      draft.opening = values.opening;
      draft.eco = values.eco;
      draft.includeUndated = values.includeUndated;
      renderDialogMeta();
    })();
  });

  return {
    root,
    async onAnalysisMoved(fen: string): Promise<void> {
      if (fen === anchorFen) return;
      anchorFen = fen;
      steps = [];
      await Promise.all([
        query(),
        trackPosition && showsGames() ? loadGames() : Promise.resolve(),
      ]);
    },
    async refresh(): Promise<void> {
      await loadOptions();
      await Promise.all([query(), showsGames() ? loadGames() : Promise.resolve(resetGames())]);
    },
    setStudyMode(on: boolean): void {
      if (studyMode === on) return;
      studyMode = on;
      render();
    },
    async showGames(gameIds: string[]): Promise<void> {
      pinnedGameIds = [...gameIds];
      await Promise.all([query(), loadGames()]);
    },
    async reset(): Promise<void> {
      filters = freshFiltersForTree();
      draft = freshFiltersForTree();
      pinnedGameIds = [];
      steps = [];
      closeDialog();
      renderFilters();
      resetGames();
      seq += 1;
      response = null;
      loading = false;
      error = null;
      notifyMoves(currentFen(), []);
      render();
    },
  };
}
