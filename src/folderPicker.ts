// Single-select folder picker used by the Save Game dialog.
//
// One tree is the whole categorization: the fixed OTB / Online > Lichess,
// Chess.com destinations and the user folders nested below them. Selecting a
// provider stores its id; selecting a user folder stores the folder plus the
// provider that scopes it. There is deliberately no second game-source
// selector, so a game is always filed in exactly one place.

import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface FolderSelection {
  providerId: string;
  collectionIds: string[];
}

export interface FolderPickerController {
  value(): FolderSelection | null;
  setTree(tree: LibraryTree): void;
}

const providerIdOf = (node: LibraryTreeNode): string | null =>
  node.filter.providerIds?.[0] ?? null;

const collectionIdOf = (node: LibraryTreeNode): string | null =>
  node.filter.collectionIds?.[0] ?? node.filter.collectionId ?? null;

/** The destination provider of a folder, falling back to the first provider
 *  in its classification. Folders without a scope are OTB by default. */
function providerFor(
  node: LibraryTreeNode,
  tree: LibraryTree,
): string | null {
  const scoped = providerIdOf(node);
  if (scoped) return scoped;
  const classification = node.filter.classification ?? 'otb';
  for (const root of tree.roots) {
    if (root.nodeType !== 'group') continue;
    if (root.filter.providerIds?.[0] && (root.filter.classification ?? 'otb') === classification) {
      return root.filter.providerIds[0];
    }
    for (const child of root.children) {
      if (child.nodeType !== 'provider') continue;
      if ((child.filter.classification ?? classification) === classification) {
        return providerIdOf(child);
      }
    }
  }
  return null;
}

/** Explicit capability check: a folder is a destination exactly when its
 *  stored capabilities say it can contain games. This is never inferred
 *  from whether the folder has subfolders — mixed folders (both games and
 *  subfolders, including the online provider folders) stay selectable. */
const canContainGames = (node: LibraryTreeNode): boolean =>
  node.capabilities?.canContainGames === true;

/** First destination the picker would let the user choose: a games-capable
 *  node with a resolvable provider, in tree order. */
export function defaultFolderSelection(tree: LibraryTree): FolderSelection | null {
  const firstSelectable = (nodes: LibraryTreeNode[]): FolderSelection | null => {
    for (const node of nodes) {
      if (node.nodeType === 'all') continue;
      const offered =
        node.nodeType === 'group'
          ? providerIdOf(node) !== null
          : node.nodeType === 'provider' || node.nodeType === 'collection';
      if (offered && canContainGames(node)) {
        const selection = selectionForNode(node, tree);
        if (selection) return selection;
      }
      const nested = firstSelectable(node.children);
      if (nested) return nested;
    }
    return null;
  };
  return firstSelectable(tree.roots);
}

const selectionForNode = (
  node: LibraryTreeNode,
  tree: LibraryTree,
): FolderSelection | null => {
  const providerId = providerFor(node, tree);
  if (!providerId) return null;
  const collectionId = node.nodeType === 'collection' ? collectionIdOf(node) : null;
  return { providerId, collectionIds: collectionId ? [collectionId] : [] };
};

/** A folder without the games capability (organizational folders and the
 *  Online heading) is shown as a plain heading: present in the hierarchy,
 *  but never a selectable option. */
function renderHeading(
  container: HTMLElement,
  node: LibraryTreeNode,
  depth: number,
): void {
  const heading = document.createElement('div');
  heading.className = 'hierarchy-picker__heading';
  heading.dataset.nodeKey = node.key;
  heading.dataset.kind = node.nodeType;
  heading.style.paddingLeft = `${depth * 0.85}rem`;
  const count = document.createElement('span');
  count.className = 'hierarchy-picker__count';
  count.textContent = ` (${node.gameCount})`;
  heading.append(document.createTextNode(node.label), count);
  container.append(heading);
}

const matchesSelection = (node: LibraryTreeNode, value: FolderSelection | null): boolean => {
  if (!value) return false;
  if (node.nodeType === 'collection') {
    return value.collectionIds[0] === collectionIdOf(node);
  }
  return value.collectionIds.length === 0 && providerIdOf(node) === value.providerId;
};

interface RenderState {
  tree: LibraryTree;
  selected: FolderSelection | null;
  onChange?: (value: FolderSelection) => void;
}

