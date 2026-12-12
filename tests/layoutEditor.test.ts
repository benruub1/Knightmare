// Layout editor: draft isolation, library, presets, undo/redo, preview and
// save/cancel flow. Uses a stub renderer so the test focuses on the editor's
// state machine and DOM chrome.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { LayoutEditor } from '../src/layout/layoutEditor';
import {
  createDefaultPages,
  sanitizePage,
  type AnalysisPage,
} from '../src/layout/layoutModel';
import type { LayoutContainer, LayoutManager } from '../src/layout/layoutManager';
import type { AnalysisPagesController } from '../src/analysisPages';

let dom: JSDOM;
let doc: Document;

before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  doc = dom.window.document;
  (globalThis as unknown as { document: Document }).document = doc;
  (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
  (globalThis as unknown as { HTMLElement: typeof dom.window.HTMLElement }).HTMLElement =
    dom.window.HTMLElement;
});

const editorRoot = (): HTMLElement => {
  const root = doc.createElement('main');
  root.className = 'layout-editor';
  root.hidden = true;
  root.innerHTML = `
    <div class="layout-editor__bar">
      <span class="layout-editor__page-name"></span>
      <span class="layout-editor__dirty" hidden></span>
      <button type="button" data-editor-action="undo"></button>
      <button type="button" data-editor-action="redo"></button>
      <button type="button" data-editor-action="preview"></button>
      <button type="button" data-editor-action="reset"></button>
      <button type="button" data-editor-action="clear"></button>
      <button type="button" data-editor-action="cancel"></button>
      <button type="button" data-editor-action="save"></button>
      <button type="button" class="layout-editor__preview-exit" hidden></button>
    </div>
    <div class="layout-editor__body">
      <aside class="layout-editor__library">
        <div class="layout-editor__library-head">
          <button type="button" class="layout-editor__library-toggle"></button>
        </div>
        <div class="layout-editor__library-body"></div>
      </aside>
      <button type="button" class="layout-editor__library-reopen" hidden></button>
      <div class="layout-editor__workspace">
        <div class="layout-editor__grid"></div>
      </div>
    </div>`;
  return root;
};

const click = (element: Element): void => {
  element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

const setup = (
  page?: AnalysisPage,
  store?: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void },
) => {
  const root = editorRoot();
  doc.body.append(root);
  const source = page ?? createDefaultPages().pages[0]!;
  const saved: AnalysisPage[] = [];
  const calls = {
    containers: [] as LayoutContainer[],
    pages: [] as string[],
    edit: [] as boolean[],
    preview: [] as boolean[],
    config: 0,
  };
  const layout = {
    setContainer: (container: LayoutContainer) => calls.containers.push(container),
    setEditMode: (enabled: boolean) => calls.edit.push(enabled),
    setPage: (value: AnalysisPage) => calls.pages.push(value.id),
    applyPageConfig: () => {
      calls.config += 1;
    },
    setPreview: (enabled: boolean) => calls.preview.push(enabled),
  } as unknown as LayoutManager;
  const pages = {
    pageById: (id: string) => (id === source.id ? source : undefined),
    currentPage: source,
    saveLayout: (id: string, draft: AnalysisPage) => {
      const clean = sanitizePage({ ...draft, id, kind: source.kind, permanent: source.permanent });
      saved.push(clean);
      return clean;
    },
  } as unknown as AnalysisPagesController;
  const analysisContainer: LayoutContainer = {
    root: doc.createElement('div'),
    columns: {
      left: doc.createElement('div'),
      middle: doc.createElement('div'),
      right: doc.createElement('div'),
    },
    mode: 'grid',
  };
  const closes: boolean[] = [];
  const editor = new LayoutEditor({
    root,
    layout,
    pages,
    analysisContainer,
    store,
    onClose: value => closes.push(value),
  });
  return { root, editor, source, saved, calls, closes, analysisContainer };
};

test('opening the editor copies the page, builds columns and stays dirty-free', () => {
  const { root, editor, source, calls } = setup();
  assert.equal(editor.open(source.id), true);
  assert.equal(editor.isOpen, true);
  assert.equal(root.hidden, false);
  assert.equal(editor.isDirty, false);
  assert.notEqual(editor.currentPage, source, 'a temporary copy is used');
  assert.deepEqual(editor.currentPage!.layout, source.layout);
  assert.equal(root.querySelectorAll('.layout-column').length, 3);
  assert.equal(root.querySelectorAll('.layout-column-divider').length, 2);
  assert.equal(
    root.querySelectorAll('.layout-column__head').length,
    0,
    'the workspace has no LEFT/MIDDLE/RIGHT column headers',
  );
  const workspaceText = root.querySelector('.layout-editor__grid')!.textContent ?? '';
  assert.doesNotMatch(workspaceText, /LEFT|MIDDLE|RIGHT|%/i, 'no percentage labels in the workspace');
  assert.ok(calls.edit.includes(true));
  assert.equal(calls.containers.length, 1);
  assert.equal(calls.containers[0]!.mode, 'flex');
  assert.equal(root.querySelector('.layout-editor__page-name')!.textContent, source.name);
  assert.equal(root.querySelector<HTMLElement>('.layout-editor__dirty')!.hidden, true);
});

