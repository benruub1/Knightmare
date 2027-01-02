// Folder edit dialog: rename plus folder-type (capability) change in one
// operation. Destinations are only forced when the new type cannot hold
// existing contents: games-capable collections for the folder's direct
// games (required), and same-location subfolder-capable collections for
// its subfolders (optional — with none chosen, nothing moves).

import { dialogShell } from './dialogs';
import type { FolderType } from './collectionDialog';
import type { FolderCapabilities, LibraryTree, LibraryTreeNode } from './libraryDb';

export interface FolderEditValues {
  name: string;
  /** Undefined for fixed-type nodes (system collections and providers). */
  folderType?: FolderType;
  gamesDestinationId?: string;
  subfoldersDestinationId?: string;
}

export interface FolderEditTarget {
  /** Tree node key of the folder being edited. */
  key: string;
  name: string;
  canEditType: boolean;
  capabilities?: FolderCapabilities;
  /** Games stored directly in this folder (not in its subfolders). */
  directGameCount: number;
  hasSubfolders: boolean;
  /** Optional explanatory note (e.g. online sync behavior on rename). */
  note?: string;
}

const typeOf = (capabilities?: FolderCapabilities): FolderType => {
  if (!capabilities) return 'mixed';
  if (capabilities.canContainGames && capabilities.canContainSubfolders) return 'mixed';
  if (capabilities.canContainGames) return 'game';
  return 'organizational';
};

const flatten = (nodes: LibraryTreeNode[]): LibraryTreeNode[] =>
  nodes.flatMap(node => [node, ...flatten(node.children)]);

const findNode = (nodes: LibraryTreeNode[], key: string): LibraryTreeNode | null => {
  for (const node of nodes) {
    if (node.key === key) return node;
    const nested = findNode(node.children, key);
    if (nested) return nested;
  }
  return null;
};

const scopeKey = (node: LibraryTreeNode): string =>
  `${node.filter.classification ?? node.menu?.classification ?? ''}|${(node.filter.providerIds ?? []).join(',')}`;

