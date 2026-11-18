// Create-collection dialog: name plus a full, indented location tree.
// The selected location determines the inherited classification/provider.

import { dialogShell } from './dialogs';
import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface NewCollectionValues {
  name: string;
  parentId: string | null;
  classification: string | null;
  provider: string | null;
  providerId: string | null;
}

function findNode(nodes: LibraryTreeNode[], key: string): LibraryTreeNode | undefined {
  for (const node of nodes) {
    if (node.key === key) return node;
    const found = findNode(node.children, key);
    if (found) return found;
  }
  return undefined;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const wrapper = document.createElement('label');
  wrapper.className = 'cm-field';
  wrapper.append(document.createTextNode(label), control);
  return wrapper;
}

export function createCollectionDialog(
  tree: LibraryTree,
): Promise<NewCollectionValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Add collection';

    const name = document.createElement('input');
    name.className = 'cm-input';
    name.dataset.field = 'collection-name';
    name.placeholder = 'Collection name';

    const location = document.createElement('select');
    location.className = 'cm-input';
    location.dataset.field = 'collection-location';
    for (const [value, label] of [
      ['top', 'Top level'],
      ['nested', 'Within an existing collection'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      location.append(option);
    }

    const classification = document.createElement('select');
    classification.className = 'cm-input';
    classification.dataset.field = 'classification';
    for (const [value, label] of [
      ['otb', 'OTB'],
      ['online', 'Online'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      classification.append(option);
    }
    const classificationField = field('Classification', classification);

    const parentWrap = document.createElement('div');
    parentWrap.className = 'hierarchy-picker collection-parent-picker';
    parentWrap.hidden = true;

    let selectedKey: string | null = null;
    const renderParents = (): void => {
      parentWrap.replaceChildren();
      const walk = (nodes: LibraryTreeNode[], depth: number): void => {
        for (const node of nodes) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'hierarchy-picker__option';
          row.style.paddingLeft = `${depth * 0.85}rem`;
          row.dataset.parentKey = node.key;
          row.dataset.selected = String(node.key === selectedKey);
          const bullet = document.createElement('span');
          bullet.className = 'hierarchy-picker__bullet';
          bullet.dataset.state = node.key === selectedKey ? 'full' : 'empty';
          bullet.setAttribute('aria-hidden', 'true');
          row.append(bullet, document.createTextNode(node.label));
          row.addEventListener('click', () => {
            selectedKey = node.key;
            renderParents();
          });
          parentWrap.append(row);
          walk(node.children, depth + 1);
        }
      };
      walk(tree.roots, 0);
    };
    renderParents();

    location.addEventListener('change', () => {
      parentWrap.hidden = location.value !== 'nested';
      classificationField.hidden = location.value === 'nested';
    });
    classificationField.hidden = location.value === 'nested';

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const create = document.createElement('button');
    create.type = 'button';
    create.className = 'cm-btn cm-btn--primary';
    create.dataset.action = 'create-collection';
    create.textContent = 'Create';
    actions.append(cancel, create);

    panel.append(
      heading,
      field('Name', name),
      field('Location', location),
      classificationField,
      parentWrap,
      actions,
    );

    let detach: () => void;
    const done = (value: NewCollectionValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    cancel.addEventListener('click', () => done(null));
    create.addEventListener('click', () => {
      const trimmed = name.value.trim();
      if (!trimmed) return;
      const parent = location.value === 'nested' && selectedKey
        ? findNode(tree.roots, selectedKey)
        : undefined;
      let resolvedClassification: string | null = null;
      let provider: string | null = null;
      let providerId: string | null = null;
      if (parent) {
        const filter = parent.filter;
        resolvedClassification = filter.classification ?? null;
        providerId = filter.providerIds?.[0] ?? null;
        if (providerId === 'provider-system-lichess') provider = 'lichess';
        if (providerId === 'provider-system-chesscom') provider = 'chesscom';
        if (resolvedClassification === 'otb') provider = null;
      } else {
        resolvedClassification = classification.value;
      }
      done({
        name: trimmed,
        parentId: parent?.filter.collectionIds?.[0] ?? null,
        classification: resolvedClassification,
        provider,
        providerId,
      });
    });
    name.focus();
  });
}
