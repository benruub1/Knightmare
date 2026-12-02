// settingsView.ts: the Settings sections, the lila theme/piece pickers and
// the two-way binding between controls and preferences.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { DEFAULT_PREFERENCES, type AppPreferences } from '../src/prefs';
import { initSettingsView } from '../src/settingsView';
import { createDefaultPages } from '../src/layout/layoutModel';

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
    ['board', 'display', 'analysis', 'gameplay', 'sound', 'other'],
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
  assert.equal(sets.length, 32);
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
});

test('checkbox and volume controls report preference changes', () => {
  const { root, calls } = setup();
  const coordinates = root.querySelector<HTMLInputElement>('[data-pref="coordinates"]')!;
  coordinates.checked = false;
  coordinates.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  const volume = root.querySelector<HTMLInputElement>('[data-pref="soundVolume"]')!;
  volume.value = '25';
  volume.dispatchEvent(new root.ownerDocument.defaultView!.Event('input', { bubbles: true }));

  assert.deepEqual(calls, [{ coordinates: false }, { soundVolume: 0.25 }]);
});

test('the full-screen switch, preview and reset buttons are wired', () => {
  const ctx = setup();
  const { root, document } = ctx;
  const fullscreen = root.querySelector<HTMLInputElement>('[data-fullscreen]')!;
  fullscreen.checked = true;
  fullscreen.dispatchEvent(new document.defaultView!.Event('change', { bubbles: true }));
  assert.deepEqual(ctx.fullscreenCalls, [true]);

  assert.ok(root.querySelector('[data-sound-preview]'), 'sound preview button exists');
  root.querySelector<HTMLButtonElement>('[data-settings-reset]')!.click();
  assert.equal(ctx.resets, 1);
});

test('update() mirrors preferences back into every control', () => {
  const { root, view } = setup();
  view.update({
    ...DEFAULT_PREFERENCES,
    boardTheme: 'purple-diag',
    pieceSet: 'staunty',
    coordinates: false,
    evalBar: false,
    fullscreen: true,
    soundVolume: 0.25,
  });

  const theme = root.querySelector<HTMLButtonElement>('.board-theme[data-theme="purple-diag"]')!;
  assert.equal(theme.getAttribute('aria-pressed'), 'true');
  assert.equal(
    root.querySelector('.board-theme[data-theme="brown"]')!.getAttribute('aria-pressed'),
    'false',
  );
  assert.equal(
    root.querySelector('.piece-set[data-pieces="staunty"]')!.getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="coordinates"]')!.checked, false);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="evalBar"]')!.checked, false);
  assert.equal(root.querySelector<HTMLInputElement>('[data-fullscreen]')!.checked, true);
  assert.equal(root.querySelector<HTMLInputElement>('[data-pref="soundVolume"]')!.value, '25');
  assert.equal(root.querySelector('[data-sound-volume-label]')!.textContent, '25%');
  assert.equal(root.querySelector('[data-current-theme]')!.textContent, 'Purple Diag');
  assert.equal(root.querySelector('[data-current-pieces]')!.textContent, 'Staunty');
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
  assert.deepEqual(moved[1], ['analysis', 2]);
  assert.equal(dom.window.document.querySelector('.analysis-template--drag-ghost'), null);
  assert.ok(rows.length >= 3);
});
