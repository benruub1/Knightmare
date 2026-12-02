// Bulk edit modal: when several games are selected, the only editable field is
// their provider (which also sets their classification). No other game data is
// touched.

import { dialogShell } from './dialogs';
import type { LibraryTree } from './libraryDb';
import { renderProviderPicker } from './providerPicker';

export interface BulkProviderValues {
  providerId: string;
}

export function bulkProviderDialog(
  tree: LibraryTree,
  gameCount: number,
): Promise<BulkProviderValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'bulk-provider';

    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Change destination';

    const note = document.createElement('p');
    note.className = 'cm-dialog-note';
    note.textContent = `${gameCount} ${gameCount === 1 ? 'game' : 'games'} selected — only the destination changes.`;

    const providerTree = document.createElement('div');
    providerTree.className = 'hierarchy-picker';
    providerTree.dataset.field = 'provider';
    const picker = renderProviderPicker(providerTree, tree);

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
    apply.dataset.action = 'apply-provider';
    apply.textContent = 'Change destination';
    actions.append(cancel, apply);

    panel.append(heading, note, providerTree, actions);

    const detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    function done(value: BulkProviderValues | null): void {
      detach();
      overlay.remove();
      resolve(value);
    }
    cancel.addEventListener('click', () => done(null));
    apply.addEventListener('click', () => {
      const providerId = picker.id();
      if (providerId) done({ providerId });
    });
  });
}
