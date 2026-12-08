// Moving layout containers with the pointer, not HTML5 drag-and-drop.
//
// WebView2 on Windows does not reliably deliver dragstart/drop, so the editor
// uses pointer events for both the container grip and library items. jsdom has
// no layout engine, so this harness supplies the rectangles the handlers use.
import assert from 'node:assert/strict';
import { afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { LayoutEditor } from '../src/layout/layoutEditor';
import { LayoutManager } from '../src/layout/layoutManager';
import {
  createDefaultPages,
  createPage,
  type AnalysisPage,
  type LayoutItem,
} from '../src/layout/layoutModel';
import type { LayoutContainer } from '../src/layout/layoutManager';
import type { AnalysisPagesController } from '../src/analysisPages';

let dom: JSDOM;
let doc: Document;

before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  doc = dom.window.document;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.document = doc;
  globals.window = dom.window;
  globals.HTMLElement = dom.window.HTMLElement;
});

afterEach(() => {
  doc.body.replaceChildren();
});

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

const pointer = (
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  x: number,
  y: number,
): void => {
  target.dispatchEvent(
    new dom.window.MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
    }),
  );
};

const grip = (component: HTMLElement): HTMLElement =>
  component.querySelector<HTMLElement>('.layout-item__grip')!;

interface ManagerHarness {
  manager: LayoutManager;
  components: Map<'engine' | 'explorer', HTMLElement>;
  columns: { left: HTMLElement; middle: HTMLElement; right: HTMLElement };
  changes: LayoutItem[][];
}

const managerHarness = (): ManagerHarness => {
  const root = doc.createElement('div');
  doc.body.append(root);
  const columns = {
    left: doc.createElement('div'),
    middle: doc.createElement('div'),
    right: doc.createElement('div'),
  };
  root.append(columns.left, columns.middle, columns.right);
  columns.left.dataset.layoutColumn = 'left';
  columns.middle.dataset.layoutColumn = 'middle';
  columns.right.dataset.layoutColumn = 'right';
  columns.left.getBoundingClientRect = () => rect(0, 0, 200, 1000);
  columns.middle.getBoundingClientRect = () => rect(200, 0, 400, 1000);
  columns.right.getBoundingClientRect = () => rect(600, 0, 200, 1000);

  const components = new Map<'engine' | 'explorer', HTMLElement>([
    ['engine', doc.createElement('section')],
    ['explorer', doc.createElement('section')],
  ]);
  for (const [type, element] of components) {
    element.dataset.component = type;
    element.innerHTML = '<div class="stub-ui">UI</div>';
  }
  components.get('engine')!.getBoundingClientRect = () => rect(200, 0, 400, 100);
  components.get('explorer')!.getBoundingClientRect = () => rect(200, 100, 400, 100);

  const page = createPage('analysis', 'Drag test', 'drag-test');
  page.columns = [
    { id: 'left', width: 30, scroll: true },
    { id: 'middle', width: 40, scroll: true },
    { id: 'right', width: 30, scroll: true },
  ];
  const base = page.layout[0]!;
  const item = (type: 'engine' | 'explorer', column: 'left' | 'middle', order: number): LayoutItem => ({
    ...base,
    type,
    column,
    order,
    width: 100,
    height: 100,
    outer: { ...base.outer, width: 100, height: 100, padding: 0 },
    inner: { ...base.inner, width: 100, widthPx: 100, height: 100 },
  });
  page.layout = [item('engine', 'middle', 0), item('explorer', 'middle', 1)];

  const changes: LayoutItem[][] = [];
  const manager = new LayoutManager({
    root,
    columns,
    components: new Map([
      ['engine', { element: components.get('engine')! }],
      ['explorer', { element: components.get('explorer')! }],
    ]),
    onChange: layout => changes.push(layout),
  });
  manager.setPage(page);
  manager.setEditMode(true);
  return { manager, components, columns, changes };
};

