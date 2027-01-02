// Single-select provider tree. Classification headings are not selectable;
// only first-class provider nodes are. Uses the same visual language as the
// collection hierarchy picker.

import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface ProviderPickerController {
  id(): string | null;
}

export function providerIdOf(node: LibraryTreeNode): string {
  return node.filter.providerIds?.[0] ?? node.key.replace(/^provider:/, '');
}

export function defaultProviderId(tree: LibraryTree): string | null {
  for (const root of tree.roots) {
    if (root.nodeType !== 'group') continue;
    const options = destinationsIn(root);
    if (options.length) return providerIdOf(options[0]);
  }
  return null;
}

/** Games destinations are exactly the nodes whose explicit capability
 *  allows games. Organizational providers/groups never appear here. */
const isGameDestination = (node: LibraryTreeNode): boolean =>
  node.capabilities?.canContainGames === true;

/** Visible destinations in one group: provider nodes, plus the group itself
 *  when it is the default destination (OTB has no extra provider node). */
const destinationsIn = (root: LibraryTreeNode): LibraryTreeNode[] => {
  const children = root.children.filter(
    child => child.nodeType === 'provider' && isGameDestination(child),
  );
  const groupId = root.filter.providerIds?.[0];
  if (groupId && isGameDestination(root) && !children.some(child => providerIdOf(child) === groupId)) {
    return [root, ...children];
  }
  return children;
};

export function selectableProviders(
  tree: LibraryTree,
  filter?: (node: LibraryTreeNode) => boolean,
): LibraryTreeNode[] {
  const all: LibraryTreeNode[] = [];
  for (const root of tree.roots) {
    if (root.nodeType !== 'group') continue;
    all.push(...destinationsIn(root));
  }
  return filter ? all.filter(filter) : all;
}

export function renderProviderPicker(
  container: HTMLElement,
  tree: LibraryTree,
  selectedId: string | null = defaultProviderId(tree),
  onChange?: (id: string | null) => void,
  filter?: (node: LibraryTreeNode) => boolean,
): ProviderPickerController {
  container.replaceChildren();
  for (const root of tree.roots) {
    if (root.nodeType !== 'group') continue;
    const providers = destinationsIn(root).filter(node => !filter || filter(node));
    if (providers.length === 0) continue;
    const heading = document.createElement('div');
    heading.className = 'hierarchy-picker__heading';
    heading.textContent = root.label;
    container.append(heading);
    for (const provider of providers) {
      const id = providerIdOf(provider);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'hierarchy-picker__option';
      button.dataset.nodeKey = provider.key;
      button.dataset.state = id === selectedId ? 'full' : 'empty';
      button.setAttribute('aria-pressed', String(button.dataset.state === 'full'));
      const bullet = document.createElement('span');
      bullet.className = 'hierarchy-picker__bullet';
      bullet.dataset.state = button.dataset.state;
      bullet.setAttribute('aria-hidden', 'true');
      button.append(bullet, document.createTextNode(provider.label));
      button.addEventListener('click', () => {
        selectedId = id;
        for (const other of container.querySelectorAll<HTMLElement>('.hierarchy-picker__option')) {
          const active = other === button;
          other.dataset.state = active ? 'full' : 'empty';
          other.querySelector<HTMLElement>('.hierarchy-picker__bullet')!.dataset.state =
            active ? 'full' : 'empty';
          other.setAttribute('aria-pressed', String(active));
        }
        onChange?.(selectedId);
      });
      container.append(button);
    }
  }
  return { id: () => selectedId };
}