test('the library is categorized and explains unavailable components', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  const categories = [...root.querySelectorAll('.layout-library__category > summary')].map(
    summary => summary.textContent,
  );
  assert.deepEqual(categories, ['Layout', 'Boards', 'Analysis', 'Editor tools']);
  const editorBoard = root.querySelector<HTMLButtonElement>(
    '[data-add-component="editorBoard"]',
  )!;
  assert.equal(editorBoard.disabled, true);
  assert.match(editorBoard.textContent ?? '', /analysis board/i);
});

test('adding and removing components updates the draft and undo history', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  assert.equal(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'), false);
  click(root.querySelector<HTMLElement>('[data-add-component="positionInfo"]')!);
  assert.equal(editor.isDirty, true);
  assert.equal(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'), true);
  assert.equal(root.querySelector<HTMLElement>('[data-editor-action="undo"]')!.hasAttribute('disabled'), false);

  click(root.querySelector<HTMLElement>('[data-editor-action="undo"]')!);
  assert.equal(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'), false);
  click(root.querySelector<HTMLElement>('[data-editor-action="redo"]')!);
  assert.equal(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'), true);
});

test('reset returns to the saved page and clears the edit history', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  click(root.querySelector<HTMLElement>('[data-add-component="positionInfo"]')!);
  assert.equal(editor.isDirty, true);

  click(root.querySelector<HTMLElement>('[data-editor-action="reset"]')!);
  assert.equal(editor.isDirty, false, 'reset leaves no unsaved changes');
  assert.deepEqual(editor.currentPage!.layout, source.layout, 'reset restores the saved page');
  assert.equal(
    root.querySelector<HTMLElement>('[data-editor-action="undo"]')!.hasAttribute('disabled'),
    true,
    'reset discards the undo history',
  );
});

test('presets restructure columns and scrolling without touching the saved page', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  click(root.querySelector<HTMLElement>('[data-layout-preset="full"]')!);
  assert.deepEqual(editor.currentPage!.columns.map(column => column.id), ['middle']);
  assert.equal(editor.currentPage!.scroll, 'shared');
  assert.equal(editor.currentPage!.preset, 'full');
  assert.equal(source.columns.length, 3, 'the saved page is untouched until Save');
  assert.equal(
    root.querySelector<HTMLElement>('[data-layout-column="left"]')!.hidden,
    true,
    'columns removed by the preset are hidden in the editor workspace',
  );
  assert.equal(
    root.querySelector<HTMLElement>('[data-layout-column="middle"]')!.hidden,
    false,
  );
  assert.equal(
    root.querySelector<HTMLElement>('[data-divider="before-middle"]')!.hidden,
    true,
    'a divider needs both adjacent columns',
  );

  const select = root.querySelector<HTMLSelectElement>('[data-scroll-mode]')!;
  select.value = 'independent';
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(editor.currentPage!.scroll, 'independent');
});

test('column dividers resize adjacent columns and mark the layout custom', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  const grid = root.querySelector<HTMLElement>('.layout-editor__grid')!;
  grid.getBoundingClientRect = () =>
    ({ width: 1000, height: 800, top: 0, left: 0, right: 1000, bottom: 800 }) as DOMRect;
  const divider = root.querySelector<HTMLElement>('[data-divider="before-middle"]')!;
  divider.dispatchEvent(
    new dom.window.MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: 500,
    }),
  );
  dom.window.dispatchEvent(
    new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 550 }),
  );
  dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 550 }));
  assert.equal(editor.currentPage!.preset, 'custom');
  const left = editor.currentPage!.columns.find(column => column.id === 'left')!;
  assert.ok(left.width > 22, 'left column grew by the drag distance');
});

