// settingsView.ts: the Settings sections, the lila theme/piece pickers and
// the two-way binding between controls and preferences.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { DEFAULT_PREFERENCES, PIECE_SETS, type AppPreferences } from '../src/prefs';
import { initSettingsView } from '../src/settingsView';
import { createDefaultPages } from '../src/layout/layoutModel';
import type {
  EngineConfig,
  EngineConfigInput,
  EngineConfigUpdate,
} from '../src/engineConfigRepository';
import type { EngineOptionSchema } from '../src/engineConfiguration/types';

const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');

const setup = (initial: AppPreferences = DEFAULT_PREFERENCES) => {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const document = dom.window.document;
  const root = document.querySelector<HTMLElement>('.settings');
  assert.ok(root, 'index.html must carry the settings view');
  const calls: Array<Partial<AppPreferences>> = [];
  let fullscreenCalls: boolean[] = [];
  let resets = 0;
  const view = initSettingsView(
    root,
    {
      onChange: patch => calls.push(patch),
      onFullscreen: on => fullscreenCalls.push(on),
      onReset: () => {
        resets += 1;
      },
    },
    initial,
  );
  return {
    dom,
    document,
    root,
    view,
    calls,
    get fullscreenCalls() {
      return fullscreenCalls;
    },
    get resets() {
      return resets;
    },
  };
};

test('the section menu offers Board first and Board is selected', () => {
  const { root } = setup();
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')];
  assert.deepEqual(
    tabs.map(tab => tab.dataset.settingsTab),
    ['board', 'display', 'analysis', 'engines', 'gameplay', 'sound', 'other', 'support', 'acknowledgements'],
  );
  assert.equal(tabs[0]!.getAttribute('aria-selected'), 'true');
  assert.ok(tabs[0]!.classList.contains('active'));
  for (const tab of tabs.slice(1)) assert.equal(tab.getAttribute('aria-selected'), 'false');

  const visible = [...root.querySelectorAll<HTMLElement>('[data-settings-panel]')]
    .filter(panel => !panel.hidden)
    .map(panel => panel.dataset.settingsPanel);
  assert.deepEqual(visible, ['board']);
});

test('every lila theme and piece set is rendered with its preview', () => {
  const { root } = setup();
  const themes = [...root.querySelectorAll<HTMLButtonElement>('.board-theme')];
  const sets = [...root.querySelectorAll<HTMLButtonElement>('.piece-set')];

  assert.equal(themes.length, 25);
  assert.equal(sets.length, PIECE_SETS.length);
  assert.equal(themes.filter(theme => theme.getAttribute('aria-pressed') === 'true').length, 1);
  assert.equal(sets.filter(set => set.getAttribute('aria-pressed') === 'true').length, 1);

  const brown = themes.find(theme => theme.dataset.theme === 'brown')!;
  assert.match(brown.style.backgroundImage, /assets\/board\/brown\.png/);
  const cburnett = sets.find(set => set.dataset.pieces === 'cburnett')!;
  const preview = [...cburnett.querySelectorAll('img')];
  assert.equal(preview.length, 2, 'white and black pieces are previewed');
  assert.match(preview[0]!.src, /assets\/piece\/cburnett\/wN\.svg/);
  assert.match(preview[1]!.src, /assets\/piece\/cburnett\/bN\.svg/);
});

test('choosing a theme or a piece set reports the preference change', () => {
  const { root, calls } = setup();
  root.querySelector<HTMLButtonElement>('.board-theme[data-theme="wood4"]')!.click();
  root.querySelector<HTMLButtonElement>('.piece-set[data-pieces="merida"]')!.click();
  assert.deepEqual(calls, [{ boardTheme: 'wood4' }, { pieceSet: 'merida' }]);
});

test('clicking a section shows only its panel', () => {
  const { root } = setup();
  root.querySelector<HTMLButtonElement>('[data-settings-tab="sound"]')!.click();
  const panels = [...root.querySelectorAll<HTMLElement>('[data-settings-panel]')];
  for (const panel of panels) {
    assert.equal(panel.hidden, panel.dataset.settingsPanel !== 'sound', `${panel.dataset.settingsPanel} panel`);
  }
  assert.equal(
    root.querySelector('[data-settings-tab="sound"]')!.getAttribute('aria-selected'),
    'true',
  );
  assert.equal(
    root.querySelector('[data-settings-tab="board"]')!.getAttribute('aria-selected'),
    'false',
  );
});