export function folderEditDialog(
  tree: LibraryTree,
  target: FolderEditTarget,
): Promise<FolderEditValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'edit-folder';

    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Edit folder';

    if (target.note) {
      const note = document.createElement('p');
      note.className = 'cm-dialog-note';
      note.textContent = target.note;
      panel.append(note);
    }

    const nameInput = document.createElement('input');
    nameInput.className = 'cm-input';
    nameInput.dataset.field = 'folder-name';
    nameInput.value = target.name;
    const nameField = document.createElement('label');
    nameField.className = 'cm-field';
    nameField.append(document.createTextNode('Name'), nameInput);

    panel.append(heading, nameField);

    const currentType = typeOf(target.capabilities);
    let typeSelect: HTMLSelectElement | null = null;
    if (target.canEditType) {
      typeSelect = document.createElement('select');
      typeSelect.className = 'cm-input';
      typeSelect.dataset.field = 'folder-type';
      for (const [value, label] of [
        ['mixed', 'Mixed folder — games and subfolders'],
        ['game', 'Game folder — games only'],
        ['organizational', 'Organizational folder — subfolders only'],
      ] as const) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if (value === currentType) option.selected = true;
        typeSelect.append(option);
      }
      const typeField = document.createElement('label');
      typeField.className = 'cm-field';
      typeField.append(document.createTextNode('Folder type'), typeSelect);
      panel.append(typeField);
    } else {
      const note = document.createElement('p');
      note.className = 'cm-dialog-note';
      note.textContent = `Folder type: ${
        currentType === 'mixed'
          ? 'Mixed folder — games and subfolders'
          : currentType === 'game'
            ? 'Game folder — games only'
            : 'Organizational folder — subfolders only'
      }`;
      panel.append(note);
    }

    const selfNode = findNode(tree.roots, target.key);
    const subtreeKeys = new Set(
      selfNode ? flatten([selfNode]).map(node => node.key) : [target.key],
    );

    const makeDestinationList = (
      fieldName: string,
      include: (node: LibraryTreeNode) => boolean,
    ): { wrap: HTMLElement; selectedKey: () => string | null } => {
      const wrap = document.createElement('div');
      wrap.className = 'cm-field hierarchy-picker';
      wrap.dataset.field = fieldName;
      let selected: string | null = null;
      const walk = (nodes: LibraryTreeNode[], depth: number): void => {
        for (const node of nodes) {
          if (node.capabilities?.visible !== false && include(node)) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'hierarchy-picker__option';
            row.style.paddingLeft = `${depth * 0.85}rem`;
            row.dataset.destinationKey = node.key;
            row.dataset.selected = 'false';
            row.append(document.createTextNode(node.label));
            row.addEventListener('click', () => {
              selected = node.key;
              for (const other of wrap.querySelectorAll<HTMLElement>('[data-destination-key]')) {
                other.dataset.selected = String(other === row);
              }
            });
            wrap.append(row);
          }
          walk(node.children, depth + 1);
        }
      };
      walk(tree.roots, 0);
      return {
        wrap,
        selectedKey: () => selected,
      };
    };

    const collectionIdOf = (node: LibraryTreeNode): string | null =>
      node.filter.collectionIds?.[0] ?? node.filter.collectionId ?? null;

    // Games destination: only collections that can contain games, at any
    // depth, other than the folder being converted.
    const gamesDestinations = makeDestinationList('games-destination', node =>
      node.nodeType === 'collection' &&
      node.key !== target.key &&
      node.capabilities?.canContainGames === true &&
      collectionIdOf(node) !== null,
    );
    const gamesNote = document.createElement('p');
    gamesNote.className = 'cm-dialog-note';
    gamesNote.textContent =
      'This folder will no longer contain games. Choose where its games should go:';
    gamesDestinations.wrap.prepend(gamesNote);
    gamesDestinations.wrap.hidden = true;
    panel.append(gamesDestinations.wrap);

    // Subfolders destination: only same-location collections that can
    // contain subfolders, outside this folder's own subtree. The empty
    // default keeps the subfolders here and moves this folder to the top
    // level, preserving every content.
    const subfolderDestinations = makeDestinationList('subfolders-destination', node =>
      node.nodeType === 'collection' &&
      node.capabilities?.canContainSubfolders === true &&
      collectionIdOf(node) !== null &&
      !subtreeKeys.has(node.key) &&
      (!selfNode || scopeKey(node) === scopeKey(selfNode)),
    );
    const subfoldersNote = document.createElement('p');
    subfoldersNote.className = 'cm-dialog-note';
    subfoldersNote.textContent =
      'This folder will no longer contain subfolders. Choose where they should go:';
    const keepHere = document.createElement('button');
    keepHere.type = 'button';
    keepHere.className = 'hierarchy-picker__option';
    keepHere.dataset.destinationKey = '';
    keepHere.dataset.selected = 'true';
    keepHere.textContent = 'Keep subfolders in this folder (do not move anything)';
    let keepHereSelected = true;
    keepHere.addEventListener('click', () => {
      keepHereSelected = true;
      keepHere.dataset.selected = 'true';
      for (const other of subfolderDestinations.wrap.querySelectorAll<HTMLElement>('[data-destination-key]')) {
        other.dataset.selected = 'false';
      }
    });
    subfolderDestinations.wrap.prepend(keepHere, subfoldersNote);
    // Destination clicks clear the keep-here fallback choice.
    subfolderDestinations.wrap.addEventListener('click', event => {
      if ((event.target as HTMLElement).closest('[data-destination-key]:not([data-destination-key=""])')) {
        keepHereSelected = false;
        keepHere.dataset.selected = 'false';
      }
    });
    subfolderDestinations.wrap.hidden = true;
    panel.append(subfolderDestinations.wrap);

    const error = document.createElement('p');
    error.className = 'cm-error';
    error.dataset.field = 'edit-error';
    error.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.dataset.action = 'save-folder';
    save.textContent = 'Save';
    actions.append(cancel, save);
    panel.append(error, actions);

    const current = target.capabilities;
    const syncSections = (): void => {
      const next = typeSelect?.value as FolderType | undefined;
      gamesDestinations.wrap.hidden =
        !(next === 'organizational' && current?.canContainGames && target.directGameCount > 0);
      subfolderDestinations.wrap.hidden =
        !(next === 'game' && current?.canContainSubfolders && target.hasSubfolders);
    };
    typeSelect?.addEventListener('change', syncSections);
    syncSections();

    let detach: () => void;
    const done = (value: FolderEditValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    const fail = (message: string): void => {
      error.textContent = message;
      error.hidden = false;
    };
    detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () => {
      error.hidden = true;
      const name = nameInput.value.trim();
      if (!name) return fail('The folder name cannot be empty.');
      const folderType = typeSelect?.value as FolderType | undefined;
      let gamesDestinationId: string | undefined;
      if (!gamesDestinations.wrap.hidden) {
        const key = gamesDestinations.selectedKey();
        if (!key) return fail("Choose a destination folder for this folder's games.");
        const node = findNode(tree.roots, key);
        gamesDestinationId = node ? collectionIdOf(node) ?? undefined : undefined;
        if (!gamesDestinationId) return fail("Choose a destination folder for this folder's games.");
      }
      let subfoldersDestinationId: string | undefined;
      if (!subfolderDestinations.wrap.hidden && !keepHereSelected) {
        const key = subfolderDestinations.selectedKey();
        if (key) {
          const node = findNode(tree.roots, key);
          subfoldersDestinationId = node ? collectionIdOf(node) ?? undefined : undefined;
        }
      }
      done({ name, folderType, gamesDestinationId, subfoldersDestinationId });
    });
    nameInput.focus();
  });
}
