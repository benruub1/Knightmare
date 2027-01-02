// Shared tri-state hierarchy picker for library filters and collection scopes.
// Selection is stored only for leaf nodes; parent states are derived from the
// selected descendants so ancestors can never drift out of sync.

import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export type SelectionState = 'empty' | 'partial' | 'full';

export interface HierarchyFilter {
  classifications: ('otb' | 'online')[];
  providers: string[];
  providerIds: string[];
  collectionIds: string[];
  onlineAccountIds: string[];
  onlineAccountKeys: string[];
  custom: boolean;
}

export interface HierarchyPickerController {
  keys(): string[];
  filter(): HierarchyFilter;
  setKeys(keys: string[]): void;
  setTree(tree: LibraryTree): void;
  render(): void;
}

export function hasOwnFilter(node: LibraryTreeNode): boolean {
  const f = node.filter;
  return Boolean(
    f.classification || f.provider || (f.providerIds && f.providerIds.length > 0) ||
      f.sourceLabel || f.sourceKind ||
      f.onlineAccountId || f.onlineAccountKey || f.collectionId ||
      (f.collectionIds && f.collectionIds.length > 0) || f.custom,
  );
}

/** Selectable filter keys. A parent with its own filter counts as one. */
export function filterableLeaves(nodes: LibraryTreeNode[]): string[] {
  const result: string[] = [];
  const walk = (list: LibraryTreeNode[]): void => {
    for (const node of list) {
      if (node.nodeType !== 'all' && (node.children.length === 0 || hasOwnFilter(node))) {
        result.push(node.key);
      }
      walk(node.children);
    }
  };
  walk(nodes);
  return result;
}

export function flattenLeaves(nodes: LibraryTreeNode[]): string[] {
  return filterableLeaves(nodes);
}

export function nodeState(node: LibraryTreeNode, selected: Set<string>): SelectionState {
  const own = hasOwnFilter(node) ? (selected.has(node.key) ? 'full' : 'empty') : null;
  if (node.children.length === 0) return own ?? 'empty';
  const states = [own, ...node.children.map(child => nodeState(child, selected))].filter(
    (state): state is SelectionState => state !== null,
  );
  if (states.every(state => state === 'full')) return 'full';
  if (states.some(state => state !== 'empty')) return 'partial';
  return 'empty';
}

export function leavesOf(node: LibraryTreeNode): string[] {
  return filterableLeaves([node]);
}

export function toggleNode(node: LibraryTreeNode, selected: Set<string>): void {
  const leaves = leavesOf(node);
  const state = nodeState(node, selected);
  if (state === 'full') leaves.forEach(key => selected.delete(key));
  else leaves.forEach(key => selected.add(key));
}

export function filterFromTree(tree: LibraryTree, keys: string[]): HierarchyFilter {
  const selected = new Set(keys);
  const filter: HierarchyFilter = {
    classifications: [],
    providers: [],
    providerIds: [],
    collectionIds: [],
    onlineAccountIds: [],
    onlineAccountKeys: [],
    custom: false,
  };
  const walk = (nodes: LibraryTreeNode[]): void => {
    for (const node of nodes) {
      if (selected.has(node.key) && hasOwnFilter(node)) {
        const nodeFilter = node.filter;
        if (node.nodeType === 'collection') {
          // A collection's classification/providerIds describe its *scope*,
          // already implied by membership in the collection. Contributing
          // them as independent location clauses would OR-broaden a
          // subfolder-only selection to every game in that classification
          // or provider, so collections contribute only their ids (the
          // backend expands them to descendant folders).
          if (nodeFilter.collectionIds) filter.collectionIds.push(...nodeFilter.collectionIds);
          if (nodeFilter.collectionId) filter.collectionIds.push(nodeFilter.collectionId);
        } else {
          if (nodeFilter.classification) {
            filter.classifications.push(nodeFilter.classification as 'otb' | 'online');
          }
          if (nodeFilter.provider && !filter.providers.includes(nodeFilter.provider)) {
            filter.providers.push(nodeFilter.provider);
          }
          if (nodeFilter.providerIds) filter.providerIds.push(...nodeFilter.providerIds);
          if (nodeFilter.onlineAccountId) filter.onlineAccountIds.push(nodeFilter.onlineAccountId);
          if (nodeFilter.onlineAccountKey) filter.onlineAccountKeys.push(nodeFilter.onlineAccountKey);
          if (nodeFilter.collectionIds) filter.collectionIds.push(...nodeFilter.collectionIds);
          if (nodeFilter.custom) filter.custom = true;
        }
      }
      walk(node.children);
    }
  };
  walk(tree.roots);
  return filter;
}


