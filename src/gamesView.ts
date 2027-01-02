// Games view: import PGN files into the local game database, browse
// collections, and browse the whole library through the server-side
// db_game_query (combined filters, whitelisted sort, 50-row pages with a
// total count). Parsing lives in tree/pgnImport (chessops, multi-game with
// per-game error isolation); the backend import service discovers/reuses
// players, detects duplicates by content hash, and reports a structured
// ImportReport. This module only orchestrates: pick a file (native picker —
// no extra deps), hand its text to importPgnFile, render the outcome, and
// drive the browse table — the view only ever holds one page of rows.
import { confirmDialog, dialogShell } from './dialogs';
import { createCollectionDialog, FOLDER_TYPE_CAPABILITIES } from './collectionDialog';
import { folderEditDialog } from './folderEditDialog';
import { pgnImportDialog } from './pgnImportDialog';
import { textExportDialog } from './transferDialogs';
import { gameFormDialog } from './saveTree';
import { bulkDestinationDialog } from './bulkDestinationDialog';
import { advancedFilterDialog, type AdvancedCondition } from './advancedFilterDialog';
import { folderDeleteDialog, formatGameCount } from './folderDeleteDialog';
import { providerIdOf } from './providerPicker';
import { participantLabels } from './gameDisplay';
import { moveProviderGamesFromPrompt, type MoveSource } from './moveGamesDialog';
import type { LibraryTreeNodeMenu } from './libraryDb';
import {
  renderCollectionFilterDropdown,
  type CollectionFilterDropdownController,
} from './collectionFilterDropdown';
import {
  filterableLeaves,
  filterFromTree,
  flattenLeaves,
  hasOwnFilter,
  leavesOf,
  type HierarchyFilter,
} from './hierarchyPicker';
import {
  importPgnFile,
  library,
  loadAllPlayers,
  type GameQuery,
  type GameQueryRow,
  type ImportReport,
  type LibraryApi,
  type LibraryTree,
  type LibraryTreeNode,
  type Player,
} from './libraryDb';

export interface GamesViewOptions {
  api?: LibraryApi;
  /** Open one game on the analysis board (caller switches views). */
  onOpen?: (gameId: string) => void;
  /** Open several selected games together (the analysis explorer). */
  onOpenGames?: (gameIds: string[]) => void;
}

export interface GamesView {
  root: HTMLElement;
  /** Reload collections, browse metadata, and the first browse page. */
  refresh(): Promise<void>;
}

/** Server-side page size (db_game_query clamps to 1..=500). */
const PAGE_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 200;

/** Library table columns in default layout order. The first eight are the
 *  historical layout; the rest are opt-in via the Columns chooser. */
const COLUMN_DEFS = [
  { id: 'date', label: 'Date' },
  { id: 'white', label: 'White' },
  { id: 'black', label: 'Black' },
  { id: 'result', label: 'Result' },
  { id: 'event', label: 'Event' },
  { id: 'eco', label: 'ECO' },
  { id: 'opening', label: 'Opening' },
  { id: 'folder', label: 'Folder' },
  { id: 'sourceType', label: 'Source' },
  { id: 'sourceDetail', label: 'Source detail' },
  { id: 'moves', label: 'Moves' },
  { id: 'whiteElo', label: 'White rating' },
  { id: 'blackElo', label: 'Black rating' },
  { id: 'timeControl', label: 'Time control' },
  { id: 'category', label: 'Time category' },
] as const;
type ColumnId = (typeof COLUMN_DEFS)[number]['id'];
const COLUMN_IDS = COLUMN_DEFS.map(def => def.id);
const COLUMN_STORAGE_KEY = 'games.table-columns.v1';

interface ColumnConfig {
  /** Shown columns, in display order. */
  visible: ColumnId[];
  /** Hidden columns, in dialog order (never interleaved with visible). */
  hidden: ColumnId[];
  /** Per-column width overrides (px from drags, or % from older configs). */
  widths: Partial<Record<ColumnId, string>>;
}

const SORT_STORAGE_KEY = 'games.table-sort.v1';
const SORT_KEYS = [
  'date',
  'white',
  'black',
  'result',
  'event',
  'eco',
  'opening',
  'source',
  'sourcetype',
  'ply',
  'whiteelo',
  'blackelo',
  'timecontrol',
  'category',
] as const;
type SortKey = (typeof SORT_KEYS)[number];
const SORT_KEY_FOR_COLUMN: Record<ColumnId, SortKey> = {
  date: 'date',
  white: 'white',
  black: 'black',
  result: 'result',
  event: 'event',
  eco: 'eco',
  opening: 'opening',
  folder: 'source',
  sourceType: 'sourcetype',
  sourceDetail: 'source',
  moves: 'ply',
  whiteElo: 'whiteelo',
  blackElo: 'blackelo',
  timeControl: 'timecontrol',
  category: 'category',
};

function parseSort(value: string): { field: SortKey; direction: 'asc' | 'desc' } {
  const [field, direction] = value.split(':');
  return {
    field: (SORT_KEYS as readonly string[]).includes(field ?? '')
      ? (field as SortKey)
      : 'date',
    direction: direction === 'asc' ? 'asc' : 'desc',
  };
}

function columnStorage(view?: Window | null): Storage | null {
  try {
    return view?.localStorage ?? localStorage;
  } catch {
    return null;
  }
}

const FOLDER_FILTER_STORAGE_KEY = 'games.folder-filter.v1';

