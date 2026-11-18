// Position Library view: browse, search, sort, folder navigation, tag
// filtering (multi-tag AND), metadata editing, bulk move, folder and tag
// management, deletion, and opening a position on the analysis board.
// Plain DOM driven by the shell in index.html, in the spirit of movelist.ts
// (structure in markup, behavior here).
//
// Data flow: every browse is a server-side db_position_query — substring
// search over name/description, exact-folder filter, match-all tags, a
// whitelisted sort, and 50-row pages with a total count — so the view only
// ever holds the rows the user has asked for. Row tags ride along in each
// page (tagIds resolved through the tag list), so renders stay synchronous
// with no per-row queries. Folders and tags carry counts and reload after
// any mutation. A sequence token discards stale responses (fast typing,
// overlapping refreshes).
import { confirmDialog, promptDialog } from './dialogs';
import {
  library,
  type Folder,
  type FolderWithCounts,
  type LibraryApi,
  type Position,
  type PositionQueryRow,
  type Tag,
  type TagWithCount,
} from './libraryDb';
import {
  POSITION_HIDDEN_FOLDERS,
  folderDepth,
  positionFormDialog,
  scopedFolders,
  sortFolders,
} from './positionForm';
import { syncPositionTags } from './positionSave';

export interface LibraryViewOptions {
  api?: LibraryApi;
  /** Open the position on the analysis board (caller switches views). */
  onOpen: (position: Position) => void;
  /** Add a saved position to a study (caller picks/creates the study). */
  onAddToStudy?: (position: Position) => void;
}

export interface LibraryView {
  root: HTMLElement;
  /** Reload folders, tags, and positions and re-render everything. */
  refresh(): Promise<void>;
}

/** Server-side page size (db_position_query clamps to 1..=500). */
const PAGE_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 200;
/** Select value meaning "Other" (no folder) in the bulk-move select. */
const OTHER_OPTION = '__other__';

type SortField = 'name' | 'created' | 'modified';
type SortDirection = 'asc' | 'desc';

const label = (position: Position): string => position.name?.trim() || 'Untitled position';

