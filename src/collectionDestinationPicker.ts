// Single-select destination tree for PGN import. Uses the same hierarchy and
// circular indicators as the filter, but deliberately has no All option.

import { collectionSelectTree } from './collectionSelect';
import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface CollectionDestinationController {
  id(): string | null;
  setTree(tree: LibraryTree): void;
}

function collectionIdOf(node: LibraryTreeNode): string {
  return node.filter.collectionIds?.[0] ?? node.filter.collectionId ?? node.key.replace('collection:', '');
}

function firstCollection(nodes: LibraryTreeNode[]): LibraryTreeNode | undefined {
  for (const node of nodes) {
    if (node.nodeType === 'collection') return node;
    const found = firstCollection(node.children);
    if (found) return found;
  }
  return undefined;
}

function firstLeafCollection(nodes: LibraryTreeNode[]): LibraryTreeNode | undefined {
  for (const node of nodes) {
    if (node.nodeType === 'collection' && node.children.length === 0) return node;
    const found = firstLeafCollection(node.children);
    if (found) return found;
  }
  return undefined;
}

export function defaultDestinationId(tree: LibraryTree): string | null {
  const node = firstLeafCollection(tree.roots) ?? firstCollection(tree.roots);
  return node ? collectionIdOf(node) : null;
}

export function renderCollectionDestinationPicker(
  container: HTMLElement,
  tree: LibraryTree,
  initialId: string | null = defaultDestinationId(tree),
  onChange?: (id: string | null) => void,
): CollectionDestinationController {
  let source = tree;
  let selected = initialId;

  const render = (query = ''): void => {
    container.replaceChildren();
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'cm-input collection-select__search';
    search.placeholder = 'Search collections…';
    search.setAttribute('aria-label', 'Search destination collections');
    const options = document.createElement('div');
    options.className = 'collection-select__options hierarchy-picker';
    container.append(search, options);

    const filtered = collectionSelectTree(source, query);
    const walk = (nodes: LibraryTreeNode[], depth: number): void => {
      for (const node of nodes) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'hierarchy-picker__option';
        row.style.paddingLeft = `${depth * 0.85}rem`;
        const id = collectionIdOf(node);
        const active = id === selected;
        row.dataset.nodeKey = node.key;
        row.dataset.state = active ? 'full' : 'empty';
        const bullet = document.createElement('span');
        bullet.className = 'hierarchy-picker__bullet';
        bullet.dataset.state = active ? 'full' : 'empty';
        bullet.setAttribute('aria-hidden', 'true');
        row.append(bullet, document.createTextNode(node.label));
        row.addEventListener('click', () => {
          selected = id;
          render(search.value);
          onChange?.(selected);
        });
        options.append(row);
        walk(node.children, depth + 1);
      }
    };
    walk(filtered.roots, 0);
    search.addEventListener('input', () => render(search.value));
  };

  render();
  return {
    id: () => selected,
    setTree(next) {
      source = next;
      if (!firstCollection(source.roots)) selected = null;
      render();
    },
  };
}