test('arrow keys move between sections', () => {
  const { root, document } = setup();
  const board = root.querySelector<HTMLButtonElement>('[data-settings-tab="board"]')!;
  board.dispatchEvent(new document.defaultView!.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(
    root.querySelector('[data-settings-tab="display"]')!.getAttribute('aria-selected'),
    'true',
  );
  const display = root.querySelector<HTMLButtonElement>('[data-settings-tab="display"]')!;
  display.dispatchEvent(new document.defaultView!.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  assert.equal(
    root.querySelector('[data-settings-tab="board"]')!.getAttribute('aria-selected'),
    'true',
  );

  board.dispatchEvent(new document.defaultView!.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  assert.equal(
    root.querySelector('[data-settings-tab="acknowledgements"]')!.getAttribute('aria-selected'),
    'true',
  );
});

test('Support & Feedback links to the donation page and the issue tracker', () => {
  const { root } = setup();
  const tab = root.querySelector<HTMLButtonElement>('[data-settings-tab="support"]')!;
  assert.equal(tab.querySelector('svg'), null, 'the section carries no heart icon');

  const panel = root.querySelector<HTMLElement>('[data-settings-panel="support"]')!;
  assert.equal(panel.querySelector('svg'), null, 'the panel carries no heart icon');
  assert.equal(panel.hidden, true);
  tab.click();
  assert.equal(panel.hidden, false);

  const text = panel.textContent?.replace(/\s+/g, ' ') ?? '';
  assert.match(text, /Enjoying Knightmare\?/);
  assert.match(text, /Knightmare is free to use, and I'd like to keep it that way\./);
  assert.match(text, /Donations are completely optional\./);
  assert.match(text, /Found a problem or have an idea\?/);
  assert.match(text, /Whether you've donated or not, you're equally welcome to report bugs/);

  const links = [...panel.querySelectorAll<HTMLAnchorElement>('a[data-external-link]')];
  assert.deepEqual(
    links.map(link => [link.href, link.textContent?.trim()]),
    [
      ['https://ko-fi.com/benruub', 'Support Knightmare'],
      ['https://github.com/benruub1/Knightmare/issues', 'Report an issue'],
    ],
  );
  for (const link of links) {
    assert.equal(link.target, '_blank');
    assert.match(link.rel, /noopener/);
  }
});

test('Acknowledgements credits the projects and links the third-party notices', () => {
  const { root } = setup();
  const tab = root.querySelector<HTMLButtonElement>('[data-settings-tab="acknowledgements"]')!;
  assert.equal(
    [...root.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')].at(-1),
    tab,
    'Acknowledgements is the last section',
  );

  const panel = root.querySelector<HTMLElement>('[data-settings-panel="acknowledgements"]')!;
  assert.equal(panel.hidden, true);
  tab.click();
  assert.equal(panel.hidden, false);

  const text = panel.textContent?.replace(/\s+/g, ' ') ?? '';
  assert.match(text, /Lichess/);
  assert.match(text, /open-source code available/);
  assert.match(text, /application layout and chessboard interactions/);
  assert.match(text, /Chess\.com/);
  assert.match(text, /API access to retrieve played games/);
  assert.match(text, /OpeningTree/);
  assert.match(text, /inspiration and a reference for understanding API handling methods/);
  assert.match(text, /Lichess chess-openings/);
  assert.match(text, /CC0 1\.0/);
  assert.match(text, /source license has not yet been selected/);
  assert.match(text, /AGPL-3\.0-or-later/);
  assert.match(text, /chessops is used for chess rules and PGN handling/);
  assert.match(text, /Chessground is used for chessboard rendering and interactions/);

  const links = [...panel.querySelectorAll<HTMLAnchorElement>('a[data-external-link]')];
  assert.deepEqual(
    links.map(link => link.href),
    [
      'https://lichess.org/',
      'https://lichess.org/',
      'https://www.chess.com/',
      'https://github.com/lichess-org/chess-openings',
      'https://openingtree.com/',
      'https://github.com/benruub1/Knightmare/blob/main/THIRD_PARTY_NOTICES.md',
    ],
  );
  for (const link of links) {
    assert.equal(link.target, '_blank');
    assert.match(link.rel, /noopener/);
  }
});

test('checkbox and volume controls report preference changes', () => {
  const { root, calls } = setup();
  const coordinates = root.querySelector<HTMLInputElement>('[data-pref="coordinates"]')!;
  coordinates.checked = false;
  coordinates.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const showEvalNodes = root.querySelector<HTMLInputElement>('[data-pref="showEvalNodes"]')!;
  showEvalNodes.checked = true;
  showEvalNodes.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const twoDecimals = root.querySelector<HTMLInputElement>('[data-pref="twoDecimalEval"]')!;
  assert.equal(twoDecimals.checked, false, 'off by default');
  twoDecimals.checked = true;
  twoDecimals.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const clickSingle = root.querySelector<HTMLInputElement>('[data-pref="clickSingleLegalMove"]')!;
  clickSingle.checked = true;
  clickSingle.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const volume = root.querySelector<HTMLInputElement>('[data-pref="soundVolume"]')!;
  volume.value = '25';
  volume.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const capture = root.querySelector<HTMLInputElement>('[data-sound-volume="capture"]')!;
  capture.value = '40';
  capture.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  assert.deepEqual(calls, [
    { coordinates: false },
    { showEvalNodes: true },
    { twoDecimalEval: true },
    { clickSingleLegalMove: true },
    { soundVolume: 0.25 },
    { soundVolumes: { ...DEFAULT_PREFERENCES.soundVolumes, capture: 0.4 } },
  ]);
});

test('the full-screen switch, preview and reset buttons are wired', () => {
  const ctx = setup();
  const { root, document } = ctx;
  const fullscreen = root.querySelector<HTMLInputElement>('[data-fullscreen]')!;
  fullscreen.checked = true;
  fullscreen.dispatchEvent(new document.defaultView!.Event('change', { bubbles: true }));
  assert.deepEqual(ctx.fullscreenCalls, [true]);

  const rows = [...root.querySelectorAll<HTMLElement>('[data-sound-event]')];
  assert.deepEqual(
    rows.map(row => row.dataset.soundEvent),
    ['move', 'capture', 'castling', 'enPassant', 'promotion'],
    'every configurable event has a row',
  );
  for (const row of rows) {
    assert.ok(row.querySelector('[data-sound-choose]'), 'each event can choose a file');
    assert.ok(row.querySelector('[data-sound-clear]'), 'each event can return to the default');
    assert.ok(row.querySelector('[data-sound-test]'), 'each event can be tested');
    assert.ok(row.querySelector('input[type="file"]'), 'each event has a file input');
  }
  root.querySelector<HTMLButtonElement>('[data-settings-reset]')!.click();
  assert.equal(ctx.resets, 1);
});

test('update() mirrors preferences back into every control', () => {
  const { root, view } = setup();
  view.update({
    ...DEFAULT_PREFERENCES,
    boardTheme: 'purple-diag',
    pieceSet: 'merida',
    coordinates: false,
    evalBar: false,
    showEvalNodes: true,
    clickSingleLegalMove: true,
    fullscreen: true,
    soundVolume: 0.25,
    soundVolumes: { ...DEFAULT_PREFERENCES.soundVolumes, promotion: 0.3 },
    soundCustom: {
      ...DEFAULT_PREFERENCES.soundCustom,
      move: 'data:audio/ogg;base64,AAAA',
    },
  });

  const theme = root.querySelector<HTMLButtonElement>('.board-theme[data-theme="purple-diag"]')!;
  assert.equal(theme.getAttribute('aria-pressed'), 'true');
  assert.equal(
    root.querySelector('.board-theme[data-theme="brown"]')!.getAttribute('aria-pressed'),
    'false',
  );
  assert.equal(
    root.querySelector('.piece-set[data-pieces="merida"]')!.getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="coordinates"]')!.checked, false);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="evalBar"]')!.checked, false);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="showEvalNodes"]')!.checked, true);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="clickSingleLegalMove"]')!.checked, true);
  assert.equal(root.querySelector<HTMLInputElement>('[data-fullscreen]')!.checked, true);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="soundVolume"]')!.value, '25');
  assert.equal(root.querySelector('[data-sound-volume-label]')!.textContent, '25%');
  assert.equal(root.querySelector<HTMLInputElement>('[data-sound-volume="promotion"]')!.value, '30');
  assert.equal(root.querySelector('[data-sound-volume-value="promotion"]')!.textContent, '30%');
  assert.equal(root.querySelector('[data-sound-file-label="move"]')!.textContent, 'Custom');
  assert.equal(root.querySelector<HTMLButtonElement>('[data-sound-clear="move"]')!.hidden, false);
  assert.equal(root.querySelector('[data-sound-file-label="capture"]')!.textContent, 'Default');
  assert.equal(root.querySelector<HTMLButtonElement>('[data-sound-clear="capture"]')!.hidden, true);
  assert.equal(root.querySelector('[data-current-theme]')!.textContent, 'Purple Diag');
  assert.equal(root.querySelector('[data-current-pieces]')!.textContent, 'Merida');
});

