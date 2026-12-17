// Chooser and metadata dialog for saving the current analysis tree. A tree
// can become a game (library PGN), a study (editable starting position), or
// a bare FEN position; a session without moves goes straight to the latter.
import { dialogShell } from './dialogs';
import { renderFolderPicker, type FolderSelection } from './folderPicker';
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
  /** Linked player of each side, when the game already has one. */
  whitePlayerId?: string | null;
  blackPlayerId?: string | null;
  whiteElo?: number | null;
  blackElo?: number | null;
  result: string;
  date: string;
  event: string;
  comments?: string;
  providerId?: string | null;
  collectionIds?: string[];
}

export interface GameSaveValues {
  /** Original participant name; null = none recorded. */
  whiteName: string | null;
  blackName: string | null;
  /** Associated player, chosen from the existing profiles (never created). */
  whitePlayerId: string | null;
  blackPlayerId: string | null;
  whiteElo: number | null;
  blackElo: number | null;
  result: string;
  date: string;
  event: string;
  comments: string;
  providerId: string | null;
  collectionIds: string[];
}

const RESULTS = ['1-0', '0-1', '1/2-1/2', '*'] as const;

/** A rating field is optional; empty means "not recorded", never zero. */
function parseRating(value: string): { value: number | null } | { error: string } {
  const text = value.trim();
  if (!text) return { value: null };
  if (!/^\d+$/.test(text)) return { error: 'ratings must be whole numbers' };
  const rating = Number(text);
  if (rating < 1 || rating > 4000) return { error: 'ratings must be between 1 and 4000' };
  return { value: rating };
}

/** Accept an empty date, a real `YYYY.MM.DD`, or the value the game already
 *  had. Keeping the existing value is what lets imported partial dates such as
 *  `2024.??.??` survive an unrelated edit instead of being rejected. */
