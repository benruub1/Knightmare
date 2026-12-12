// Standalone Engine / Explorer / Theory selector: compact, order-preserving,
// stateful, and independent of the explorer panel it used to live in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { createArrowLayerSelector } from '../src/arrowLayerSelector';
import type { ArrowLayerState } from '../src/boardArrows';

const setup = (): HTMLElement => {
  const dom = new JSDOM('<!doctype html><div data-arrow-selector></div>');
  return dom.window.document.querySelector<HTMLElement>('[data-arrow-selector]')!;
};

const options = (root: HTMLElement): HTMLButtonElement[] => [
  ...root.querySelectorAll<HTMLButtonElement>('.arrow-layer-selector__option'),
];

test('renders Engine, Explorer and Theory in one horizontal group', () => {
  const root = setup();
  createArrowLayerSelector(root);

  assert.equal(root.classList.contains('arrow-layer-selector'), true);
  assert.equal(root.getAttribute('role'), 'group');
  assert.deepEqual(
    options(root).map(button => button.textContent),
    ['Engine', 'Explorer', 'Theory'],
  );
  assert.deepEqual(
    options(root).map(button => button.dataset.arrowLayer),
    ['engine', 'explorer', 'theory'],
  );
});

test('default layers match the board defaults', () => {
  const root = setup();
  createArrowLayerSelector(root);
  assert.deepEqual(
    options(root).map(button => button.getAttribute('aria-pressed')),
    ['true', 'true', 'false'],
  );
});

test('initial and clicked state are reflected and reported', () => {
  const root = setup();
  const changes: ArrowLayerState[] = [];
  const initial: Partial<ArrowLayerState> = { engine: false, theory: true };
  const selector = createArrowLayerSelector(root, {
    initial,
    onChange: layers => changes.push(layers),
  });

  assert.deepEqual(
    options(root).map(button => button.getAttribute('aria-pressed')),
    ['false', 'true', 'true'],
  );

  options(root)[0]!.click();
  assert.equal(options(root)[0]!.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(selector.layers, { engine: true, explorer: true, theory: true });
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { engine: true, explorer: true, theory: true });

  options(root)[1]!.click();
  assert.deepEqual(selector.layers, { engine: true, explorer: false, theory: true });
});

test('setLayers updates the pressed state without firing onChange', () => {
  const root = setup();
  let calls = 0;
  const selector = createArrowLayerSelector(root, { onChange: () => (calls += 1) });

  selector.setLayers({ engine: false, theory: true });
  assert.deepEqual(
    options(root).map(button => button.getAttribute('aria-pressed')),
    ['false', 'true', 'true'],
  );
  assert.equal(calls, 0);
});

test('the layout-editor template forces Theory and its settings affordance on', () => {
  const root = setup();
  let opens = 0;
  const changes: ArrowLayerState[] = [];
  const selector = createArrowLayerSelector(root, {
    initial: { theory: false },
    onSettings: () => (opens += 1),
    onChange: layers => changes.push(layers),
  });
  const theory = root.querySelector<HTMLButtonElement>('[data-arrow-layer="theory"]')!;
  const group = root.querySelector<HTMLElement>('.arrow-layer-selector__group')!;

  selector.setTemplate(true);
  assert.equal(theory.getAttribute('aria-pressed'), 'true');
  assert.equal(group.dataset.active, 'true');
  assert.equal(selector.layers.theory, false, 'the real layer selection is untouched');

  theory.click();
  root.querySelector<HTMLButtonElement>('.arrow-layer-selector__settings')!.click();
  assert.equal(selector.layers.theory, false);
  assert.equal(changes.length, 0, 'template controls are inert');
  assert.equal(opens, 0);

  selector.setTemplate(false);
  assert.equal(theory.getAttribute('aria-pressed'), 'false');
  assert.equal(group.dataset.active, 'false');
});

test('re-creating the selector replaces its content instead of duplicating it', () => {
  const root = setup();
  const first = createArrowLayerSelector(root);
  first.destroy();
  assert.equal(options(root).length, 0);

  createArrowLayerSelector(root);
  assert.equal(options(root).length, 3);
});

test('Theory settings live inside the Theory bubble and only while it is active', () => {
  const root = setup();
  let opens = 0;
  const changes: ArrowLayerState[] = [];
  createArrowLayerSelector(root, {
    initial: { theory: false },
    onSettings: () => (opens += 1),
    onChange: layers => changes.push(layers),
  });

  const group = root.querySelector<HTMLElement>('.arrow-layer-selector__group')!;
  assert.ok(group, 'the Theory toggle is wrapped in a group bubble');
  assert.equal(group.dataset.arrowGroup, 'theory');
  assert.equal(group.dataset.active, 'false', 'inactive Theory hides its settings');
  // The toggle and its settings icon are siblings inside the same group, so
  // the settings button is not a separate control after the row.
  const theory = group.querySelector<HTMLButtonElement>('[data-arrow-layer="theory"]')!;
  const settings = group.querySelector<HTMLButtonElement>('.arrow-layer-selector__settings')!;
  assert.equal(theory.parentElement, group);
  assert.equal(settings.parentElement, group);
  assert.equal(
    root.querySelectorAll(':scope > .arrow-layer-selector__settings').length,
    0,
    'no standalone settings button outside the bubble',
  );

  theory.click();
  assert.equal(group.dataset.active, 'true');
  assert.equal(changes.length, 1);

  settings.click();
  assert.equal(opens, 1, 'clicking settings opens the study picker');
  assert.equal(changes.length, 1, 'clicking settings must not toggle the Theory layer');
  assert.equal(theory.getAttribute('aria-pressed'), 'true');
});

test('the Theory settings icon is visually part of the bubble, without a separator', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const settingsRule = css.match(/\.arrow-layer-selector__settings\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(settingsRule, /border-left/, 'no | separator between Theory and its icon');
  assert.match(settingsRule, /display:\s*none/, 'hidden while the bubble is inactive');
  const activeRule =
    css.match(
      /\.arrow-layer-selector__group\[data-active='true'\]\s+\.arrow-layer-selector__settings\s*\{([^}]*)\}/,
    )?.[1] ?? '';
  assert.match(activeRule, /display:\s*inline-block/);
});