/** Location filter for a leaf-key selection. Every folder selected means
 *  "no location filter"; otherwise only nodes whose whole subtree is selected
 *  contribute their own filter, so deselecting one folder really excludes it
 *  instead of being re-included by a selected ancestor. */
export function filterForSelection(tree: LibraryTree, keys: string[]): HierarchyFilter {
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
}

/** Fixed-size indicator; the state changes only the internal fill. */
function selectionBullet(state: SelectionState): HTMLSpanElement {
  const bullet = document.createElement('span');
  bullet.className = 'hierarchy-picker__bullet';
  bullet.dataset.state = state;
  bullet.setAttribute('aria-hidden', 'true');
  return bullet;
}

/** Render a compact hierarchy with circular tri-state indicators. */
export function renderHierarchyPicker(
  container: HTMLElement,
  initialTree: LibraryTree,
  initialKeys: string[],
  onChange: (keys: string[], filter: HierarchyFilter) => void,
): HierarchyPickerController {
  let tree = initialTree;
  let selected = new Set(initialKeys.filter(key => flattenLeaves(tree.roots).includes(key)));
  let allSelected = selected.size > 0 && selected.size === flattenLeaves(tree.roots).length;

  const effectiveKeys = (): string[] =>
    allSelected ? flattenLeaves(tree.roots) : [...selected];

  const emit = (): void => {
    const keys = effectiveKeys();
    onChange(keys, filterFromTree(tree, keys));
  };

  const makeRow = (node: LibraryTreeNode, depth: number): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'hierarchy-picker__row';
    row.style.paddingLeft = `${depth * 0.85}rem`;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hierarchy-picker__option';
    const state = nodeState(node, selectedForRender());
    button.dataset.state = state;
    button.dataset.nodeKey = node.key;
    button.dataset.nodeType = node.nodeType;
    button.setAttribute('aria-pressed', String(state === 'full'));
    const bullet = selectionBullet(state);
    const label = document.createElement('span');
    label.textContent = node.label;
    button.append(bullet, label);
    button.addEventListener('click', () => {
      // "All folders" is represented by `allSelected` with an empty backing
      // set, so materialize the effective full selection before toggling one.
      const base = selectedForRender();
      allSelected = false;
      toggleNode(node, base);
      selected = base;
      render();
      emit();
    });
    row.append(button);
    return row;
  };

  const selectedForRender = (): Set<string> =>
    allSelected ? new Set(flattenLeaves(tree.roots)) : selected;

  function render(): void {
    container.replaceChildren();
    const allButton = document.createElement('button');
    allButton.type = 'button';
    allButton.className = 'hierarchy-picker__all';
    allButton.dataset.action = 'hierarchy-all';
    const allFull = allSelected || selected.size === flattenLeaves(tree.roots).length;
    allButton.dataset.state = allFull ? 'full' : 'empty';
    allButton.append(selectionBullet(allFull ? 'full' : 'empty'), document.createTextNode('All folders'));
    allButton.addEventListener('click', () => {
      allSelected = !allFull;
      selected = new Set();
      render();
      emit();
    });
    container.append(allButton);
    const walk = (nodes: LibraryTreeNode[], depth: number): void => {
      for (const node of nodes) {
        if (node.nodeType !== 'all') container.append(makeRow(node, depth));
        walk(node.children, depth + (node.nodeType === 'all' ? 0 : 1));
      }
    };
    walk(tree.roots, 0);
  }

  render();
  return {
    keys: effectiveKeys,
    filter: () => filterFromTree(tree, effectiveKeys()),
    setKeys(keys) {
      allSelected = false;
      const leaves = new Set(flattenLeaves(tree.roots));
      selected = new Set(keys.filter(key => leaves.has(key)));
      render();
      emit();
    },
    setTree(next) {
      tree = next;
      const leaves = new Set(flattenLeaves(tree.roots));
      selected = new Set([...selected].filter(key => leaves.has(key)));
      render();
    },
    render,
  };
}
