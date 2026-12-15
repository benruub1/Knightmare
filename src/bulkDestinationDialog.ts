// Bulk edit modal: when several games are selected, the only editable field is
// their destination. The picker mirrors the library folder hierarchy, so the
// chosen provider and folder scope apply to every selected game and nothing
// else about the games is touched.

import { dialogShell } from './dialogs';
import { renderFolderPicker, type FolderSelection } from './folderPicker';
import type { LibraryTree } from './libraryDb';

export interface BulkDestinationValues extends FolderSelection {}

export function bulkDestinationDialog(
  tree: LibraryTree,
  gameCount: number,
): Promise<BulkDestinationValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'bulk-destination';

    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Change destination';

    const note = document.createElement('p');
    note.className = 'cm-dialog-note';
    note.textContent = `${gameCount} ${gameCount === 1 ? 'game' : 'games'} selected — only the destination changes.`;

    const destinationTree = document.createElement('div');
    destinationTree.className = 'hierarchy-picker folder-picker';
    destinationTree.dataset.field = 'destination';
    const picker = renderFolderPicker(destinationTree, tree);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'cm-btn cm-btn--primary';
    apply.dataset.action = 'apply-destination';
    apply.textContent = 'Change destination';
    actions.append(cancel, apply);

    panel.append(heading, note, destinationTree, actions);

    const detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    function done(value: BulkDestinationValues | null): void {
      detach();
      overlay.remove();
      resolve(value);
    }
    cancel.addEventListener('click', () => done(null));
    apply.addEventListener('click', () => {
      const selection = picker.value();
      if (selection) done(selection);
    });
  });
}
