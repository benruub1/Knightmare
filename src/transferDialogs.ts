// PGN/FEN transfer dialogs used by the top navigation. These are transient:
// the old persistent PGN textarea is gone, so import/export remains explicit
// without permanently consuming analysis space.
import { dialogShell } from './dialogs';

export function textExportDialog(title: string, text: string, filename: string): Promise<void> {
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
    panel.append(heading, area, status, actions);

    let detach: () => void;
    const done = (): void => {
      detach();
      overlay.remove();
      resolve();
    };
    detach = onEscape(done);
    close.addEventListener('click', done);
    download.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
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
          await navigator.clipboard.writeText(text);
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