test('preview hides editing chrome and Escape returns to editing', () => {
  const { root, editor, source, calls } = setup();
  editor.open(source.id);
  click(root.querySelector<HTMLElement>('[data-editor-action="preview"]')!);
  assert.equal(editor.isPreview, true);
  assert.ok(root.classList.contains('layout-editor--preview'));
  assert.equal(root.querySelector<HTMLElement>('.layout-editor__preview-exit')!.hidden, false);
  assert.deepEqual(calls.preview, [true]);

  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(editor.isPreview, false);
  assert.deepEqual(calls.preview, [true, false]);
});

test('save commits the draft and closes; cancel discards a clean draft', () => {
  const { root, editor, source, saved, closes } = setup();
  editor.open(source.id);
  click(root.querySelector<HTMLElement>('[data-add-component="positionInfo"]')!);
  click(root.querySelector<HTMLElement>('[data-editor-action="save"]')!);
  assert.equal(saved.length, 1);
  assert.ok(saved[0]!.layout.some(entry => entry.type === 'positionInfo'));
  assert.equal(editor.isOpen, false);
  assert.deepEqual(closes, [false]);

  // Reopen and close without changes: no confirmation, nothing saved.
  editor.open(source.id);
  assert.equal(editor.isDirty, false);
  click(root.querySelector<HTMLElement>('[data-editor-action="cancel"]')!);
  assert.equal(editor.isOpen, false);
  assert.equal(saved.length, 1);
});

test('the library can collapse and reopen', () => {
  const { root, editor, source } = setup();
  editor.open(source.id);
  click(root.querySelector<HTMLElement>('.layout-editor__library-head .layout-editor__library-toggle')!);
  assert.ok(root.classList.contains('layout-editor--library-collapsed'));
  assert.equal(root.querySelector<HTMLElement>('.layout-editor__library-reopen')!.hidden, false);
  click(root.querySelector<HTMLElement>('.layout-editor__library-reopen')!);
  assert.equal(root.classList.contains('layout-editor--library-collapsed'), false);
});

test('the remaining library toggle remembers its state across sessions', () => {
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
  const first = setup(undefined, store);
  first.editor.open(first.source.id);
  assert.ok(
    first.root.querySelector('.layout-editor__bar .layout-editor__library-toggle') === null,
    'the header hide button is gone',
  );
  click(first.root.querySelector<HTMLElement>('.layout-editor__library-head .layout-editor__library-toggle')!);
  assert.equal(store.getItem('layout-editor.library-collapsed'), 'true');

  const second = setup(undefined, store);
  assert.ok(second.root.classList.contains('layout-editor--library-collapsed'));
  assert.equal(second.root.querySelector<HTMLElement>('.layout-editor__library-reopen')!.hidden, false);
  click(second.root.querySelector<HTMLElement>('.layout-editor__library-reopen')!);
  assert.equal(store.getItem('layout-editor.library-collapsed'), 'false');
});

test('component settings save the container/content boxes and centre alignment', () => {
  const { editor, source } = setup();
  editor.open(source.id);
  editor.openComponentSettings('engine');

  const dialog = doc.querySelector<HTMLElement>('.cm-dialog')!;
  assert.ok(dialog, 'the settings dialog opens');
  const labels = [...dialog.querySelectorAll('.settings__field > span')].map(
    span => span.textContent,
  );
  assert.deepEqual(labels, [
    'Layout Container width %',
    'Layout Container height px',
    'Layout Container padding px',
    'Content Area width %',
    'Content Area height px',
  ]);
  // Only two placement controls remain: centre on each axis. No left/right or
  // top/bottom cycling.
  assert.equal(dialog.querySelectorAll('[data-align-h]').length, 0);
  assert.equal(dialog.querySelectorAll('[data-align-v]').length, 0);
  assert.deepEqual(
    [...dialog.querySelectorAll<HTMLElement>('[data-center-axis]')].map(
      button => button.dataset.centerAxis,
    ),
    ['horizontal', 'vertical'],
  );

  // The center buttons toggle the current axis placement, so capture the
  // starting alignment (the shipped pages are not all left/top aligned).
  const before = editor.currentPage!.layout.find(entry => entry.type === 'engine')!.inner;
  const startH = before.alignH;
  const startV = before.alignV;
  click(dialog.querySelector<HTMLElement>('[data-center-axis="horizontal"]')!);
  click(dialog.querySelector<HTMLElement>('[data-center-axis="vertical"]')!);
  click(dialog.querySelector<HTMLElement>('.cm-btn--primary')!);

  const engine = editor.currentPage!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(engine.inner.alignH, startH === 'center' ? 'left' : 'center');
  assert.equal(engine.inner.alignV, startV === 'center' ? 'top' : 'center');
  assert.equal(dialog.isConnected, false, 'the dialog closes after saving');
});