function renderNodes(
  container: HTMLElement,
  nodes: LibraryTreeNode[],
  state: RenderState,
  depth: number,
): void {
  for (const node of nodes) {
    // Hidden internal storage never appears as a destination row.
    if (node.capabilities?.visible === false) {
      renderNodes(container, node.children, state, depth);
      continue;
    }
    if (node.nodeType === 'all' || node.nodeType === 'group') {
      if (node.nodeType === 'group') {
        // The OTB group is itself a destination when its capabilities say
        // so; the Online group is only a heading above its providers.
        // Whether a group has subfolders plays no role in either case.
        if (providerIdOf(node) && canContainGames(node)) {
          renderOption(container, node, state, depth);
        } else {
          renderHeading(container, node, depth);
        }
      }
      renderNodes(container, node.children, state, depth + 1);
      continue;
    }
    if (node.nodeType === 'provider' || node.nodeType === 'collection') {
      if (canContainGames(node)) {
        renderOption(container, node, state, depth);
      } else {
        renderHeading(container, node, depth);
      }
      renderNodes(container, node.children, state, depth + 1);
    }
  }
}

function renderOption(
  container: HTMLElement,
  node: LibraryTreeNode,
  state: RenderState,
  depth: number,
): void {
  const selection = selectionForNode(node, state.tree);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'hierarchy-picker__option';
  button.dataset.nodeKey = node.key;
  button.dataset.kind = node.nodeType;
  button.style.paddingLeft = `${depth * 0.85}rem`;
  button.disabled = !selection;
  const active = matchesSelection(node, state.selected);
  button.dataset.state = active ? 'full' : 'empty';
  button.setAttribute('aria-pressed', String(active));
  const bullet = document.createElement('span');
  bullet.className = 'hierarchy-picker__bullet';
  bullet.dataset.state = button.dataset.state;
  bullet.setAttribute('aria-hidden', 'true');
  const count = document.createElement('span');
  count.className = 'hierarchy-picker__count';
  count.textContent = String(node.gameCount);
  button.append(bullet, document.createTextNode(node.label), count);
  button.addEventListener('click', () => {
    if (!selection) return;
    state.selected = selection;
    for (const other of container.querySelectorAll<HTMLElement>('.hierarchy-picker__option')) {
      const next = other.dataset.nodeKey === node.key ? 'full' : 'empty';
      other.dataset.state = next;
      other.setAttribute('aria-pressed', String(next === 'full'));
      const dot = other.querySelector<HTMLElement>('.hierarchy-picker__bullet');
      if (dot) dot.dataset.state = next;
    }
    state.onChange?.(selection);
  });
  container.append(button);
}

const findNode = (nodes: LibraryTreeNode[], predicate: (node: LibraryTreeNode) => boolean): LibraryTreeNode | null => {
  for (const node of nodes) {
    if (predicate(node)) return node;
    const nested = findNode(node.children, predicate);
    if (nested) return nested;
  }
  return null;
};

/** An initial selection pointing at a folder that cannot contain games
 *  (or a provider without the games capability) is not a valid destination:
 *  fall back to the first valid destination instead of silently keeping an
 *  organizational folder selected. */
const validInitialSelection = (
  tree: LibraryTree,
  initial: { providerId?: string | null; collectionIds?: readonly string[] },
): FolderSelection | null => {
  if (initial.collectionIds?.length) {
    const target = findNode(
      tree.roots,
      node => node.nodeType === 'collection' && collectionIdOf(node) === initial.collectionIds![0],
    );
    if (target && !canContainGames(target)) return defaultFolderSelection(tree);
    return { providerId: initial.providerId ?? '', collectionIds: [...initial.collectionIds] };
  }
  if (initial.providerId) {
    const target = findNode(
      tree.roots,
      node => providerIdOf(node) === initial.providerId,
    );
    if (target && !canContainGames(target)) return defaultFolderSelection(tree);
    return { providerId: initial.providerId, collectionIds: [] };
  }
  return defaultFolderSelection(tree);
};

export function renderFolderPicker(
  container: HTMLElement,
  tree: LibraryTree,
  initial: { providerId?: string | null; collectionIds?: readonly string[] } = {},
  onChange?: (value: FolderSelection) => void,
): FolderPickerController {
  let state: RenderState = {
    tree,
    selected: validInitialSelection(tree, initial),
    onChange,
  };
  const paint = (): void => {
    container.replaceChildren();
    renderNodes(container, state.tree.roots, state, 0);
  };
  paint();
  return {
    value: () => state.selected,
    setTree(next) {
      state = { ...state, tree: next, selected: state.selected ?? defaultFolderSelection(next) };
      paint();
    },
  };
}
