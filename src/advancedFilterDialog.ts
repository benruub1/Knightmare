// Advanced filter builder dialog for the game library.
//
// Conditions are rows of field / operator / value, all AND-combined (the
// backend group shape already allows adding OR later). The field schema comes
// from the backend (`db_filter_schema`), so labels, operators and options are
// not duplicated here; this module owns the operator labels, the dynamic value
// inputs, client-side validation (the backend re-validates), the entity
// autocomplete (reusing the player index) and the text autocomplete (reusing
// `db_game_column_values`).
import { dialogShell } from './dialogs';
import { matchesPlayerSearch } from './playerSearch';
import type { FilterFieldDef, GameQuery, LibraryApi, Player } from './libraryDb';

export interface AdvancedCondition {
  field: string;
  operator: string;
  value: unknown;
}

export const OPERATOR_LABELS: Record<string, string> = {
  is: 'Is',
  isNot: 'Is not',
  contains: 'Contains',
  notContains: 'Does not contain',
  startsWith: 'Starts with',
  endsWith: 'Ends with',
  isEmpty: 'Is empty',
  isNotEmpty: 'Is not empty',
  equals: 'Equals',
  notEquals: 'Does not equal',
  greaterThan: 'Greater than',
  greaterThanOrEqual: 'Greater than or equal to',
  lessThan: 'Less than',
  lessThanOrEqual: 'Less than or equal to',
  between: 'Between',
  isEven: 'Is even',
  isOdd: 'Is odd',
  divisibleBy: 'Is divisible by',
  notDivisibleBy: 'Is not divisible by',
  on: 'On',
  before: 'Before',
  after: 'After',
  isOneOf: 'Is one of',
  isNotOneOf: 'Is not one of',
  isTrue: 'Is true',
  isFalse: 'Is false',
};

type InputShape = 'none' | 'single' | 'between' | 'list' | 'entity';

const NO_VALUE = new Set(['isEmpty', 'isNotEmpty', 'isEven', 'isOdd', 'isTrue', 'isFalse']);

export function inputShape(field: FilterFieldDef, operator: string): InputShape {
  if (NO_VALUE.has(operator)) return 'none';
  if (operator === 'between') return 'between';
  if (operator === 'isOneOf' || operator === 'isNotOneOf') return 'list';
  if (field.dataType === 'entity' && (operator === 'is' || operator === 'isNot')) return 'entity';
  return 'single';
}

const asInt = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  const text = String(value ?? '').trim();
  if (!/^-?\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
};

const isDate = (value: unknown): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(value ?? '').trim());

/** Client-side validation; the backend re-validates every condition. */
export function validateAdvancedCondition(
  fields: FilterFieldDef[],
  condition: AdvancedCondition,
): string | null {
  const field = fields.find(entry => entry.id === condition.field);
  if (!field) return 'Choose a field';
  if (!field.operators.includes(condition.operator)) return 'Choose a condition';
  const shape = inputShape(field, condition.operator);
  const value = condition.value;
  if (shape === 'none') return null;
  if (shape === 'between') {
    const range = (value ?? {}) as { from?: unknown; to?: unknown };
    if (field.dataType === 'date') {
      if (!isDate(range.from) || !isDate(range.to)) return 'Enter both dates';
      if (String(range.from) > String(range.to)) return 'The start date is after the end date';
      return null;
    }
    const from = asInt(range.from);
    const to = asInt(range.to);
    if (from === null || to === null) return 'Enter both numbers';
    if (from > to) return 'The minimum exceeds the maximum';
    return null;
  }
  if (shape === 'list') {
    return Array.isArray(value) && value.length > 0 ? null : 'Select at least one option';
  }
  if (shape === 'entity') {
    const entity = (value ?? {}) as { playerId?: string };
    return entity.playerId ? null : 'Select a player';
  }
  // single value
  switch (field.dataType) {
    case 'number': {
      const number = asInt(value);
      if (number === null) return 'Enter a whole number';
      if (condition.operator === 'divisibleBy' || condition.operator === 'notDivisibleBy') {
        if (number === 0) return 'The divisor cannot be zero';
      }
      return null;
    }
    case 'date':
      return isDate(value) ? null : 'Enter a date';
    case 'select':
      return value ? null : 'Select a value';
    default:
      return String(value ?? '').trim() ? null : 'Enter a value';
  }
}

/** Convert the editing value into the wire format for the backend. */
export function normalizeAdvancedCondition(
  fields: FilterFieldDef[],
  condition: AdvancedCondition,
): AdvancedCondition {
  const field = fields.find(entry => entry.id === condition.field);
  if (!field) return condition;
  const shape = inputShape(field, condition.operator);
  let value = condition.value;
  if (shape === 'none') value = null;
  else if (shape === 'between') {
    const range = (value ?? {}) as { from?: unknown; to?: unknown };
    value =
      field.dataType === 'date'
        ? { from: String(range.from ?? ''), to: String(range.to ?? '') }
        : { from: asInt(range.from), to: asInt(range.to) };
  } else if (shape === 'single' && field.dataType === 'number') {
    value = asInt(value);
  }
  return { field: condition.field, operator: condition.operator, value };
}