export function initLibraryView(root: HTMLElement, opts: LibraryViewOptions): LibraryView {
  const api = opts.api ?? library;

  const foldersEl = root.querySelector<HTMLElement>('.library__folders')!;
  const newFolderBtn = root.querySelector<HTMLButtonElement>('.library__new-folder')!;
  const searchEl = root.querySelector<HTMLInputElement>('.library__search')!;
  const tagAddEl = root.querySelector<HTMLSelectElement>('.library__tag-filter')!;
  const sortEl = root.querySelector<HTMLSelectElement>('.library__sort')!;
  const activeFiltersEl = root.querySelector<HTMLElement>('.library__active-filters')!;
  const bulkEl = root.querySelector<HTMLElement>('.library__bulk')!;
  const bulkCountEl = root.querySelector<HTMLElement>('.library__bulk-count')!;
  const bulkMoveEl = root.querySelector<HTMLSelectElement>('.library__bulk-move')!;
  const bulkClearBtn = root.querySelector<HTMLButtonElement>('.library__bulk-clear')!;
  const errorEl = root.querySelector<HTMLElement>('.library__error')!;
  const noticeEl = root.querySelector<HTMLElement>('.library__notice')!;
  const statusEl = root.querySelector<HTMLElement>('.library__status')!;
  const loadingEl = root.querySelector<HTMLElement>('.library__loading')!;
  const listEl = root.querySelector<HTMLElement>('.library__list')!;
  const moreBtn = root.querySelector<HTMLButtonElement>('.library__more')!;
  const tagListEl = root.querySelector<HTMLElement>('.library__tag-list')!;

  // ---- state ----
  let folders: FolderWithCounts[] = [];
  let tags: TagWithCount[] = [];
  let rows: PositionQueryRow[] = [];
  let total = 0;
  let folderId: string | null = null;
  let unfiled = false;
  let activeTagIds: string[] = [];
  let query = '';
  let sort: SortField = 'created';
  let direction: SortDirection = 'desc';
  const selected = new Set<string>();
  // Response guards: a slower older request must never overwrite a newer one.
  let positionSeq = 0;
  let sidebarSeq = 0;
  let searchDebounce: ReturnType<typeof setTimeout> | undefined;

  const tagsById = (): Map<string, Tag> => new Map(tags.map(tag => [tag.id, tag]));
  const activeFilters = (): boolean =>
    query.trim() !== '' || activeTagIds.length > 0 || folderId !== null || unfiled;

  const showError = (message: string): void => {
    errorEl.textContent = message;
  };

  const showNotice = (message: string): void => {
    noticeEl.textContent = message;
    noticeEl.hidden = false;
  };

  const clearNotice = (): void => {
    noticeEl.textContent = '';
    noticeEl.hidden = true;
  };

  // ------------------------------------------------------------- rendering

  const renderFolders = (): void => {
    foldersEl.innerHTML = '';
    const all = document.createElement('li');
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.textContent = 'All positions';
    allBtn.classList.toggle('active', folderId === null && !unfiled);
    allBtn.addEventListener('click', () => void selectFolder(null));
    all.appendChild(allBtn);
    foldersEl.appendChild(all);

    // sortFolders walks parent-first in sortOrder order; indentation comes
    // from folderDepth so nesting reads at a glance. (It reorders the same
    // objects, so the FolderWithCounts fields survive.)
    for (const folder of sortFolders(folders) as FolderWithCounts[]) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.folder = folder.id;
      btn.textContent = folder.name;
      btn.classList.toggle('active', folderId === folder.id);
      btn.style.paddingLeft = `${0.5 + folderDepth(folders, folder.id) * 0.9}em`;
      btn.addEventListener('click', () => void selectFolder(folder.id));
      li.appendChild(btn);

      if (folder.positionCount > 0) {
        const count = document.createElement('span');
        count.className = 'library__folder-count';
        count.textContent = String(folder.positionCount);
        count.title = `${folder.positionCount} position${folder.positionCount === 1 ? '' : 's'}`;
        li.appendChild(count);
      }

      // Seeded defaults are permanent anchors for collections/studies —
      // the backend also refuses them; the UI simply hides the actions.
      if (!folder.id.startsWith('default:')) {
        const actions = document.createElement('span');
        actions.className = 'library__folder-actions';
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'cm-btn';
        rename.textContent = 'Rename';
        rename.addEventListener('click', () => void renameFolder(folder));
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'cm-btn cm-btn--danger';
        del.textContent = 'Delete';
        del.addEventListener('click', () => void deleteFolder(folder));
        actions.append(rename, del);
        li.appendChild(actions);
      }
      foldersEl.appendChild(li);
    }

    const other = document.createElement('li');
    const otherBtn = document.createElement('button');
    otherBtn.type = 'button';
    otherBtn.dataset.folder = '__other__';
    otherBtn.textContent = 'Other';
    otherBtn.classList.toggle('active', unfiled);
    otherBtn.addEventListener('click', () => selectOther());
    other.appendChild(otherBtn);
    foldersEl.appendChild(other);
  };

  /** The "add tag" dropdown: every tag not already in the filter set. */
  const renderTagFilter = (): void => {
    tagAddEl.innerHTML = '';
    const prompt = document.createElement('option');
    prompt.value = '';
    prompt.textContent = 'Add tag…';
    prompt.disabled = true;
    prompt.selected = true;
    tagAddEl.appendChild(prompt);
    for (const tag of tags) {
      if (activeTagIds.includes(tag.id)) continue;
      const option = document.createElement('option');
      option.value = tag.id;
      option.textContent = `${tag.name} (${tag.positionCount})`;
      tagAddEl.appendChild(option);
    }
    tagAddEl.value = '';
  };

  /** Active tag filter chips above the list (remove with the ×). */
  const renderActiveFilters = (): void => {
    activeFiltersEl.innerHTML = '';
    activeFiltersEl.hidden = activeTagIds.length === 0;
    const byId = tagsById();
    for (const tagId of activeTagIds) {
      const tag = byId.get(tagId);
      if (!tag) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'library__tag-chip active';
      chip.textContent = `${tag.name} ×`;
      chip.title = `Remove ${tag.name} filter`;
      chip.addEventListener('click', () => toggleTag(tagId));
      activeFiltersEl.appendChild(chip);
    }
  };

  /** Sidebar tag browser: click filters, hover reveals Rename/Delete. */
  const renderTagList = (): void => {
    tagListEl.innerHTML = '';
    for (const tag of tags) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.tag = tag.id;
      btn.textContent = tag.name;
      btn.classList.toggle('active', activeTagIds.includes(tag.id));
      btn.title = `Filter by ${tag.name}`;
      btn.addEventListener('click', () => toggleTag(tag.id));
      li.appendChild(btn);

      const count = document.createElement('span');
      count.className = 'library__tag-count';
      count.textContent = String(tag.positionCount);
      count.title = `${tag.positionCount} position${tag.positionCount === 1 ? '' : 's'}`;
      li.appendChild(count);

      const actions = document.createElement('span');
      actions.className = 'library__tag-actions';
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'cm-btn';
      rename.textContent = 'Rename';
      rename.addEventListener('click', () => void renameTag(tag));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cm-btn cm-btn--danger';
      del.textContent = 'Delete';
      del.addEventListener('click', () => void deleteTag(tag));
      actions.append(rename, del);
      li.appendChild(actions);

      tagListEl.appendChild(li);
    }
  };

  const renderList = (): void => {
    listEl.innerHTML = '';
    if (!rows.length) {
      const empty = document.createElement('li');
      empty.className = 'library__empty';
      // With filters active a zero total means "nothing matches"; without
      // them the library itself is empty.
      empty.textContent = activeFilters()
        ? 'No positions match.'
        : 'No saved positions yet — use “Save position” on the analysis board.';
      if (activeFilters()) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'library__clear-filters';
        clear.textContent = 'Clear filters';
        clear.addEventListener('click', () => clearFilters());
        empty.append(' ', clear);
      }
      listEl.appendChild(empty);
      return;
    }
    const byId = tagsById();
    for (const row of rows) {
      const position = row.position;
      const li = document.createElement('li');
      li.className = 'library__item';
      li.dataset.id = position.id;

      const head = document.createElement('div');
      head.className = 'library__item-head';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'library__item-check';
      check.setAttribute('aria-label', `Select ${label(position)}`);
      check.checked = selected.has(position.id);
      check.addEventListener('change', () => {
        if (check.checked) selected.add(position.id);
        else selected.delete(position.id);
        renderBulk();
      });
      const name = document.createElement('span');
      name.className = 'library__item-name';
      name.textContent = label(position);
      const date = document.createElement('span');
      date.className = 'library__item-date';
      date.textContent = new Date(position.createdAt).toLocaleDateString();
      head.append(check, name, date);
      li.appendChild(head);

      if (position.description) {
        const desc = document.createElement('div');
        desc.className = 'library__item-desc';
        desc.textContent = position.description;
        li.appendChild(desc);
      }

      const chips = document.createElement('div');
      chips.className = 'library__tags';
      for (const tagId of row.tagIds) {
        const tag = byId.get(tagId);
        if (!tag) continue;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'library__tag-chip';
        chip.classList.toggle('active', activeTagIds.includes(tag.id));
        chip.textContent = tag.name;
        chip.title = `Filter by ${tag.name}`;
        chip.addEventListener('click', () => toggleTag(tag.id));
        chips.appendChild(chip);
      }
      li.appendChild(chips);

      const actions = document.createElement('div');
      actions.className = 'library__item-actions';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cm-btn cm-btn--primary';
      open.textContent = 'Open';
      open.addEventListener('click', () => opts.onOpen(position));
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'cm-btn';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => void editPosition(position));
      if (opts.onAddToStudy) {
        const study = document.createElement('button');
        study.type = 'button';
        study.className = 'cm-btn';
        study.textContent = 'Study';
        study.title = 'Add this position to a study';
        study.addEventListener('click', () => opts.onAddToStudy?.(position));
        actions.append(study);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cm-btn';
      del.textContent = 'Delete';
      del.addEventListener('click', () => void deletePosition(position));
      actions.append(open, edit, del);
      li.appendChild(actions);

      listEl.appendChild(li);
    }
  };

  const renderStatus = (): void => {
    statusEl.textContent = total > 0 ? `Showing ${rows.length} of ${total}` : '';
  };

  const renderMore = (): void => {
    moreBtn.hidden = rows.length >= total;
  };

  const renderBulk = (): void => {
    bulkEl.hidden = selected.size === 0;
    bulkCountEl.textContent = `${selected.size} selected`;
    bulkMoveEl.value = '';
  };

  const rebuildBulkMoveOptions = (): void => {
    bulkMoveEl.innerHTML = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Move to…';
    placeholder.disabled = true;
    placeholder.selected = true;
    bulkMoveEl.appendChild(placeholder);
    const other = document.createElement('option');
    other.value = OTHER_OPTION;
    other.textContent = 'Other';
    bulkMoveEl.appendChild(other);
    for (const folder of sortFolders(folders)) {
      const option = document.createElement('option');
      option.value = folder.id;
      option.textContent = folder.name;
      bulkMoveEl.appendChild(option);
    }
    bulkMoveEl.value = '';
  };

  const renderSidebar = (): void => {
    renderFolders();
    renderTagList();
    renderTagFilter();
    rebuildBulkMoveOptions();
  };

  // ------------------------------------------------------------ data loads

  const loadSidebar = async (mine: number): Promise<void> => {
    try {
      const [nextFolders, nextTags] = await Promise.all([api.listFolders(), api.listTagsWithCounts()]);
      if (mine !== sidebarSeq) return;
      folders = scopedFolders(nextFolders, POSITION_HIDDEN_FOLDERS);
      tags = nextTags;
      // A tag deleted elsewhere may still sit in the filter set.
      activeTagIds = activeTagIds.filter(id => tags.some(tag => tag.id === id));
      renderSidebar();
      renderActiveFilters();
      renderList();
    } catch (e) {
      if (mine === sidebarSeq) showError(String(e));
    }
  };

  const loadPositions = async (append: boolean): Promise<void> => {
    const mine = ++positionSeq;
    errorEl.textContent = '';
    loadingEl.hidden = false;
    listEl.setAttribute('aria-busy', 'true');
    try {
      const result = await api.queryPositions({
        folderId,
        unfiled,
        tagIds: activeTagIds,
        search: query.trim() || null,
        sort,
        direction,
        limit: PAGE_LIMIT,
        offset: append ? rows.length : 0,
      });
      if (mine !== positionSeq) return;
      total = result.total;
      rows = append ? [...rows, ...result.items] : result.items;
      if (!append) selected.clear();
      renderList();
      renderActiveFilters();
      renderStatus();
      renderMore();
      renderBulk();
    } catch (e) {
      if (mine === positionSeq) showError(String(e));
    } finally {
      if (mine === positionSeq) {
        loadingEl.hidden = true;
        listEl.removeAttribute('aria-busy');
      }
    }
  };

  /** Full refresh: sidebar counts plus a fresh first page of positions. */
  const refresh = async (): Promise<void> => {
    const side = ++sidebarSeq;
    await Promise.all([loadSidebar(side), loadPositions(false)]);
  };

  /** Positions only — for browsing actions where sidebar counts cannot change. */
  const refreshPositions = (): void => {
    clearNotice();
    void loadPositions(false);
  };

  const selectFolder = (next: string | null): void => {
    folderId = next;
    unfiled = false;
    renderFolders();
    refreshPositions();
  };

  const selectOther = (): void => {
    folderId = null;
    unfiled = true;
    renderFolders();
    refreshPositions();
  };

  const toggleTag = (tagId: string): void => {
    activeTagIds = activeTagIds.includes(tagId)
      ? activeTagIds.filter(id => id !== tagId)
      : [...activeTagIds, tagId];
    renderTagFilter();
    renderTagList();
    refreshPositions();
  };

  const clearFilters = (): void => {
    query = '';
    searchEl.value = '';
    activeTagIds = [];
    folderId = null;
    unfiled = false;
    renderSidebar();
    refreshPositions();
  };

  // ------------------------------------------------------------- mutations

  const editPosition = async (position: Position): Promise<void> => {
    try {
      const currentTags = await api.listTagsFor({ positionId: position.id });
      const values = await positionFormDialog({
        title: 'Edit position',
        saveLabel: 'Save',
        folders,
        allTags: tags,
        initial: {
          name: position.name,
          description: position.description,
          folderId: position.folderId,
          tagNames: currentTags.map(tag => tag.name),
        },
      });
      if (!values) return;
      // Metadata only: FEN and stored tree stay untouched.
      await api.updatePosition({
        id: position.id,
        name: values.name || null,
        description: values.description || null,
        folderId: values.folderId,
      });
      await syncPositionTags(api, position.id, currentTags, values.tagNames);
      await refresh();
      showNotice(`Saved changes to “${label(position)}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const deletePosition = async (position: Position): Promise<void> => {
    if (!(await confirmDialog(`Delete "${label(position)}"?`, 'Delete'))) return;
    try {
      await api.deletePosition(position.id);
      selected.delete(position.id);
      await refresh();
      showNotice(`Deleted “${label(position)}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const createFolder = async (): Promise<void> => {
    try {
      const name = await promptDialog('New folder');
      if (!name) return;
      await api.createFolder(name, folderId);
      await refresh();
      showNotice(`Created folder “${name}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const renameFolder = async (folder: FolderWithCounts): Promise<void> => {
    try {
      const name = await promptDialog('Rename folder', folder.name, 'Rename');
      if (!name || name === folder.name) return;
      await api.renameFolder(folder.id, name);
      await refresh();
      showNotice(`Renamed folder to “${name}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  /**
   * Delete a folder: empty folders just confirm; folders with contents get
   * a destination picker (top level or any folder outside their own
   * subtree) and everything inside moves there transactionally — nothing is
   * ever dropped, and the backend refuses if collections/studies still
   * reference the folder.
   */
  const deleteFolder = async (folder: FolderWithCounts): Promise<void> => {
    let destination: string | null = null;
    if (folder.positionCount + folder.subfolderCount > 0) {
      destination = await folderMoveDestinationDialog(folder, folders);
      if (destination === null) return;
    } else if (!(await confirmDialog(`Delete folder "${folder.name}"?`, 'Delete'))) {
      return;
    }
    try {
      await api.deleteFolder(folder.id, destination);
      if (folderId === folder.id) folderId = null;
      await refresh();
      showNotice(`Deleted folder “${folder.name}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const renameTag = async (tag: Tag): Promise<void> => {
    try {
      const name = await promptDialog('Rename tag', tag.name, 'Rename');
      if (!name || name === tag.name) return;
      await api.renameTag(tag.id, name);
      await refresh();
      showNotice(`Renamed tag to “${name}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const deleteTag = async (tag: Tag): Promise<void> => {
    if (
      !(await confirmDialog(
        `Delete tag "${tag.name}"? It is removed from every position (positions are kept).`,
        'Delete',
      ))
    ) {
      return;
    }
    try {
      await api.deleteTag(tag.id);
      activeTagIds = activeTagIds.filter(id => id !== tag.id);
      await refresh();
      showNotice(`Deleted tag “${tag.name}”.`);
    } catch (e) {
      showError(String(e));
    }
  };

  const bulkMove = async (targetFolderId: string | null): Promise<void> => {
    const ids = [...selected];
    if (!ids.length) return;
    try {
      await Promise.all(ids.map(id => api.movePosition(id, targetFolderId)));
      selected.clear();
      await refresh();
      showNotice(`Moved ${ids.length} position${ids.length === 1 ? '' : 's'}.`);
    } catch (e) {
      showError(String(e));
    }
  };

  // ---- shell wiring ----
  newFolderBtn.addEventListener('click', () => void createFolder());
  searchEl.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      query = searchEl.value;
      refreshPositions();
    }, SEARCH_DEBOUNCE_MS);
  });
  tagAddEl.addEventListener('change', () => {
    if (tagAddEl.value) toggleTag(tagAddEl.value);
  });
  sortEl.addEventListener('change', () => {
    const [nextSort, nextDir] = sortEl.value.split(':');
    sort = nextSort as SortField;
    direction = nextDir as SortDirection;
    refreshPositions();
  });
  bulkMoveEl.addEventListener('change', () => {
    const value = bulkMoveEl.value;
    if (!value) return;
    void bulkMove(value === OTHER_OPTION ? null : value);
  });
  bulkClearBtn.addEventListener('click', () => {
    selected.clear();
    renderList();
    renderBulk();
  });
  moreBtn.addEventListener('click', () => void loadPositions(true));

  // Initial paint: run the sidebar and positions loads together.
  void refresh();

  return { root, refresh };
}

/**
 * Destination picker for a folder delete: everything inside moves to the
 * chosen place (top level or any folder outside the deleted subtree).
 * Resolves '' for top level, a folder id, or null on Cancel/Escape.
 */
export function folderMoveDestinationDialog(
  folder: { id: string; name: string; positionCount: number; subfolderCount: number },
  folders: Folder[],
): Promise<string | null> {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'cm-overlay';
    const panel = document.createElement('div');
    panel.className = 'cm-dialog';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    const text = document.createElement('p');
    text.textContent = `Delete "${folder.name}"? ${folder.positionCount} position${folder.positionCount === 1 ? '' : 's'} and ${folder.subfolderCount} subfolder${folder.subfolderCount === 1 ? '' : 's'} will move to the selected destination. Positions are never deleted with a folder.`;

    const labelEl = document.createElement('label');
    labelEl.textContent = 'Move contents to:';
    const select = document.createElement('select');
    select.className = 'cm-input';
    const top = document.createElement('option');
    top.value = '';
    top.textContent = 'Other';
    select.appendChild(top);
    const banned = subtreeIdsOf(folder.id, folders);
    for (const target of sortFolders(folders)) {
      if (banned.has(target.id)) continue;
      const option = document.createElement('option');
      option.value = target.id;
      option.textContent = target.name;
      select.appendChild(option);
    }
    labelEl.appendChild(select);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'cm-btn cm-btn--danger';
    ok.textContent = 'Delete folder';
    actions.append(cancel, ok);
    panel.append(text, labelEl, actions);

    let detach: () => void;
    const done = (value: string | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        done(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    detach = () => document.removeEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => done(null));
    ok.addEventListener('click', () => done(select.value));
    ok.focus();
  });
}

/** Self plus every descendant of `rootId` in a folder listing. */
function subtreeIdsOf(rootId: string, folders: readonly Folder[]): Set<string> {
  const out = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parentId && out.has(folder.parentId) && !out.has(folder.id)) {
        out.add(folder.id);
        grew = true;
      }
    }
  }
  return out;
}
