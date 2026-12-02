// Shared folder deletion dialog. Games are never removed implicitly: the
// caller supplies explicit options and the user must choose one.

import { dialogShell } from './dialogs';
import type { LibraryTree } from './libraryDb';
import { renderProviderPicker, selectableProviders } from './providerPicker';

export interface DeleteOption {
  id: string;
  label: string;
  /** Shows the destination picker when selected. */
  needsDestination?: boolean;
  danger?: boolean;
}

export interface FolderDeleteChoice {
  option: string;
  destinationId?: string;
}

export interface FolderDeleteDialogOptions {
  title: string;
  description: string;
  gameCount: number;
  options: DeleteOption[];
  tree: LibraryTree;
  /** Only destinations compatible with every affected game. */
  destinationFilter?: (node: LibraryTree['roots'][number]) => boolean;
  confirmLabel?: string;
}

export function folderDeleteDialog(
  options: FolderDeleteDialogOptions,
): Promise<FolderDeleteChoice | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'delete-folder';

    const title = document.createElement('p');
    title.className = 'cm-dialog-title';
    title.textContent = options.title;

    const description = document.createElement('p');
    description.className = 'cm-dialog-note';
    description.textContent = options.description;

    const select = document.createElement('select');
    select.className = 'cm-input';
    select.dataset.field = 'delete-option';
    options.options.forEach((option, index) => {
      const item = document.createElement('option');
      item.value = option.id;
      item.textContent = option.label;
      item.dataset.danger = String(Boolean(option.danger));
      if (index === 0) item.selected = true;
      select.append(item);
    });

    const destinationWrap = document.createElement('div');
    destinationWrap.hidden = true;
    destinationWrap.className = 'cm-field hierarchy-picker';
    destinationWrap.dataset.field = 'delete-destination';
    const destinations = selectableProviders(options.tree, options.destinationFilter);
    const picker = renderProviderPicker(
      destinationWrap,
      options.tree,
      destinations.length ? destinations[0].filter.providerIds?.[0] ?? null : null,
      undefined,
      options.destinationFilter,
    );

    const sync = (): void => {
      const chosen = options.options.find(option => option.id === select.value);
      destinationWrap.hidden = !chosen?.needsDestination;
    };
    select.addEventListener('change', sync);
    sync();

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'cm-btn cm-btn--danger';
    confirm.dataset.action = 'delete';
    confirm.textContent = options.confirmLabel ?? 'Delete';
    actions.append(cancel, confirm);

    panel.append(title, description, select, destinationWrap, actions);

    const detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    function done(value: FolderDeleteChoice | null): void {
      detach();
      overlay.remove();
      resolve(value);
    }
    cancel.addEventListener('click', () => done(null));
    confirm.addEventListener('click', () => {
      const chosen = options.options.find(option => option.id === select.value);
      if (!chosen) return;
      if (chosen.needsDestination && !picker.id()) return;
      done({ option: chosen.id, destinationId: chosen.needsDestination ? picker.id()! : undefined });
    });
  });
}

export const formatGameCount = (count: number): string => count.toLocaleString('en-US');
