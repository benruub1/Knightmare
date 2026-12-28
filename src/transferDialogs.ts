// PGN/FEN transfer dialogs used by the top navigation. These are transient:
// the old persistent PGN textarea is gone, so import/export remains explicit
// without permanently consuming analysis space.
import { dialogShell } from './dialogs';
import { filterPgnForExport } from './tree/pgnExport';

/**
 * Export window for `text`. With `showPgnOptions` (PGN exports only), the
 * game-info / variations / annotations checkboxes between the text box and
 * the action buttons re-filter the PGN live from the full text, so the
 * shown (and downloaded/copied) text always matches the toggles.
 */
export function textExportDialog(
  title: string,
  text: string,
  filename: string,
  showPgnOptions = false,
): Promise<void> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = title;

    const area = document.createElement('textarea');
    area.className = 'cm-input cm-input--code';
    area.rows = 12;
    area.readOnly = true;
    area.spellcheck = false;
    area.dataset.field = 'export-text';
    area.value = text;

    const optionWrappers: HTMLElement[] = [];
    const optionRow = (field: string, label: string): HTMLInputElement => {
      const wrapper = document.createElement('label');
      wrapper.className = 'cm-field pgn-export-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      checkbox.dataset.field = field;
      wrapper.append(checkbox, document.createTextNode(` ${label}`));
      optionWrappers.push(wrapper);
      return checkbox;
    };
    const options = showPgnOptions
      ? [
          optionRow('game-info', 'Game info — tag pairs, e.g. [White "Player"]'),
          optionRow('variations', 'Variations — RAVs, e.g. (1... c5 2. Nf3)'),
          optionRow('annotations', 'Annotations — { } comments such as eval, clock and symbols'),
        ]
      : [];
    const [gameInfo, variations, annotations] = options;
    const refreshText = (): void => {
      if (!gameInfo || !variations || !annotations) return;
      area.value = filterPgnForExport(text, {
        gameInfo: gameInfo.checked,
        variations: variations.checked,
        annotations: annotations.checked,
      });
    };
    for (const checkbox of options) checkbox.addEventListener('change', refreshText);

    const status = document.createElement('p');
    status.className = 'cm-hint';

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'cm-btn';
    download.textContent = 'Download';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'cm-btn cm-btn--primary';
    copy.textContent = 'Copy';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cm-btn';
    close.textContent = 'Close';
    actions.append(download, copy, close);
    // Options sit between the PGN box and the Download/Copy/Close buttons.
    panel.append(heading, area, ...optionWrappers, status, actions);

    let detach: () => void;
    const done = (): void => {
      detach();
      overlay.remove();
      resolve();
    };
    detach = onEscape(done);
    close.addEventListener('click', done);
    download.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([area.value], { type: 'text/plain' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      status.textContent = `Downloaded ${filename}.`;
    });
    copy.addEventListener('click', () => {
      void (async () => {
        try {
          await navigator.clipboard.writeText(area.value);
          status.textContent = 'Copied to the clipboard.';
        } catch {
          area.focus();
          area.select();
          status.textContent = 'Select the text and copy it manually.';
        }
      })();
    });
    area.focus();
    area.select();
  });
}

export function textImportDialog(
  title: string,
  label: string,
  placeholder: string,
  okLabel: string,
): Promise<string | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = title;

    const field = document.createElement('label');
    field.className = 'cm-field';
    field.textContent = label;
    const area = document.createElement('textarea');
    area.className = 'cm-input cm-input--code';
    area.rows = 6;
    area.spellcheck = false;
    area.placeholder = placeholder;
    area.dataset.field = 'import-text';
    field.appendChild(area);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'cm-btn cm-btn--primary';
    load.textContent = okLabel;
    actions.append(cancel, load);
    panel.append(heading, field, actions);

    let detach: () => void;
    const done = (value: string | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    load.addEventListener('click', () => {
      const value = area.value.trim();
      if (!value) {
        area.focus();
        return;
      }
      done(value);
    });
    area.focus();
  });
}

/**
 * PGN import window for the current game: paste PGN text or browse for a
 * `.pgn`/`.txt`/`.text` file. Resolves with the PGN text to load, or null
 * on cancel. The most recently touched source (paste box or file) wins.
 */
export function pgnLoadDialog(): Promise<string | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('pgn-load-dialog');
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Import PGN';

    const pasteField = document.createElement('label');
    pasteField.className = 'cm-field';
    pasteField.textContent = 'Paste PGN';
    const area = document.createElement('textarea');
    area.className = 'cm-input cm-input--code';
    area.rows = 10;
    area.spellcheck = false;
    area.placeholder = '[Event "..."]\n\n1. e4 e5 2. Nf3 Nc6 *';
    area.dataset.field = 'import-text';
    pasteField.appendChild(area);

    const browse = document.createElement('button');
    browse.type = 'button';
    browse.className = 'cm-btn';
    browse.dataset.action = 'browse-pgn';
    browse.textContent = 'Browse…';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.pgn,.txt,.text,application/x-chess-pgn,text/plain';
    fileInput.className = 'pgn-import__file';
    fileInput.hidden = true;
    const fileInfo = document.createElement('span');
    fileInfo.className = 'pgn-import__file-info';
    fileInfo.textContent = 'No file selected';
    const fileRow = document.createElement('div');
    fileRow.className = 'pgn-import__file-row';
    fileRow.append(browse, fileInput, fileInfo);
    const fileField = document.createElement('label');
    fileField.className = 'cm-field';
    fileField.append(document.createTextNode('PGN file'), fileRow);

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

    panel.append(heading, pasteField, fileField, actions);

    let source: 'paste' | 'file' = 'paste';
    let fileText: Promise<string> | null = null;
    let hasFile = false;
    const refreshImportEnabled = (): void => {
      importButton.disabled = !(area.value.trim() || hasFile);
    };

    let detach: () => void;
    const done = (value: string | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    browse.addEventListener('click', () => fileInput.click());
    area.addEventListener('input', () => {
      source = 'paste';
      refreshImportEnabled();
    });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      hasFile = Boolean(file);
      if (file) {
        source = 'file';
        fileText = file.text().catch(() => '');
        fileInfo.textContent = `${file.name} · ${(file.size / 1024).toFixed(1)} KB`;
      } else {
        fileText = null;
        fileInfo.textContent = 'No file selected';
      }
      refreshImportEnabled();
    });
    importButton.addEventListener('click', () => {
      void (async () => {
        const text = source === 'file' && fileText ? await fileText : area.value;
        if (!text.trim()) {
          area.focus();
          return;
        }
        done(text);
      })();
    });
    area.focus();
  });
}

function onEscape(done: () => void): () => void {
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      done();
    }
  };
  document.addEventListener('keydown', onKey, true);
  return () => document.removeEventListener('keydown', onKey, true);
}
