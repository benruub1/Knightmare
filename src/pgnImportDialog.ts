// PGN import modal: file and destination. The destination uses the same
// provider/folder hierarchy as the library sidebar and the Save Game dialog,
// so games can be filed directly into a folder instead of only a provider.

import { dialogShell } from './dialogs';
import { renderFolderPicker } from './folderPicker';
import type { LibraryTree } from './libraryDb';

export interface PgnImportValues {
  file: File;
  providerId: string;
  collectionId: string | null;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const wrapper = document.createElement('label');
  wrapper.className = 'cm-field';
  wrapper.append(document.createTextNode(label), control);
  return wrapper;
}

export function pgnImportDialog(tree: LibraryTree): Promise<PgnImportValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Import PGN';

    const browse = document.createElement('button');
    browse.type = 'button';
    browse.className = 'cm-btn';
    browse.dataset.action = 'browse-pgn';
    browse.textContent = 'Browse…';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.pgn,application/x-chess-pgn,text/plain';
    fileInput.className = 'pgn-import__file';
    fileInput.hidden = true;
    const fileInfo = document.createElement('span');
    fileInfo.className = 'pgn-import__file-info';
    fileInfo.textContent = 'No file selected';
    const fileRow = document.createElement('div');
    fileRow.className = 'pgn-import__file-row';
    fileRow.append(browse, fileInput, fileInfo);

    const destinationTree = document.createElement('div');
    destinationTree.className = 'pgn-import__destination hierarchy-picker folder-picker';
    destinationTree.dataset.field = 'destination';
    const picker = renderFolderPicker(destinationTree, tree);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'cm-btn cm-btn--primary';
    importButton.dataset.action = 'import';
    importButton.textContent = 'Import';
    importButton.disabled = true;
    actions.append(cancel, importButton);

    panel.append(heading, field('PGN file', fileRow), field('Destination', destinationTree), actions);

    let detach: () => void;
    const done = (value: PgnImportValues | null): void => {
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
    browse.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInfo.textContent = file
        ? `${file.name} · ${(file.size / 1024).toFixed(1)} KB`
        : 'No file selected';
      importButton.disabled = !file;
    });
    cancel.addEventListener('click', () => done(null));
    importButton.addEventListener('click', () => {
      const file = fileInput.files?.[0];
      const selection = picker.value();
      if (!file || !selection) return;
      done({
        file,
        providerId: selection.providerId,
        collectionId: selection.collectionIds[0] ?? null,
      });
    });
  });
}
