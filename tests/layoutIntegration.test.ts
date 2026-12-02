// Integration: the real index.html markup, the page controller, the layout
// manager and the editor must agree about every selector they use. Unit tests
// stub these collaborators, so this test catches markup drift end to end.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { AnalysisPagesController } from '../src/analysisPages';
import { renderGamePlayers } from '../src/gameHeader';
import { LayoutEditor } from '../src/layout/layoutEditor';
import { LayoutManager, type LayoutContainer } from '../src/layout/layoutManager';
import {
  COMPONENT_TYPES,
  DEFAULT_ANALYSIS_PAGE_ID,
  loadPages,
} from '../src/layout/layoutModel';
import type { KeyValueStore } from '../src/settings';

let dom: JSDOM;
let doc: Document;

const memoryStore = (): KeyValueStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
};

const click = (element: Element): void => {
  element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

before(() => {
  const htmlPath = join(process.cwd(), 'index.html');
  assert.ok(existsSync(htmlPath), `index.html missing at ${htmlPath}`);
  dom = new JSDOM(readFileSync(htmlPath, 'utf8'), { url: 'http://localhost/' });
  doc = dom.window.document;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.document = doc;
  globals.window = dom.window;
  globals.HTMLElement = dom.window.HTMLElement;
});

test('the real markup supports opening, editing, previewing and saving a layout', () => {
  const store = memoryStore();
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
  for (const [type, element] of elements) {
    assert.ok(element, `index.html is missing the ${type} component`);
  }
  // Mirrors the real registration in main.ts: the Content Area is measured
  // against the actual UI element, never a large panel wrapper.
  const contentRoots: Partial<Record<(typeof COMPONENT_TYPES)[number], string>> = {
    library: '.analysis-filter',
    moveTree: '.analyse__moves-panel',
    analysisBoard: '.analyse__board-frame',
    gameAnalysis: '.game-analysis',
    engine: '.analyse__engine',
    explorer: '.analyse__explorer',
    arrowLayers: '.arrow-layer-selector',
    editorBoard: '.editor-board__frame',
    positionInfo: '.editor-panel',
    editorOptions: '.editor-panel',
    whitePieces: '.editor-panel',
    blackPieces: '.editor-panel',
    fenIO: '.editor-panel',
  };

  const boardFrame = elements
    .get('analysisBoard')!
    .querySelector<HTMLElement>('.analyse__board-frame')!;
  const templateHeaders = [
    ['White', 'Player 1'],
    ['Black', 'Player 2'],
    ['WhiteElo', '1500'],
    ['BlackElo', '1500'],
    ['Result', '1-0'],
  ] as const;

  let activeEditor: LayoutEditor | undefined;
  const layout = new LayoutManager({
    root: pagesRoot,
    columns,
    store: componentStore,
    components: new Map(
      [...elements].map(([type, element]) => [
        type,
        {
          element,
          contentRoot: contentRoots[type],
          ...(type === 'analysisBoard'
            ? {
                setTemplate: (active: boolean) =>
                  renderGamePlayers(boardFrame, active ? templateHeaders : [], 'white'),
              }
            : {}),
        },
      ]),
    ),
    onChange: items => {
      if (activeEditor?.isOpen) activeEditor.handleLayoutChange(items);
      else controller.updateLayout(items);
    },
  });
  const controller = new AnalysisPagesController({ store, layout });
  controller.start();

  const editorRoot = doc.querySelector<HTMLElement>('.layout-editor')!;
  assert.ok(editorRoot, 'index.html is missing the layout editor shell');
  const analysisContainer: LayoutContainer = { root: pagesRoot, columns, mode: 'grid' };
  const closes: boolean[] = [];
  const editor = new LayoutEditor({
    root: editorRoot,
    layout,
    pages: controller,
    analysisContainer,
    onClose: saved => closes.push(saved),
  });
  activeEditor = editor;

  assert.equal(editor.open(DEFAULT_ANALYSIS_PAGE_ID), true);
  assert.equal(editorRoot.hidden, false);
  const board = elements.get('analysisBoard')!;
  assert.ok(
    editorRoot.querySelector('.layout-editor__grid')!.contains(board),
    'live components move into the editor workspace',
  );
  assert.equal(pagesRoot.contains(board), false);
  assert.ok(
    board.classList.contains('layout-item--template'),
    'the editor swaps in the stable component template',
  );
  assert.match(
    boardFrame.getAttribute('aria-label') ?? '',
    /Player 1 \(1500\) — 1-0 — Player 2 \(1500\)/,
    'the board template includes sample players and a result',
  );
  assert.equal(
    editorRoot.querySelector<HTMLElement>('[data-layout-column="middle"]')!.hidden,
    false,
  );
  assert.equal(
    board.querySelector<HTMLElement>('.layout-item__remove')!.hidden,
    true,
    'the permanent page does not offer removing its analysis board',
  );

  // Every component exposes two boundaries: the outer element owns layout
  // space, the inner wrapper owns the live UI and can be aligned inside it.
  const inner = board.querySelector<HTMLElement>(':scope > .layout-item__inner')!;
  assert.ok(inner, 'the inner boundary is created for every component');
  assert.ok(inner.contains(board.querySelector('.analyse__board-row')));
  assert.equal(inner.dataset.contentRoot, 'analyse__board-frame');
  assert.equal(
    elements.get('arrowLayers')!.querySelector<HTMLElement>(':scope > .layout-item__inner')!
      .dataset.contentRoot,
    'arrow-layer-selector',
  );
  assert.equal(
    elements.get('moveTree')!.querySelector<HTMLElement>(':scope > .layout-item__inner')!
      .dataset.contentRoot,
    'analyse__moves-panel',
  );
  // The live UI is inside a clipped viewport; the Content Area handles stay
  // outside it so clipping can never hide or block them.
  const viewport = inner.querySelector<HTMLElement>(':scope > .layout-item__viewport')!;
  assert.ok(viewport, 'the Content Area has a clipped content viewport');
  assert.ok(viewport.contains(board.querySelector('.analyse__board-row')));
  assert.equal(
    viewport.querySelectorAll('.layout-item__resize').length,
    0,
    'resize handles are not inside the clipped viewport',
  );
  for (const handle of inner.querySelectorAll(':scope > .layout-item__resize--inner')) {
    assert.equal(handle.parentElement, inner, 'Content Area handles remain direct children');
  }
  const arrowInner = elements
    .get('arrowLayers')!
    .querySelector<HTMLElement>(':scope > .layout-item__inner')!;
  const arrowViewport = arrowInner.querySelector<HTMLElement>(
    ':scope > .layout-item__viewport',
  )!;
  assert.ok(
    arrowViewport.querySelector('.arrow-layer-selector'),
    'the Engine/Explorer/Theory pills sit inside the Content Area viewport',
  );
  // Every component uses the same two-layer structure: Content Area wrapper
  // (outline + handles) and clipped viewport (live UI).
  for (const [type, element] of elements) {
    const itemInner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    const itemViewport = itemInner?.querySelector<HTMLElement>(
      ':scope > .layout-item__viewport',
    );
    assert.ok(itemInner, `${type} has a Content Area`);
    assert.ok(itemViewport, `${type} has a clipped content viewport`);
    const rootSelector = contentRoots[type];
    if (rootSelector) {
      const root = element.querySelector<HTMLElement>(rootSelector);
      if (root) assert.ok(itemViewport!.contains(root), `${type} content sits inside the viewport`);
    }
  }
  assert.deepEqual(
    [...board.querySelectorAll<HTMLElement>('.layout-item__align')].map(
      button => button.dataset.alignAxis,
    ),
    ['horizontal', 'vertical'],
  );
  // The Content Area has no reserved grip: in the editor the whole area is the
  // drag surface. It has its own eight resize handles.
  assert.equal(
    inner.querySelector(':scope > .layout-item__inner-grip'),
    null,
    'no reserved content grip',
  );
  assert.deepEqual(
    [...inner.querySelectorAll<HTMLElement>('.layout-item__resize--inner')].map(
      handle => handle.dataset.resizeEdge,
    ),
    ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'],
  );
  // The Layout Container exposes all eight handles.
  const outerEdges = [...board.querySelectorAll<HTMLElement>('.layout-item__resize')]
    .filter(handle => !handle.classList.contains('layout-item__resize--inner'))
    .map(handle => handle.className.split('--')[1]);
  assert.deepEqual([...outerEdges].sort(), ['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w']);
  assert.match(
    board.querySelector<HTMLElement>('[data-align-axis="horizontal"]')!.title,
    /Content Area/,
  );
  assert.ok(board.querySelector('.layout-item__settings'), 'box settings are available');
  const boardItem = editor.currentPage!.layout.find(entry => entry.type === 'analysisBoard')!;
  assert.ok(boardItem.outer && boardItem.inner, 'saved layout carries both boxes');

  // The categorized library is populated from the model.
  const categories = [...editorRoot.querySelectorAll('.layout-library__category > summary')].map(
    summary => summary.textContent,
  );
  assert.deepEqual(categories, ['Layout', 'Boards', 'Analysis', 'Editor tools']);

  // Add a component the page does not have yet.
  const addPositionInfo = editorRoot.querySelector<HTMLButtonElement>(
    '[data-add-component="positionInfo"]',
  )!;
  assert.equal(addPositionInfo.disabled, false);
  click(addPositionInfo);
  assert.ok(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'));
  assert.ok(
    editorRoot.querySelector('.layout-editor__grid')!.contains(elements.get('positionInfo')!),
    'a newly added component is mounted in the workspace',
  );
  assert.equal(editor.isDirty, true);

  // Preview toggles the editor chrome off, Escape returns to editing.
  click(editorRoot.querySelector<HTMLElement>('[data-editor-action="preview"]')!);
  assert.equal(editor.isPreview, true);
  assert.ok(editorRoot.classList.contains('layout-editor--preview'));
  doc.dispatchEvent(
    new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  assert.equal(editor.isPreview, false);

  // Save persists the draft and restores the live analysis page.
  click(editorRoot.querySelector<HTMLElement>('[data-editor-action="save"]')!);
  assert.equal(editor.isOpen, false);
  assert.deepEqual(closes, [false]);
  assert.ok(pagesRoot.contains(board), 'components return to the analysis page');
  assert.equal(
    board.classList.contains('layout-item--template'),
    false,
    'the live depiction is restored after saving',
  );
  assert.equal(
    boardFrame.classList.contains('has-players'),
    false,
    'sample player bars are removed when the template ends',
  );
  assert.ok(
    loadPages(store).pages
      .find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID)!
      .layout.some(entry => entry.type === 'positionInfo'),
    'the added component is persisted',
  );

  // Reopening shows the saved layout and is clean.
  assert.equal(editor.open(DEFAULT_ANALYSIS_PAGE_ID), true);
  assert.equal(editor.isDirty, false);
  assert.ok(editor.currentPage!.layout.some(entry => entry.type === 'positionInfo'));
  click(editorRoot.querySelector<HTMLElement>('[data-editor-action="cancel"]')!);
  assert.equal(editor.isOpen, false);
  assert.ok(pagesRoot.contains(board));

  // Collapsing a component from the normal analysis view persists immediately.
  const engine = elements.get('engine')!;
  click(engine.querySelector<HTMLElement>('.layout-item__collapse')!);
  assert.equal(engine.classList.contains('layout-item--collapsed'), true);
  assert.equal(
    loadPages(store)
      .pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID)!
      .layout.find(entry => entry.type === 'engine')!.collapsed,
    true,
  );
});
