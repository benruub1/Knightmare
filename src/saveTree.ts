// Chooser and metadata dialog for saving the current analysis tree. A tree
// can become a game (library PGN), a study (editable starting position), or
// a bare FEN position; a session without moves goes straight to the latter.
import { dialogShell } from './dialogs';
import { renderCollectionSelect } from './collectionSelect';
import { renderProviderPicker } from './providerPicker';
import type { LibraryTree } from './libraryDb';

export type SaveTarget = 'game' | 'study' | 'position';

export interface SaveTargetOptions {
  hasTree: boolean;
}

export function chooseSaveTarget(opts: SaveTargetOptions): Promise<SaveTarget | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Save to library';

    const hint = document.createElement('p');
    hint.className = 'cm-hint';
    hint.textContent = opts.hasTree
      ? 'The move tree can become a game or a study. Save only the FEN when you do not need the moves.'
      : 'This position has no moves, so it will be saved as a FEN.';

    const field = document.createElement('label');
    field.className = 'cm-field';
    field.textContent = 'Destination';
    const select = document.createElement('select');
    select.className = 'cm-input';
    select.dataset.field = 'save-target';

    const options: Array<[SaveTarget, string]> = opts.hasTree
      ? [
          ['game', 'Game — add the full PGN to the game library'],
          ['study', 'Study — create an editable opening/endgame study'],
          ['position', 'FEN only — save just the current position'],
        ]
      : [['position', 'FEN only — save just the current position']];
    for (const [value, label] of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    field.appendChild(select);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'cm-btn cm-btn--primary';
    next.textContent = 'Continue';
    actions.append(cancel, next);
    panel.append(heading, hint, field, actions);

    let detach: () => void;
    const done = (value: SaveTarget | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    next.addEventListener('click', () => done(select.value as SaveTarget));
    next.focus();
  });
}

export interface GameSaveDefaults {
  whiteName: string;
  blackName: string;
  result: string;
  date: string;
  event: string;
  providerId?: string | null;
  collectionIds?: string[];
}

export interface GameSaveValues {
  whiteName: string;
  blackName: string;
  result: string;
  date: string;
  event: string;
  providerId: string | null;
  collectionIds: string[];
}

const RESULTS = ['1-0', '0-1', '1/2-1/2', '*'] as const;

export function gameFormDialog(
  defaults: GameSaveDefaults,
  tree: LibraryTree,
): Promise<GameSaveValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Save as game';

    const white = field('White', 'white', defaults.whiteName);
    const black = field('Black', 'black', defaults.blackName);
    const date = field('Date', 'date', defaults.date);
    const event = field('Event', 'event', defaults.event);

    const resultField = document.createElement('label');
    resultField.className = 'cm-field';
    resultField.textContent = 'Result';
    const result = document.createElement('select');
    result.className = 'cm-input';
    result.dataset.field = 'result';
    for (const value of RESULTS) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value === '*' ? '* (unfinished)' : value === '1/2-1/2' ? '½–½' : value;
      result.appendChild(option);
    }
    result.value = (RESULTS as readonly string[]).includes(defaults.result) ? defaults.result : '*';
    resultField.appendChild(result);

    const providerTree = document.createElement('div');
    providerTree.className = 'cm-field hierarchy-picker';
    providerTree.dataset.field = 'provider';
    // Let the picker choose its default provider when the game has none yet,
    // so a game is never saved without exactly one provider.
    const provider = renderProviderPicker(providerTree, tree, defaults.providerId ?? undefined);

    const collectionField = document.createElement('div');
    collectionField.className = 'cm-field';
    const collectionLabel = document.createElement('span');
    collectionLabel.textContent = 'Collections';
    const collectionSelect = document.createElement('div');
    collectionSelect.dataset.field = 'collections';
    const collection = renderCollectionSelect(
      collectionSelect,
      tree,
      defaults.collectionIds ?? [],
    );
    collectionField.append(collectionLabel, collectionSelect);

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = 'Save game';
    actions.append(cancel, save);
    panel.append(
      heading,
      white.field,
      black.field,
      resultField,
      date.field,
      event.field,
      providerTree,
      collectionField,
      actions,
    );

    let detach: () => void;
    const done = (value: GameSaveValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () =>
      done({
        whiteName: white.input.value.trim(),
        blackName: black.input.value.trim(),
        result: result.value,
        date: date.input.value.trim(),
        event: event.input.value.trim(),
        providerId: provider.id(),
        collectionIds: collection.ids(),
      }),
    );
    save.focus();
  });
}

function field(label: string, name: string, value: string): { field: HTMLElement; input: HTMLInputElement } {
  const wrapper = document.createElement('label');
  wrapper.className = 'cm-field';
  wrapper.textContent = label;
  const input = document.createElement('input');
  input.className = 'cm-input';
  input.type = 'text';
  input.dataset.field = name;
  input.value = value;
  wrapper.appendChild(input);
  return { field: wrapper, input };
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
