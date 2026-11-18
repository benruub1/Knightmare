// Shared bullet-style collection picker for the Games and Explorer views.
//
// The backend tree is the only source of collection names and counts. An empty
// selection means "all collections"; selecting every individual collection is
// normalised back to that same all-state so the All bullet is always filled
// when every other bullet is filled.

import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface CollectionOption {
  id: string;
  name: string;
  gameCount: number;
}

/** Read collection nodes from the backend tree, never from PGN source strings. */
export function collectionsFromTree(tree: LibraryTree): CollectionOption[] {
  const result: CollectionOption[] = [];
  const walk = (nodes: LibraryTreeNode[]): void => {
    for (const node of nodes) {
      if (node.nodeType === 'collection') {
        result.push({
          id: node.filter.collectionIds?.[0] ??
            node.filter.collectionId ??
            node.key.replace(/^collection:/, ''),
          name: node.label,
          gameCount: node.gameCount,
        });
      }
      walk(node.children);
    }
  };
  walk(tree.roots);
  return result;
}

/** True when the empty selection (all collections) is active. */
export const allCollectionsSelected = (selectedIds: string[]): boolean => selectedIds.length === 0;

/** Toggle one collection. Returns the next explicit selection; all becomes empty. */
export function toggleCollection(
  selectedIds: string[],
  id: string,
  collections: CollectionOption[],
): string[] {
  // Selecting one item from the all-state narrows to just that item; later
  // clicks behave as ordinary toggles.
  if (allCollectionsSelected(selectedIds)) return [id];
  const current = [...selectedIds];
  const next = current.includes(id) ? current.filter(value => value !== id) : [...current, id];
  return next.length === collections.length ? [] : next;
}

/**
 * Render the picker into `container`. Each option is a button with a filled
 * (●) or empty (○) bullet, so the selection state is visible without relying
 * on a native multi-select.
 */
export function renderCollectionPicker(
  container: HTMLElement,
  collections: CollectionOption[],
  selectedIds: string[],
  onChange: (ids: string[]) => void,
): void {
  container.replaceChildren();
  const all = allCollectionsSelected(selectedIds);

  const makeButton = (
    label: string,
    selected: boolean,
    attrs: Record<string, string>,
    onClick: () => void,
  ): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'collection-picker__option';
    button.dataset.selected = String(selected);
    button.setAttribute('aria-pressed', String(selected));
    for (const [key, value] of Object.entries(attrs)) button.dataset[key] = value;
    const bullet = document.createElement('span');
    bullet.className = 'collection-picker__bullet';
    bullet.textContent = selected ? '●' : '○';
    button.append(bullet, document.createTextNode(label));
    button.addEventListener('click', onClick);
    return button;
  };

  container.append(
    makeButton('All collections', all, { action: 'collection-all' }, () => onChange([])),
  );
  for (const collection of collections) {
    const selected = all || selectedIds.includes(collection.id);
    container.append(
      makeButton(
        `${collection.name} (${collection.gameCount})`,
        selected,
        { action: 'collection-toggle', collectionId: collection.id },
        () => onChange(toggleCollection(selectedIds, collection.id, collections)),
      ),
    );
  }
}
