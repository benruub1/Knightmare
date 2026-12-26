// Generic controls for the five UCI option types.
//
// Each factory receives the option exactly as the engine announced it and
// returns a DOM element. There is deliberately no engine-specific branch: an
// unfamiliar engine renders through the same switch as Stockfish or Lc0.

import type { UciOption } from '../engineConfigRepository';

export interface OptionControlHandlers {
  /** A new raw value was entered. Return false when it is not valid (yet). */
  onValueChange: (raw: string) => boolean;
  /** A button option was activated. */
  onButtonAction: () => void;
}

export interface OptionControlContext {
  option: UciOption;
  /** Current value, or null for buttons. */
  value: string | null;
  /** DOM id the option card's label points at. */
  id: string;
  handlers: OptionControlHandlers;
}

export function createOptionControl(doc: Document, context: OptionControlContext): HTMLElement {
  switch (context.option.type) {
    case 'spin':
      return spinOption(doc, context, context.option);
    case 'check':
      return checkOption(doc, context);
    case 'combo':
      return comboOption(doc, context, context.option);
    case 'string':
      return stringOption(doc, context, context.option);
    case 'button':
      return buttonOption(doc, context);
  }
}

const control = (doc: Document, className = 'engine-option__control'): HTMLDivElement => {
  const element = doc.createElement('div');
  element.className = className;
  return element;
};

const markValidity = (input: HTMLElement, valid: boolean): void => {
  input.classList.toggle('is-invalid', !valid);
  input.setAttribute('aria-invalid', String(!valid));
};

function spinOption(
  doc: Document,
  context: OptionControlContext,
  option: Extract<UciOption, { type: 'spin' }>,
): HTMLElement {
  const wrap = control(doc);
  const input = doc.createElement('input');
  input.type = 'number';
  input.id = context.id;
  input.className = 'engine-option__input';
  input.min = String(option.min);
  input.max = String(option.max);
  input.step = '1';
  input.value = context.value ?? String(option.default);

  const commit = (): void => markValidity(input, context.handlers.onValueChange(input.value));
  input.addEventListener('input', commit);
  input.addEventListener('blur', () => {
    // Never let a half-typed or out-of-range number stick: clamp on leave,
    // but do not fight the user while they are still typing.
    const raw = input.value.trim();
    if (raw === '' || !Number.isFinite(Number(raw))) {
      input.value = context.value ?? String(option.default);
    } else {
      const clamped = Math.min(option.max, Math.max(option.min, Math.round(Number(raw))));
      input.value = String(clamped);
    }
    commit();
  });

  wrap.append(input);
  return wrap;
}

function checkOption(doc: Document, context: OptionControlContext): HTMLElement {
  const wrap = control(doc);
  const label = doc.createElement('label');
  label.className = 'engine-option__check';
  const input = doc.createElement('input');
  input.type = 'checkbox';
  input.id = context.id;
  input.checked = (context.value ?? 'false') === 'true';
  const text = doc.createElement('span');
  text.textContent = input.checked ? 'Enabled' : 'Disabled';
  input.addEventListener('change', () => {
    text.textContent = input.checked ? 'Enabled' : 'Disabled';
    context.handlers.onValueChange(input.checked ? 'true' : 'false');
  });
  label.append(input, text);
  wrap.append(label);
  return wrap;
}

function comboOption(
  doc: Document,
  context: OptionControlContext,
  option: Extract<UciOption, { type: 'combo' }>,
): HTMLElement {
  const wrap = control(doc);
  const select = doc.createElement('select');
  select.id = context.id;
  select.className = 'engine-option__select';
  const choices = [...option.vars];
  // A default the engine forgot to list is still a legal current value.
  if (!choices.includes(option.default)) choices.unshift(option.default);
  for (const choice of choices) {
    const item = doc.createElement('option');
    item.value = choice;
    item.textContent = choice === '' ? '(empty)' : choice;
    select.append(item);
  }
  select.value = context.value ?? option.default;
  select.addEventListener('change', () => {
    context.handlers.onValueChange(select.value);
  });
  wrap.append(select);
  return wrap;
}

function stringOption(
  doc: Document,
  context: OptionControlContext,
  option: Extract<UciOption, { type: 'string' }>,
): HTMLElement {
  const wrap = control(doc);
  const input = doc.createElement('input');
  input.type = 'text';
  input.id = context.id;
  input.className = 'engine-option__input';
  input.spellcheck = false;
  input.value = context.value ?? option.default;
  input.addEventListener('input', () => {
    markValidity(input, context.handlers.onValueChange(input.value));
  });
  wrap.append(input);
  return wrap;
}

function buttonOption(doc: Document, context: OptionControlContext): HTMLElement {
  const wrap = control(doc);
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'settings__button engine-option__button';
  button.dataset.optionAction = '';
  button.textContent = 'Run';
  button.addEventListener('click', context.handlers.onButtonAction);
  wrap.append(button);
  return wrap;
}
