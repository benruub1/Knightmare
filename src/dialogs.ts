// Shared promise-based modal primitives. Like lila's dialogs but rendered
// by us: native confirm()/prompt() are unreliable inside WebKitGTK/Tauri,
// so comment/delete/save dialogs run through small modals on the body
// with Escape-to-cancel and explicit button resolution. The shell and
// confirm flow live here because both the move context menu and the
// position library dialogs use them; text-specific dialogs stay with
// their callers.
export function dialogShell(doc: Document = document): { overlay: HTMLElement; panel: HTMLElement } {
  const overlay = doc.createElement('div');
  overlay.className = 'cm-overlay';
  const panel = doc.createElement('div');
  panel.className = 'cm-dialog';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  overlay.appendChild(panel);
  doc.body.appendChild(overlay);
  return { overlay, panel };
}

// Escape (capture phase, like the menu) resolves the promise; returns the
// listener remover the caller's done() invokes before closing.
function onEscape(done: () => void): () => void {
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      done();
    }
  };
  document.addEventListener('keydown', onKey, true);
  return () => document.removeEventListener('keydown', onKey, true);
}

export function confirmDialog(message: string, okLabel: string): Promise<boolean> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const text = document.createElement('p');
    text.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'cm-btn cm-btn--danger';
    ok.textContent = okLabel;
    actions.append(cancel, ok);
    panel.append(text, actions);

    let detach: () => void;
    const done = (value: boolean): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(false));
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    ok.focus();
  });
}

// Single-field prompt (folder names, and anywhere a label + value is
// enough). Resolves trimmed text, or null on Cancel/Escape; empty input
// resolves to '' (the caller decides whether that is acceptable).
export function promptDialog(
  label: string,
  initial = '',
  okLabel = 'Create',
  note?: string,
): Promise<string | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const title = document.createElement('p');
    title.textContent = label;
    const input = document.createElement('input');
    input.className = 'cm-input';
    input.type = 'text';
    input.value = initial;
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = okLabel;
    actions.append(cancel, save);
    if (note) {
      const noteEl = document.createElement('p');
      noteEl.className = 'cm-dialog-note';
      noteEl.textContent = note;
      panel.append(title, noteEl, input, actions);
    } else {
      panel.append(title, input, actions);
    }

    let detach: () => void;
    const done = (value: string | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () => done(input.value.trim()));
    input.focus();
  });
}