test('the large board pickers start collapsed and show the current choice', () => {
  const { root } = setup();
  const themes = root.querySelector('[data-board-themes]')!.closest('details') as HTMLDetailsElement | null;
  const pieces = root.querySelector('[data-piece-sets]')!.closest('details') as HTMLDetailsElement | null;
  assert.ok(themes, 'Board colours is a disclosure');
  assert.ok(pieces, 'Chess pieces is a disclosure');
  assert.equal(themes.open, false, 'Board colours starts collapsed');
  assert.equal(pieces.open, false, 'Chess pieces starts collapsed');
  assert.equal(themes.querySelector('summary [data-current-theme]')!.textContent, 'Brown');
  assert.equal(pieces.querySelector('summary [data-current-pieces]')!.textContent, 'Cburnett');
});

test('the desktop shell grants the window full-screen permission', () => {
  const capabilities = JSON.parse(
    readFileSync(`${process.cwd()}/src-tauri/capabilities/default.json`, 'utf8'),
  ) as { permissions: string[] };
  assert.ok(
    capabilities.permissions.includes('core:window:allow-set-fullscreen'),
    'the Tauri window API must be allowed to enter full-screen',
  );
});

test('a remembered-panel switch is part of Other settings', () => {
  const { root } = setup();
  const remember = root.querySelector<HTMLInputElement>('[data-pref="rememberPanelOpen"]')!;
  assert.ok(remember.closest('[data-settings-panel="other"]'), 'lives under Other settings');
  assert.equal(remember.checked, true);
});

