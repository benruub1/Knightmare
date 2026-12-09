// Real-markup drag integration.
//
// The unit drag tests use a synthetic editor shell. This test opens the actual
// index.html layout editor, re-parents the live components into its workspace,
// and drives the same pointer gesture the user performs. It catches selector,
// container-switching and model-sync drift that the synthetic harness cannot.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { AnalysisPagesController } from '../src/analysisPages';
import { LayoutEditor } from '../src/layout/layoutEditor';
import { LayoutManager, type LayoutContainer } from '../src/layout/layoutManager';
import {
  COMPONENT_TYPES,
  DEFAULT_ANALYSIS_PAGE_ID,
} from '../src/layout/layoutModel';
import type { KeyValueStore } from '../src/settings';

let dom: JSDOM;
let doc: Document;

const memoryStore = (): KeyValueStore => {
  const data = new Map<string, string>();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
};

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

const pointer = (target: EventTarget, type: string, x: number, y: number): void => {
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

const drag = (target: EventTarget, from: [number, number], to: [number, number]): void => {
  pointer(target, 'pointerdown', ...from);
  pointer(doc, 'pointermove', ...to);
  pointer(doc, 'pointerup', ...to);
};

beforeEach(() => {
  dom = new JSDOM(readFileSync(join(process.cwd(), 'index.html'), 'utf8'), {
    url: 'http://localhost/',
  });
  doc = dom.window.document;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.document = doc;
  globals.window = dom.window;
  globals.HTMLElement = dom.window.HTMLElement;
});

const openEditor = () => {
  const analyse = doc.querySelector<HTMLElement>('main.analyse')!;
  const pagesRoot = analyse.querySelector<HTMLElement>('.analyse__pages')!;
  const componentStore = analyse.querySelector<HTMLElement>('.analyse__component-store')!;
  const columns = {
    left: analyse.querySelector<HTMLElement>('[data-layout-column="left"]')!,
    middle: analyse.querySelector<HTMLElement>('[data-layout-column="middle"]')!,
    right: analyse.querySelector<HTMLElement>('[data-layout-column="right"]')!,
  };
  const elements = new Map(
    COMPONENT_TYPES.map(type => [
      type,
      analyse.querySelector<HTMLElement>(`[data-component="${type}"]`)!,
    ]),
  );
  let editor: LayoutEditor | undefined;
  const layout = new LayoutManager({
    root: pagesRoot,
    columns,
    store: componentStore,
    components: new Map([...elements].map(([type, element]) => [type, { element }])),
    onChange: items => {
      if (editor?.isOpen) editor.handleLayoutChange(items);
      else controller.updateLayout(items);
    },
  });
  const controller = new AnalysisPagesController({ store: memoryStore(), layout });
  controller.start();
  const root = doc.querySelector<HTMLElement>('.layout-editor')!;
  editor = new LayoutEditor({
    root,
    layout,
    pages: controller,
    analysisContainer: { root: pagesRoot, columns, mode: 'grid' } as LayoutContainer,
    onClose: () => undefined,
  });
  assert.equal(editor.open(DEFAULT_ANALYSIS_PAGE_ID), true);
  root.hidden = false;

  const editorColumns = {
    left: root.querySelector<HTMLElement>('[data-layout-column="left"]')!,
    middle: root.querySelector<HTMLElement>('[data-layout-column="middle"]')!,
    right: root.querySelector<HTMLElement>('[data-layout-column="right"]')!,
  };
  editorColumns.left.getBoundingClientRect = () => rect(0, 0, 200, 800);
  editorColumns.middle.getBoundingClientRect = () => rect(200, 0, 400, 800);
  editorColumns.right.getBoundingClientRect = () => rect(600, 0, 200, 800);
  // Follow the component through its column, like a real browser.
  for (const element of elements.values()) {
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
  return { editor, elements, root, columns: editorColumns };
};

const inColumn = (root: HTMLElement, id: string): string[] =>
  [...root.querySelectorAll<HTMLElement>(`[data-layout-column="${id}"] > .layout-item`)]
    .map(element => element.dataset.component ?? '');

test('the real editor moves a component between columns', () => {
  const { editor, elements, root } = openEditor();
  const engine = elements.get('engine')!;

  drag(engine.querySelector<HTMLElement>('.layout-item__grip')!, [300, 400], [100, 400]);

  assert.equal(engine.parentElement, root.querySelector('[data-layout-column="left"]'));
  assert.equal(inColumn(root, 'left').includes('engine'), true);
  const item = editor.currentPage!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(item.column, 'left');
});

test('the real editor reorders a component within its column', () => {
  const { editor, elements, root } = openEditor();
  const before = inColumn(root, 'right');
  assert.deepEqual(before.slice(0, 2), ['arrowLayers', 'engine']);

  // Right column currently holds arrowLayers, engine, explorer. Move arrowLayers
  // below engine and explorer.
  drag(
    elements.get('arrowLayers')!.querySelector<HTMLElement>('.layout-item__grip')!,
    [700, 50],
    [700, 260],
  );

  assert.deepEqual(inColumn(root, 'right'), ['engine', 'explorer', 'arrowLayers']);
  assert.equal(
    editor.currentPage!.layout.find(entry => entry.type === 'arrowLayers')!.order,
    2,
  );
});
