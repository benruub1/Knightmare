// Moving layout containers without HTML5 drag-and-drop.
//
// WebView2 on Windows does not deliver dragstart/drop reliably, so the editor
// uses a gesture that accepts both pointer and mouse events. jsdom has no
// layout engine, so this harness supplies the rectangles the handlers use.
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
const captureCalls: number[] = [];
const releaseCalls: number[] = [];

before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>');
  doc = dom.window.document;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.document = doc;
  globals.window = dom.window;
  globals.HTMLElement = dom.window.HTMLElement;
  // jsdom has no pointer capture; record the calls so tests can assert that a
  // plain click never captures the pointer (which can retarget the click).
  const proto = dom.window.Element.prototype as unknown as {
    setPointerCapture?: (id: number) => void;
    releasePointerCapture?: (id: number) => void;
  };
  proto.setPointerCapture = id => {
    captureCalls.push(id);
  };
  proto.releasePointerCapture = id => {
    releaseCalls.push(id);
  };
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

type PointerType =
  | 'pointerdown'
  | 'pointermove'
  | 'pointerup'
  | 'pointercancel'
  | 'mousedown'
  | 'mousemove'
  | 'mouseup';

// Dispatch to the document: real browsers deliver the drag events through the
// document's capture path, and the gesture listens there so a child cannot
// swallow them with stopPropagation().
const pointer = (target: EventTarget, type: PointerType, x: number, y: number): void => {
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

const dragPointer = (
  target: EventTarget,
  from: [number, number],
  to: [number, number],
): void => {
  pointer(target, 'pointerdown', ...from);
  pointer(doc, 'pointermove', ...to);
  pointer(doc, 'pointerup', ...to);
};

// WebView2 always stamps a pointerId; jsdom's MouseEvent does not, so tests
// that exercise pointer capture attach one explicitly.
const pointerWithId = (
  target: EventTarget,
  type: 'pointerdown' | 'pointerup',
  x: number,
  y: number,
  pointerId = 7,
): void => {
  const event = new dom.window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: 0,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  target.dispatchEvent(event);
};

// Some WebView2 hosts only surface the compatibility mouse stream. The same
// gesture must work without a single pointer event.
const dragMouse = (target: EventTarget, from: [number, number], to: [number, number]): void => {
  pointer(target, 'mousedown', ...from);
  pointer(doc, 'mousemove', ...to);
  pointer(doc, 'mouseup', ...to);
};

const grip = (component: HTMLElement): HTMLElement =>
  component.querySelector<HTMLElement>('.layout-item__grip')!;

const header = (component: HTMLElement): HTMLElement =>
  component.querySelector<HTMLElement>('.layout-item__title')!;

const componentsIn = (column: HTMLElement): string[] =>
  [...column.children]
    .filter((child): child is HTMLElement => child.classList.contains('layout-item'))
    .map(child => child.dataset.component ?? '');

const itemOf = (layout: LayoutItem[], type: string): LayoutItem | undefined =>
  layout.find(item => item.type === type);

interface ManagerHarness {
  manager: LayoutManager;
  components: Map<'engine' | 'explorer' | 'arrowLayers', HTMLElement>;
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

  const components = new Map<'engine' | 'explorer' | 'arrowLayers', HTMLElement>([
    ['engine', doc.createElement('section')],
    ['explorer', doc.createElement('section')],
    ['arrowLayers', doc.createElement('section')],
  ]);
  for (const [type, element] of components) {
    element.dataset.component = type;
    element.innerHTML = '<div class="stub-ui">UI</div>';
  }
  // The rectangles follow the component through the column, exactly like a
  // real browser, so later drags in the same test see correct geometry.
  for (const element of components.values()) {
    element.getBoundingClientRect = () => {
      const parent = element.parentElement;
      if (!parent) return rect(0, 0, 0, 0);
      const columnRect = parent.getBoundingClientRect();
      const siblings = [...parent.children].filter(
        child => child instanceof HTMLElement && child.classList.contains('layout-item'),
      );
      const index = Math.max(0, siblings.indexOf(element));
      return rect(columnRect.left, columnRect.top + index * 100, columnRect.width, 100);
    };
  }

  const page = createPage('analysis', 'Drag test', 'drag-test');
  page.columns = [
    { id: 'left', width: 30, scroll: true },
    { id: 'middle', width: 40, scroll: true },
    { id: 'right', width: 30, scroll: true },
  ];
  const base = page.layout[0]!;
  const item = (
    type: 'engine' | 'explorer' | 'arrowLayers',
    column: 'left' | 'middle' | 'right',
    order: number,
  ): LayoutItem => ({
    ...base,
    type,
    column,
    order,
    width: 100,
    height: 100,
    settings: { ...base.settings, preserved: true },
    outer: {
      ...base.outer,
      width: 100,
      height: 100,
      padding: 0,
      alignH: 'center',
    },
    inner: {
      ...base.inner,
      width: 100,
      widthPx: 100,
      height: 100,
      alignH: 'center',
      alignV: 'center',
    },
  });
  page.layout = [
    item('engine', 'middle', 0),
    item('explorer', 'middle', 1),
    item('arrowLayers', 'middle', 2),
  ];

  const changes: LayoutItem[][] = [];
  let manager: LayoutManager;
  manager = new LayoutManager({
    root,
    columns,
    components: new Map([
      ['engine', { element: components.get('engine')! }],
      ['explorer', { element: components.get('explorer')! }],
      ['arrowLayers', { element: components.get('arrowLayers')! }],
    ]),
    onChange: layout => {
      changes.push(layout);
      // Mirrors the editor: the manager adopts the captured layout so a second
      // drag starts from the moved model.
      manager.adoptLayout(layout);
    },
  });
  manager.setPage(page);
  manager.setEditMode(true);
  return { manager, components, columns, changes };
};

test('dropping in a column without a preceding move still lands there', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  pointer(grip(engine), 'pointerdown', 300, 50);
  // Cross the threshold while still in the middle column, then jump straight
  // to the right column and release. The real browser may not deliver a move
  // event at the release position.
  pointer(doc, 'pointermove', 320, 50);
  pointer(doc, 'pointerup', 700, 50);

  assert.equal(engine.parentElement, h.columns.right);
  assert.equal(itemOf(h.changes.at(-1)!, 'engine')!.column, 'right');
});