export interface AdvancedFilterDialogOptions {
  initial: AdvancedCondition[];
  /** Compact read-only descriptions of the active basic filters. */
  basicFilters: string[];
  players: Player[];
  api: Pick<LibraryApi, 'columnValues'>;
  /** Base library query for autocomplete scoping. */
  query: GameQuery;
  /** Debounced match count for the current draft (optional). */
  previewCount?: (conditions: AdvancedCondition[]) => Promise<number>;
}

interface Draft extends AdvancedCondition {
  error?: string;
  /** The user interacted with this row (or it came from an applied filter),
   *  so it is validated rather than treated as an empty placeholder. */
  touched?: boolean;
}

/** Resolve to the applied conditions ([] = cleared) or null on cancel. */
export function advancedFilterDialog(
  fields: FilterFieldDef[],
  options: AdvancedFilterDialogOptions,
): Promise<AdvancedCondition[] | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    panel.classList.add('advanced-filter-dialog');
    panel.setAttribute('aria-label', 'Advanced filters');
    const heading = document.createElement('h3');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Advanced filters';
    const subtitle = document.createElement('p');
    subtitle.className = 'cm-dialog-note';
    subtitle.textContent = 'Define conditions for the games you want to find.';

    const basic = document.createElement('details');
    basic.className = 'advanced-filter__basic';
    const basicSummary = document.createElement('summary');
    basicSummary.textContent = `Also applied (${options.basicFilters.length})`;
    basic.append(basicSummary);
    if (options.basicFilters.length) {
      const list = document.createElement('ul');
      for (const text of options.basicFilters) {
        const item = document.createElement('li');
        item.textContent = text;
        list.append(item);
      }
      basic.append(list);
    } else {
      const note = document.createElement('p');
      note.className = 'cm-hint';
      note.textContent = 'No basic filters applied.';
      basic.append(note);
    }

    const tableHead = document.createElement('div');
    tableHead.className = 'advanced-filter__head';
    tableHead.setAttribute('aria-hidden', 'true');
    for (const label of ['Game information', 'Condition', 'Value']) {
      const span = document.createElement('span');
      span.textContent = label;
      tableHead.append(span);
    }

    const rowsHost = document.createElement('div');
    rowsHost.className = 'advanced-filter__rows';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'advanced-filter__add cm-btn';
    addBtn.dataset.action = 'advanced-add';
    addBtn.textContent = '+';
    addBtn.title = 'Add condition';
    addBtn.setAttribute('aria-label', 'Add condition');

    const preview = document.createElement('p');
    preview.className = 'advanced-filter__preview';
    preview.setAttribute('aria-live', 'polite');

    const blankDraft = (): Draft => {
      const field = fields[0]!;
      return { field: field.id, operator: field.operators[0]!, value: undefined };
    };
    let previewSeq = 0;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let drafts: Draft[] = options.initial.length
      ? options.initial.map(condition => ({ ...condition, touched: true }))
      : [blankDraft()];

    const schedulePreview = (): void => {
      if (!options.previewCount) return;
      clearTimeout(previewTimer);
      const seq = ++previewSeq;
      previewTimer = setTimeout(() => {
        const invalid = drafts.some(draft => validateAdvancedCondition(fields, draft) !== null);
        if (invalid || drafts.length === 0) {
          if (seq === previewSeq) preview.textContent = '';
          return;
        }
        options
          .previewCount!(drafts.map(draft => normalizeAdvancedCondition(fields, draft)))
          .then(total => {
            if (seq !== previewSeq) return;
            preview.textContent = `Matching games: ${total}`;
          })
          .catch(() => {
            if (seq === previewSeq) preview.textContent = '';
          });
      }, 400);
    };

    const render = (): void => {
      rowsHost.replaceChildren();
      tableHead.hidden = drafts.length === 0;
      drafts.forEach((draft, index) => {
        rowsHost.append(renderRow(draft, index));
      });
      schedulePreview();
    };

    const renderRow = (draft: Draft, index: number): HTMLElement => {
      const field = fields.find(entry => entry.id === draft.field) ?? fields[0];
      const rowEl = document.createElement('div');
      rowEl.className = 'advanced-filter__row';
      rowEl.dataset.index = String(index);

      const fieldSelect = document.createElement('select');
      fieldSelect.className = 'cm-input advanced-filter__field';
      fieldSelect.setAttribute('aria-label', 'Game information');
      for (const def of fields) {
        const option = document.createElement('option');
        option.value = def.id;
        option.textContent = def.label;
        fieldSelect.append(option);
      }
      fieldSelect.value = field.id;

      const operatorSelect = document.createElement('select');
      operatorSelect.className = 'cm-input advanced-filter__operator';
      operatorSelect.setAttribute('aria-label', 'Condition');
      for (const operator of field.operators) {
        const option = document.createElement('option');
        option.value = operator;
        option.textContent = OPERATOR_LABELS[operator] ?? operator;
        operatorSelect.append(option);
      }
      operatorSelect.value = draft.operator;

      const valueHost = document.createElement('div');
      valueHost.className = 'advanced-filter__value';

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'advanced-filter__remove';
      remove.setAttribute('aria-label', 'Remove condition');
      remove.textContent = '✕';
      remove.addEventListener('click', () => {
        drafts.splice(index, 1);
        render();
      });

      const errorEl = document.createElement('p');
      errorEl.className = 'advanced-filter__error cm-error';
      errorEl.hidden = true;
      const valueChanged = (value: unknown): void => {
        draft.value = value;
        draft.touched = true;
        draft.error = undefined;
        errorEl.hidden = true;
        schedulePreview();
      };

      fieldSelect.addEventListener('change', () => {
        const next = fields.find(entry => entry.id === fieldSelect.value)!;
        draft.field = next.id;
        draft.operator = next.operators[0]!;
        draft.value = undefined;
        draft.touched = true;
        draft.error = undefined;
        render();
      });
      operatorSelect.addEventListener('change', () => {
        const before = inputShape(field, draft.operator);
        draft.operator = operatorSelect.value;
        if (inputShape(field, draft.operator) !== before) draft.value = undefined;
        draft.touched = true;
        draft.error = undefined;
        render();
      });

      rowEl.append(fieldSelect, operatorSelect, valueHost, remove, errorEl);
      renderValueInput(valueHost, field, draft, valueChanged);
      if (draft.error) {
        errorEl.textContent = draft.error;
        errorEl.hidden = false;
      }
      return rowEl;
    };

    const renderValueInput = (
      host: HTMLElement,
      field: FilterFieldDef,
      draft: Draft,
      onChange: (value: unknown) => void,
    ): void => {
      host.replaceChildren();
      const shape = inputShape(field, draft.operator);
      if (shape === 'none') {
        const note = document.createElement('span');
        note.className = 'cm-hint';
        note.textContent = 'No value needed';
        host.append(note);
        return;
      }
      if (shape === 'between') {
        const range = (draft.value ?? {}) as { from?: unknown; to?: unknown };
        const type = field.dataType === 'date' ? 'date' : 'text';
        const from = document.createElement('input');
        from.className = 'cm-input advanced-filter__from';
        from.type = type;
        if (type === 'text') from.inputMode = 'numeric';
        from.placeholder = 'From';
        from.setAttribute('aria-label', `${field.label} from`);
        from.value = String(range.from ?? '');
        const to = document.createElement('input');
        to.className = 'cm-input advanced-filter__to';
        to.type = type;
        if (type === 'text') to.inputMode = 'numeric';
        to.placeholder = 'To';
        to.setAttribute('aria-label', `${field.label} to`);
        to.value = String(range.to ?? '');
        const update = (): void =>
          onChange({
            from: from.value,
            to: to.value,
          });
        from.addEventListener('input', update);
        to.addEventListener('input', update);
        host.append(from, document.createTextNode('–'), to);
        return;
      }
      if (shape === 'list') {
        const select = document.createElement('select');
        select.multiple = true;
        select.className = 'cm-input advanced-filter__list';
        select.setAttribute('aria-label', `${field.label} values`);
        const chosen = new Set(Array.isArray(draft.value) ? (draft.value as string[]) : []);
        for (const option of field.options) {
          const item = document.createElement('option');
          item.value = option;
          item.textContent = option;
          item.selected = chosen.has(option);
          select.append(item);
        }
        select.addEventListener('change', () =>
          onChange([...select.selectedOptions].map(option => option.value)),
        );
        host.append(select);
        return;
      }
      if (shape === 'entity') {
        const entity = (draft.value ?? {}) as { playerId?: string; name?: string };
        const input = document.createElement('input');
        input.className = 'cm-input advanced-filter__entity';
        input.type = 'text';
        input.autocomplete = 'off';
        input.placeholder = 'Player name';
        input.value = entity.name ?? '';
        const list = document.createElement('ul');
        list.className = 'advanced-filter__suggestions';
        list.setAttribute('role', 'listbox');
        list.hidden = true;
        const renderSuggestions = (): void => {
          const matches = options.players
            .filter(player => matchesPlayerSearch(player.name, input.value))
            .slice(0, 50);
          list.replaceChildren();
          for (const player of matches) {
            const item = document.createElement('li');
            item.className = 'advanced-filter__suggestion';
            item.setAttribute('role', 'option');
            item.textContent = player.name;
            item.addEventListener('mousedown', event => event.preventDefault());
            item.addEventListener('click', () => {
              input.value = player.name;
              onChange({ playerId: player.id, name: player.name });
              list.hidden = true;
            });
            list.append(item);
          }
          list.hidden = matches.length === 0;
        };
        input.addEventListener('focus', renderSuggestions);
        input.addEventListener('input', () => {
          // Typing invalidates a previous selection: the stored value must
          // always be a real entity id from the list.
          onChange(null);
          renderSuggestions();
        });
        input.addEventListener('blur', () => window.setTimeout(() => (list.hidden = true), 120));
        host.append(input, list);
        return;
      }
      // single
      const isSelect = field.dataType === 'select';
      if (isSelect) {
        const select = document.createElement('select');
        select.className = 'cm-input advanced-filter__single';
        select.setAttribute('aria-label', field.label);
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = 'Choose…';
        select.append(blank);
        for (const option of field.options) {
          const item = document.createElement('option');
          item.value = option;
          item.textContent = option;
          select.append(item);
        }
        select.value = String(draft.value ?? '');
        select.addEventListener('change', () => onChange(select.value));
        host.append(select);
        return;
      }
      const input = document.createElement('input');
      input.className = 'cm-input advanced-filter__single';
      input.type = field.dataType === 'date' ? 'date' : 'text';
      if (field.dataType === 'number') input.inputMode = 'numeric';
      input.placeholder = field.dataType === 'date' ? 'YYYY.MM.DD' : 'Value';
      input.setAttribute('aria-label', field.label);
      input.value = String(draft.value ?? '');
      input.addEventListener('input', () => onChange(input.value));
      host.append(input);
      if (field.autocomplete && field.dataType === 'text') {
        const list = document.createElement('ul');
        list.className = 'advanced-filter__suggestions';
        list.setAttribute('role', 'listbox');
        list.hidden = true;
        host.append(list);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let seq = 0;
        const load = (): void => {
          const mine = ++seq;
          void options.api
            .columnValues({
              column: field.autocomplete!,
              search: input.value.trim() || null,
              query: options.query,
            })
            .then(values => {
              if (mine !== seq) return;
              list.replaceChildren();
              for (const value of values) {
                const item = document.createElement('li');
                item.className = 'advanced-filter__suggestion';
                item.setAttribute('role', 'option');
                item.textContent = value;
                item.addEventListener('mousedown', event => event.preventDefault());
                item.addEventListener('click', () => {
                  input.value = value;
                  onChange(value);
                  list.hidden = true;
                });
                list.append(item);
              }
              list.hidden = values.length === 0;
            })
            .catch(() => {
              if (mine === seq) list.hidden = true;
            });
        };
        input.addEventListener('focus', load);
        input.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(load, 200);
        });
        input.addEventListener('blur', () => window.setTimeout(() => (list.hidden = true), 120));
      }
    };

    const actions = document.createElement('div');
    actions.className = 'cm-actions advanced-filter__actions';
    const clearAll = document.createElement('button');
    clearAll.type = 'button';
    clearAll.className = 'cm-btn';
    clearAll.dataset.action = 'advanced-clear';
    clearAll.textContent = 'Clear advanced filters';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'advanced-cancel';
    cancel.textContent = 'Cancel';
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'cm-btn cm-btn--primary';
    apply.dataset.action = 'advanced-apply';
    apply.textContent = 'Apply filters';
    actions.append(clearAll, cancel, apply);

    panel.append(heading, subtitle, basic, tableHead, rowsHost, addBtn, preview, actions);

    const addDraft = (): void => {
      drafts.push(blankDraft());
      render();
    };
    addBtn.addEventListener('click', addDraft);
    clearAll.addEventListener('click', () => {
      // Reset to the same state as opening the dialog: one blank input row.
      drafts = [blankDraft()];
      render();
    });
    const close = (value: AdvancedCondition[] | null): void => {
      clearTimeout(previewTimer);
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    cancel.addEventListener('click', () => close(null));
    apply.addEventListener('click', () => {
      // Untouched placeholder rows carry no condition and are ignored.
      const active = drafts.filter(
        draft => draft.touched || (draft.value !== undefined && draft.value !== null),
      );
      let invalid = false;
      drafts = active.map(draft => {
        const error = validateAdvancedCondition(fields, draft) ?? undefined;
        if (error) invalid = true;
        return { ...draft, error };
      });
      if (invalid) {
        render();
        return;
      }
      close(drafts.map(draft => normalizeAdvancedCondition(fields, draft)));
    });
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close(null);
    };
    document.addEventListener('keydown', onKey, true);
    render();
    addBtn.focus();
  });
}