test('Analysis settings lists pages and delegates management actions', () => {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const document = dom.window.document;
  const root = document.querySelector<HTMLElement>('.settings')!;
  const state = createDefaultPages();
  const calls: string[] = [];
  const view = initSettingsView(
    root,
    {
      onChange: () => undefined,
      onFullscreen: () => undefined,
      onReset: () => undefined,
      templates: {
        getPages: () => state.pages,
        getDefaultPageId: () => state.defaultPageId,
        getCurrentPageId: () => 'analysis',
        create: kind => {
          calls.push(`create:${kind}`);
        },
        rename: id => {
          calls.push(`rename:${id}`);
        },
        remove: id => {
          calls.push(`remove:${id}`);
        },
        move: (id, toIndex) => {
          calls.push(`move:${id}:${toIndex}`);
        },
        editLayout: id => {
          calls.push(`edit:${id}`);
        },
      },
    },
    DEFAULT_PREFERENCES,
  );

  root.querySelector<HTMLButtonElement>('[data-settings-tab="analysis"]')!.click();
  assert.equal(root.querySelector<HTMLElement>('[data-settings-panel="analysis"]')!.hidden, false);

  const rows = [...root.querySelectorAll<HTMLElement>('.analysis-template')];
  assert.deepEqual(
    rows.map(row => row.dataset.templateId),
    ['analysis', 'study', 'editor'],
  );
  assert.ok(rows[0]!.classList.contains('is-default'));
  assert.ok(rows[0]!.classList.contains('is-current'));
  assert.match(rows[0]!.textContent ?? '', /Default/);
  assert.match(rows[0]!.textContent ?? '', /Permanent/);
  assert.match(rows[2]!.textContent ?? '', /Board editor/);

  const rowAt = (index: number): HTMLElement =>
    root.querySelectorAll<HTMLElement>('.analysis-template')[index]!;
  const action = (row: number, name: string): HTMLButtonElement =>
    rowAt(row).querySelector<HTMLButtonElement>(`[data-template-action="${name}"]`)!;
  assert.equal(action(0, 'delete').disabled, true, 'the permanent page cannot be deleted');
  assert.equal(action(1, 'delete').disabled, false, 'custom pages can be deleted');

  root.querySelector<HTMLButtonElement>('[data-template-new="editor"]')!.click();
  action(0, 'edit').click();
  action(0, 'rename').click();
  action(1, 'delete').click();

  assert.deepEqual(calls, [
    'create:editor',
    'edit:analysis',
    'rename:analysis',
    'remove:study',
  ]);

  // The returned updater repaints from the current provider state.
  state.pages[0]!.name = 'Renamed externally';
  view.updateTemplates();
  assert.equal(
    root.querySelector<HTMLElement>('.analysis-template__name')!.textContent,
    'Renamed externally',
  );
});