/** Last folder-filter selection, or null when nothing was saved yet. */
function readFolderFilter(view?: Window | null): string[] | null {
  try {
    const raw = columnStorage(view)?.getItem(FOLDER_FILTER_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string')
      : null;
  } catch {
    return null;
  }
}

function persistFolderFilter(keys: string[], view?: Window | null): void {
  try {
    columnStorage(view)?.setItem(FOLDER_FILTER_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Storage unavailable: the choice still applies in-session.
  }
}

function loadSortPref(view?: Window | null): string {
  try {
    const raw = columnStorage(view)?.getItem(SORT_STORAGE_KEY);
    if (!raw) return 'date:desc';
    const parsed = JSON.parse(raw) as { field?: string; direction?: string };
    if (
      (SORT_KEYS as readonly string[]).includes(parsed.field ?? '') &&
      (parsed.direction === 'asc' || parsed.direction === 'desc')
    ) {
      return `${parsed.field}:${parsed.direction}`;
    }
  } catch {
    // fall through to the default
  }
  return 'date:desc';
}

function saveSortPref(sort: string, view?: Window | null): void {
  try {
    const { field, direction } = parseSort(sort);
    columnStorage(view)?.setItem(
      SORT_STORAGE_KEY,
      JSON.stringify({ field, direction }),
    );
  } catch {
    // Storage unavailable: sorting still works in-session.
  }
}

function loadColumnConfig(view?: Window | null): ColumnConfig {
  const defaultVisible: ColumnId[] = [
    'date',
    'white',
    'black',
    'result',
    'event',
    'eco',
    'opening',
    'folder',
    'sourceType',
    'sourceDetail',
  ];
  try {
    const raw = columnStorage(view)?.getItem(COLUMN_STORAGE_KEY);
    if (!raw) {
      return {
        visible: defaultVisible,
        hidden: COLUMN_IDS.filter(id => !defaultVisible.includes(id)),
        widths: {},
      };
    }
    const parsed = JSON.parse(raw) as {
      visible?: unknown;
      hidden?: unknown;
      order?: unknown;
      widths?: unknown;
    };
    const known = (ids: unknown): ColumnId[] =>
      Array.isArray(ids)
        ? (ids.filter(id =>
            (COLUMN_IDS as string[]).includes(id as string),
          ) as ColumnId[])
        : [];
    const visible = [...new Set(known(parsed.visible))];
    // Current format stores an explicit hidden list; the first format
    // stored a single order list — hidden is whatever it did not show.
    let hidden = known(parsed.hidden);
    if (!Array.isArray(parsed.hidden)) {
      hidden = known(parsed.order).filter(id => !visible.includes(id));
    }
    // Columns added after the config was saved start hidden at the bottom
    // of the hidden list, except the source columns, which join the
    // default layout after Folder. Folder itself is restored the same way:
    // a legacy config that never recorded it (or lost it) must not make the
    // Folder column silently disappear from the table.
    for (const id of COLUMN_IDS) {
      if (!visible.includes(id) && !hidden.includes(id)) {
        if (id === 'sourceType' || id === 'sourceDetail') visible.push(id);
        else if (id === 'folder') {
          const openingAt = visible.indexOf('opening');
          if (openingAt >= 0) visible.splice(openingAt + 1, 0, id);
          else visible.push(id);
        } else hidden.push(id);
      }
    }
    const widths: Partial<Record<ColumnId, string>> = {};
    if (parsed.widths && typeof parsed.widths === 'object') {
      for (const [id, value] of Object.entries(parsed.widths as Record<string, unknown>)) {
        if (
          (COLUMN_IDS as string[]).includes(id) &&
          typeof value === 'string' &&
          /^\d+(px|%)$/.test(value) &&
          // A zero width (e.g. frozen while the table was not laid out)
          // would make the column effectively invisible.
          Number.parseInt(value, 10) > 0
        ) {
          widths[id as ColumnId] = value;
        }
      }
    }
    return {
      visible: visible.length ? visible : [...defaultVisible],
      hidden,
      widths,
    };
  } catch {
    return {
      visible: defaultVisible,
      hidden: COLUMN_IDS.filter(id => !defaultVisible.includes(id)),
      widths: {},
    };
  }
}

function saveColumnConfig(config: ColumnConfig, view?: Window | null): void {
  try {
    columnStorage(view)?.setItem(COLUMN_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Storage unavailable (private mode/tests): columns still work in-session.
  }
}
/** The root whose filter is empty; selecting it means "all games". */
const ALL_NODE_KEY = 'all';

type BrowseState = {
  search: string;
  playerId: string;
  color: '' | 'white' | 'black';
  opponentId: string;
  result: string;
  dateFrom: string;
  dateTo: string;
  includeUndated: boolean;
  location: string;
  sort: string; // "field:direction"
  columnFilters: Partial<Record<ColumnId, string>>;
};

const freshBrowse = (): BrowseState => ({
  search: '',
  playerId: '',
  color: '',
  opponentId: '',
  result: '',
  dateFrom: '',
  dateTo: '',
  includeUndated: true,
  location: ALL_NODE_KEY,
  sort: 'date:desc',
  columnFilters: {},
});

const PERSPECTIVE_RESULTS = ['win', 'loss', 'draw', 'unknown'];

export function initGamesView(root: HTMLElement, opts: GamesViewOptions = {}): GamesView {
  const api = opts.api ?? library;

  const importButtonEl = root.querySelector<HTMLButtonElement>('.games__import-button')!;
  const progressEl = root.querySelector<HTMLElement>('.games__progress')!;
  const errorEl = root.querySelector<HTMLElement>('.games__error')!;
  const summaryEl = root.querySelector<HTMLElement>('.games__summary')!;
  const listEl = root.querySelector<HTMLElement>('.games__collection-list')!;
  const newCollectionBtn = root.querySelector<HTMLButtonElement>('.games__collection-new')!;
  const bulkEl = root.querySelector<HTMLElement>('.games__bulk')!;
  const selectAllEl = root.querySelector<HTMLButtonElement>('.games__select-all')!;
  const selectedCountEl = root.querySelector<HTMLElement>('.games__selected-count')!;
  const bulkOpenBtn = root.querySelector<HTMLButtonElement>('.games__bulk-open')!;
  const bulkDeleteBtn = root.querySelector<HTMLButtonElement>('.games__bulk-delete')!;
  const bulkEditBtn = root.querySelector<HTMLButtonElement>('.games__bulk-edit')!;
  const bulkExportBtn = root.querySelector<HTMLButtonElement>('.games__bulk-export')!;

  // browse shell
  const searchEl = root.querySelector<HTMLInputElement>('.games__browse-search')!;
  const suggestionsEl = root.querySelector<HTMLElement>('.games__player-suggestions')!;
  const colorEl = root.querySelector<HTMLSelectElement>('.games__browse-color')!;
  const opponentEl = root.querySelector<HTMLInputElement>('.games__browse-opponent')!;
  const opponentSuggestionsEl = root.querySelector<HTMLElement>('.games__opponent-suggestions')!;
  const resultEl = root.querySelector<HTMLSelectElement>('.games__browse-result')!;
  const fromEl = root.querySelector<HTMLInputElement>('.games__browse-from')!;
  const toEl = root.querySelector<HTMLInputElement>('.games__browse-to')!;
  const undatedEl = root.querySelector<HTMLInputElement>('.games__browse-include-undated')!;
  const locationEl = root.querySelector<HTMLElement>('.games__browse-location')!;
  const columnsBtn = root.querySelector<HTMLButtonElement>('.games__columns-button')!;
  const filterBtn = root.querySelector<HTMLButtonElement>('.games__filter-button')!;
  const filterDoneBtn = root.querySelector<HTMLButtonElement>('.games__filter-done')!;
  const clearColumnFiltersBtn = root.querySelector<HTMLButtonElement>('.games__clear-column-filters')!;
  const filterBadgeEl = filterBtn.querySelector<HTMLElement>('.games__filter-badge')!;
  const colgroupEl = root.querySelector<HTMLElement>('#games-colgroup')!;
  const headRowEl = root.querySelector<HTMLElement>('#games-head-row')!;
  const clearBtn = root.querySelector<HTMLButtonElement>('.games__browse-clear')!;
  const advancedBtn = root.querySelector<HTMLButtonElement>('.games__advanced-button')!;
  const browseErrorEl = root.querySelector<HTMLElement>('.games__browse-error')!;
  const browseLoadingEl = root.querySelector<HTMLElement>('.games__browse-loading')!;
  const statusEl = root.querySelector<HTMLElement>('.games__browse-status')!;
  const rowsEl = root.querySelector<HTMLElement>('.games__browse-rows')!;
  const emptyEl = root.querySelector<HTMLElement>('.games__browse-empty')!;
  const moreBtn = root.querySelector<HTMLButtonElement>('.games__browse-more')!;

  let tree: LibraryTree = { roots: [] };
  const selectedGames = new Set<string>();
  // Expanded state is UI-only: toggling a branch never changes the query.
  // Group and provider branches open by default; their ids are dynamic, so the
  // initial keys are derived from the tree instead of being hardcoded.
  const expanded = new Set<string>();
  let expandedSeeded = false;
  const seedExpanded = (nodes: LibraryTreeNode[]): void => {
    for (const node of nodes) {
      if (
        node.key === ALL_NODE_KEY ||
        node.nodeType === 'group' ||
        node.nodeType === 'provider'
      ) {
        expanded.add(node.key);
      }
      seedExpanded(node.children);
    }
  };
  let players: Player[] = [];
  let activeTreeNodeKey: string | null = null;
  let selectedFilterKeys: string[] = [];
  let filterDropdown: CollectionFilterDropdownController | null = null;
  let rows: GameQueryRow[] = [];
  let total = 0;
  let browse: BrowseState = { ...freshBrowse(), sort: loadSortPref(root.ownerDocument.defaultView) };
  let advancedConditions: AdvancedCondition[] = [];
  let filterRowOpen = false;
  // The folder filter starts with every folder selected; the choice is
  // remembered across restarts once the tree is available.
  let folderFilterReady = false;
  let filterDebounce: ReturnType<typeof setTimeout> | undefined;
  const activeColumnFilterCount = (): number =>
    Object.values(browse.columnFilters).filter(v => v?.trim()).length;
  const updateAdvancedButton = (): void => {
    advancedBtn.textContent = advancedConditions.length
      ? `Advanced filters (${advancedConditions.length})`
      : 'Advanced filters';
    advancedBtn.classList.toggle('is-active', advancedConditions.length > 0);
  };

  const updateFilterButtons = (): void => {
    const count = activeColumnFilterCount();
    filterBadgeEl.hidden = count === 0;
    filterBadgeEl.textContent = String(count);
    filterBtn.classList.toggle('is-active', count > 0);
    filterBtn.setAttribute('aria-expanded', String(filterRowOpen));
    filterDoneBtn.hidden = !filterRowOpen;
    clearColumnFiltersBtn.hidden = count === 0;
  };
  let importing = false;
  // A fresh change event for the same file must re-import; the input value
  // is cleared after each attempt so re-picking works.
  let seq = 0;
  // Response guards: a slower older request must never overwrite a newer one.
  let browseSeq = 0;
  let metaSeq = 0;
  let searchDebounce: ReturnType<typeof setTimeout> | undefined;

  const showError = (message: string): void => {
    errorEl.textContent = message;
    errorEl.hidden = false;
  };

  const clearStatus = (): void => {
    errorEl.hidden = true;
    errorEl.textContent = '';
    summaryEl.hidden = true;
    summaryEl.textContent = '';
  };

  const renderSummary = (report: ImportReport, fileName: string): void => {
    const parts = [
      `${fileName}: ${report.importedGames} imported`,
      `${report.duplicateGames} duplicate${report.duplicateGames === 1 ? '' : 's'} skipped`,
      `${report.failedGames} failed`,
      `${report.playersCreated} player${report.playersCreated === 1 ? '' : 's'} created`,
      `${report.playersReused} reused`,
    ];
    summaryEl.textContent = parts.join(' · ');
    summaryEl.hidden = false;
    if (report.errors.length) {
      const detail = report.errors
        .slice(0, 5)
        .map(failure => `game ${failure.index + 1}: ${failure.error}`)
        .join('; ');
      const more = report.errors.length > 5 ? ` (+${report.errors.length - 5} more)` : '';
      summaryEl.textContent += ` — ${detail}${more}`;
    }
  };

  const flattenedNodes = (): { node: LibraryTreeNode; depth: number }[] => {
    const result: { node: LibraryTreeNode; depth: number }[] = [];
    const walk = (nodes: LibraryTreeNode[], depth: number): void => {
      for (const node of nodes) {
        result.push({ node, depth });
        walk(node.children, depth + 1);
      }
    };
    walk(tree.roots, 0);
    return result;
  };

  const findNode = (key: string): LibraryTreeNode | undefined =>
    flattenedNodes().find(entry => entry.node.key === key)?.node;

  const selectNode = (key: string): void => {
    const node = findNode(key);
    if (!node) return;
    activeTreeNodeKey = key;
    selectedFilterKeys = leavesOf(node);
    persistFolderFilter(selectedFilterKeys, root.ownerDocument.defaultView);
    filterDropdown?.setKeys(selectedFilterKeys);
    browse.location = ALL_NODE_KEY;
    renderTree();
    void loadBrowse(false);
  };

  const toggleNode = (key: string): void => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    renderTree();
  };

  /** Compact count for the selection badge: 999 stays exact, 1000 becomes 1k. */
  const formatCount = (count: number): string =>
    count < 1000 ? String(count) : `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;

  const renderBulk = (): void => {
    const count = selectedGames.size;
    selectedCountEl.textContent = formatCount(count);
    bulkEl.hidden = count === 0;
  };

  const ONLINE_FOLDER_NOTE =
    'This folder contains online games, including games from Lichess and Chess.com.';
  const platformRenameNote = (platform: string | null): string | undefined => {
    if (platform === 'lichess') {
      return 'Games automatically synchronized from Lichess will continue to be stored in this folder, even after renaming it. Renaming does not affect connected accounts or synchronization.';
    }
    if (platform === 'chesscom') {
      return 'Games automatically synchronized from Chess.com will continue to be stored in this folder, even after renaming it. Renaming does not affect connected accounts or synchronization.';
    }
    return undefined;
  };

  const showInfo = (message: string): void => {
    errorEl.hidden = true;
    summaryEl.textContent = message;
    summaryEl.hidden = false;
  };

  const destinationFilterFor = (menu: LibraryTreeNodeMenu) => (node: LibraryTreeNode): boolean => {
    if (node.nodeType !== 'provider' && !node.filter.providerIds?.length) return false;
    const id = providerIdOf(node);
    if (id === menu.id) return false;
    const classification = node.menu?.classification ?? node.filter.classification ?? null;
    return !menu.classification || classification === menu.classification;
  };

  const deleteRestriction = (menu: LibraryTreeNodeMenu): string | null => {
    if (menu.kind === 'system-collection' && menu.classification === 'online') {
      return 'This folder is required for online games.';
    }
    if (menu.platform === 'lichess') {
      return 'This folder is required for automatically synchronized Lichess games.';
    }
    if (menu.platform === 'chesscom') {
      return 'This folder is required for automatically synchronized Chess.com games.';
    }
    return null;
  };

  const manageNode = async (
    action: 'edit' | 'move-games' | 'delete',
    menu: LibraryTreeNodeMenu,
    label: string,
    gameCount: number,
    hasChildren = false,
    node?: LibraryTreeNode,
  ): Promise<void> => {
    try {
      if (action === 'edit') {
        if (menu.kind === 'collection' && node) {
          // Name and type are edited together in one operation; the dialog
          // collects validated destinations for any contents the new type
          // can no longer hold, and the backend re-validates them.
          const values = await folderEditDialog(tree, {
            key: node.key,
            name: label,
            canEditType: true,
            capabilities: node.capabilities,
            // Only direct games conflict with losing the games capability;
            // the node's displayed count aggregates the whole subtree.
            directGameCount: node.directGameCount ?? gameCount,
            hasSubfolders: hasChildren,
          });
          if (values) {
            const capabilities =
              FOLDER_TYPE_CAPABILITIES[values.folderType ?? 'mixed'];
            await api.editCollection(menu.id, {
              name: values.name,
              canContainGames: capabilities.canContainGames,
              canContainSubfolders: capabilities.canContainSubfolders,
              gamesDestinationId: values.gamesDestinationId,
              subfoldersDestinationId: values.subfoldersDestinationId,
            });
          }
        } else if (menu.kind === 'system-collection') {
          const values = await folderEditDialog(tree, {
            key: node?.key ?? menu.id,
            name: label,
            canEditType: false,
            capabilities: node?.capabilities,
            directGameCount: gameCount,
            hasSubfolders: hasChildren,
            note: menu.classification === 'online' ? ONLINE_FOLDER_NOTE : undefined,
          });
          if (values) await api.renameSystemCollection(menu.id, values.name);
        } else {
          const values = await folderEditDialog(tree, {
            key: node?.key ?? menu.id,
            name: label,
            canEditType: false,
            capabilities: node?.capabilities,
            directGameCount: gameCount,
            hasSubfolders: hasChildren,
            note: platformRenameNote(menu.platform),
          });
          if (values) await api.renameProvider(menu.id, values.name);
        }
      } else if (action === 'move-games') {
        const source: MoveSource = {
          id: menu.id,
          name: label,
          classification: menu.classification ?? 'otb',
          gameCount,
        };
        const moved = await moveProviderGamesFromPrompt(api, source, tree);
        if (moved !== null) showInfo(`Moved ${moved} ${moved === 1 ? 'game' : 'games'} to the chosen destination.`);
      } else if (action === 'delete') {
        const restriction = deleteRestriction(menu);
        if (restriction) {
          showInfo(restriction);
          return;
        }
        const count = formatGameCount(gameCount);
        if (menu.kind === 'provider') {
          if (gameCount === 0) {
            if (!(await confirmDialog(`Are you sure you want to delete '${label}'?`, 'Delete'))) return;
            await api.deleteGameFolder(menu.id, menu.kind, 'delete_games');
          } else {
            const choice = await folderDeleteDialog({
              title: `Delete folder: ${label}`,
              description: `This folder contains ${count} games.`,
              gameCount,
              tree,
              destinationFilter: destinationFilterFor(menu),
              options: [
                { id: 'move', label: `Move all ${count} games to another destination`, needsDestination: true },
                { id: 'delete_games', label: `Delete all ${count} games permanently`, danger: true },
              ],
            });
            if (!choice) return;
            if (choice.option === 'move') {
              if (
                !(await confirmDialog(
                  `Are you sure you want to delete '${label}' and move its ${count} games to '${choice.destinationId}'?`,
                  'Delete',
                ))
              ) return;
              await api.deleteGameFolder(menu.id, menu.kind, 'move', choice.destinationId);
            } else {
              if (
                !(await confirmDialog(
                  `Are you sure you want to permanently delete '${label}' and all ${count} games inside it?`,
                  'Delete permanently',
                ))
              ) return;
              await api.deleteGameFolder(menu.id, menu.kind, 'delete_games');
            }
          }
        } else if (gameCount === 0) {
          const suffix = hasChildren ? ' and all its subfolders' : '';
          if (!(await confirmDialog(`Are you sure you want to delete '${label}'${suffix}?`, 'Delete'))) return;
          await api.deleteGameFolder(menu.id, menu.kind, hasChildren ? 'promote_children' : 'delete_games');
        } else {
          const options = [
            { id: 'move', label: `Move all ${count} games to another destination`, needsDestination: true },
            { id: 'delete_games', label: `Delete all ${count} games permanently`, danger: true },
            ...(hasChildren ? [{ id: 'promote_children', label: 'Move subfolders to the current level and keep all games' }] : []),
          ];
          const choice = await folderDeleteDialog({
            title: `Delete folder: ${label}`,
            description: hasChildren
              ? `This folder and its subfolders contain ${count} games in total.`
              : `This folder contains ${count} games.`,
            gameCount,
            tree,
            destinationFilter: destinationFilterFor(menu),
            options,
          });
          if (!choice) return;
          if (choice.option === 'move') {
            if (!(await confirmDialog(`Are you sure you want to delete '${label}'${hasChildren ? ' and all its subfolders' : ''}, and move its ${count} games to '${choice.destinationId}'?`, 'Delete'))) return;
            await api.deleteGameFolder(menu.id, menu.kind, 'move', choice.destinationId);
          } else if (choice.option === 'delete_games') {
            if (!(await confirmDialog(`Are you sure you want to permanently delete '${label}'${hasChildren ? ', all its subfolders' : ''} and all ${count} games?`, 'Delete permanently'))) return;
            await api.deleteGameFolder(menu.id, menu.kind, 'delete_games');
          } else {
            if (!(await confirmDialog(`Are you sure you want to delete '${label}' and keep all ${count} games in their existing locations?`, 'Delete'))) return;
            await api.deleteGameFolder(menu.id, menu.kind, 'promote_children');
          }
        }
        showInfo(`Folder '${label}' deleted.`);
      }
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };

  const exportGames = async (selectedOnly: boolean): Promise<void> => {
    try {
      let pgn: string;
      if (selectedOnly) {
        // The backend clamps one query to 500 games; export large selections
        // in chunks so every selected PGN is included.
        const ids = [...selectedGames];
        const parts: string[] = [];
        for (let index = 0; index < ids.length; index += 500) {
          parts.push(
            await api.exportGames({
              gameIds: ids.slice(index, index + 500),
              sort: 'date',
              direction: 'desc',
              limit: 500,
              offset: 0,
            }),
          );
        }
        pgn = parts.join('\n\n');
      } else {
        pgn = await api.exportGames(buildQuery(0));
      }
      textExportDialog('Export PGN', pgn, selectedOnly ? 'selected-games.pgn' : 'library.pgn');
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };

  type MenuAction = 'edit' | 'move-games' | 'delete';
  const contextMenu = (point: { x: number; y: number }, className: string): HTMLElement => {
    document.querySelectorAll('.cm-context-menu').forEach(existing => existing.remove());
    const menu = document.createElement('div');
    menu.className = `cm-context-menu ${className}`;
    menu.setAttribute('role', 'menu');
    menu.style.left = `${Math.min(point.x, Math.max(0, window.innerWidth - 180))}px`;
    menu.style.top = `${Math.min(point.y, Math.max(0, window.innerHeight - 140))}px`;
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
    return menu;
  };

  const permittedActions = (menu: LibraryTreeNodeMenu, gameCount: number): MenuAction[] => {
    if (menu.kind === 'system-collection') {
      return menu.classification === 'online'
        ? ['edit', 'delete']
        : ['edit', 'move-games', 'delete'];
    }
    if (menu.kind === 'collection') return ['edit', 'delete'];
    const actions: MenuAction[] = ['edit'];
    if (gameCount > 0) actions.push('move-games');
    actions.push('delete');
    return actions;
  };

  const openNodeMenu = (
    point: { x: number; y: number },
    menu: LibraryTreeNodeMenu,
    label: string,
    gameCount: number,
    hasChildren = false,
    node?: LibraryTreeNode,
  ): void => {
    const element = contextMenu(
      point,
      menu.kind === 'provider' ? 'provider-context-menu' : 'collection-context-menu',
    );
    element.dataset.menuKind = menu.kind;
    element.dataset.targetId = menu.id;
    for (const action of permittedActions(menu, gameCount)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cm-context-menu__item';
      item.dataset.action = `context-${action}-${menu.kind}`;
      if (menu.kind === 'provider') item.dataset.providerId = menu.id;
      else item.dataset.collectionId = menu.id;
      item.textContent =
        action === 'delete' ? 'Delete' : action === 'move-games' ? 'Move games' : 'Edit';
      if (action === 'delete') {
        const reason = deleteRestriction(menu);
        if (reason) {
          item.disabled = true;
          item.title = reason;
        }
      }
      item.addEventListener('click', event => {
        event.stopPropagation();
        if ((item as HTMLButtonElement).disabled) return;
        element.remove();
        void manageNode(action, menu, label, gameCount, hasChildren, node);
      });
      element.append(item);
    }
  };

  const renderTree = (): void => {
    listEl.innerHTML = '';
    if (!tree.roots.length) {
      const empty = document.createElement('li');
      empty.className = 'games__collection-empty';
      empty.textContent = 'No library groups available.';
      listEl.append(empty);
      return;
    }
    const renderNodes = (nodes: LibraryTreeNode[], container: HTMLElement): void => {
      for (const node of nodes) {
        const item = document.createElement('li');
        item.className = 'games__collection-item games__tree-item';
        const row = document.createElement('div');
        row.className = 'games__tree-row';

        if (node.children.length > 0) {
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'games__tree-toggle';
          toggle.dataset.action = 'toggle-node';
          toggle.dataset.nodeKey = node.key;
          toggle.setAttribute('aria-label', `Toggle ${node.label}`);
          toggle.setAttribute('aria-expanded', String(expanded.has(node.key)));
          toggle.textContent = expanded.has(node.key) ? '▾' : '▸';
          toggle.addEventListener('click', () => toggleNode(node.key));
          row.append(toggle);
        } else {
          const spacer = document.createElement('span');
          spacer.className = 'games__tree-spacer';
          row.append(spacer);
        }

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'games__collection-button';
        button.dataset.action = 'select-node';
        button.dataset.nodeKey = node.key;
        button.dataset.nodeType = node.nodeType;
        if (node.connected !== null) button.dataset.connected = String(node.connected);
        button.classList.toggle('active', node.key === activeTreeNodeKey);
        button.title = node.label;
        const name = document.createElement('span');
        name.className = 'games__collection-name';
        name.textContent = node.label;
        const count = document.createElement('span');
        count.className = 'games__collection-count';
        count.textContent = String(node.gameCount);
        button.append(name, count);
        button.addEventListener('click', () => selectNode(node.key));
        row.append(button);

        if (node.menu) {
          const menu = node.menu;
          // Folder management lives in the right-click context menu only;
          // no permanent edit button is rendered beside the folder.
          row.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            openNodeMenu({ x: event.clientX, y: event.clientY }, menu, node.label, node.gameCount, node.children.length > 0, node);
          });
        }
        item.append(row);

        if (node.children.length > 0 && expanded.has(node.key)) {
          const children = document.createElement('ul');
          children.className = 'games__tree-children';
          renderNodes(node.children, children);
          item.append(children);
        }
        container.append(item);
      }
    };
    renderNodes(tree.roots, listEl);
  };

  // ------------------------------------------------------------- browse

  /** The folder selection counts as a filter only when it differs from
   *  "all folders" (the default). */
  const hasLocationFilter = (): boolean => {
    const leaves = flattenLeaves(tree.roots);
    // Nothing selected is a filter too: it matches no games (distinct from
    // all folders selected, which is no filter at all).
    if (selectedFilterKeys.length === 0) return true;
    return !(leaves.length > 0 && leaves.every(key => selectedFilterKeys.includes(key)));
  };

  const activeFilters = (): boolean =>
    browse.search.trim() !== '' ||
    browse.playerId !== '' ||
    browse.color !== '' ||
    browse.opponentId !== '' ||
    browse.result !== '' ||
    browse.dateFrom.trim() !== '' ||
    browse.dateTo.trim() !== '' ||
    hasLocationFilter() ||
    activeColumnFilterCount() > 0 ||
    advancedConditions.length > 0;

  /** Location filter for the current folder selection. When every folder is
   *  selected the filter is empty (all games). Otherwise only selected nodes
   *  whose whole subtree is selected contribute their own filter, so
   *  deselecting one folder really excludes it instead of being re-included
   *  by a selected ancestor. */
  const filterForSelection = (keys: string[]): HierarchyFilter => {
    const empty: HierarchyFilter = {
      classifications: [],
      providers: [],
      providerIds: [],
      collectionIds: [],
      onlineAccountIds: [],
      onlineAccountKeys: [],
      custom: false,
    };
    const leaves = flattenLeaves(tree.roots);
    const selected = new Set(keys);
    if (leaves.length > 0 && leaves.every(key => selected.has(key))) return empty;
    const included: string[] = [];
    const walk = (node: LibraryTreeNode): void => {
      const nodeLeaves = filterableLeaves([node]);
      if (!nodeLeaves.some(key => selected.has(key))) return;
      const allSelected = nodeLeaves.every(key => selected.has(key));
      if (selected.has(node.key) && hasOwnFilter(node) && allSelected) {
        included.push(node.key);
      }
      for (const child of node.children) walk(child);
    };
    for (const node of tree.roots) walk(node);
    return filterFromTree(tree, included);
  };

  const buildQuery = (offset: number): GameQuery => {
    const [sort, direction] = browse.sort.split(':');
    const query: GameQuery = {
      search: browse.search.trim() || null,
      playerId: browse.playerId || null,
      color: browse.playerId && browse.color ? browse.color : null,
      opponentPlayerId: browse.opponentId || null,
      result: browse.result || null,
      advanced: advancedConditions.length
        ? { logic: 'and', conditions: advancedConditions }
        : null,
      columnFilters: (Object.entries(browse.columnFilters) as [ColumnId, string][])
        .filter(([, value]) => value.trim())
        .map(([column, value]) => ({ column, value: value.trim() })),
      dateFrom: browse.dateFrom.trim().replaceAll('-', '.') || null,
      dateTo: browse.dateTo.trim().replaceAll('-', '.') || null,
      includeUndated: browse.includeUndated,
      sort: sort as GameQuery['sort'],
      direction: direction as GameQuery['direction'],
      limit: PAGE_LIMIT,
      offset,
    };
    // Empty selection: explicitly match nothing instead of falling back to
    // "no location filter = every game".
    query.matchNone = selectedFilterKeys.length === 0 ? true : null;
    const filter = filterForSelection(selectedFilterKeys);
    query.classifications = filter.classifications.length ? filter.classifications : null;
    query.providers = filter.providers.length ? filter.providers : null;
    query.providerIds = filter.providerIds.length ? filter.providerIds : null;
    query.onlineAccountIds = filter.onlineAccountIds.length ? filter.onlineAccountIds : null;
    query.onlineAccountKeys = filter.onlineAccountKeys.length ? filter.onlineAccountKeys : null;
    query.collectionIds = filter.collectionIds.length ? filter.collectionIds : null;
    query.custom = filter.custom || null;
    return query;
  };

  const openRow = (gameId: string): void => {
    // Same path as the toolbar: the shell decides whether a single game is
    // loaded into Analysis or pinned as a collection.
    if (opts.onOpenGames) opts.onOpenGames([gameId]);
    else opts.onOpen?.(gameId);
  };

  let columnConfig: ColumnConfig = loadColumnConfig(root.ownerDocument.defaultView);

  // -- Column-width editing mode -------------------------------------------
  // Entered from the columns dialog. Greys out the page (overlay below the
  // navigation bar, which stays usable and cancels unsaved work via the
  // hidden-root observer), with an undo/redo/reset/cancel/save header bar
  // under the navigation, mirroring the analysis layout editor.
  type WidthsMap = Partial<Record<ColumnId, string>>;
  let widthMode: {
    entryWidths: WidthsMap;
    undoStack: WidthsMap[];
    redoStack: WidthsMap[];
    overlay: HTMLElement;
    bar: HTMLElement;
    undoBtn: HTMLButtonElement;
    redoBtn: HTMLButtonElement;
    nav: HTMLElement | null;
    prevNavPosition: string;
    prevNavZIndex: string;
    observer: MutationObserver | null;
    onKey: (event: KeyboardEvent) => void;
  } | null = null;

  const startColumnDrag = (event: PointerEvent, id: ColumnId, handle: HTMLElement): void => {
    if (!widthMode) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    // Freeze every visible column to its measured pixel width first: with
    // mixed percentage/px widths the fixed layout would redistribute space
    // and the dragged border would jump on the first move.
    const tableEl = root.querySelector<HTMLTableElement>('.games__browse-table');
    const frozen: WidthsMap = {};
    let total = 0;
    const headerCells = [...headRowEl.querySelectorAll('th')];
    headerCells.forEach((th, index) => {
      const columnId = columnConfig.visible[index];
      if (!columnId) return;
      const width = Math.round(th.getBoundingClientRect().width);
      frozen[columnId] = `${width}px`;
      total += width;
    });
    columnConfig = { ...columnConfig, widths: frozen };
    [...colgroupEl.children].forEach((col, index) => {
      const width = frozen[columnConfig.visible[index] ?? 'date'];
      if (width) (col as HTMLElement).style.width = width;
    });
    if (tableEl) tableEl.style.width = `${total}px`;
    const before: WidthsMap = { ...frozen };
    const cell = handle.closest('th, td');
    const startWidth = Number.parseInt(frozen[id] ?? '', 10) || 0;
    const tableRect = tableEl?.getBoundingClientRect();
    const guide = document.createElement('div');
    guide.className = 'games-widths-guide';
    guide.setAttribute('aria-hidden', 'true');
    if (tableRect && cell) {
      guide.style.top = `${tableRect.top}px`;
      guide.style.height = `${tableRect.height}px`;
      guide.style.left = `${cell.getBoundingClientRect().right}px`;
    }
    document.body.append(guide);
    let moved = false;
    const onMove = (moveEvent: PointerEvent): void => {
      const width = Math.max(40, Math.round(startWidth + (moveEvent.clientX - startX)));
      columnConfig = {
        ...columnConfig,
        widths: { ...columnConfig.widths, [id]: `${width}px` },
      };
      const col = colgroupEl.children[columnConfig.visible.indexOf(id)] as
        | HTMLElement
        | undefined;
      if (col) col.style.width = `${width}px`;
      if (tableEl) tableEl.style.width = `${total - startWidth + width}px`;
      if (cell) guide.style.left = `${cell.getBoundingClientRect().left + width}px`;
      moved = true;
    };
    const onUp = (): void => {
      guide.remove();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved && widthMode) {
        widthMode.undoStack.push(before);
        widthMode.redoStack = [];
        updateWidthButtons();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const updateWidthButtons = (): void => {
    if (!widthMode) return;
    widthMode.undoBtn.disabled = widthMode.undoStack.length === 0;
    widthMode.redoBtn.disabled = widthMode.redoStack.length === 0;
  };

  const applyWidths = (widths: WidthsMap): void => {
    columnConfig = { ...columnConfig, widths: { ...widths } };
    renderTableChrome();
  };

  const exitWidthMode = (save: boolean): void => {
    if (!widthMode) return;
    const mode = widthMode;
    widthMode = null;
    document.removeEventListener('keydown', mode.onKey, true);
    mode.observer?.disconnect();
    mode.overlay.remove();
    mode.bar.remove();
    root.classList.remove('is-width-editing');
    if (mode.nav) {
      mode.nav.style.position = mode.prevNavPosition;
      mode.nav.style.zIndex = mode.prevNavZIndex;
    }
    if (save) {
      saveColumnConfig(columnConfig, root.ownerDocument.defaultView);
    } else {
      columnConfig = { ...columnConfig, widths: { ...mode.entryWidths } };
    }
    renderTableChrome();
    renderRows();
  };

  const enterWidthMode = (): void => {
    if (widthMode) return;
    const nav = document.querySelector<HTMLElement>('.topnav');
    const headerEl = nav?.closest('header') ?? nav;
    const top = headerEl?.getBoundingClientRect().bottom ?? 0;

    const overlay = document.createElement('div');
    overlay.className = 'games-widths-overlay';
    overlay.style.top = `${top}px`;
    const bar = document.createElement('div');
    bar.className = 'games-widths-bar';
    bar.style.top = `${top}px`;
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Column width editing');
    const title = document.createElement('span');
    title.className = 'games-widths-title';
    title.textContent = 'Column widths';
    const makeButton = (text: string, label: string, primary = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = primary ? 'cm-btn cm-btn--primary' : 'cm-btn';
      button.textContent = text;
      button.setAttribute('aria-label', label);
      return button;
    };
    const undoBtn = makeButton('Undo', 'Undo column width change');
    const redoBtn = makeButton('Redo', 'Redo column width change');
    const resetBtn = makeButton('Reset', 'Reset column widths to when editing started');
    const cancelBtn = makeButton('Cancel', 'Cancel column width changes');
    const saveBtn = makeButton('Save changes', 'Save column widths', true);
    saveBtn.classList.add('games-widths-save');
    bar.append(title, undoBtn, redoBtn, resetBtn, cancelBtn, saveBtn);

    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        undoWidths();
      } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        redoWidths();
      }
    };
    const undoWidths = (): void => {
      if (!widthMode || widthMode.undoStack.length === 0) return;
      widthMode.redoStack.push({ ...columnConfig.widths });
      applyWidths(widthMode.undoStack.pop()!);
      updateWidthButtons();
    };
    const redoWidths = (): void => {
      if (!widthMode || widthMode.redoStack.length === 0) return;
      widthMode.undoStack.push({ ...columnConfig.widths });
      applyWidths(widthMode.redoStack.pop()!);
      updateWidthButtons();
    };
    resetBtn.addEventListener('click', () => {
      if (!widthMode) return;
      widthMode.undoStack.push({ ...columnConfig.widths });
      widthMode.redoStack = [];
      applyWidths(widthMode.entryWidths);
      updateWidthButtons();
    });
    undoBtn.addEventListener('click', undoWidths);
    redoBtn.addEventListener('click', redoWidths);
    cancelBtn.addEventListener('click', () => exitWidthMode(false));
    saveBtn.addEventListener('click', () => exitWidthMode(true));

    // Navigating away (the view root becomes hidden) discards unsaved
    // width changes, exactly like Cancel.
    const ObserverCtor =
      root.ownerDocument.defaultView?.MutationObserver ??
      (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    const observer = ObserverCtor
      ? new ObserverCtor(() => {
          if (root.hidden) exitWidthMode(false);
        })
      : null;
    observer?.observe(root, { attributes: true, attributeFilter: ['hidden'] });

    const prevNavPosition = nav?.style.position ?? '';
    const prevNavZIndex = nav?.style.zIndex ?? '';
    if (nav) {
      nav.style.position = 'relative';
      nav.style.zIndex = '80';
    }
    widthMode = {
      entryWidths: { ...columnConfig.widths },
      undoStack: [],
      redoStack: [],
      overlay,
      bar,
      undoBtn,
      redoBtn,
      nav,
      prevNavPosition,
      prevNavZIndex,
      observer,
      onKey,
    };
    root.classList.add('is-width-editing');
    document.body.append(overlay, bar);
    document.addEventListener('keydown', onKey, true);
    updateWidthButtons();
    renderTableChrome();
    renderRows();
  };

  const visibleColumns = (): ColumnId[] =>
    columnConfig.visible;

  const setColumnHandleHover = (id: ColumnId, hovered: boolean): void => {
    root
      .querySelectorAll<HTMLElement>(
        `.games__col-resize-handle[data-column="${id}"]`,
      )
      .forEach(handle => handle.classList.toggle('is-hovered', hovered));
  };

  /** Add the drag strip on a column's right border while width editing. */
  const appendResizeHandle = (cell: HTMLElement, id: ColumnId): void => {
    if (!widthMode) return;
    const handle = document.createElement('span');
    handle.className = 'games__col-resize-handle';
    handle.dataset.column = id;
    handle.setAttribute('aria-hidden', 'true');
    handle.title = 'Drag to resize column';
    handle.addEventListener('pointerenter', () => setColumnHandleHover(id, true));
    handle.addEventListener('pointerleave', () => setColumnHandleHover(id, false));
    handle.addEventListener('pointerdown', event =>
      startColumnDrag(event, id, handle),
    );
    handle.addEventListener('click', event => event.stopPropagation());
    cell.append(handle);
  };

  const renderTableChrome = (): void => {
    const visible = visibleColumns();
    const active = parseSort(browse.sort);
    colgroupEl.replaceChildren(
      ...visible.map(id => {
        const col = document.createElement('col');
        col.className = `games__col-${id}`;
        const width = columnConfig.widths[id];
        if (width) col.style.width = width;
        return col;
      }),
    );
    const tableEl = root.querySelector<HTMLTableElement>('.games__browse-table');
    if (tableEl) {
      const widths = visible.map(id => columnConfig.widths[id]);
      tableEl.style.width = widths.every(width => width?.endsWith('px'))
        ? `${widths.reduce((sum, width) => sum + (Number.parseInt(width!, 10) || 0), 0)}px`
        : '';
    }
    headRowEl.replaceChildren(
      ...visible.map(id => {
        const th = document.createElement('th');
        th.scope = 'col';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'games__col-sort';
        button.setAttribute(
          'aria-label',
          `Sort by ${COLUMN_DEFS.find(def => def.id === id)!.label}`,
        );
        const label = document.createElement('span');
        label.textContent = COLUMN_DEFS.find(def => def.id === id)!.label;
        const arrow = document.createElement('span');
        const key = SORT_KEY_FOR_COLUMN[id];
        const isActive = active.field === key;
        arrow.textContent = isActive && active.direction === 'asc' ? '▲' : '▼';
        arrow.className = isActive
          ? 'games__col-arrow is-active'
          : 'games__col-arrow';
        button.append(label, arrow);
        button.addEventListener('click', () => applySort(key));
        th.append(button);
        appendResizeHandle(th, id);
        return th;
      }),
    );
    renderFilterRow(visible);
  };

  /** Second header row with a text input per visible column. Suggestions
   *  come from the backend's distinct displayed values; typing applies the
   *  exact-match filter immediately (debounced like text search). */
  const renderFilterRow = (visible: ColumnId[]): void => {
    root.querySelector('.games__filter-row')?.remove();
    if (!filterRowOpen) return;
    const rowEl = document.createElement('tr');
    rowEl.className = 'games__filter-row';
    // The filter row is a sibling of the header row, inside <thead>.
    (headRowEl.parentElement ?? headRowEl).append(rowEl);
    for (const id of visible) {
      const td = document.createElement('td');
      td.className = 'games__filter-cell';
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'games__filter-input cm-input';
      input.dataset.column = id;
      input.value = browse.columnFilters[id] ?? '';
      input.setAttribute(
        'aria-label',
        `Filter ${COLUMN_DEFS.find(def => def.id === id)!.label}`,
      );
      input.placeholder = COLUMN_DEFS.find(def => def.id === id)!.label;
      input.autocomplete = 'off';
      const list = document.createElement('ul');
      list.className = 'games__filter-suggestions';
      list.setAttribute('role', 'listbox');
      list.hidden = true;
      td.append(input, list);
      appendResizeHandle(td, id);
      rowEl.append(td);

      let requestSeq = 0;
      let inputFocused = false;
      const hideList = (): void => {
        list.hidden = true;
        list.replaceChildren();
      };
      const loadSuggestions = async (): Promise<void> => {
        const mySeq = ++requestSeq;
        let values: string[] = [];
        try {
          values = await api.columnValues({
            column: id,
            search: input.value.trim() || null,
            query: buildQuery(0),
          });
        } catch {
          return;
        }
        if (mySeq !== requestSeq || !inputFocused) return;
        list.replaceChildren();
        for (const value of values) {
          const item = document.createElement('li');
          item.className = 'games__filter-suggestion';
          item.setAttribute('role', 'option');
          item.textContent = value;
          item.addEventListener('mousedown', event => event.preventDefault());
          item.addEventListener('click', () => {
            input.value = value;
            applyColumnFilter(id, value);
            hideList();
            input.focus();
          });
          list.append(item);
        }
        list.hidden = values.length === 0;
      };
      let suggestionTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleSuggestions = (): void => {
        clearTimeout(suggestionTimer);
        suggestionTimer = setTimeout(() => void loadSuggestions(), 150);
      };
      input.addEventListener('focus', () => {
        inputFocused = true;
        scheduleSuggestions();
      });
      input.addEventListener('input', () => {
        scheduleSuggestions();
        clearTimeout(filterDebounce);
        filterDebounce = setTimeout(() => applyColumnFilter(id, input.value), 200);
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape') hideList();
        if (event.key === 'Enter' && !list.hidden) {
          event.preventDefault();
          list.querySelector<HTMLElement>('.games__filter-suggestion')?.click();
        }
      });
      input.addEventListener('blur', () => {
        inputFocused = false;
        window.setTimeout(hideList, 120);
      });
    }
  };

  const applyColumnFilter = (id: ColumnId, value: string): void => {
    browse.columnFilters = { ...browse.columnFilters, [id]: value };
    updateFilterButtons();
    void loadBrowse(false);
  };

  const applySort = (key: SortKey): void => {
    const current = parseSort(browse.sort);
    const direction =
      current.field === key
        ? current.direction === 'asc'
          ? 'desc'
          : 'asc'
        : 'asc';
    browse.sort = `${key}:${direction}`;
    saveSortPref(browse.sort, root.ownerDocument.defaultView);
    renderTableChrome();
    void loadBrowse(false);
  };

  const cellTextFor = (
    row: GameQueryRow,
    id: ColumnId,
    labels: { white: string; black: string },
  ): { text: string | null; title?: string } => {
    switch (id) {
      case 'date':
        return { text: row.date };
      case 'white':
        return { text: labels.white };
      case 'black':
        return { text: labels.black };
      case 'result':
        return { text: row.result };
      case 'event':
        return { text: row.event };
      case 'eco':
        return { text: row.eco };
      case 'opening':
        return { text: row.opening };
      case 'folder':
        return { text: row.folderPath ?? row.source ?? row.collectionName };
      case 'moves':
        return {
          text: row.moveCount != null ? String(row.moveCount) : null,
          title:
            row.plyCount != null ? `${row.plyCount} plies` : 'Ply count not extracted',
        };
      case 'whiteElo':
        return { text: row.whiteElo != null ? String(row.whiteElo) : null };
      case 'blackElo':
        return { text: row.blackElo != null ? String(row.blackElo) : null };
      case 'timeControl':
        return { text: row.timeControlRaw ?? null };
      case 'category':
        // No time control recorded at all reads as '-', not 'unknown'
        // (unknown is reserved for '?' / malformed controls).
        return { text: row.timeControlRaw?.trim() ? (row.timeControlCategory ?? '—') : '—' };
      case 'sourceType':
        return {
          text:
            row.sourceKind === 'online'
              ? 'Online'
              : row.sourceKind === 'pgn'
                ? 'PGN'
                : row.sourceKind === 'internal'
                  ? 'Manual'
                  : row.sourcePlatform
                    ? 'Online'
                    : row.source
                      ? 'PGN'
                      : 'Manual',
        };
      case 'sourceDetail':
        return {
          text:
            row.sourceLabel ??
            row.source ??
            (row.sourceKind === 'online' && row.sourcePlatform
              ? row.sourcePlatform
              : 'manual'),
        };
    }
  };

  const renderRows = (): void => {
    rowsEl.innerHTML = '';
    if (!rows.length) {
      emptyEl.hidden = false;
      emptyEl.innerHTML = '';
      if (activeFilters()) {
        emptyEl.textContent = 'No games match.';
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'games__browse-clear-filters';
        clear.textContent = 'Clear filters';
        clear.addEventListener('click', () => clearFilters());
        emptyEl.append(' ', clear);
      } else {
        emptyEl.textContent = 'No games yet — import a PGN above.';
      }
      return;
    }
    emptyEl.hidden = true;
    for (const row of rows) {
      const item = document.createElement('tr');
      item.className = 'games__browse-row';
      item.dataset.id = row.id;
      item.dataset.selected = String(selectedGames.has(row.id));
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-pressed', item.dataset.selected);
      // Online games lead with the account username, OTB games with the
      // person's current name; the original PGN name is only a fallback.
      const { white: whiteLabel, black: blackLabel } = participantLabels(row);
      item.setAttribute(
        'aria-label',
        `${whiteLabel} vs ${blackLabel}, ${row.result}, ${row.date ?? 'no date'}`,
      );
      for (const columnId of visibleColumns()) {
        const td = document.createElement('td');
        td.className = `games__browse-${columnId === 'folder' ? 'collection' : columnId === 'category' ? 'time-category' : columnId}`;
        const { text, title } = cellTextFor(row, columnId, {
          white: whiteLabel,
          black: blackLabel,
        });
        td.textContent = text?.trim() ? text : '—';
        if (title) td.title = title;
        appendResizeHandle(td, columnId);
        item.append(td);
      }
      // Clicking a row selects it; opening is an explicit action in the toolbar.
      const toggle = (): void => {
        if (widthMode) return;
        if (selectedGames.has(row.id)) selectedGames.delete(row.id);
        else selectedGames.add(row.id);
        item.dataset.selected = String(selectedGames.has(row.id));
        item.setAttribute('aria-pressed', item.dataset.selected);
        renderBulk();
      };
      item.addEventListener('click', toggle);
      // A fast double-click opens the game. The two native clicks still ran
      // toggle() and cancel each other out, so a slower pair of clicks keeps
      // selecting/deselecting instead of opening anything.
      item.addEventListener('dblclick', () => {
        if (!widthMode) openRow(row.id);
      });
      item.addEventListener('keydown', e => {
        if (!widthMode && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          toggle();
        }
      });
      rowsEl.append(item);
    }
    selectAllEl.setAttribute(
      'aria-pressed',
      String(rows.length > 0 && rows.every(row => selectedGames.has(row.id))),
    );
  };

  const renderStatus = (): void => {
    statusEl.textContent = total > 0 ? `Showing ${rows.length} of ${total}` : '';
    moreBtn.hidden = rows.length >= total;
  };

  /** Both player filters are single text fields: typing narrows the
   *  suggestions, and picking one commits the player id. "Any player"/
   *  "Any opponent" is always first when the field is empty (and is itself
   *  searchable). */
  interface PlayerCombobox {
    render(): void;
    hide(): void;
    refresh(): void;
  }

  const createPlayerCombobox = (
    input: HTMLInputElement,
    list: HTMLElement,
    options: {
      anyLabel: string;
      selectedId: () => string;
      onSelect: (id: string, label: string) => void;
      onInput?: (value: string) => void;
      restoreOnBlur?: () => void;
    },
  ): PlayerCombobox => {
    const render = (): void => {
      const query = input.value.trim().toLowerCase();
      const matches = players.filter(player => player.name.toLowerCase().includes(query));
      const anyLabel = options.anyLabel;
      const entries = [
        ...(!query || anyLabel.toLowerCase().includes(query)
          ? [{ id: '', label: anyLabel }]
          : []),
        ...matches.map(player => ({ id: player.id, label: player.name })),
      ];
      list.replaceChildren();
      for (const entry of entries) {
        const item = document.createElement('li');
        item.className = 'games__player-suggestion';
        item.setAttribute('role', 'option');
        item.dataset.playerId = entry.id;
        item.setAttribute('aria-selected', String(entry.id === options.selectedId()));
        item.textContent = entry.label;
        item.addEventListener('mousedown', event => event.preventDefault());
        item.addEventListener('click', () => options.onSelect(entry.id, entry.label));
        list.append(item);
      }
      list.hidden = entries.length === 0;
      input.setAttribute('aria-expanded', String(!list.hidden));
    };
    const hide = (): void => {
      list.hidden = true;
      list.replaceChildren();
      input.setAttribute('aria-expanded', 'false');
    };
    input.addEventListener('focus', render);
    input.addEventListener('input', () => {
      render();
      options.onInput?.(input.value);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') hide();
      if (event.key === 'Enter') {
        const first = list.querySelector<HTMLElement>('.games__player-suggestion');
        if (first && !list.hidden) {
          event.preventDefault();
          first.click();
        }
      }
    });
    input.addEventListener('blur', () =>
      window.setTimeout(() => {
        hide();
        options.restoreOnBlur?.();
      }, 120),
    );
    return {
      render,
      hide,
      refresh: () => {
        if (!list.hidden) render();
      },
    };
  };

  const selectPlayer = (id: string, label: string): void => {
    // A pending keystroke must not re-apply the typed text after the commit.
    clearTimeout(searchDebounce);
    browse.playerId = id;
    browse.search = '';
    searchEl.value = id ? label : '';
    if (!id) {
      browse.color = '';
      colorEl.value = '';
    }
    playerCombo.hide();
    syncPlayerFilters();
    applyFilterChange();
  };

  const syncPlayerFilters = (): void => {
    if (browse.playerId && !players.some(p => p.id === browse.playerId)) {
      browse.playerId = '';
      searchEl.value = '';
    }
    if (browse.opponentId && !players.some(p => p.id === browse.opponentId)) {
      browse.opponentId = '';
    }
    // Keep the committed opponent name visible unless the field is focused
    // (the user may be part-way through typing a new one).
    if (root.ownerDocument.activeElement !== opponentEl) {
      opponentEl.value = players.find(p => p.id === browse.opponentId)?.name ?? '';
    }
    playerCombo.refresh();
    opponentCombo.refresh();
    // Perspective results and color need a player on the board.
    const hasPlayer = browse.playerId !== '';
    colorEl.disabled = !hasPlayer;
    for (const option of resultEl.options) {
      if (PERSPECTIVE_RESULTS.includes(option.value)) option.disabled = !hasPlayer;
    }
    if (!hasPlayer && PERSPECTIVE_RESULTS.includes(browse.result)) {
      browse.result = '';
      resultEl.value = '';
    }
  };

  const playerCombo = createPlayerCombobox(searchEl, suggestionsEl, {
    anyLabel: 'Any player',
    selectedId: () => browse.playerId,
    onSelect: selectPlayer,
    onInput: value => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => {
        browse.search = value;
        void loadBrowse(false);
      }, SEARCH_DEBOUNCE_MS);
    },
  });

  const opponentCombo = createPlayerCombobox(opponentEl, opponentSuggestionsEl, {
    anyLabel: 'Any opponent',
    selectedId: () => browse.opponentId,
    onSelect: (id, label) => {
      browse.opponentId = id;
      opponentEl.value = id ? label : '';
      opponentCombo.hide();
      applyFilterChange();
    },
    restoreOnBlur: () => {
      opponentEl.value = players.find(p => p.id === browse.opponentId)?.name ?? '';
    },
  });

  const renderLocationOptions = (): void => {
    if (!findNode(browse.location)) browse.location = ALL_NODE_KEY;
    renderBulk();
    filterDropdown = renderCollectionFilterDropdown(locationEl, tree, selectedFilterKeys, keys => {
      selectedFilterKeys = keys;
      persistFolderFilter(selectedFilterKeys, root.ownerDocument.defaultView);
      activeTreeNodeKey = null;
      renderTree();
      void loadBrowse(false);
    });
  };

  const loadBrowse = async (append = false): Promise<void> => {
    const mine = ++browseSeq;
    const offset = append ? rows.length : 0;
    browseErrorEl.textContent = '';
    browseLoadingEl.hidden = false;
    rowsEl.setAttribute('aria-busy', 'true');
    moreBtn.disabled = true;
    try {
      const result = await api.queryGames(buildQuery(offset));
      if (mine !== browseSeq) return;
      total = result.total;
      rows = append ? [...rows, ...result.items] : result.items;
      renderRows();
      renderStatus();
    } catch (e) {
      if (mine === browseSeq) browseErrorEl.textContent = String(e);
    } finally {
      if (mine === browseSeq) {
        browseLoadingEl.hidden = true;
        rowsEl.removeAttribute('aria-busy');
        moreBtn.disabled = false;
      }
    }
  };

  /** Players for the filter comboboxes; the location menu follows collections. */
  const loadMeta = async (): Promise<void> => {
    const mine = ++metaSeq;
    try {
      const nextPlayers = await loadAllPlayers(api);
      if (mine !== metaSeq) return;
      players = nextPlayers;
      syncPlayerFilters();
      renderLocationOptions();
    } catch (e) {
      if (mine === metaSeq) browseErrorEl.textContent = String(e);
    }
  };

  const refreshBrowse = async (): Promise<void> => {
    await Promise.all([loadMeta(), loadBrowse(false)]);
  };

  // Basic filters (and the advanced conditions): the table's per-column
  // filters and the filter row state are deliberately left alone.
  const clearFilters = (): void => {
    clearTimeout(searchDebounce);
    const tableFilters = browse.columnFilters;
    browse = {
      ...freshBrowse(),
      sort: browse.sort,
      includeUndated: browse.includeUndated,
      columnFilters: tableFilters,
    };
    advancedConditions = [];
    updateAdvancedButton();
    updateFilterButtons();
    searchEl.value = '';
    playerCombo.hide();
    opponentCombo.hide();
    colorEl.value = '';
    opponentEl.value = '';
    resultEl.value = '';
    fromEl.value = '';
    toEl.value = '';
    undatedEl.checked = browse.includeUndated;
    browse.location = ALL_NODE_KEY;
    activeTreeNodeKey = null;
    selectedFilterKeys = [...flattenLeaves(tree.roots)];
    persistFolderFilter(selectedFilterKeys, root.ownerDocument.defaultView);
    filterDropdown?.setKeys(selectedFilterKeys);
    syncPlayerFilters();
    renderTree();
    renderLocationOptions();
    void loadBrowse(false);
  };

  const applyFilterChange = (): void => {
    void loadBrowse(false);
  };

  const refresh = async (): Promise<void> => {
    const mySeq = ++seq;
    try {
      const nextTree = await api.libraryTree();
      if (mySeq !== seq) return;
      tree = nextTree;
      const folderLeaves = flattenLeaves(tree.roots);
      if (!folderFilterReady) {
        const saved = readFolderFilter(root.ownerDocument.defaultView);
        selectedFilterKeys = saved
          ? saved.filter(key => folderLeaves.includes(key))
          : [...folderLeaves];
        folderFilterReady = true;
      } else {
        selectedFilterKeys = selectedFilterKeys.filter(key => folderLeaves.includes(key));
      }
      if (!expandedSeeded) {
        seedExpanded(tree.roots);
        expandedSeeded = true;
      }
      if (!findNode(browse.location)) browse.location = ALL_NODE_KEY;
      renderTree();
      renderLocationOptions();
    } catch (error) {
      if (mySeq !== seq) return;
      showError(error instanceof Error ? error.message : String(error));
    }
    await refreshBrowse();
  };

  const importFile = async (): Promise<void> => {
    if (importing) return;
    const values = await pgnImportDialog(tree);
    if (!values) return;
    importing = true;
    progressEl.hidden = false;
    clearStatus();
    try {
      const text = await values.file.text();
      const report = await importPgnFile(text, {
        source: values.file.name,
        skipDuplicates: true,
        providerId: values.providerId,
        collectionId: values.collectionId,
        api,
      });
      renderSummary(report, values.file.name);
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      importing = false;
      progressEl.hidden = true;
    }
  };

  importButtonEl.addEventListener('click', () => void importFile());

  // ---- browse shell wiring ----
  // The player and opponent fields wire their own focus/input/keydown/blur
  // handlers in createPlayerCombobox; only the non-text filters need handlers.
  colorEl.addEventListener('change', () => {
    browse.color = colorEl.value as BrowseState['color'];
    applyFilterChange();
  });
  resultEl.addEventListener('change', () => {
    browse.result = resultEl.value;
    applyFilterChange();
  });
  const dateChanged = (): void => {
    browse.dateFrom = fromEl.value;
    browse.dateTo = toEl.value;
    applyFilterChange();
  };
  fromEl.addEventListener('change', dateChanged);
  toEl.addEventListener('change', dateChanged);
  undatedEl.addEventListener('change', () => {
    browse.includeUndated = undatedEl.checked;
    applyFilterChange();
  });
  // Columns dialog: drag to reorder within Shown / Not shown (the two
  // sections are a hard boundary), checkboxes move columns across it.
  // Buttons mirror the drag moves for keyboard/touch use.
  const openColumnsDialog = (): void => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('games-columns-dialog');
    panel.setAttribute('aria-label', 'Table columns');
    const heading = document.createElement('h3');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Table columns';
    const note = document.createElement('p');
    note.className = 'cm-dialog-note';
    note.textContent =
      'Drag rows to reorder within a section. Uncheck a shown column to move it to Not shown; check a hidden column to show it again.';
    const shownHeading = document.createElement('h4');
    shownHeading.textContent = 'Shown';
    const shownList = document.createElement('div');
    shownList.className = 'games-columns-list';
    const hiddenHeading = document.createElement('h4');
    hiddenHeading.textContent = 'Not shown';
    const hiddenList = document.createElement('div');
    hiddenList.className = 'games-columns-list';
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const widthsBtn = document.createElement('button');
    widthsBtn.type = 'button';
    widthsBtn.className = 'cm-btn games-columns-widths-btn';
    widthsBtn.textContent = 'Column widths…';
    widthsBtn.addEventListener('click', () => {
      close();
      enterWidthMode();
    });
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'cm-btn cm-btn--primary';
    done.textContent = 'Done';
    actions.append(widthsBtn, done);
    panel.append(heading, note, shownHeading, shownList, hiddenHeading, hiddenList, actions);

    let drag: { id: ColumnId; section: 'visible' | 'hidden' } | null = null;
    const close = (): void => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey, true);
    done.addEventListener('click', close);

    const persistAndRender = (): void => {
      saveColumnConfig(columnConfig, root.ownerDocument.defaultView);
      renderTableChrome();
      renderRows();
      renderSections();
    };
    const toggleColumn = (id: ColumnId): void => {
      if (columnConfig.visible.includes(id)) {
        columnConfig = {
          visible: columnConfig.visible.filter(v => v !== id),
          hidden: [...columnConfig.hidden, id],
          widths: columnConfig.widths,
        };
      } else {
        columnConfig = {
          visible: [...columnConfig.visible, id],
          hidden: columnConfig.hidden.filter(v => v !== id),
          widths: columnConfig.widths,
        };
      }
      persistAndRender();
    };
    const reorderInSection = (
      section: 'visible' | 'hidden',
      id: ColumnId,
      target: number,
    ): void => {
      const list = [...columnConfig[section]];
      const from = list.indexOf(id);
      if (from < 0) return;
      list.splice(from, 1);
      list.splice(Math.max(0, Math.min(target, list.length)), 0, id);
      columnConfig = { ...columnConfig, [section]: list };
      persistAndRender();
    };

    const renderSections = (): void => {
      const buildRow = (section: 'visible' | 'hidden', id: ColumnId, index: number) => {
        const def = COLUMN_DEFS.find(d => d.id === id)!;
        const rowEl = document.createElement('div');
        rowEl.className = 'games-columns-row';
        rowEl.draggable = true;
        rowEl.dataset.columnId = id;
        const grip = document.createElement('span');
        grip.className = 'games-columns-grip';
        grip.setAttribute('aria-hidden', 'true');
        grip.textContent = '⠿';
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = section === 'visible';
        checkbox.setAttribute('aria-label', `Show ${def.label}`);
        checkbox.addEventListener('change', () => toggleColumn(id));
        label.append(checkbox, document.createTextNode(def.label));
        const moveButton = (text: string, aria: string, delta: number) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'games-columns-move';
          button.textContent = text;
          button.setAttribute('aria-label', aria);
          button.addEventListener('click', () => reorderInSection(section, id, index + delta));
          return button;
        };
        rowEl.append(
          grip,
          label,
          moveButton('↑', `Move ${def.label} earlier`, -1),
          moveButton('↓', `Move ${def.label} later`, 1),
        );
        rowEl.addEventListener('dragstart', event => {
          drag = { id, section };
          rowEl.classList.add('is-dragging');
          event.dataTransfer?.setData('text/plain', id);
        });
        rowEl.addEventListener('dragend', () => {
          drag = null;
          shownList
            .querySelectorAll('.is-drop-target')
            .forEach(el => el.classList.remove('is-drop-target'));
          rowEl.classList.remove('is-dragging');
        });
        rowEl.addEventListener('dragover', event => {
          // Boundary rule: a drag only ever lands inside its own section.
          if (!drag || drag.section !== section) return;
          event.preventDefault();
          rowEl.classList.add('is-drop-target');
        });
        rowEl.addEventListener('dragleave', () => {
          rowEl.classList.remove('is-drop-target');
        });
        rowEl.addEventListener('drop', event => {
          if (!drag || drag.section !== section) return;
          event.preventDefault();
          reorderInSection(section, drag.id, index);
          drag = null;
        });
        return rowEl;
      };
      shownList.replaceChildren(
        ...columnConfig.visible.map((id, index) => buildRow('visible', id, index)),
      );
      hiddenList.replaceChildren(
        ...columnConfig.hidden.map((id, index) => buildRow('hidden', id, index)),
      );
    };
    renderSections();
    done.focus();
  };
  columnsBtn.addEventListener('click', openColumnsDialog);
  const setFilterRowOpen = (open: boolean): void => {
    filterRowOpen = open;
    renderTableChrome();
    updateFilterButtons();
    if (open) {
      headRowEl.querySelector<HTMLInputElement>('.games__filter-input')?.focus();
    }
  };
  filterBtn.addEventListener('click', () => setFilterRowOpen(!filterRowOpen));

  // Compact, read-only descriptions of the active basic filters, shown in
  // the advanced dialog's "Also applied" section. Advanced conditions are
  // deliberately not included (and not counted as advanced either way).
  const basicFilterDescriptions = (): string[] => {
    const out: string[] = [];
    if (browse.search.trim()) out.push(`Search: ${browse.search.trim()}`);
    if (browse.playerId) {
      const name = players.find(player => player.id === browse.playerId)?.name ?? browse.playerId;
      out.push(`Player: ${name}${browse.color ? ` (${browse.color})` : ''}`);
    }
    if (browse.opponentId) {
      const name = players.find(player => player.id === browse.opponentId)?.name ?? browse.opponentId;
      out.push(`Opponent: ${name}`);
    }
    if (browse.result) out.push(`Result: ${browse.result}`);
    if (browse.dateFrom.trim()) out.push(`Date from: ${browse.dateFrom.trim()}`);
    if (browse.dateTo.trim()) out.push(`Date to: ${browse.dateTo.trim()}`);
    if (!browse.includeUndated) out.push('Undated games hidden');
    if (hasLocationFilter()) out.push(`Folders: ${selectedFilterKeys.length} selected`);
    for (const [column, value] of Object.entries(browse.columnFilters) as [ColumnId, string][]) {
      if (!value?.trim()) continue;
      const label = COLUMN_DEFS.find(def => def.id === column)?.label ?? column;
      out.push(`${label}: ${value.trim()}`);
    }
    return out;
  };

  const openAdvancedFilters = async (): Promise<void> => {
    try {
      if (players.length === 0) players = await loadAllPlayers(api);
      const fields = await api.filterSchema();
      const applied = await advancedFilterDialog(fields, {
        initial: advancedConditions,
        basicFilters: basicFilterDescriptions(),
        players,
        api,
        query: buildQuery(0),
        previewCount: async conditions => {
          const response = await api.queryGames({
            ...buildQuery(0),
            advanced: { logic: 'and', conditions },
            limit: 1,
            offset: 0,
          });
          return response.total;
        },
      });
      if (applied === null) return;
      advancedConditions = applied;
      updateAdvancedButton();
      void loadBrowse(false);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };
  advancedBtn.addEventListener('click', () => void openAdvancedFilters());
  filterDoneBtn.addEventListener('click', () => setFilterRowOpen(false));
  // Table filters only: empty inputs and collapse the filter row; basic and
  // advanced filters are untouched.
  clearColumnFiltersBtn.addEventListener('click', () => {
    browse.columnFilters = {};
    filterRowOpen = false;
    updateFilterButtons();
    renderTableChrome();
    void loadBrowse(false);
  });
  updateFilterButtons();

  renderTableChrome();
  clearBtn.addEventListener('click', () => clearFilters());
  moreBtn.addEventListener('click', () => {
    if (rows.length < total) void loadBrowse(true);
  });

  newCollectionBtn.addEventListener('click', () => void createCollectionFromPrompt());
  bulkExportBtn.addEventListener('click', () => void exportGames(true));
  bulkOpenBtn.addEventListener('click', () => openSelected());
  bulkDeleteBtn.addEventListener('click', () => void deleteSelected());
  bulkEditBtn.addEventListener('click', () => {
    if (selectedGames.size === 1) void editSelected();
    else void editSelectedDestinations();
  });
  selectAllEl.addEventListener('click', () => void toggleSelectAll());

  async function createCollectionFromPrompt(): Promise<void> {
    const values = await createCollectionDialog(tree);
    if (!values) return;
    try {
      await api.createGameFolder(
        values.name,
        values.parentId,
        values.classification,
        values.providerId,
        {
          canContainGames: values.canContainGames,
          canContainSubfolders: values.canContainSubfolders,
        },
      );
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  }

  const openSelected = (): void => {
    const ids = [...selectedGames];
    if (ids.length === 0) return;
    // One collection-based path for one or many games: the shell decides
    // whether to load a single game into Analysis or pin a collection.
    if (opts.onOpenGames) opts.onOpenGames(ids);
    else if (ids.length === 1) opts.onOpen?.(ids[0]);
  };

  const toggleSelectAll = async (): Promise<void> => {
    const allLoadedSelected = rows.length > 0 && rows.every(row => selectedGames.has(row.id));
    if (allLoadedSelected) {
      selectedGames.clear();
      renderRows();
      renderBulk();
      return;
    }
    try {
      const ids = await api.queryGameIds(buildQuery(0));
      selectedGames.clear();
      for (const id of ids) selectedGames.add(id);
      renderRows();
      renderBulk();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };

  const deleteSelected = async (): Promise<void> => {
    const ids = [...selectedGames];
    if (ids.length === 0) return;
    const confirmed = await confirmDialog(
      `Are you sure you want to delete ${ids.length} ${ids.length === 1 ? 'game' : 'games'}?`,
      'Delete games',
    );
    if (!confirmed) return;
    try {
      const removed = await api.deleteGames(ids);
      selectedGames.clear();
      showInfo(`Deleted ${removed} ${removed === 1 ? 'game' : 'games'}.`);
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };

  const editSelectedDestinations = async (): Promise<void> => {
    const ids = [...selectedGames];
    if (ids.length < 2) return;
    try {
      const values = await bulkDestinationDialog(tree, ids.length);
      if (!values) return;
      const changed = await api.setGamesDestination(
        ids,
        values.providerId,
        values.collectionIds,
      );
      selectedGames.clear();
      showInfo(`Moved ${changed} games to the chosen destination.`);
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };

  async function editSelected(): Promise<void> {
    const id = [...selectedGames][0];
    if (!id) return;
    try {
      const [game, allCollections, knownPlayers, knownEvents] = await Promise.all([
        api.getGame(id),
        api.libraryTree(),
        loadAllPlayers(api),
        api.listGameEvents(),
      ]);
      const values = await gameFormDialog(
        {
          whiteName: game.whiteName ?? '',
          blackName: game.blackName ?? '',
          whiteElo: game.whiteElo,
          blackElo: game.blackElo,
          result: game.result,
          date: game.date ?? '',
          event: game.event ?? '',
          comments: game.comments ?? '',
          providerId: game.providerId,
          collectionIds: game.collectionIds,
        },
        allCollections,
        knownPlayers.map(player => ({ id: player.id, name: player.name })),
        knownEvents,
      );
      if (!values) return;
      await api.updateGame({
        id,
        whiteName: values.whiteName,
        blackName: values.blackName,
        whiteElo: values.whiteElo,
        blackElo: values.blackElo,
        result: values.result,
        date: values.date || null,
        event: values.event || null,
        comments: values.comments || null,
        providerId: values.providerId,
        collectionIds: values.collectionIds,
      });
      selectedGames.clear();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  }

  return { root, refresh };
}