test('releasing outside every column leaves the layout unchanged', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  const before = h.manager.page!.layout.map(item => item.column);
  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(doc, 'pointermove', 300, 200);
  pointer(doc, 'pointerup', 300, 2000);

  assert.equal(engine.parentElement, h.columns.middle);
  assert.deepEqual(h.manager.page!.layout.map(item => item.column), before);
  assert.equal(h.changes.length, 0);
});

test('dragging a grip moves a component from the middle to the left column', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  dragPointer(grip(engine), [300, 50], [100, 50]);

  assert.equal(engine.parentElement, h.columns.left);
  const layout = h.changes.at(-1)!;
  assert.equal(itemOf(layout, 'engine')!.column, 'left');
  assert.equal(itemOf(layout, 'engine')!.order, 0);
});

test('dragging a grip moves a component from the middle to the right column', () => {
  const h = managerHarness();
  const explorer = h.components.get('explorer')!;
  dragPointer(grip(explorer), [300, 150], [700, 150]);

  assert.equal(explorer.parentElement, h.columns.right);
  const layout = h.changes.at(-1)!;
  assert.equal(itemOf(layout, 'explorer')!.column, 'right');
  assert.equal(itemOf(layout, 'explorer')!.order, 0);
});

test('dragging the component header moves it between columns', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  dragPointer(header(engine), [300, 50], [700, 50]);

  assert.equal(engine.parentElement, h.columns.right);
  assert.equal(itemOf(h.changes.at(-1)!, 'engine')!.column, 'right');
});

test('a mouse-only host can drag a component (pointer events unavailable)', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  dragMouse(grip(engine), [300, 50], [100, 50]);

  assert.equal(engine.parentElement, h.columns.left);
  assert.equal(itemOf(h.changes.at(-1)!, 'engine')!.column, 'left');
});

test('reordering within a column moves the first component to the end', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  // Below the arrowLayers component, whose midpoint is 250.
  dragPointer(grip(engine), [300, 50], [300, 280]);

  assert.deepEqual(componentsIn(h.columns.middle), ['explorer', 'arrowLayers', 'engine']);
  const layout = h.changes.at(-1)!;
  assert.equal(itemOf(layout, 'engine')!.order, 2);
});

test('reordering within a column moves the last component to the beginning', () => {
  const h = managerHarness();
  const arrowLayers = h.components.get('arrowLayers')!;
  // Above the engine component, whose midpoint is 50.
  dragPointer(grip(arrowLayers), [300, 250], [300, 20]);

  assert.deepEqual(componentsIn(h.columns.middle), ['arrowLayers', 'engine', 'explorer']);
  const layout = h.changes.at(-1)!;
  assert.equal(itemOf(layout, 'arrowLayers')!.order, 0);
  assert.equal(itemOf(layout, 'engine')!.order, 1);
  assert.equal(itemOf(layout, 'explorer')!.order, 2);
});

