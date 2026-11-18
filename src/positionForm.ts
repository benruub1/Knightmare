// The position metadata dialog shared by Save Position (analysis) and the
// library's Edit action: name, description, destination folder, and tags,
// plus — in save mode — whether to include the solution tree. Promise-based
// like the context-menu dialogs (dialogs.ts), same .cm-* styling; fields
// carry data-field hooks so tests can drive the form through the DOM.
import { dialogShell } from './dialogs';
import type { Folder, Tag } from './libraryDb';

/** Default folders shown on the Positions page (Other is virtual/unfiled). */
export const POSITION_HIDDEN_FOLDERS = [
  'default:games',
  'default:openings',
  'default:endgames',
  'default:positions',
] as const;

/** Default folders shown on the Studies page (Other is virtual/unfiled). */
export const STUDY_HIDDEN_FOLDERS = [
  'default:games',
  'default:positions',
  'default:puzzles',
] as const;

/** Keep only the folders a page exposes; Other is rendered separately. */
export function scopedFolders<T extends Folder>(
  folders: T[],
  hidden: readonly string[],
): T[] {
  const skip = new Set(hidden);
  return folders.filter(folder => !skip.has(folder.id));
}

export interface PositionFormValues {
  /** Raw trimmed name; '' means "no name" (the caller stores null). */
  name: string;
  /** Trimmed description; '' means none. */
  description: string;
  /** Selected folder id, or null for no folder. */
  folderId: string | null;
  /** Unique, non-empty tag names in input order. */
  tagNames: string[];
  /** Save mode only: whether the solution tree should be stored. */
  includeTree: boolean;
}

export interface PositionFormOptions {
  title: string;
  saveLabel: string;
  folders: Folder[];
  /** Existing tag names offered as datalist suggestions. */
  allTags?: Tag[];
  initial?: {
    name?: string | null;
    description?: string | null;
    folderId?: string | null;
    tagNames?: string[];
  };
  /** Show the "include solution tree" checkbox (save mode). */
  showTree?: boolean;
  initialIncludeTree?: boolean;
}

/**
 * Split a comma-separated tag field into unique display names: trim,
 * drop empties, dedupe case-insensitively keeping the first spelling
 * (the backend dedups storage by the same normalized form).
 */
export function parseTagNames(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

// Folders depth-first so <option> lists and the sidebar share one order;
// indentation is conveyed in the sidebar via level (rendered by caller).
export function sortFolders(folders: Folder[]): Folder[] {
  const byParent = new Map<string | null, Folder[]>();
  for (const folder of folders) {
    const list = byParent.get(folder.parentId) ?? [];
    list.push(folder);
    byParent.set(folder.parentId, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }
  const out: Folder[] = [];
  const walk = (parent: string | null): void => {
    for (const folder of byParent.get(parent) ?? []) {
      out.push(folder);
      walk(folder.id);
    }
  };
  walk(null);
  // Orphans (broken parent refs) can't happen (FK), but a cycle guard is
  // cheap: anything not reached is appended rather than dropped.
  for (const folder of folders) if (!out.includes(folder)) out.push(folder);
  return out;
}

/** Depth of a folder in the tree (for sidebar indentation). */
export function folderDepth(folders: Folder[], id: string | null): number {
  const byId = new Map(folders.map(f => [f.id, f]));
  let depth = 0;
  let current = id ? byId.get(id) : undefined;
  while (current?.parentId) {
    depth += 1;
    current = byId.get(current.parentId);
    if (depth > 64) break; // cycle guard; the DB forbids cycles anyway
  }
  return depth;
}

export function positionFormDialog(
  opts: PositionFormOptions,
): Promise<PositionFormValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();

    const title = document.createElement('p');
    title.className = 'cm-dialog-title';
    title.textContent = opts.title;

    const nameField = document.createElement('label');
    nameField.className = 'cm-field';
    nameField.textContent = 'Name';
    const nameInput = document.createElement('input');
    nameInput.className = 'cm-input';
    nameInput.type = 'text';
    nameInput.dataset.field = 'name';
    nameInput.value = opts.initial?.name ?? '';
    nameField.appendChild(nameInput);

    const descField = document.createElement('label');
    descField.className = 'cm-field';
    descField.textContent = 'Description';
    const descInput = document.createElement('textarea');
    descInput.className = 'cm-input';
    descInput.rows = 3;
    descInput.dataset.field = 'description';
    descInput.value = opts.initial?.description ?? '';
    descField.appendChild(descInput);

    const folderField = document.createElement('label');
    folderField.className = 'cm-field';
    folderField.textContent = 'Folder';
    const folderSelect = document.createElement('select');
    folderSelect.className = 'cm-input';
    folderSelect.dataset.field = 'folder';
    const noFolder = document.createElement('option');
    noFolder.value = '';
    noFolder.textContent = 'Other';
    folderSelect.appendChild(noFolder);
    for (const folder of sortFolders(opts.folders)) {
      const option = document.createElement('option');
      option.value = folder.id;
      option.textContent = folder.name;
      folderSelect.appendChild(option);
    }
    folderSelect.value = opts.initial?.folderId ?? '';
    folderField.appendChild(folderSelect);

    const tagsField = document.createElement('label');
    tagsField.className = 'cm-field';
    tagsField.textContent = 'Tags';
    const tagsInput = document.createElement('input');
    tagsInput.className = 'cm-input';
    tagsInput.type = 'text';
    tagsInput.dataset.field = 'tags';
    tagsInput.placeholder = 'fork, endgame, …';
    tagsInput.value = (opts.initial?.tagNames ?? []).join(', ');
    if (opts.allTags?.length) {
      const datalist = document.createElement('datalist');
      datalist.id = 'position-tag-suggestions';
      for (const tag of opts.allTags) {
        const option = document.createElement('option');
        option.value = tag.name;
        datalist.appendChild(option);
      }
      panel.appendChild(datalist);
      tagsInput.setAttribute('list', 'position-tag-suggestions');
    }
    tagsField.appendChild(tagsInput);

    panel.append(title, nameField, descField, folderField, tagsField);

    let treeCheck: HTMLInputElement | null = null;
    if (opts.showTree) {
      const treeField = document.createElement('label');
      treeField.className = 'cm-field cm-field--check';
      treeCheck = document.createElement('input');
      treeCheck.type = 'checkbox';
      treeCheck.dataset.field = 'tree';
      treeCheck.checked = opts.initialIncludeTree ?? true;
      treeField.append(treeCheck, document.createTextNode(' Include solution tree'));
      panel.appendChild(treeField);
    }

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = opts.saveLabel;
    actions.append(cancel, save);
    panel.appendChild(actions);

    let detach: () => void;
    const done = (value: PositionFormValues | null): void => {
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
    save.addEventListener('click', () =>
      done({
        name: nameInput.value.trim(),
        description: descInput.value.trim(),
        folderId: folderSelect.value || null,
        tagNames: parseTagNames(tagsInput.value),
        includeTree: treeCheck?.checked ?? false,
      }),
    );
    nameInput.focus();
  });
}
