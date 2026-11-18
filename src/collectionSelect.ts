// Searchable hierarchical multi-select for user collections. Used by the save
// game dialog and PGN import destination so they share the library's tree
// presentation and selection semantics.

import {
  renderHierarchyPicker,
  type HierarchyPickerController,
} from './hierarchyPicker';
import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface CollectionSelectController {
  ids(): string[];
  setTree(tree: LibraryTree): void;
}

function collectionsOnly(nodes: LibraryTreeNode[]): LibraryTreeNode[] {
  const result: LibraryTreeNode[] = [];
  for (const node of nodes) {
    const children = collectionsOnly(node.children);
    if (node.nodeType === 'collection') {
      result.push({ ...node, children });
    } else {
      result.push(...children);
    }
  }
  return result;
}

function matches(node: LibraryTreeNode, query: string): LibraryTreeNode | null {
  const children = node.children
    .map(child => matches(child, query))
    .filter((child): child is LibraryTreeNode => child !== null);
  if (!query || node.label.toLowerCase().includes(query) || children.length > 0) {
    return { ...node, children };
  }
  return null;
}

export function collectionSelectTree(tree: LibraryTree, query = ''): LibraryTree {
  const roots = collectionsOnly(tree.roots)
    .map(node => matches(node, query.trim().toLowerCase()))
    .filter((node): node is LibraryTreeNode => node !== null);
  return { roots };
}

export function renderCollectionSelect(
  container: HTMLElement,
  tree: LibraryTree,
  selectedIds: readonly string[] = [],
  onChange?: (ids: string[]) => void,
): CollectionSelectController {
  container.replaceChildren();
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'cm-input collection-select__search';
  search.placeholder = 'Search collections…';
  search.setAttribute('aria-label', 'Search collections');
  const options = document.createElement('div');
  options.className = 'collection-select__options hierarchy-picker';
  container.append(search, options);

  let source = tree;
  const selectedKeys = selectedIds.map(id => `collection:${id}`);
  let picker: HierarchyPickerController = renderHierarchyPicker(
    options,
    collectionSelectTree(source),
    selectedKeys,
    ids => onChange?.(ids),
  );
  const refresh = (): void => {
    picker = renderHierarchyPicker(
      options,
      collectionSelectTree(source, search.value),
      picker.keys(),
      ids => onChange?.(ids),
    );
  };
  search.addEventListener('input', refresh);

  return {
    ids: () => picker.filter().collectionIds,
    setTree(next) {
      source = next;
      refresh();
    },
  };
}
