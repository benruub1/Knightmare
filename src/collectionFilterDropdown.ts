// Compact staged collection filter used by both libraries. Selection changes
// stay pending until Apply or an outside click; Cancel discards them.

import { renderHierarchyPicker, flattenLeaves } from './hierarchyPicker';
import type { LibraryTree } from './libraryDb';

export interface CollectionFilterDropdownController {
  keys(): string[];
  setKeys(keys: string[]): void;
  setTree(tree: LibraryTree): void;
}

export function renderCollectionFilterDropdown(
  container: HTMLElement,
  initialTree: LibraryTree,
  appliedKeys: string[],
  onApply: (keys: string[]) => void,
): CollectionFilterDropdownController {
  container.replaceChildren();
  let tree = initialTree;
  let applied = [...appliedKeys];
  let pending = [...appliedKeys];
  let open = false;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'filter-dropdown__button';
  button.dataset.action = 'filter-dropdown-toggle';
  button.setAttribute('aria-expanded', 'false');

  const popup = document.createElement('div');
  popup.className = 'filter-dropdown__popup';
  popup.hidden = true;

  const pickerHost = document.createElement('div');
  pickerHost.className = 'filter-dropdown__tree hierarchy-picker';
  const actions = document.createElement('div');
  actions.className = 'filter-dropdown__actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'cm-btn';
  cancel.dataset.action = 'filter-dropdown-cancel';
  cancel.textContent = 'Cancel';
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'cm-btn cm-btn--primary';
  apply.dataset.action = 'filter-dropdown-apply';
  apply.textContent = 'Filter';
  actions.append(cancel, apply);
  popup.append(pickerHost, actions);
  container.append(button, popup);

  const updateButton = (): void => {
    button.replaceChildren();
    button.append(document.createTextNode('Folders'));
    if (applied.length > 0) {
      const badge = document.createElement('span');
      badge.className = 'filter-dropdown__count';
      badge.textContent = String(applied.length);
      button.append(badge);
    }
  };

  const renderPicker = (): void => {
    const valid = new Set(flattenLeaves(tree.roots));
    pending = pending.filter(key => valid.has(key));
    renderHierarchyPicker(pickerHost, tree, pending, keys => {
      pending = keys;
    });
  };

  const close = (applyPending: boolean): void => {
    if (!open) return;
    if (applyPending) {
      applied = [...pending];
      updateButton();
      onApply([...applied]);
    }
    pending = [...applied];
    open = false;
    popup.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };

  const onDocumentClick = (event: MouseEvent): void => {
    // Clicking anywhere outside the open folder list commits the current
    // selection, like pressing Filter. Only Cancel/ Escape discard it.
    if (open && !container.contains(event.target as Node)) close(true);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close(false);
  };
  document.addEventListener('click', onDocumentClick, true);
  document.addEventListener('keydown', onKey, true);

  button.addEventListener('click', event => {
    event.stopPropagation();
    if (open) {
      close(true);
      return;
    }
    pending = [...applied];
    renderPicker();
    open = true;
    popup.hidden = false;
    button.setAttribute('aria-expanded', 'true');
  });
  cancel.addEventListener('click', () => close(false));
  apply.addEventListener('click', () => close(true));

  updateButton();
  return {
    keys: () => [...applied],
    setKeys(keys) {
      applied = [...keys];
      pending = [...keys];
      updateButton();
      if (open) renderPicker();
    },
    setTree(next) {
      tree = next;
      if (open) renderPicker();
    },
  };
}
