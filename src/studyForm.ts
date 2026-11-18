// Study metadata dialogs. Kept separate from positionForm because a study
// has a title/type (opening|endgame) and owns an ordered list of independent
// starting positions, not a single saved position.
import { dialogShell } from './dialogs';
import type { Folder, Study, StudyPosition, StudyType } from './libraryDb';
import { sortFolders } from './positionForm';

export interface StudyFormValues {
  title: string;
  description: string;
  type: StudyType;
  folderId: string | null;
}

export interface StudyFormOptions {
  title: string;
  saveLabel: string;
  folders: Folder[];
  initial?: {
    title?: string;
    description?: string | null;
    type?: StudyType;
    folderId?: string | null;
  };
}

export function studyFormDialog(opts: StudyFormOptions): Promise<StudyFormValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = opts.title;

    const titleField = document.createElement('label');
    titleField.className = 'cm-field';
    titleField.textContent = 'Title';
    const titleInput = document.createElement('input');
    titleInput.className = 'cm-input';
    titleInput.type = 'text';
    titleInput.dataset.field = 'title';
    titleInput.value = opts.initial?.title ?? '';
    titleField.appendChild(titleInput);

    const descField = document.createElement('label');
    descField.className = 'cm-field';
    descField.textContent = 'Description';
    const descInput = document.createElement('textarea');
    descInput.className = 'cm-input';
    descInput.rows = 3;
    descInput.dataset.field = 'description';
    descInput.value = opts.initial?.description ?? '';
    descField.appendChild(descInput);

    const typeField = document.createElement('label');
    typeField.className = 'cm-field';
    typeField.textContent = 'Type';
    const typeSelect = document.createElement('select');
    typeSelect.className = 'cm-input';
    typeSelect.dataset.field = 'type';
    for (const [value, label] of [
      ['opening', 'Opening'],
      ['endgame', 'Endgame'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      typeSelect.appendChild(option);
    }
    typeSelect.value = opts.initial?.type === 'endgame' ? 'endgame' : 'opening';
    typeField.appendChild(typeSelect);

    const folderField = document.createElement('label');
    folderField.className = 'cm-field';
    folderField.textContent = 'Folder';
    const folderSelect = document.createElement('select');
    folderSelect.className = 'cm-input';
    folderSelect.dataset.field = 'folder';
    const noFolder = document.createElement('option');
    noFolder.value = '';
    noFolder.textContent = 'Other';
    folderSelect.appendChild(noFolder);
    for (const folder of sortFolders(opts.folders)) {
      const option = document.createElement('option');
      option.value = folder.id;
      option.textContent = folder.name;
      folderSelect.appendChild(option);
    }
    folderSelect.value = opts.initial?.folderId ?? '';
    folderField.appendChild(folderSelect);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = opts.saveLabel;
    actions.append(cancel, save);
    panel.append(heading, titleField, descField, typeField, folderField, actions);

    let detach: () => void;
    const done = (value: StudyFormValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () => {
      const title = titleInput.value.trim();
      if (!title) {
        titleInput.focus();
        return;
      }
      done({
        title,
        description: descInput.value.trim(),
        type: typeSelect.value as StudyType,
        folderId: folderSelect.value || null,
      });
    });
    titleInput.focus();
  });
}

export interface StudyPositionFormValues {
  name: string;
  description: string;
}

export function studyPositionFormDialog(
  initial: Pick<StudyPosition, 'name' | 'description'>,
): Promise<StudyPositionFormValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Starting position';

    const nameField = document.createElement('label');
    nameField.className = 'cm-field';
    nameField.textContent = 'Name';
    const nameInput = document.createElement('input');
    nameInput.className = 'cm-input';
    nameInput.type = 'text';
    nameInput.dataset.field = 'position-name';
    nameInput.value = initial.name ?? '';
    nameField.appendChild(nameInput);

    const descField = document.createElement('label');
    descField.className = 'cm-field';
    descField.textContent = 'Description';
    const descInput = document.createElement('textarea');
    descInput.className = 'cm-input';
    descInput.rows = 3;
    descInput.dataset.field = 'position-description';
    descInput.value = initial.description ?? '';
    descField.appendChild(descInput);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = 'Save';
    actions.append(cancel, save);
    panel.append(heading, nameField, descField, actions);

    let detach: () => void;
    const done = (value: StudyPositionFormValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () =>
      done({ name: nameInput.value.trim(), description: descInput.value.trim() }),
    );
    nameInput.focus();
  });
}

/** Pick a study (or the "new study" sentinel) when adding a saved position. */
export const NEW_STUDY = '__new__';

export function chooseStudyDialog(studies: readonly Study[]): Promise<string | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Add to study';

    const field = document.createElement('label');
    field.className = 'cm-field';
    field.textContent = 'Study';
    const select = document.createElement('select');
    select.className = 'cm-input';
    select.dataset.field = 'study';
    const newOption = document.createElement('option');
    newOption.value = NEW_STUDY;
    newOption.textContent = 'New study…';
    select.appendChild(newOption);
    for (const study of studies) {
      const option = document.createElement('option');
      option.value = study.id;
      option.textContent = `${study.title} (${study.positionCount})`;
      select.appendChild(option);
    }
    field.appendChild(select);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'cm-btn cm-btn--primary';
    ok.textContent = 'Continue';
    actions.append(cancel, ok);
    panel.append(heading, field, actions);

    let detach: () => void;
    const done = (value: string | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    ok.addEventListener('click', () => done(select.value));
    ok.focus();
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