test('dragging a container grip moves it into another column', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(dom.window, 'pointermove', 100, 50);
  pointer(dom.window, 'pointerup', 100, 50);

  assert.equal(engine.parentElement, h.columns.left, 'the container moved to the left column');
  const layout = h.changes.at(-1)!;
  assert.equal(layout.find(item => item.type === 'engine')!.column, 'left');
  assert.equal(layout.find(item => item.type === 'engine')!.order, 0);
});

test('dragging a container within its column reorders it', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(dom.window, 'pointermove', 300, 180);
  pointer(dom.window, 'pointerup', 300, 180);

  assert.deepEqual(
    [...h.columns.middle.children].map(child => (child as HTMLElement).dataset.component),
    ['explorer', 'engine'],
    'the dragged container follows the pointer below its neighbour',
  );
  const layout = h.changes.at(-1)!;
  assert.equal(layout.find(item => item.type === 'explorer')!.order, 0);
  assert.equal(layout.find(item => item.type === 'engine')!.order, 1);
});

test('a press that does not travel is not treated as a move', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(dom.window, 'pointerup', 300, 50);
  assert.equal(h.changes.length, 0);
  assert.equal(engine.parentElement, h.columns.middle);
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

test('dragging a library component drops it into the chosen column', () => {
  const root = editorRoot();
  doc.body.append(root);
  const source = createDefaultPages().pages[0]!;
  const layout = {
    setContainer: () => undefined,
    setEditMode: () => undefined,
    setPage: () => undefined,
    applyPageConfig: () => undefined,
    setPreview: () => undefined,
  } as unknown as LayoutManager;
  const pages = {
    pageById: () => source,
    currentPage: source,
    saveLayout: (_id: string, draft: AnalysisPage) => draft,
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
  const editor = new LayoutEditor({
    root,
    layout,
    pages,
    analysisContainer,
    onClose: () => undefined,
  });
  assert.equal(editor.open(source.id), true);

  const left = root.querySelector<HTMLElement>('[data-layout-column="left"]')!;
  const middle = root.querySelector<HTMLElement>('[data-layout-column="middle"]')!;
  const right = root.querySelector<HTMLElement>('[data-layout-column="right"]')!;
  left.getBoundingClientRect = () => rect(0, 0, 200, 800);
  middle.getBoundingClientRect = () => rect(200, 0, 400, 800);
  right.getBoundingClientRect = () => rect(600, 0, 200, 800);

  const button = root.querySelector<HTMLElement>('[data-add-component="positionInfo"]')!;
  assert.ok(button, 'the library exposes the component');
  pointer(button, 'pointerdown', 50, 50);
  pointer(dom.window, 'pointermove', 700, 200);
  pointer(dom.window, 'pointerup', 700, 200);

  const added = editor.currentPage!.layout.find(item => item.type === 'positionInfo');
  assert.ok(added, 'the component was added to the draft');
  assert.equal(
    added.column,
    'right',
    'it landed in the column under the pointer instead of its default column',
  );
  assert.equal(added.order, 0);
});

test('a library click still adds the component without dragging', () => {
  const root = editorRoot();
  doc.body.append(root);
  const source = createDefaultPages().pages[0]!;
  const layout = {
    setContainer: () => undefined,
    setEditMode: () => undefined,
    setPage: () => undefined,
    applyPageConfig: () => undefined,
    setPreview: () => undefined,
  } as unknown as LayoutManager;
  const pages = {
    pageById: () => source,
    currentPage: source,
    saveLayout: (_id: string, draft: AnalysisPage) => draft,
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
  const editor = new LayoutEditor({
    root,
    layout,
    pages,
    analysisContainer,
    onClose: () => undefined,
  });
  editor.open(source.id);
  const button = root.querySelector<HTMLElement>('[data-add-component="positionInfo"]')!;
  button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const added = editor.currentPage!.layout.find(item => item.type === 'positionInfo');
  assert.ok(added, 'a plain click still adds to the default column');
  assert.equal(added.column, 'left');
});