test('reordering into the middle of a column inserts between neighbours', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  // Between explorer (100-200) and arrowLayers (200-300): 180 is above the
  // arrowLayers midpoint but below the explorer midpoint.
  dragPointer(grip(engine), [300, 50], [300, 180]);

  assert.deepEqual(componentsIn(h.columns.middle), ['explorer', 'engine', 'arrowLayers']);
  assert.equal(itemOf(h.changes.at(-1)!, 'engine')!.order, 1);
});

test('dragging the only component of a column keeps it there', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  dragPointer(grip(engine), [300, 50], [100, 50]);
  assert.deepEqual(componentsIn(h.columns.left), ['engine']);

  // A second drag inside the single-component column is harmless.
  dragPointer(grip(engine), [100, 50], [100, 120]);
  assert.deepEqual(componentsIn(h.columns.left), ['engine']);
  assert.equal(itemOf(h.changes.at(-1)!, 'engine')!.column, 'left');
});

test('a press that does not travel is not treated as a move', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(doc, 'pointerup', 300, 50);

  assert.equal(h.changes.length, 0);
  assert.equal(engine.parentElement, h.columns.middle);
});

test('cancelling a drag leaves the original layout and DOM intact', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  const before = h.manager.page!.layout.map(item => ({
    type: item.type,
    column: item.column,
    order: item.order,
  }));

  pointer(grip(engine), 'pointerdown', 300, 50);
  pointer(doc, 'pointermove', 100, 50);
  pointer(doc, 'pointercancel', 100, 50);

  assert.equal(engine.parentElement, h.columns.middle);
  assert.equal(engine.classList.contains('layout-item--dragging'), false);
  assert.equal(h.manager.page!.layout.some(item => item.type === 'engine'), true);
  assert.deepEqual(
    h.manager.page!.layout.map(item => ({
      type: item.type,
      column: item.column,
      order: item.order,
    })),
    before,
  );
  assert.equal(h.changes.length, 0);
});