test('analysis pages expose a grip for drag and keyboard reordering', () => {
  const dom = new JSDOM(readFileSync(`${process.cwd()}/index.html`, 'utf8'), {
    url: 'http://localhost/',
  });
  const root = dom.window.document.querySelector<HTMLElement>('.settings')!;
  const state = createDefaultPages();
  const moved: Array<[string, number]> = [];
  initSettingsView(
    root,
    {
      onChange: () => undefined,
      onFullscreen: () => undefined,
      onReset: () => undefined,
      templates: {
        getPages: () => state.pages,
        getDefaultPageId: () => state.defaultPageId,
        getCurrentPageId: () => state.defaultPageId,
        create: () => undefined,
        rename: () => undefined,
        remove: () => undefined,
        move: (id, toIndex) => {
          moved.push([id, toIndex]);
        },
        editLayout: () => undefined,
      },
    },
    DEFAULT_PREFERENCES,
  );

  const grips = [...root.querySelectorAll<HTMLButtonElement>('.analysis-template__grip')];
  assert.equal(grips.length, state.pages.length);
  // Pointer drag, not HTML5 drag or click-to-move.
  assert.equal(grips.every(grip => !grip.draggable), true);
  assert.match(grips[0]!.getAttribute('aria-label') ?? '', /Reorder/);
  // The handle is the last item on each row, at its far right.
  const head = grips[0]!.parentElement!;
  assert.equal(head.className, 'analysis-template__head');
  assert.equal(head.lastElementChild, grips[0], 'the grip is the final child of the row');
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  const gripRule = css.match(/\.analysis-template__grip\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(gripRule, /margin-left:\s*auto/, 'the grip is pushed to the far right');

  grips[0]!.dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
  );
  assert.deepEqual(moved[0], ['analysis', 1]);

  const pointer = (element: EventTarget, type: string): void => {
    element.dispatchEvent(
      new dom.window.MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 4,
        clientY: 1,
      }),
    );
  };
  pointer(grips[0]!, 'pointerdown');
  const rows = [...root.querySelectorAll<HTMLElement>('.analysis-template')];
  pointer(dom.window, 'pointermove');
  assert.ok(
    dom.window.document.querySelector('.analysis-template--drag-ghost'),
    'a floating elevated copy follows the pointer',
  );
  assert.ok(
    root.querySelector('.analysis-template__placeholder'),
    'a placeholder marks the insertion point',
  );
  pointer(dom.window, 'pointerup');
  // jsdom gives every row a zero-sized rect, so the pointer drop falls back to
  // the end of the list regardless of how many default pages exist.
  assert.deepEqual(moved[1], ['analysis', state.pages.length - 1]);
  assert.equal(dom.window.document.querySelector('.analysis-template--drag-ghost'), null);
  assert.ok(rows.length >= 3);
});

// ------------------------------------------------ external UCI engines

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

