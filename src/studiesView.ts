// Study library: browse opening/endgame studies, filter by folder/type,
// search, create/edit/delete, and open one in the shared analysis editor.
// A study row is metadata only; its positions and move trees load on open.
import { confirmDialog, promptDialog } from './dialogs';
import {
  library,
  type FolderWithCounts,
  type LibraryApi,
  type Study,
  type StudyType,
} from './libraryDb';
import {
  STUDY_HIDDEN_FOLDERS,
  folderDepth,
  scopedFolders,
  sortFolders,
} from './positionForm';
import { studyFormDialog } from './studyForm';

export interface StudiesViewOptions {
  api?: LibraryApi;
  onOpen: (studyId: string) => void;
}

export interface StudiesView {
  root: HTMLElement;
  refresh(): Promise<void>;
}

const SEARCH_DEBOUNCE_MS = 180;

const typeLabel = (study: Study): string =>
  study.type === 'endgame' ? 'Endgame' : study.type === 'general' ? 'Study' : 'Opening';

export function initStudiesView(root: HTMLElement, opts: StudiesViewOptions): StudiesView {
  const api = opts.api ?? library;
  const foldersEl = root.querySelector<HTMLElement>('.studies__folders')!;
  const searchEl = root.querySelector<HTMLInputElement>('.studies__search')!;
  const kindEl = root.querySelector<HTMLSelectElement>('.studies__kind')!;
  const newEl = root.querySelector<HTMLButtonElement>('.studies__new')!;
  const newFolderEl = root.querySelector<HTMLButtonElement>('.studies__new-folder')!;
  const errorEl = root.querySelector<HTMLElement>('.studies__error')!;
  const loadingEl = root.querySelector<HTMLElement>('.studies__loading')!;
  const statusEl = root.querySelector<HTMLElement>('.studies__status')!;
  const listEl = root.querySelector<HTMLElement>('.studies__list')!;

  let folders: FolderWithCounts[] = [];
  let studies: Study[] = [];
  let folderId: string | null = null;
  let unfiled = false;
  let query = '';
  let kind: StudyType | null = null;
  let seq = 0;
  let searchDebounce: ReturnType<typeof setTimeout> | undefined;

  const showError = (message: string): void => {
    errorEl.textContent = message;
  };

  const renderFolders = (): void => {
    foldersEl.innerHTML = '';
    const add = (label: string, active: boolean, onClick: () => void): void => {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.className = 'studies__folder';
      button.classList.toggle('active', active);
      button.addEventListener('click', onClick);
      li.appendChild(button);
      foldersEl.appendChild(li);
    };
    add('All studies', folderId === null && !unfiled, () => {
      folderId = null;
      unfiled = false;
      renderFolders();
      void load();
    });
    for (const folder of sortFolders(folders) as FolderWithCounts[]) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = folder.name;
      button.className = 'studies__folder';
      button.style.paddingLeft = `${0.55 + folderDepth(folders, folder.id) * 0.9}em`;
      button.classList.toggle('active', folderId === folder.id);
      button.addEventListener('click', () => {
        folderId = folder.id;
        unfiled = false;
        renderFolders();
        void load();
      });
      li.appendChild(button);
      foldersEl.appendChild(li);
    }
    add('Other', unfiled, () => {
      folderId = null;
      unfiled = true;
      renderFolders();
      void load();
    });
  };

  const renderList = (): void => {
    listEl.innerHTML = '';
    if (studies.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'studies__empty';
      empty.textContent = query.trim() || kind || folderId || unfiled
        ? 'No studies match.'
        : 'No studies yet — create one to build an opening or endgame repertoire.';
      listEl.appendChild(empty);
      return;
    }
    for (const study of studies) {
      const li = document.createElement('li');
      li.className = 'studies__item';
      li.dataset.id = study.id;

      const head = document.createElement('div');
      head.className = 'studies__item-head';
      const title = document.createElement('button');
      title.type = 'button';
      title.className = 'studies__item-title';
      title.textContent = study.title;
      title.addEventListener('click', () => opts.onOpen(study.id));
      const badge = document.createElement('span');
      badge.className = `studies__badge studies__badge--${study.type}`;
      badge.textContent = typeLabel(study);
      head.append(title, badge);
      li.appendChild(head);

      if (study.description) {
        const desc = document.createElement('p');
        desc.className = 'studies__item-desc';
        desc.textContent = study.description;
        li.appendChild(desc);
      }

      const meta = document.createElement('div');
      meta.className = 'studies__item-meta';
      const count = document.createElement('span');
      count.textContent = `${study.positionCount} starting position${study.positionCount === 1 ? '' : 's'}`;
      const modified = document.createElement('span');
      modified.textContent = `Modified ${new Date(study.modifiedAt).toLocaleDateString()}`;
      meta.append(count, modified);
      li.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'studies__item-actions';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'cm-btn cm-btn--primary';
      open.textContent = 'Open';
      open.addEventListener('click', () => opts.onOpen(study.id));
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'cm-btn';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => void editStudy(study));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cm-btn cm-btn--danger';
      del.textContent = 'Delete';
      del.addEventListener('click', () => void deleteStudy(study));
      actions.append(open, edit, del);
      li.appendChild(actions);

      listEl.appendChild(li);
    }
  };

  const load = async (): Promise<void> => {
    const mine = ++seq;
    showError('');
    loadingEl.hidden = false;
    try {
      const result = await api.queryStudies({
        folderId,
        unfiled,
        kind,
        search: query.trim() || null,
      });
      if (mine !== seq) return;
      studies = result;
      renderList();
      statusEl.textContent = `${result.length} studied${result.length === 1 ? '' : 's'}`;
    } catch (e) {
      if (mine === seq) showError(String(e));
    } finally {
      if (mine === seq) loadingEl.hidden = true;
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      folders = scopedFolders(await api.listFolders(), STUDY_HIDDEN_FOLDERS);
      renderFolders();
    } catch (e) {
      showError(String(e));
    }
    await load();
  };

  const createFolder = async (): Promise<void> => {
    try {
      const name = await promptDialog('New folder');
      if (!name) return;
      await api.createFolder(name, folderId);
      await refresh();
    } catch (e) {
      showError(String(e));
    }
  };

  const create = async (): Promise<void> => {
    try {
      const values = await studyFormDialog({
        title: 'New study',
        saveLabel: 'Create',
        folders,
        initial: { type: kind ?? 'opening', folderId },
      });
      if (!values) return;
      const created = await api.createStudy({
        title: values.title,
        description: values.description || null,
        studyType: values.type,
        folderId: values.folderId,
      });
      await refresh();
      opts.onOpen(created.id);
    } catch (e) {
      showError(String(e));
    }
  };

  const editStudy = async (study: Study): Promise<void> => {
    try {
      const values = await studyFormDialog({
        title: 'Edit study',
        saveLabel: 'Save',
        folders,
        initial: study,
      });
      if (!values) return;
      await api.updateStudy({
        id: study.id,
        title: values.title,
        description: values.description || null,
        studyType: values.type,
        folderId: values.folderId,
      });
      await refresh();
    } catch (e) {
      showError(String(e));
    }
  };

  const deleteStudy = async (study: Study): Promise<void> => {
    if (
      !(await confirmDialog(
        `Delete "${study.title}" and all ${study.positionCount} starting position${study.positionCount === 1 ? '' : 's'}?`,
        'Delete',
      ))
    ) {
      return;
    }
    try {
      await api.deleteStudy(study.id);
      await refresh();
    } catch (e) {
      showError(String(e));
    }
  };

  searchEl.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      query = searchEl.value;
      void load();
    }, SEARCH_DEBOUNCE_MS);
  });
  kindEl.addEventListener('change', () => {
    kind = (kindEl.value || null) as StudyType | null;
    void load();
  });
  newEl.addEventListener('click', () => void create());
  newFolderEl.addEventListener('click', () => void createFolder());

  void refresh();

  return { root, refresh };
}