export function validGameDate(value: string, original = ''): boolean {
  const text = value.trim();
  if (!text) return true;
  if (original && text === original) return true;
  const match = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  // Date normalizes impossible days (2024.02.30 → March), so a round-trip
  // check rejects them while still accepting leap years.
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/** Today in PGN date format (local calendar day), the default for a new
 *  game's date field. */
export function todayGameDate(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
}

/** A missing name is an empty field, never a literal `?` the user has to type
 *  over; PGNs commonly use `?` for an unknown player. */
const editableName = (value: string): string => (value.trim() === '?' ? '' : value);

/** Upsert standard PGN headers without disturbing the movetext. */
export const withPgnHeaders = (pgn: string, patch: Record<string, string | null>): string => {
  const splitAt = pgn.indexOf('\n\n');
  const head = splitAt >= 0 ? pgn.slice(0, splitAt) : '';
  const body = splitAt >= 0 ? pgn.slice(splitAt + 2) : pgn;
  const lines = head ? head.split('\n') : [];
  for (const [key, value] of Object.entries(patch)) {
    const at = lines.findIndex(item => item.startsWith(`[${key} `));
    // A null value removes the header: a missing player must not come back
    // as a fake name that player discovery would turn into a player row.
    if (value === null) {
      if (at >= 0) lines.splice(at, 1);
      continue;
    }
    const line = `[${key} "${value.replace(/"/g, '\\"')}"]`;
    if (at >= 0) lines[at] = line;
    else lines.push(line);
  }
  return `${lines.join('\n')}\n\n${body}`;
};

export interface PlayerChoice {
  id: string;
  name: string;
}

export function gameFormDialog(
  defaults: GameSaveDefaults,
  tree: LibraryTree,
  playerChoices: readonly PlayerChoice[] = [],
  eventNames: readonly string[] = [],
): Promise<GameSaveValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Save as game';

    const whiteName = field('White', 'white', editableName(defaults.whiteName));
    const whiteElo = field('White rating', 'white-elo', defaults.whiteElo?.toString() ?? '', {
      placeholder: 'Optional',
      inputMode: 'numeric',
    });
    const blackName = field('Black', 'black', editableName(defaults.blackName));
    const blackElo = field('Black rating', 'black-elo', defaults.blackElo?.toString() ?? '', {
      placeholder: 'Optional',
      inputMode: 'numeric',
    });
    const suggestions = datalistSuggestions(
      panel,
      playerChoices.map(choice => choice.name),
      'save-game-players',
    );
    if (suggestions) {
      whiteName.input.setAttribute('list', suggestions.id);
      blackName.input.setAttribute('list', suggestions.id);
    }
    // The player association is separate from the recorded PGN name: an
    // opponent can stay unassigned, or be linked without renaming.
    const playerSelect = (color: 'white' | 'black', current?: string | null) => {
      const wrapper = document.createElement('label');
      wrapper.className = 'cm-field cm-field--compact';
      wrapper.textContent = color === 'white' ? 'White player' : 'Black player';
      const select = document.createElement('select');
      select.className = 'cm-input';
      select.dataset.field = `${color}-player`;
      const none = document.createElement('option');
      none.value = '';
      none.textContent = 'Unassigned';
      select.append(none);
      for (const choice of playerChoices) {
        const option = document.createElement('option');
        option.value = choice.id;
        option.textContent = choice.name;
        select.append(option);
      }
      select.value = current && playerChoices.some(c => c.id === current) ? current : '';
      wrapper.append(select);
      return { field: wrapper, select };
    };
    const whitePlayer = playerSelect('white', defaults.whitePlayerId);
    const blackPlayer = playerSelect('black', defaults.blackPlayerId);
    const whiteGroup = pairField(whiteName, whiteElo);
    const blackGroup = pairField(blackName, blackElo);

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

    const date = field('Date', 'date', defaults.date || todayGameDate(), {
      placeholder: 'YYYY.MM.DD',
    });
    const event = field('Event', 'event', defaults.event);
    const eventSuggestions = datalistSuggestions(panel, eventNames, 'save-game-events');
    if (eventSuggestions) event.input.setAttribute('list', eventSuggestions.id);

    const folderField = document.createElement('div');
    folderField.className = 'cm-field';
    const folderLabel = document.createElement('span');
    folderLabel.textContent = 'Folders';
    const folderTree = document.createElement('div');
    folderTree.className = 'hierarchy-picker folder-picker';
    folderTree.dataset.field = 'folder';
    const folder = renderFolderPicker(folderTree, tree, {
      providerId: defaults.providerId,
      collectionIds: defaults.collectionIds,
    });
    folderField.append(folderLabel, folderTree);

    const commentsField = document.createElement('label');
    commentsField.className = 'cm-field';
    commentsField.textContent = 'Comments';
    const comments = document.createElement('textarea');
    comments.className = 'cm-input';
    comments.rows = 3;
    comments.dataset.field = 'comments';
    comments.placeholder = 'Optional game notes';
    comments.value = defaults.comments ?? '';
    commentsField.appendChild(comments);

    const error = document.createElement('p');
    error.className = 'cm-error';
    error.dataset.field = 'save-error';
    error.hidden = true;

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
      whiteGroup,
      whitePlayer.field,
      blackGroup,
      blackPlayer.field,
      resultField,
      date.field,
      event.field,
      folderField,
      commentsField,
      error,
      actions,
    );

    let detach: () => void;
    const done = (value: GameSaveValues | null): void => {
      detach();
      overlay.remove();
      resolve(value);
    };
    const fail = (message: string): void => {
      error.textContent = message;
      error.hidden = false;
    };
    detach = onEscape(() => done(null));
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () => {
      error.hidden = true;
      const whiteRating = parseRating(whiteElo.input.value);
      if ('error' in whiteRating) return fail(`White rating: ${whiteRating.error}`);
      const blackRating = parseRating(blackElo.input.value);
      if ('error' in blackRating) return fail(`Black rating: ${blackRating.error}`);
      const dateValue = date.input.value.trim();
      if (!validGameDate(dateValue, defaults.date)) {
        return fail('Date must be a real date in YYYY.MM.DD format, or empty.');
      }
      const selection: FolderSelection | null = folder.value();
      if (!selection?.providerId) {
        return fail('Choose a folder. If the list is empty, create one in Games first.');
      }
      done({
        // An unnamed side stays absent (null): Unknown is a display label,
        // never a player identity.
        whiteName: whiteName.input.value.trim() || null,
        blackName: blackName.input.value.trim() || null,
        whitePlayerId: whitePlayer.select.value || null,
        blackPlayerId: blackPlayer.select.value || null,
        whiteElo: whiteRating.value,
        blackElo: blackRating.value,
        result: result.value,
        date: dateValue,
        event: event.input.value.trim(),
        comments: comments.value.trim(),
        providerId: selection.providerId,
        collectionIds: selection.collectionIds,
      });
    });
    save.focus();
  });
}

function pairField(
  name: { field: HTMLElement },
  rating: { field: HTMLElement },
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'cm-field-pair';
  name.field.classList.add('cm-field-pair__name');
  rating.field.classList.add('cm-field-pair__rating');
  wrapper.append(name.field, rating.field);
  return wrapper;
}

let suggestionSeq = 0;

/**
 * Known values as a native datalist. The fields stay ordinary text inputs, so
 * a brand-new value can still be typed freely; the shared list only offers
 * what the library already contains while typing.
 */
function datalistSuggestions(
  panel: HTMLElement,
  values: readonly string[],
  idPrefix: string,
): HTMLDataListElement | null {
  const unique = [...new Set(values.map(value => value.trim()).filter(Boolean))];
  if (unique.length === 0) return null;
  unique.sort((a, b) => a.localeCompare(b));
  const list = document.createElement('datalist');
  list.id = `${idPrefix}-${++suggestionSeq}`;
  for (const value of unique) {
    const option = document.createElement('option');
    option.value = value;
    list.append(option);
  }
  panel.append(list);
  return list;
}

function field(
  label: string,
  name: string,
  value: string,
  options: { placeholder?: string; inputMode?: 'numeric' } = {},
): { field: HTMLElement; input: HTMLInputElement } {
  const wrapper = document.createElement('label');
  wrapper.className = 'cm-field';
  wrapper.textContent = label;
  const input = document.createElement('input');
  input.className = 'cm-input';
  input.type = 'text';
  input.dataset.field = name;
  input.value = value;
  if (options.placeholder) input.placeholder = options.placeholder;
  if (options.inputMode) input.inputMode = options.inputMode;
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