test('moving preserves settings, content-area geometry and component counts', () => {
  const h = managerHarness();
  const engine = h.components.get('engine')!;
  dragPointer(grip(engine), [300, 50], [100, 50]);
  const first = h.changes.at(-1)!;
  const firstItem = itemOf(first, 'engine')!;
  const settings = JSON.parse(JSON.stringify(firstItem.settings));
  const outer = JSON.parse(JSON.stringify(firstItem.outer));
  const inner = JSON.parse(JSON.stringify(firstItem.inner));

  // Move it again; both the model and the DOM must carry the configuration.
  dragPointer(grip(engine), [100, 50], [700, 50]);
  const second = h.changes.at(-1)!;
  const moved = itemOf(second, 'engine')!;
  assert.equal(second.length, 3, 'no component is duplicated or lost');
  assert.equal(moved.column, 'right');
  assert.deepEqual(moved.settings, settings, 'component settings survive the move');
  assert.deepEqual(moved.outer, outer);
  assert.deepEqual(moved.inner, inner);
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

interface EditorHarness {
  root: HTMLElement;
  editor: LayoutEditor;
  left: HTMLElement;
  middle: HTMLElement;
  right: HTMLElement;
  addButton: (type: string) => HTMLButtonElement;
  clickButton: (type: string) => void;
}

const editorHarness = (): EditorHarness => {
  const root = editorRoot();
  doc.body.append(root);
  const source = createDefaultPages().pages[0]!;
  const layout = {
    setContainer: () => undefined,
    setEditMode: () => undefined,
    setPage: () => undefined,
    applyPageConfig: () => undefined,
    setPreview: () => undefined,
    adoptLayout: () => undefined,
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

  return {
    root,
    editor,
    left,
    middle,
    right,
    addButton: type =>
      root.querySelector<HTMLButtonElement>(`[data-add-component="${type}"]`)!,
    clickButton: type => {
      root
        .querySelector<HTMLElement>(`[data-add-component="${type}"]`)!
        .dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
    },
  };
};

const fakeItem = (column: HTMLElement, top: number, type: string): HTMLElement => {
  const element = doc.createElement('div');
  element.className = 'layout-item';
  element.dataset.component = type;
  element.getBoundingClientRect = () => rect(600, top, 200, 100);
  column.append(element);
  return element;
};

test('dragging a library component drops it into the chosen column', () => {
  const h = editorHarness();
  const button = h.addButton('positionInfo');
  assert.ok(button, 'the library exposes the component');
  // Mirror the real editor: the existing right-column items are mounted in the
  // column, so the pointer can derive an append index from their rectangles.
  fakeItem(h.right, 0, 'arrowLayers');
  fakeItem(h.right, 100, 'engine');
  fakeItem(h.right, 200, 'explorer');
  const existing = h.editor.currentPage!.layout.filter(
    item => item.column === 'right',
  ).length;

  dragPointer(button, [50, 50], [700, 350]);

  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo');
  assert.ok(added, 'the component was added to the draft');
  assert.equal(added.column, 'right', 'it landed in the pointer column, not its default');
  assert.equal(added.order, existing, 'it was appended after the existing right-column items');
});

test('a library drag inserts at the pointer position instead of appending', () => {
  const h = editorHarness();
  // The draft already has three items in the right column. Two matching DOM
  // items give the pointer-derived insertion index a real midpoint to cross.
  fakeItem(h.right, 0, 'arrowLayers');
  fakeItem(h.right, 100, 'engine');

  dragPointer(h.addButton('positionInfo'), [50, 50], [700, 120]);

  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo')!;
  assert.equal(added.column, 'right');
  assert.equal(added.order, 1, 'inserted between the two existing items');
});

test('a library drop uses the release position even without a final move', () => {
  const h = editorHarness();
  fakeItem(h.left, 0, 'library');
  fakeItem(h.left, 100, 'moveTree');
  const button = h.addButton('positionInfo');

  pointer(button, 'pointerdown', 50, 50);
  // Cross the threshold inside the left column, then release further down
  // without another move event.
  pointer(doc, 'pointermove', 60, 50);
  pointer(doc, 'pointerup', 100, 180);

  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo')!;
  assert.equal(added.column, 'left');
  assert.equal(added.order, 2, 'the release position selects the end of the column');
});

test('a library mouse drag works when pointer events are unavailable', () => {
  const h = editorHarness();
  dragMouse(h.addButton('positionInfo'), [50, 50], [100, 200]);

  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo')!;
  assert.equal(added.column, 'left');
});

test('a plain library click never captures the pointer', () => {
  const h = editorHarness();
  captureCalls.length = 0;
  releaseCalls.length = 0;
  pointerWithId(h.addButton('positionInfo'), 'pointerdown', 50, 50);
  pointerWithId(doc, 'pointerup', 50, 50);
  h.clickButton('positionInfo');

  assert.deepEqual(captureCalls, [], 'a press without movement must not capture');
  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo')!;
  assert.equal(added.column, 'left');
});

test('a real drag captures the pointer and releases it afterwards', () => {
  const h = editorHarness();
  captureCalls.length = 0;
  releaseCalls.length = 0;
  const button = h.addButton('positionInfo');
  pointerWithId(button, 'pointerdown', 50, 50);
  pointer(doc, 'pointermove', 50, 120);
  pointer(doc, 'pointerup', 50, 120);

  assert.deepEqual(captureCalls, [7], 'capture starts with the drag, not the press');
  assert.deepEqual(releaseCalls, [7], 'capture is released when the drag ends');
});

test('a library click still adds the component to its default column', () => {
  const h = editorHarness();
  h.clickButton('positionInfo');

  const added = h.editor.currentPage!.layout.find(item => item.type === 'positionInfo')!;
  assert.equal(added.column, 'left', 'positionInfo defaults to the left column');
});

test('the click after a library drag does not add a duplicate', () => {
  const h = editorHarness();
  const button = h.addButton('positionInfo');
  dragPointer(button, [50, 50], [700, 200]);
  // Real browsers still dispatch a click after the gesture.
  button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));

  const count = h.editor
    .currentPage!.layout.filter(item => item.type === 'positionInfo').length;
  assert.equal(count, 1, 'the trailing click is ignored after a drag');
});

test('a library click still works after a cancelled drag', () => {
  const h = editorHarness();
  const button = h.addButton('positionInfo');
  pointer(button, 'pointerdown', 50, 50);
  pointer(doc, 'pointermove', 100, 100);
  pointer(doc, 'pointercancel', 100, 100);
  h.clickButton('positionInfo');

  const count = h.editor
    .currentPage!.layout.filter(item => item.type === 'positionInfo').length;
  assert.equal(count, 1);
});
