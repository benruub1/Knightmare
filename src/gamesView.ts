// Games view: import PGN files into the local game database, browse
// collections, and browse the whole library through the server-side
// db_game_query (combined filters, whitelisted sort, 50-row pages with a
// total count). Parsing lives in tree/pgnImport (chessops, multi-game with
// per-game error isolation); the backend import service discovers/reuses
// players, detects duplicates by content hash, and reports a structured
// ImportReport. This module only orchestrates: pick a file (native picker —
// no extra deps), hand its text to importPgnFile, render the outcome, and
// drive the browse table — the view only ever holds one page of rows.
import { confirmDialog, promptDialog } from './dialogs';
import { createCollectionDialog } from './collectionDialog';
import { pgnImportDialog } from './pgnImportDialog';
import { textExportDialog } from './transferDialogs';
import { gameFormDialog } from './saveTree';
import { bulkDestinationDialog } from './bulkDestinationDialog';
import { folderDeleteDialog, formatGameCount } from './folderDeleteDialog';
import { providerIdOf } from './providerPicker';
import { moveProviderGamesFromPrompt, type MoveSource } from './moveGamesDialog';
import type { LibraryTreeNodeMenu } from './libraryDb';
import {
  renderCollectionFilterDropdown,
  type CollectionFilterDropdownController,
} from './collectionFilterDropdown';
import { filterFromTree, leavesOf } from './hierarchyPicker';
import {
  importPgnFile,
  library,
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
  const exportFilteredBtn = root.querySelector<HTMLButtonElement>('.games__browse-export')!;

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
  const sortEl = root.querySelector<HTMLSelectElement>('.games__browse-sort')!;
  const clearBtn = root.querySelector<HTMLButtonElement>('.games__browse-clear')!;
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
  let browse = freshBrowse();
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
    action: 'rename' | 'move-games' | 'delete',
    menu: LibraryTreeNodeMenu,
    label: string,
    gameCount: number,
    hasChildren = false,
  ): Promise<void> => {
    try {
      if (action === 'rename') {
        if (menu.kind === 'system-collection') {
          const note = menu.classification === 'online' ? ONLINE_FOLDER_NOTE : undefined;
          const name = await promptDialog(`Rename ${label}`, label, 'Rename', note);
          if (name) await api.renameSystemCollection(menu.id, name);
        } else if (menu.kind === 'provider') {
          const name = await promptDialog(
            `Rename ${label}`,
            label,
            'Rename',
            platformRenameNote(menu.platform),
          );
          if (name) await api.renameProvider(menu.id, name);
        } else {
          const name = await promptDialog(`Rename ${label}`, label, 'Rename');
          if (name) await api.updateCollection(menu.id, { name });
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

  type MenuAction = 'rename' | 'move-games' | 'delete';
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
        ? ['rename', 'delete']
        : ['rename', 'move-games', 'delete'];
    }
    if (menu.kind === 'collection') return ['rename', 'delete'];
    const actions: MenuAction[] = ['rename'];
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
        action === 'delete' ? 'Delete' : action === 'move-games' ? 'Move games' : 'Rename';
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
        void manageNode(action, menu, label, gameCount, hasChildren);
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
            openNodeMenu({ x: event.clientX, y: event.clientY }, menu, node.label, node.gameCount, node.children.length > 0);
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

  const activeFilters = (): boolean =>
    browse.search.trim() !== '' ||
    browse.playerId !== '' ||
    browse.color !== '' ||
    browse.opponentId !== '' ||
    browse.result !== '' ||
    browse.dateFrom.trim() !== '' ||
    browse.dateTo.trim() !== '' ||
    selectedFilterKeys.length > 0;

  const buildQuery = (offset: number): GameQuery => {
    const [sort, direction] = browse.sort.split(':');
    const query: GameQuery = {
      search: browse.search.trim() || null,
      playerId: browse.playerId || null,
      color: browse.playerId && browse.color ? browse.color : null,
      opponentPlayerId: browse.opponentId || null,
      result: browse.result || null,
      dateFrom: browse.dateFrom.trim() || null,
      dateTo: browse.dateTo.trim() || null,
      includeUndated: browse.includeUndated,
      sort: sort as GameQuery['sort'],
      direction: direction as GameQuery['direction'],
      limit: PAGE_LIMIT,
      offset,
    };
    const filter = filterFromTree(tree, selectedFilterKeys);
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
      // An absent player is a display label, not an identity: Unknown is
      // never stored or added to the player list.
      const whiteLabel = row.whiteName ?? 'Unknown';
      const blackLabel = row.blackName ?? 'Unknown';
      item.setAttribute(
        'aria-label',
        `${whiteLabel} vs ${blackLabel}, ${row.result}, ${row.date ?? 'no date'}`,
      );
      const cell = (className: string, text: string | null): HTMLTableCellElement => {
        const td = document.createElement('td');
        td.className = className;
        td.textContent = text ?? '—';
        return td;
      };
      item.append(
        cell('games__browse-date', row.date),
        cell('games__browse-white', whiteLabel),
        cell('games__browse-black', blackLabel),
        cell('games__browse-result', row.result),
        cell('games__browse-event', row.event),
        cell('games__browse-eco', row.eco),
        cell('games__browse-opening', row.opening),
        cell('games__browse-collection', row.source ?? row.collectionName),
      );
      // Clicking a row selects it; opening is an explicit action in the toolbar.
      const toggle = (): void => {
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
      item.addEventListener('dblclick', () => openRow(row.id));
      item.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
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
      const nextPlayers = await api.queryPlayers({ limit: 500 });
      if (mine !== metaSeq) return;
      players = nextPlayers.items;
      syncPlayerFilters();
      renderLocationOptions();
    } catch (e) {
      if (mine === metaSeq) browseErrorEl.textContent = String(e);
    }
  };

  const refreshBrowse = async (): Promise<void> => {
    await Promise.all([loadMeta(), loadBrowse(false)]);
  };

  const clearFilters = (): void => {
    clearTimeout(searchDebounce);
    browse = { ...freshBrowse(), sort: browse.sort, includeUndated: browse.includeUndated };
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
    selectedFilterKeys = [];
    filterDropdown?.setKeys([]);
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
  sortEl.addEventListener('change', () => {
    browse.sort = sortEl.value;
    void loadBrowse(false);
  });
  clearBtn.addEventListener('click', () => clearFilters());
  moreBtn.addEventListener('click', () => {
    if (rows.length < total) void loadBrowse(true);
  });

  newCollectionBtn.addEventListener('click', () => void createCollectionFromPrompt());
  exportFilteredBtn.addEventListener('click', () => void exportGames(false));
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
      const [game, allCollections, knownPlayers, knownEvents, participants] =
        await Promise.all([
          api.getGame(id),
          api.libraryTree(),
          api.queryPlayers({ limit: 500 }),
          api.listGameEvents(),
          api.gameParticipants(id),
        ]);
      const white = participants.find(item => item.color === 'white');
      const black = participants.find(item => item.color === 'black');
      const values = await gameFormDialog(
        {
          whiteName: game.whiteName ?? '',
          blackName: game.blackName ?? '',
          whitePlayerId: white?.playerId ?? null,
          blackPlayerId: black?.playerId ?? null,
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
        knownPlayers.items.map(player => ({ id: player.id, name: player.name })),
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
      // Reassign or clear participant links only when the dialog changed them.
      for (const [color, before, after] of [
        ['white', white?.playerId ?? null, values.whitePlayerId],
        ['black', black?.playerId ?? null, values.blackPlayerId],
      ] as const) {
        if (before !== after) await api.setGameParticipant(id, color, after);
      }
      selectedGames.clear();
      await refresh();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  }

  return { root, refresh };
}
