// New-folder dialog: a name plus a tree of existing folders. No location mode
// selector: an unselected location means a top-level folder.

import { dialogShell } from './dialogs';
import type { LibraryTree, LibraryTreeNode } from './libraryDb';

export interface NewCollectionValues {
  name: string;
  parentId: string | null;
  classification: string | null;
  provider: string | null;
  providerId: string | null;
}

const folderIdOf = (node: LibraryTreeNode): string | undefined =>
  node.filter.collectionIds?.[0] ?? node.filter.collectionId ?? undefined;

/** Every place a folder can be created under: the fixed OTB/Online groups,
 *  their provider destinations, and the user folders nested below them. */
const parentNodes = (nodes: LibraryTreeNode[]): LibraryTreeNode[] =>
  nodes.flatMap(node => {
    if (node.nodeType === 'all') return [];
    const children = parentNodes(node.children);
    if (node.nodeType === 'group' || node.nodeType === 'provider' || node.nodeType === 'collection') {
      return [{ ...node, children }];
    }
    return children;
  });

const classificationOf = (node: LibraryTreeNode): string | null =>
  node.filter.classification ?? node.menu?.classification ?? null;

function field(label: string, control: HTMLElement): HTMLElement {
  const wrapper = document.createElement('label');
  wrapper.className = 'cm-field';
  wrapper.append(document.createTextNode(label), control);
  return wrapper;
}

export function createCollectionDialog(tree: LibraryTree): Promise<NewCollectionValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'New folder';

    const name = document.createElement('input');
    name.className = 'cm-input';
    name.dataset.field = 'collection-name';
    name.placeholder = 'Folder name';

    const note = document.createElement('p');
    note.className = 'cm-dialog-note';
    note.textContent = 'Not choosing a location creates another top-level folder.';

    const parentWrap = document.createElement('div');
    parentWrap.className = 'hierarchy-picker collection-parent-picker';
    parentWrap.dataset.field = 'folder-location';

    let selectedKey: string | null = null;
    const allParents = (): LibraryTreeNode[] => parentNodes(tree.roots);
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
            // Clicking the selected folder again clears the choice (top level).
            selectedKey = selectedKey === node.key ? null : node.key;
            renderParents();
          });
          parentWrap.append(row);
          walk(node.children, depth + 1);
        }
      };
      walk(allParents(), 0);
    };
    renderParents();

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

    const locationSection = document.createElement('div');
    locationSection.append(document.createTextNode('Location'), note, parentWrap);
    panel.append(heading, field('Name', name), locationSection, actions);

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
      const parent = selectedKey
        ? allParents().find(node => node.key === selectedKey)
        : undefined;
      const parentId = parent?.nodeType === 'collection' ? folderIdOf(parent) ?? null : null;
      // A group heading (OTB / Online) is a classification container, not a
      // provider destination, so its folder must not be blocked by games that
      // already sit directly under the provider. Provider nodes keep their
      // provider scope; user folders inherit whatever their parent uses.
      const providerId =
        parent && parent.nodeType !== 'group' ? parent.filter.providerIds?.[0] ?? null : null;
      done({
        name: trimmed,
        parentId,
        classification: parent ? classificationOf(parent) : null,
        provider: parent?.nodeType === 'group' ? null : parent?.filter.provider ?? null,
        providerId,
      });
    });
    name.focus();
  });
}