const engineConfig = (patch: Partial<EngineConfig> = {}): EngineConfig => ({
  id: 'e1',
  displayName: 'TestFish',
  executablePath: '/opt/chess/testfish',
  detectedName: 'TestFish 19',
  detectedVersion: '19',
  detectedAuthor: 'Test Author',
  availabilityStatus: 'available',
  availabilityDetail: null,
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const setupEngines = (
  initial: EngineConfig[] = [engineConfig()],
  testError?: string,
  browse: () => Promise<string | null> = async () => '/picked/engine',
  optionsImpl?: (engine: EngineConfig) => Promise<EngineOptionSchema>,
) => {
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const document = dom.window.document;
  // confirmDialog() renders through the global document, as it does in the app.
  (globalThis as Record<string, unknown>).document = document;
  const root = document.querySelector<HTMLElement>('.settings')!;
  const list = [...initial];
  const calls: string[] = [];
  const selected = { id: 'stockfish-19' };
  const view = initSettingsView(
    root,
    {
      onChange: () => undefined,
      onFullscreen: () => undefined,
      onReset: () => undefined,
      engines: {
        list: async () => [...list],
        create: async (input: EngineConfigInput) => {
          calls.push(`create:${input.displayName}:${input.executablePath}`);
          const created = engineConfig({
            id: `e${list.length + 1}`,
            displayName: input.displayName,
            executablePath: input.executablePath,
          });
          list.push(created);
          return created;
        },
        update: async (input: EngineConfigUpdate) => {
          calls.push(`update:${input.id}:${input.displayName}:${input.executablePath}`);
          const index = list.findIndex(item => item.id === input.id);
          list[index] = { ...list[index]!, ...input };
          return list[index]!;
        },
        remove: async id => {
          calls.push(`remove:${id}`);
          const index = list.findIndex(item => item.id === id);
          if (index >= 0) list.splice(index, 1);
        },
        test: async path => {
          calls.push(`test:${path}`);
          if (testError) throw new Error(testError);
          return {
            name: 'TestFish 19',
            version: '19',
            author: 'Test Author',
            options: [
              { name: 'Threads', type: 'spin', default: 1, min: 1, max: 8 },
              { name: 'Ponder', type: 'check', default: false },
            ],
          };
        },
        options: async engineDef => {
          calls.push(`options:${engineDef.id}`);
          if (optionsImpl) return optionsImpl(engineDef);
          return {
            path: engineDef.executablePath,
            name: engineDef.detectedName,
            author: engineDef.detectedAuthor,
            version: engineDef.detectedVersion,
            options: [
              { name: 'Threads', type: 'spin', default: 1, min: 1, max: 8 },
              { name: 'Ponder', type: 'check', default: false },
              { name: 'Backend', type: 'combo', default: 'cpu', vars: ['cpu', 'gpu'] },
              { name: 'SyzygyPath', type: 'string', default: '' },
              { name: 'Clear Hash', type: 'button' },
            ],
            savedValues: {},
            activeValues: {},
          };
        },
        configure: async (engineDef, values, actions, reset) => {
          calls.push(
            `configure:${engineDef.id}:${JSON.stringify(values)}:${actions.join(',')}:${reset}`,
          );
          return {
            saved: values,
            active: {},
            applied: false,
            restarted: false,
            rejected: [],
            path: engineDef.executablePath,
            pathMatches: false,
          };
        },
        systemLimits: () => ({ logicalCpus: 4, totalRamMb: 16384, gpuMemoryMb: 8192 }),
        browse,
        select: async id => {
          calls.push(`select:${id}`);
          selected.id = id;
        },
        selectedEngineId: () => selected.id,
        onChanged: async () => {
          calls.push('changed');
        },
      },
    },
    DEFAULT_PREFERENCES,
  );
  return { dom, document, root, view, list, calls, selected };
};

test('Engines settings lists configured engines and can test/select them', async () => {
  const { root, calls, selected } = setupEngines();
  await flush();
  root.querySelector<HTMLButtonElement>('[data-settings-tab="engines"]')!.click();
  assert.equal(root.querySelector<HTMLElement>('[data-settings-panel="engines"]')!.hidden, false);

  const row = root.querySelector<HTMLElement>('.engine-row')!;
  assert.equal(row.dataset.engineId, 'e1');
  assert.match(row.textContent ?? '', /TestFish/);
  assert.match(row.textContent ?? '', /19/);
  assert.match(row.textContent ?? '', /Test Author/);
  assert.match(row.textContent ?? '', /\/opt\/chess\/testfish/);

  row.querySelector<HTMLButtonElement>('[data-engine-action="test"]')!.click();
  await flush();
  assert.deepEqual(calls.filter(call => call.startsWith('test:')), [
    'test:/opt/chess/testfish',
  ]);
  assert.match(
    row.querySelector<HTMLElement>('[data-engine-status]')!.textContent ?? '',
    /UCI handshake OK.*TestFish 19.*19.*Test Author/,
  );

  row.querySelector<HTMLButtonElement>('[data-engine-action="select"]')!.click();
  await flush();
  assert.equal(selected.id, 'configured:e1');
  assert.ok(calls.includes('select:configured:e1'));
});

test('Configure opens the configuration window over the engine list', async () => {
  const { document, root, calls } = setupEngines();
  root.hidden = false; // the fixture starts with Settings closed; jsdom cannot focus inside it
  await flush();
  root.querySelector<HTMLButtonElement>('[data-settings-tab="engines"]')!.click();
  const row = root.querySelector<HTMLElement>('.engine-row')!;
  const configure = row.querySelector<HTMLButtonElement>('[data-engine-action="configure"]')!;
  configure.click();
  await flush();

  assert.ok(calls.includes('options:e1'));
  const dialog = document.querySelector<HTMLElement>('.engine-config-dialog')!;
  assert.ok(dialog, 'a modal window opened');
  assert.equal(root.querySelector<HTMLElement>('[data-engine-list]')!.hidden, false,
    'the settings list stays in place behind the window');
  assert.deepEqual(
    [...dialog.querySelectorAll<HTMLElement>('.engine-option')].map(card => card.dataset.optionType),
    ['spin', 'check', 'combo', 'string', 'button'],
  );
  assert.equal(dialog.querySelector<HTMLInputElement>('[data-option-name="Threads"] input')!.max, '4',
    'the Threads range is capped at this system’s logical CPUs');
  assert.equal(dialog.querySelector('[data-engine-config-filter]'), null, 'no search bar');

  // Editing an option persists through the configure handler (debounced).
  const threadsInput = dialog.querySelector<HTMLInputElement>(
    '[data-option-name="Threads"] input[type="number"]',
  )!;
  threadsInput.value = '3';
  threadsInput.dispatchEvent(new document.defaultView!.Event('input'));
  await new Promise(resolve => setTimeout(resolve, 350));
  await flush();
  assert.ok(
    calls.includes('configure:e1:{"Threads":"3"}::false'),
    `expected a configure call, got: ${calls.join(' | ')}`,
  );

  dialog.querySelector<HTMLButtonElement>('[data-engine-config-close]')!.click();
  await flush();
  assert.equal(document.querySelector('.engine-config-dialog'), null);
  assert.equal(document.activeElement, configure, 'focus returns to the Configure button');
});

test('a late option response never reopens a closed configuration window', async () => {
  let release = (): void => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const { document, root } = setupEngines(
    [engineConfig()],
    undefined,
    async () => null,
    async engineDef => {
      await gate;
      return {
        path: engineDef.executablePath,
        name: engineDef.detectedName,
        author: engineDef.detectedAuthor,
        version: engineDef.detectedVersion,
        options: [{ name: 'Threads', type: 'spin', default: 1, min: 1, max: 8 }],
        savedValues: {},
        activeValues: {},
      };
    },
  );
  await flush();
  root.querySelector<HTMLButtonElement>('[data-settings-tab="engines"]')!.click();
  root.querySelector<HTMLButtonElement>('[data-engine-action="configure"]')!.click();
  await flush();

  const dialog = document.querySelector<HTMLElement>('.engine-config-dialog')!;
  assert.ok(dialog, 'the loading window is open');
  dialog.querySelector<HTMLButtonElement>('[data-engine-config-close]')!.click();

  release();
  await flush();
  assert.equal(document.querySelector('.engine-config-dialog'), null);
  assert.equal(document.querySelectorAll('.engine-option').length, 0);
});

test('Engines settings creates, edits and removes without deleting the file', async () => {
  const { root, calls, list } = setupEngines([]);
  await flush();
  const form = root.querySelector<HTMLFormElement>('[data-engine-form]')!;
  const name = root.querySelector<HTMLInputElement>('[data-engine-name]')!;
  const path = root.querySelector<HTMLInputElement>('[data-engine-path]')!;

  name.value = 'NewFish';
  path.value = '/opt/newfish';
  form.dispatchEvent(new root.ownerDocument.defaultView!.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  assert.ok(calls.includes('create:NewFish:/opt/newfish'));
  assert.equal(list.length, 1);
  assert.equal(name.value, '', 'the form resets after a successful add');

  const row = root.querySelector<HTMLElement>('.engine-row')!;
  row.querySelector<HTMLButtonElement>('[data-engine-action="edit"]')!.click();
  assert.equal(name.value, 'NewFish');
  assert.equal(path.value, '/opt/newfish');
  name.value = 'RenamedFish';
  path.value = '/opt/renamed';
  form.dispatchEvent(new root.ownerDocument.defaultView!.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
  assert.ok(calls.includes('update:e1:RenamedFish:/opt/renamed'));

  root.querySelector<HTMLButtonElement>('[data-engine-action="remove"]')!.click();
  await flush();
  const confirm = root.ownerDocument.querySelector<HTMLButtonElement>('.cm-btn--danger');
  assert.ok(confirm, 'removal asks for confirmation');
  confirm.click();
  await flush();
  assert.ok(calls.includes('remove:e1'));
  assert.equal(list.length, 0);
});

test('browsing uses the native picker result and testing the form reports errors', async () => {
  const { root, calls } = setupEngines([]);
  await flush();
  const path = root.querySelector<HTMLInputElement>('[data-engine-path]')!;
  root.querySelector<HTMLButtonElement>('[data-engine-browse]')!.click();
  await flush();
  assert.equal(path.value, '/picked/engine');

  root.querySelector<HTMLButtonElement>('[data-engine-test]')!.click();
  await flush();
  assert.ok(calls.includes('test:/picked/engine'));
  assert.match(
    root.querySelector<HTMLElement>('[data-engine-form-status]')!.textContent ?? '',
    /UCI handshake OK/,
  );
});

test('browsing preserves a Windows path exactly as the picker returned it', async () => {
  const windowsPath = String.raw`C:\Engines\Stockfish\stockfish.exe`;
  const { root } = setupEngines([], undefined, async () => windowsPath);
  await flush();
  root.querySelector<HTMLButtonElement>('[data-engine-browse]')!.click();
  await flush();
  const path = root.querySelector<HTMLInputElement>('[data-engine-path]')!;
  assert.equal(path.value, windowsPath, 'path separators must not be rewritten');
});

test('cancelling the engine picker is harmless and says so', async () => {
  const { root } = setupEngines([], undefined, async () => null);
  await flush();
  root.querySelector<HTMLButtonElement>('[data-engine-browse]')!.click();
  await flush();
  const status = root.querySelector<HTMLElement>('[data-engine-form-status]')!;
  assert.match(status.textContent ?? '', /No file selected/);
  assert.equal(status.dataset.state, 'info');
  assert.equal(root.querySelector<HTMLInputElement>('[data-engine-path]')!.value, '');
});

test('a picker failure is reported instead of being silently ignored', async () => {
  const { root } = setupEngines([], undefined, async () => {
    throw new Error('dialog unavailable');
  });
  await flush();
  root.querySelector<HTMLButtonElement>('[data-engine-browse]')!.click();
  await flush();
  const status = root.querySelector<HTMLElement>('[data-engine-form-status]')!;
  assert.match(status.textContent ?? '', /Could not open the file browser: dialog unavailable/);
  assert.equal(status.dataset.state, 'error');
});

test('a manually entered absolute path is passed through unchanged', async () => {
  const { root, calls } = setupEngines([]);
  await flush();
  const form = root.querySelector<HTMLFormElement>('[data-engine-form]')!;
  const name = root.querySelector<HTMLInputElement>('[data-engine-name]')!;
  const path = root.querySelector<HTMLInputElement>('[data-engine-path]')!;
  assert.match(
    root.querySelector<HTMLElement>('.engine-form__hint')!.textContent ?? '',
    /complete absolute path/,
  );

  const windowsPath = String.raw`C:\Engines\Stockfish\stockfish.exe`;
  name.value = 'ManualFish';
  path.value = windowsPath;
  form.dispatchEvent(
    new root.ownerDocument.defaultView!.Event('submit', { bubbles: true, cancelable: true }),
  );
  await flush();
  assert.ok(calls.includes(`create:ManualFish:${windowsPath}`));
});

test('a failed engine test is reported without crashing the form', async () => {
  const { root, calls } = setupEngines([], 'engine file is not executable');
  await flush();
  const path = root.querySelector<HTMLInputElement>('[data-engine-path]')!;
  path.value = '/opt/not-executable';
  root.querySelector<HTMLButtonElement>('[data-engine-test]')!.click();
  await flush();
  assert.ok(calls.includes('test:/opt/not-executable'));
  const status = root.querySelector<HTMLElement>('[data-engine-form-status]')!;
  assert.match(status.textContent ?? '', /Engine test failed.*not executable/);
  assert.equal(status.dataset.state, 'error');
});

test('evaluated moves belong to Engines and click-to-move to Gameplay, both off by default', () => {
  const { root } = setup();
  const engines = root.querySelector<HTMLElement>('[data-settings-panel="engines"]')!;
  const gameplay = root.querySelector<HTMLElement>('[data-settings-panel="gameplay"]')!;
  const evalMoves = engines.querySelector<HTMLInputElement>('[data-pref="showEvalNodes"]');
  const clickSingle = gameplay.querySelector<HTMLInputElement>('[data-pref="clickSingleLegalMove"]');
  const clickSquare = gameplay.querySelector<HTMLInputElement>('[data-pref="clickSquareFirst"]');
  assert.ok(evalMoves, 'the evaluated-move option is a general engine setting');
  assert.ok(clickSingle, 'the single-move option is a gameplay setting');
  assert.ok(clickSquare, 'the square-first option is a gameplay setting');
  assert.equal(evalMoves.checked, false);
  assert.equal(clickSingle.checked, false);
  assert.equal(clickSquare.checked, false);
});
