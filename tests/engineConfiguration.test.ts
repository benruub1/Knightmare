// engineConfiguration/*: the generic, engine-agnostic configuration screen.
//
// Everything here is driven by the announced UCI schema. The tests use a
// Stockfish-like and an Lc0-like set of options through the same code path to
// prove no engine identity influences the generated controls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { EngineConfig, UciOption } from '../src/engineConfigRepository';
import {
  applySystemLimits,
  normalizeOptionValue,
  optionSummary,
  systemCapForOption,
  type EngineOptionSchema,
} from '../src/engineConfiguration/types';
import { EngineConfigurationStore } from '../src/engineConfiguration/state';
import { createOptionControl } from '../src/engineConfiguration/controls';
import {
  renderEngineConfiguration,
  renderEngineConfigurationError,
  renderEngineConfigurationLoading,
  openEngineConfigurationDialog,
} from '../src/engineConfiguration/view';
import {
  clampHashOptionValue,
  resolveQuickSettings,
} from '../src/engineConfiguration/quickSettings';
import {
  columnCountForWidth,
  computeEngineOptionLayout,
} from '../src/engineConfiguration/layout';

const engine = (patch: Partial<EngineConfig> = {}): EngineConfig => ({
  id: 'e1',
  displayName: 'TestFish',
  executablePath: '/opt/testfish',
  detectedName: 'TestFish 19',
  detectedVersion: '19',
  detectedAuthor: 'Test Author',
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const OPTIONS: UciOption[] = [
  { name: 'Threads', type: 'spin', default: 1, min: 1, max: 8 },
  { name: 'Hash', type: 'spin', default: 16, min: 1, max: 1024 },
  { name: 'Ponder', type: 'check', default: false },
  { name: 'Backend', type: 'combo', default: 'cpu', vars: ['cpu', 'gpu'] },
  { name: 'SyzygyPath', type: 'string', default: '' },
  { name: 'Clear Hash', type: 'button' },
];

const schema = (options: UciOption[] = OPTIONS): EngineOptionSchema => ({
  path: '/opt/testfish',
  name: 'TestFish 19',
  author: 'Test Author',
  version: '19',
  options,
  savedValues: {},
  activeValues: {},
});

const valueOf = (option: UciOption): string | null =>
  option.type === 'button' ? null : String(option.default);

const setup = () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="config"></div></body></html>');
  const document = dom.window.document;
  const container = document.querySelector<HTMLElement>('#config')!;
  const store = new EngineConfigurationStore();
  const closes = { count: 0 };
  const navigation = {
    onClose: () => {
      closes.count += 1;
    },
  };
  return { dom, document, container, store, navigation, closes };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

// ------------------------------------------------------------ value model

test('normalizes raw values against the announced schema', () => {
  const spin = OPTIONS[0]!;
  assert.equal(normalizeOptionValue(spin, ' 4 '), '4');
  assert.equal(normalizeOptionValue(spin, '0'), null, 'below min');
  assert.equal(normalizeOptionValue(spin, '9'), null, 'above max');
  assert.equal(normalizeOptionValue(spin, '2.5'), null, 'not an integer');
  assert.equal(normalizeOptionValue(spin, 'many'), null, 'not a number');

  const check = OPTIONS[2]!;
  assert.equal(normalizeOptionValue(check, 'true'), 'true');
  assert.equal(normalizeOptionValue(check, 'false'), 'false');
  assert.equal(normalizeOptionValue(check, 'yes'), null);

  const combo = OPTIONS[3]!;
  assert.equal(normalizeOptionValue(combo, 'gpu'), 'gpu');
  assert.equal(normalizeOptionValue(combo, 'npu'), null);
  const unlistedDefault: UciOption = { name: 'Mode', type: 'combo', default: 'auto', vars: ['fast'] };
  assert.equal(normalizeOptionValue(unlistedDefault, 'auto'), 'auto');

  const text = OPTIONS[4]!;
  assert.equal(normalizeOptionValue(text, '/nets/syzygy'), '/nets/syzygy');
  assert.equal(normalizeOptionValue(text, 'a\nb'), null, 'control characters are rejected');

  const button = OPTIONS[5]!;
  assert.equal(normalizeOptionValue(button, 'anything'), null);
});

test('option summaries describe defaults, ranges and choices', () => {
  assert.equal(optionSummary(OPTIONS[0]!), 'Default 1 · Range 1–8');
  assert.equal(optionSummary(OPTIONS[2]!), 'Default disabled');
  assert.equal(optionSummary(OPTIONS[3]!), 'Default cpu · 2 choices');
  assert.equal(optionSummary(OPTIONS[4]!), 'Default (empty)');
  assert.equal(optionSummary(OPTIONS[5]!), 'Action');
});

// ------------------------------------------------------------ session store

test('the session store seeds defaults, tracks edits and resets', () => {
  const store = new EngineConfigurationStore();
  const session = store.open('e1', OPTIONS);
  assert.equal(store.value(session, OPTIONS[0]!), '1');
  assert.equal(store.modifiedCount(session), 0);

  assert.equal(store.setValue(session, OPTIONS[0]!, '4'), true);
  assert.equal(store.value(session, OPTIONS[0]!), '4');
  assert.equal(store.modifiedCount(session), 1);

  assert.equal(store.setValue(session, OPTIONS[0]!, '99'), false, 'invalid values are not stored');
  assert.equal(store.value(session, OPTIONS[0]!), '4');

  store.reset(session);
  assert.equal(store.value(session, OPTIONS[0]!), '1');
  assert.equal(store.modifiedCount(session), 0);
});

test('schema changes keep compatible edits and drop incompatible ones', () => {
  const store = new EngineConfigurationStore();
  let session = store.open('e1', OPTIONS);
  store.setValue(session, OPTIONS[0]!, '4'); // Threads
  store.setValue(session, OPTIONS[3]!, 'gpu'); // Backend
  store.queueButton(session, OPTIONS[5]!);

  // Re-opening with the same schema keeps everything.
  session = store.open('e1', OPTIONS);
  assert.equal(store.value(session, OPTIONS[0]!), '4');
  assert.equal(store.value(session, OPTIONS[3]!), 'gpu');
  assert.equal(session.pendingActions.size, 1);

  // The engine now caps Threads at 2 and no longer lists gpu: both edits are
  // out of range and fall back to the new defaults; the button is gone.
  const narrowed: UciOption[] = [
    { name: 'Threads', type: 'spin', default: 1, min: 1, max: 2 },
    { name: 'Backend', type: 'combo', default: 'cpu', vars: ['cpu'] },
  ];
  session = store.open('e1', narrowed);
  assert.equal(store.value(session, narrowed[0]!), '1');
  assert.equal(store.value(session, narrowed[1]!), 'cpu');
  assert.equal(session.pendingActions.size, 0);

  // A type change also resets the edit.
  store.setValue(session, narrowed[0]!, '2');
  session = store.open('e1', [{ name: 'Threads', type: 'string', default: 'auto' }]);
  assert.equal(store.value(session, session.options[0]!), 'auto');
});

test('engines are isolated and button actions queue only for buttons', () => {
  const store = new EngineConfigurationStore();
  const a = store.open('e1', OPTIONS);
  const b = store.open('e2', OPTIONS);
  store.setValue(a, OPTIONS[0]!, '4');
  assert.equal(store.value(b, OPTIONS[0]!), '1');

  store.queueButton(a, OPTIONS[5]!);
  store.queueButton(a, OPTIONS[0]!);
  assert.deepEqual([...a.pendingActions], ['Clear Hash']);
});

// ----------------------------------------------------------------- controls

test('every UCI type renders its generic control', () => {
  const { document } = setup();
  const context = (option: UciOption) => ({
    option,
    value: valueOf(option),
    id: 'option',
    handlers: { onValueChange: () => true, onButtonAction: () => undefined },
  });

  const spin = createOptionControl(document, context(OPTIONS[0]!));
  assert.equal(spin.querySelector('input')?.type, 'number');
  assert.equal(spin.querySelector('input')?.min, '1');
  assert.equal(spin.querySelector('input')?.max, '8');

  const check = createOptionControl(document, context(OPTIONS[2]!));
  assert.equal(check.querySelector('input')?.type, 'checkbox');

  const combo = createOptionControl(document, context(OPTIONS[3]!));
  assert.equal(combo.querySelector('select')?.options.length, 2);

  const text = createOptionControl(document, context(OPTIONS[4]!));
  assert.equal(text.querySelector('input')?.type, 'text');

  const button = createOptionControl(document, context(OPTIONS[5]!));
  assert.ok(button.querySelector('button'));
});

test('spin controls reject invalid input and clamp on blur', () => {
  const { dom, document } = setup();
  const accepted: string[] = [];
  const wrap = createOptionControl(document, {
    option: OPTIONS[0]!,
    value: '1',
    id: 'threads',
    handlers: {
      onValueChange: raw => {
        const ok = /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 8;
        if (ok) accepted.push(raw);
        return ok;
      },
      onButtonAction: () => undefined,
    },
  });
  const input = wrap.querySelector('input')!;
  input.value = '99';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.equal(input.classList.contains('is-invalid'), true);

  input.dispatchEvent(new dom.window.Event('blur'));
  assert.equal(input.value, '8', 'out-of-range values are clamped on blur');
  assert.equal(input.classList.contains('is-invalid'), false);
  assert.deepEqual(accepted, ['8']);
});

test('check, combo, string and button controls report through their handlers', () => {
  const { dom, document } = setup();
  const seen: string[] = [];

  const check = createOptionControl(document, {
    option: OPTIONS[2]!,
    value: 'false',
    id: 'ponder',
    handlers: { onValueChange: raw => (seen.push(raw), true), onButtonAction: () => undefined },
  });
  const checkbox = check.querySelector('input')!;
  checkbox.checked = true;
  checkbox.dispatchEvent(new dom.window.Event('change'));
  assert.equal(checkbox.checked, true);
  assert.deepEqual(seen, ['true']);

  const combo = createOptionControl(document, {
    option: { name: 'Mode', type: 'combo', default: 'auto', vars: ['fast'] },
    value: null,
    id: 'mode',
    handlers: { onValueChange: raw => (seen.push(raw), true), onButtonAction: () => undefined },
  });
  const select = combo.querySelector('select')!;
  assert.deepEqual([...select.options].map(item => item.value), ['auto', 'fast']);
  select.value = 'fast';
  select.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual(seen, ['true', 'fast']);

  const text = createOptionControl(document, {
    option: OPTIONS[4]!,
    value: '',
    id: 'syzygy',
    handlers: { onValueChange: raw => (seen.push(raw), true), onButtonAction: () => undefined },
  });
  const input = text.querySelector('input')!;
  input.value = '/nets/syzygy';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.deepEqual(seen, ['true', 'fast', '/nets/syzygy']);

  let ran = 0;
  const button = createOptionControl(document, {
    option: OPTIONS[5]!,
    value: null,
    id: 'clear',
    handlers: { onValueChange: () => true, onButtonAction: () => (ran += 1) },
  });
  button.querySelector('button')!.click();
  assert.equal(ran, 1);
});

// --------------------------------------------------------------------- view

test('the configuration view renders every option as a generic card', async () => {
  const { dom, container, store, navigation, closes } = setup();
  renderEngineConfiguration(container, engine(), schema(), store, navigation);

  const cards = [...container.querySelectorAll<HTMLElement>('.engine-option')];
  assert.equal(cards.length, OPTIONS.length);
  assert.deepEqual(cards.map(card => card.dataset.optionType), [
    'spin',
    'spin',
    'check',
    'combo',
    'string',
    'button',
  ]);
  assert.match(container.textContent ?? '', /Threads/);
  assert.match(container.textContent ?? '', /Default 1 · Range 1–8/);
  const summary = (): string =>
    container.querySelector<HTMLElement>('[data-engine-config-summary]')!.textContent ?? '';
  assert.match(summary(), /6 options · 0 modified/);

  // Editing a spin updates the dirty marker and the summary.
  const threads = container.querySelector<HTMLElement>('[data-option-name="Threads"]')!;
  const input = threads.querySelector<HTMLInputElement>('input[type="number"]')!;
  input.value = '4';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.equal(threads.classList.contains('is-modified'), true);
  assert.match(summary(), /1 modified/);

  // Invalid input is flagged and never stored.
  input.value = '99';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.equal(input.classList.contains('is-invalid'), true);
  assert.match(summary(), /1 modified/);

  // Button options queue an action instead of a value.
  container.querySelector<HTMLElement>('[data-option-name="Clear Hash"] button')!.click();
  assert.match(summary(), /1 queued/);

  // Reset clears the session edits and repaints from the schema.
  container.querySelector<HTMLButtonElement>('[data-engine-config-reset]')!.click();
  await settle();
  assert.match(summary(), /0 modified/);
  assert.doesNotMatch(summary(), /pending/);

  container.querySelector<HTMLButtonElement>('[data-engine-config-close]')!.click();
  assert.equal(closes.count, 1);
});

test('there is no search filter; the grid lays out every option', () => {
  const { container, store, navigation } = setup();
  renderEngineConfiguration(container, engine(), schema(), store, navigation, {
    availableWidth: 1400,
  });
  assert.equal(
    container.querySelector('[data-engine-config-filter]'),
    null,
    'the configuration window has no search bar',
  );
  const list = container.querySelector<HTMLElement>('[data-engine-config-list]')!;
  // Six options at five columns wide: two rows per column, so three columns
  // are occupied (2,2,2) and the height is the minimum possible two rows.
  assert.equal(list.dataset.engineConfigColumns, '3');
  assert.equal(list.dataset.engineConfigRows, '2');
  assert.equal(list.dataset.engineConfigColumnSizes, '2,2,2');
  assert.equal(container.querySelectorAll('.engine-option:not([hidden])').length, OPTIONS.length);
});

test('system limits cap engine maxima at this machine', () => {
  const limits = { logicalCpus: 16, totalRamMb: 32768, gpuMemoryMb: 8192 };
  const spin = (name: string, max: number, def = 1): UciOption => ({
    name,
    type: 'spin',
    default: def,
    min: 0,
    max,
  });

  assert.equal(systemCapForOption(spin('Threads', 1024), limits), 16);
  assert.equal(systemCapForOption(spin('Hash', 33554432), limits), 2048, 'safe hash cap');
  assert.equal(systemCapForOption(spin('RamLimitMb', 128000), limits), 32768);
  assert.equal(systemCapForOption(spin('GPU Memory MB', 65536), limits), 8192);
  assert.equal(systemCapForOption(spin('MultiPV', 256), limits), null, 'unrelated spins uncapped');
  assert.equal(
    systemCapForOption(spin('GPU Memory MB', 65536), { ...limits, gpuMemoryMb: null }),
    null,
    'unknown GPU memory means no cap',
  );

  const effective = applySystemLimits(
    [spin('Threads', 1024), spin('Threads', 8), spin('Hash', 33554432), spin('MultiPV', 256)],
    limits,
  );
  assert.equal(effective[0]!.type === 'spin' && effective[0]!.max, 16);
  assert.equal(effective[1]!.type === 'spin' && effective[1]!.max, 8, 'engine max wins when lower');
  assert.equal(effective[2]!.type === 'spin' && effective[2]!.max, 2048);
  assert.equal(effective[3]!.type === 'spin' && effective[3]!.max, 256);

  const clamped = applySystemLimits([spin('Threads', 1024, 999)], limits);
  assert.equal(
    clamped[0]!.type === 'spin' && clamped[0]!.default,
    16,
    'an out-of-reach default clamps to the system max',
  );
});

test('saved values seed controls and pending-apply is shown', () => {
  const { container, store, navigation } = setup();
  renderEngineConfiguration(
    container,
    engine(),
    {
      ...schema(),
      savedValues: { Threads: '4', Hash: '99999', Gone: 'x' },
      activeValues: { Threads: '2' },
    },
    store,
    navigation,
  );
  const threads = container.querySelector<HTMLElement>('[data-option-name="Threads"]')!;
  assert.equal(threads.querySelector<HTMLInputElement>('input[type="number"]')!.value, '4');
  const hash = container.querySelector<HTMLElement>('[data-option-name="Hash"]')!;
  assert.equal(
    hash.querySelector<HTMLInputElement>('input[type="number"]')!.value,
    '16',
    'an out-of-range saved value is not seeded (its DB row is retained)',
  );
  assert.equal(threads.classList.contains('is-pending'), true, 'saved 4 vs active 2');
  assert.match(threads.textContent ?? '', /modified/);
  assert.doesNotMatch(threads.textContent ?? '', /not applied/);
  const session = store.get('e1')!;
  assert.equal(session.values.has('Hash'), false);
  assert.equal(session.values.has('Gone'), false);
  assert.equal(
    container.querySelector<HTMLElement>('[data-engine-config-summary]')!.textContent,
    '6 options · 1 modified',
    'the summary is only options + modified (no “to apply” count)',
  );
});

test('edits persist debounced and flush on cleanup', async () => {
  const { dom, container, store, navigation } = setup();
  const requests: unknown[] = [];
  const handle = renderEngineConfiguration(container, engine(), schema(), store, navigation, {
    persistAndApply: async request => {
      requests.push(request);
      return { active: { Threads: '3' }, applied: true };
    },
  });
  const input = container.querySelector<HTMLInputElement>(
    '[data-option-name="Threads"] input[type="number"]',
  )!;
  input.value = '3';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.equal(requests.length, 0, 'persist is debounced, not immediate');

  handle.cleanup(); // closing the window flushes the pending edit
  await settle();
  assert.deepEqual(requests, [{ values: { Threads: '3' }, actions: [], reset: false }]);
  const threads = container.querySelector<HTMLElement>('[data-option-name="Threads"]')!;
  assert.equal(threads.classList.contains('is-pending'), false, 'active now matches');
});

test('button actions execute immediately when applied, else stay queued', async () => {
  for (const applied of [true, false]) {
    const { container, store, navigation } = setup();
    const requests: Array<{ actions: string[] }> = [];
    renderEngineConfiguration(container, engine(), schema(), store, navigation, {
      persistAndApply: async request => {
        requests.push(request);
        return { active: {}, applied };
      },
    });
    container.querySelector<HTMLElement>('[data-option-name="Clear Hash"] button')!.click();
    await settle();
    assert.deepEqual(requests.map(r => r.actions), [['Clear Hash']]);
    assert.equal(
      store.get('e1')!.pendingActions.has('Clear Hash'),
      !applied,
      applied ? 'executed actions leave the queue' : 'unapplied actions stay queued',
    );
  }
});

test('quick settings resolve per engine with aliases and shared caps', () => {
  const limits = { logicalCpus: 16, totalRamMb: 32768, gpuMemoryMb: 8192 };
  const stockfish: EngineOptionSchema = {
    ...schema([
      { name: 'Threads', type: 'spin', default: 1, min: 1, max: 1024 },
      { name: 'Hash', type: 'spin', default: 16, min: 1, max: 33554432 },
      { name: 'MultiPV', type: 'spin', default: 1, min: 1, max: 256 },
      { name: 'Ponder', type: 'check', default: false },
    ]),
    savedValues: { Threads: '4' },
    activeValues: { Threads: '2' },
  };
  const resolved = resolveQuickSettings(stockfish, limits);
  assert.deepEqual(
    resolved.entries.map(entry => entry.definition.id),
    ['threads', 'hash', 'multiPv'],
  );
  assert.deepEqual(
    resolved.quickEntries.map(entry => entry.definition.id),
    ['threads', 'hash'],
    'quick section shows Threads+Hash; MultiPV stays bound to Multiple lines',
  );
  assert.equal(resolved.threadsSupported, true);
  assert.equal(resolved.hashSupported, true);
  const threads = resolved.entries[0]!;
  assert.equal(threads.value, '4', 'saved value wins');
  assert.equal(threads.activeValue, '2', 'active value reported separately');
  assert.equal(
    threads.option.type === 'spin' && threads.option.max,
    16,
    'same system cap as the extensive window, not the engine’s 1024',
  );

  const lc0: EngineOptionSchema = {
    ...schema([
      { name: 'Threads', type: 'spin', default: 0, min: 0, max: 128 },
      { name: 'NNCacheSize', type: 'spin', default: 2000000, min: 0, max: 999999999 },
      { name: 'MultiPV', type: 'spin', default: 1, min: 1, max: 500 },
      { name: 'MinibatchSize', type: 'spin', default: 0, min: 0, max: 1024 },
      { name: 'RamLimitMb', type: 'spin', default: 0, min: 0, max: 100_000_000 },
      { name: 'WeightsFile', type: 'string', default: '<autodiscover>' },
    ]),
  };
  const lc0Resolved = resolveQuickSettings(lc0, limits);
  assert.deepEqual(
    lc0Resolved.quickEntries.map(entry => entry.definition.id),
    ['threads', 'hash', 'nnCache', 'minibatch'],
  );
  assert.equal(lc0Resolved.hashSupported, true, 'Lc0 exposes RamLimitMb as its hash setting');
  assert.equal(lc0Resolved.hashOptionName, 'RamLimitMb');
  assert.equal(lc0Resolved.multiPvOptionName, 'MultiPV');
  const lc0Hash = lc0Resolved.entries.find(entry => entry.definition.id === 'hash')!;
  assert.equal(lc0Hash.option.name, 'RamLimitMb');
  assert.equal(
    lc0Hash.option.type === 'spin' && lc0Hash.option.max,
    32768,
    'system total RAM wins over the engine’s 100000000 MB maximum',
  );
  assert.equal(lc0Hash.option.type === 'spin' && lc0Hash.option.min, 0);
  assert.equal(lc0Hash.value, '0', 'Lc0 default RamLimitMb=0 is preserved');

  const lc0LowerEngineMax = resolveQuickSettings(
    {
      ...lc0,
      options: lc0.options.map(option =>
        option.name === 'RamLimitMb' && option.type === 'spin'
          ? { ...option, max: 4096 }
          : option,
      ),
    },
    limits,
  );
  const clampedHash = lc0LowerEngineMax.entries.find(entry => entry.definition.id === 'hash')!;
  assert.equal(
    clampedHash.option.type === 'spin' && clampedHash.option.max,
    4096,
    'the engine max wins when it is lower than the system limit',
  );
  assert.equal(clampHashOptionValue('RamLimitMb', 0, limits), 0);
  assert.equal(clampHashOptionValue('RamLimitMb', 99999, limits), 32768);
  assert.equal(clampHashOptionValue('Hash', 4096, limits), 2048);

  const aliasEngine: EngineOptionSchema = {
    ...schema([{ name: 'HashSize', type: 'spin', default: 16, min: 1, max: 1024 }]),
  };
  const aliasResolved = resolveQuickSettings(aliasEngine, limits);
  assert.equal(aliasResolved.hashSupported, true);
  assert.equal(aliasResolved.hashOptionName, 'HashSize');
});

test('the view shows system-limited ranges and says so', () => {
  const { container, store, navigation } = setup();
  renderEngineConfiguration(container, engine(), schema(), store, navigation, {
    availableWidth: 1400,
    systemLimits: { logicalCpus: 4, totalRamMb: 16384, gpuMemoryMb: 8192 },
  });
  const threads = container.querySelector<HTMLElement>('[data-option-name="Threads"]')!;
  const input = threads.querySelector<HTMLInputElement>('input[type="number"]')!;
  assert.equal(input.max, '4', '2-option engine max 8 limited to 4 logical CPUs');
  assert.match(threads.textContent ?? '', /Range 1–4/);
  assert.match(threads.textContent ?? '', /limited by this system/);

  const hash = container.querySelector<HTMLElement>('[data-option-name="Hash"]')!;
  assert.match(hash.textContent ?? '', /Range 1–1024/, 'engine max below the system cap stays');
  assert.doesNotMatch(hash.textContent ?? '', /limited by this system/);
});

test('empty, loading and error states are explicit', () => {
  const { container, store, navigation } = setup();

  renderEngineConfigurationLoading(container, engine(), navigation);
  assert.equal(
    container.querySelector<HTMLElement>('[data-engine-config-status]')!.dataset.engineConfigStatus,
    'loading',
  );

  let retried = 0;
  renderEngineConfigurationError(container, engine(), 'spawn failed', {
    onClose: navigation.onClose,
    onRetry: () => {
      retried += 1;
    },
  });
  const status = container.querySelector<HTMLElement>('[data-engine-config-status]')!;
  assert.equal(status.dataset.engineConfigStatus, 'error');
  assert.match(status.textContent ?? '', /spawn failed/);
  container.querySelector<HTMLButtonElement>('[data-engine-config-retry]')!.click();
  assert.equal(retried, 1);

  renderEngineConfiguration(container, engine(), schema([]), store, navigation);
  assert.match(container.textContent ?? '', /announced no configuration options/);
});

// ------------------------------------------------------------------- layout

test('column counts follow the available width', () => {
  assert.equal(columnCountForWidth(1400, 23), 5);
  assert.equal(columnCountForWidth(1000, 23), 4);
  assert.equal(columnCountForWidth(600, 23), 2);
  assert.equal(columnCountForWidth(300, 23), 1);
  assert.equal(columnCountForWidth(0, 23), 1, 'unmeasured width falls back to one column');
  assert.equal(columnCountForWidth(1400, 0), 0);
  assert.equal(columnCountForWidth(1400, 3), 3, 'never more columns than options');
});

test('options distribute column-major with a short last column', () => {
  assert.deepEqual(computeEngineOptionLayout(23, 1400), {
    columns: 5,
    rowsPerColumn: 5,
    columnSizes: [5, 5, 5, 5, 3],
  });
  assert.deepEqual(computeEngineOptionLayout(20, 1400).columnSizes, [4, 4, 4, 4, 4]);
  assert.deepEqual(computeEngineOptionLayout(1, 1400), {
    columns: 1,
    rowsPerColumn: 1,
    columnSizes: [1],
  });
  assert.deepEqual(computeEngineOptionLayout(0, 1400), {
    columns: 0,
    rowsPerColumn: 0,
    columnSizes: [],
  });
});

test('twenty-three options render as five rows across five columns', () => {
  const { container, store, navigation } = setup();
  const many: UciOption[] = Array.from({ length: 23 }, (_, index) => ({
    name: `Option ${index + 1}`,
    type: 'spin',
    default: 1,
    min: 0,
    max: 9,
  }));
  renderEngineConfiguration(container, engine(), schema(many), store, navigation, {
    availableWidth: 1400,
  });
  const list = container.querySelector<HTMLElement>('[data-engine-config-list]')!;
  assert.equal(list.dataset.engineConfigColumns, '5');
  assert.equal(list.dataset.engineConfigRows, '5');
  assert.equal(list.dataset.engineConfigColumnSizes, '5,5,5,5,3');
  assert.equal(list.style.gridTemplateRows, 'repeat(5, auto)');
  assert.equal(container.querySelectorAll('.engine-option').length, 23);
});

test('resizing reflows the same control nodes without losing edits', () => {
  const { dom, container, store, navigation } = setup();
  let width = 1400;
  const handle = renderEngineConfiguration(container, engine(), schema(), store, navigation, {
    availableWidth: () => width,
  });
  const list = container.querySelector<HTMLElement>('[data-engine-config-list]')!;
  const input = container.querySelector<HTMLInputElement>(
    '[data-option-name="Threads"] input[type="number"]',
  )!;
  input.value = '99';
  input.dispatchEvent(new dom.window.Event('input'));
  assert.equal(input.classList.contains('is-invalid'), true);

  width = 300;
  handle.refreshLayout();
  assert.equal(list.dataset.engineConfigRows, '6', 'one column at phone width');
  assert.equal(
    container.querySelector('[data-option-name="Threads"] input[type="number"]'),
    input,
    'the same DOM node survives the reflow',
  );
  assert.equal(input.value, '99');
  assert.equal(input.classList.contains('is-invalid'), true);

  width = 1400;
  handle.refreshLayout();
  assert.equal(list.dataset.engineConfigRows, '2');
  handle.cleanup();
});

// -------------------------------------------------------------------- dialog

const tick = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

test('the configuration dialog opens in a window and closes cleanly', async () => {
  const { dom, document, store } = setup();
  (globalThis as Record<string, unknown>).document = document;
  let closes = 0;
  const dialog = openEngineConfigurationDialog({
    engine: engine(),
    loadSchema: async () => schema(),
    store,
    onClose: () => {
      closes += 1;
    },
  });
  await tick();
  assert.ok(document.querySelector('.engine-config-dialog'), 'a modal window opened');
  assert.equal(
    document.documentElement.classList.contains('engine-config-scroll-lock'),
    true,
    'background scrolling is locked while the window is open',
  );
  assert.equal(document.querySelectorAll('.engine-option').length, OPTIONS.length);

  dialog.panel.querySelector<HTMLButtonElement>('[data-engine-config-close]')!.click();
  assert.equal(document.querySelector('.engine-config-dialog'), null);
  assert.equal(
    document.documentElement.classList.contains('engine-config-scroll-lock'),
    false,
    'the scroll lock releases on close',
  );
  assert.equal(dialog.overlay.isConnected, false);
  assert.equal(closes, 1);

  // Escape closes too, and closing twice is harmless.
  const again = openEngineConfigurationDialog({
    engine: engine(),
    loadSchema: async () => schema(),
    store,
  });
  await tick();
  document.dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
  assert.equal(document.querySelector('.engine-config-dialog'), null);
  again.close();
});

test('a late discovery response never repaints a closed dialog', async () => {
  const { document, store } = setup();
  (globalThis as Record<string, unknown>).document = document;
  let release = (): void => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const dialog = openEngineConfigurationDialog({
    engine: engine(),
    loadSchema: async () => {
      await gate;
      return schema();
    },
    store,
  });
  await tick();
  dialog.close();

  release();
  await tick();
  assert.equal(document.querySelector('.engine-config-dialog'), null);
  assert.equal(document.querySelectorAll('.engine-option').length, 0);
});

