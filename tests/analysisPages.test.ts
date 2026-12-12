// Analysis pages: layout sanitization, compatibility, columns/presets,
// permanent-page protection, persistence and the page controller.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnalysisPagesController } from '../src/analysisPages';
import {
  DEFAULT_ANALYSIS_PAGE_ID,
  DEFAULT_EDITOR_PAGE_ID,
  DEFAULT_PREPARATION_PAGE_ID,
  DEFAULT_SECOND_ANALYSIS_PAGE_ID,
  DEFAULT_STUDY_PAGE_ID,
  applyPreset,
  canAddComponent,
  canDeletePage,
  clonePage,
  componentAvailability,
  createDefaultPages,
  createLayoutBoxes,
  createPage,
  defaultLayout,
  duplicatePage,
  loadPages,
  movePage,
  movePageTo,
  removeComponentFromPage,
  removePage,
  sanitizePage,
  sanitizePages,
  savePages,
  setColumnEnabled,
  setComponentAlignment,
  setComponentBox,
  setComponentPosition,
  cycleComponentAlignment,
  setColumnWidths,
  type AnalysisPage,
  type LayoutItem,
  type PagesState,
} from '../src/layout/layoutModel';
import type { LayoutManager } from '../src/layout/layoutManager';
import type { KeyValueStore } from '../src/settings';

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

const layoutItem = (
  type: LayoutItem['type'],
  column: LayoutItem['column'],
  order: number,
  extra: Partial<LayoutItem> = {},
): LayoutItem => {
  const { outer, inner } = createLayoutBoxes(type, extra.width ?? 100, extra.height ?? null);
  return {
    type,
    column,
    order,
    width: outer.width,
    height: outer.height,
    settings: {},
    collapsed: false,
    outer,
    inner,
    ...extra,
  };
};

const withBase = (page: Partial<AnalysisPage> & Pick<AnalysisPage, 'id' | 'kind'>): AnalysisPage => ({
  name: 'Page',
  permanent: false,
  layout: [],
  columns: [
    { id: 'left', width: 22, scroll: true },
    { id: 'middle', width: 56, scroll: true },
    { id: 'right', width: 22, scroll: true },
  ],
  scroll: 'independent',
  preset: 'three',
  ...page,
});

test('default pages: the captured Analysis/Preparation, Analysis, Preparation, Study and Board editor', () => {
  const state = createDefaultPages();
  assert.deepEqual(
    state.pages.map(page => [page.id, page.name, page.kind, page.permanent]),
    [
      [DEFAULT_ANALYSIS_PAGE_ID, 'Analysis/Preparation', 'analysis', true],
      [DEFAULT_SECOND_ANALYSIS_PAGE_ID, 'Analysis', 'analysis', false],
      [DEFAULT_PREPARATION_PAGE_ID, 'Preparation', 'analysis', false],
      [DEFAULT_STUDY_PAGE_ID, 'Study', 'analysis', false],
      [DEFAULT_EDITOR_PAGE_ID, 'Board editor', 'editor', false],
    ],
  );
  assert.equal(state.defaultPageId, DEFAULT_ANALYSIS_PAGE_ID);
  assert.equal(state.version, 6);
});

test('the captured default pages keep their columns and component order', () => {
  const state = createDefaultPages();
  const analysis = state.pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID)!;
  assert.deepEqual(
    analysis.columns.map(column => [column.id, column.width]),
    [
      ['left', 22.1],
      ['middle', 51.7],
      ['right', 26.2],
    ],
  );
  assert.deepEqual(
    analysis.layout.map(entry => [entry.column, entry.type]),
    [
      ['left', 'arrowLayers'],
      ['left', 'library'],
      ['left', 'explorer'],
      ['middle', 'analysisBoard'],
      ['middle', 'gameAnalysis'],
      ['right', 'engine'],
      ['right', 'moveTree'],
    ],
  );

  const second = state.pages.find(page => page.id === DEFAULT_SECOND_ANALYSIS_PAGE_ID)!;
  assert.deepEqual(
    second.columns.map(column => [column.id, column.width]),
    [
      ['left', 70.7],
      ['middle', 29.3],
    ],
  );
  assert.deepEqual(
    second.layout.map(entry => [entry.column, entry.type]),
    [
      ['left', 'analysisBoard'],
      ['left', 'gameAnalysis'],
      ['middle', 'arrowLayers'],
      ['middle', 'engine'],
      ['middle', 'moveTree'],
    ],
  );

  const preparation = state.pages.find(page => page.id === DEFAULT_PREPARATION_PAGE_ID)!;
  assert.deepEqual(
    preparation.columns.map(column => [column.id, column.width]),
    [
      ['left', 23.1],
      ['middle', 53.6],
      ['right', 23.3],
    ],
  );
  assert.deepEqual(
    preparation.layout.map(entry => [entry.column, entry.type]),
    [
      ['left', 'arrowLayers'],
      ['left', 'library'],
      ['left', 'moveTree'],
      ['middle', 'analysisBoard'],
      ['right', 'engine'],
      ['right', 'explorer'],
    ],
  );

  const editor = state.pages.find(page => page.id === DEFAULT_EDITOR_PAGE_ID)!;
  assert.deepEqual(
    editor.layout.map(entry => entry.type),
    ['blackPieces', 'editorBoard', 'whitePieces', 'editorOptions', 'positionInfo', 'fenIO'],
  );
  assert.equal(
    editor.layout.find(entry => entry.type === 'editorBoard')!.settings.swapPieceBoxes,
    true,
  );
});

test('default layouts keep the board component on its matching page kind', () => {
  const analysis = defaultLayout('analysis').map(entry => entry.type);
  assert.ok(analysis.includes('analysisBoard'));
  assert.ok(analysis.includes('arrowLayers'));
  assert.ok(!analysis.includes('editorBoard'));

  const editor = defaultLayout('editor').map(entry => entry.type);
  assert.ok(editor.includes('editorBoard'));
  assert.ok(!editor.includes('analysisBoard'));
  assert.ok(!editor.includes('arrowLayers'));
  assert.deepEqual(
    editor,
    ['positionInfo', 'editorOptions', 'editorBoard', 'fenIO', 'whitePieces', 'blackPieces'],
  );
});

test('sanitizePage restores the permanent board and drops the wrong board kind', () => {
  const permanent = sanitizePage(
    withBase({
      id: DEFAULT_ANALYSIS_PAGE_ID,
      kind: 'analysis',
      permanent: true,
      layout: [layoutItem('editorBoard', 'middle', 0), layoutItem('moveTree', 'left', 0)],
    }),
  );
  assert.deepEqual(
    permanent.layout.map(entry => entry.type).sort(),
    ['analysisBoard', 'moveTree'],
  );

  const editor = sanitizePage(
    withBase({
      id: 'e',
      kind: 'editor',
      layout: [layoutItem('analysisBoard', 'middle', 0)],
    }),
  );
  assert.deepEqual(editor.layout, []);
});

test('sanitizePage deduplicates types, clamps sizes, and fills settings', () => {
  const page = sanitizePage(
    withBase({
      id: 'p',
      kind: 'editor',
      layout: [
        layoutItem('editorBoard', 'middle', 3, { width: 5, height: 10, settings: {} }),
        layoutItem('editorBoard', 'left', 0),
        layoutItem('positionInfo', 'left', 5, { width: 250, height: 1 }),
        layoutItem('fenIO', 'middle', -2, { width: 80, height: 500 }),
      ],
    }),
  );

  assert.equal(page.layout.filter(entry => entry.type === 'editorBoard').length, 1);
  const board = page.layout.find(entry => entry.type === 'editorBoard')!;
  assert.equal(board.width, 25, 'width is clamped to 25..100');
  assert.equal(board.height, 300, 'height is clamped to the component minimum');
  assert.equal(board.settings.swapPieceBoxes, true, 'default instance setting applied');
  assert.equal(board.collapsed, false);

  const info = page.layout.find(entry => entry.type === 'positionInfo')!;
  assert.equal(info.width, 100);
  assert.equal(info.height, 160);

  const fen = page.layout.find(entry => entry.type === 'fenIO')!;
  assert.equal(fen.order, 0, 'negative order is normalized');
});

test('sanitizePage keeps each column order contiguous', () => {
  const page = sanitizePage(
    withBase({
      id: 'p',
      kind: 'analysis',
      layout: [
        layoutItem('engine', 'right', 9),
        layoutItem('explorer', 'right', 2),
        layoutItem('analysisBoard', 'middle', 4),
        layoutItem('library', 'left', 7),
        layoutItem('moveTree', 'left', 1),
      ],
    }),
  );
  const order = (column: LayoutItem['column']): number[] =>
    page.layout
      .filter(entry => entry.column === column)
      .sort((a, b) => a.order - b.order)
      .map(entry => entry.order);
  assert.deepEqual(order('left'), [0, 1]);
  assert.deepEqual(order('middle'), [0]);
  assert.deepEqual(order('right'), [0, 1]);
});

test('columns are sanitized, normalized and always include an item column', () => {
  const page = sanitizePage(
    withBase({
      id: 'p',
      kind: 'analysis',
      columns: [
        { id: 'middle', width: 100, scroll: true },
        { id: 'middle', width: 20, scroll: true },
      ],
      layout: [
        layoutItem('analysisBoard', 'middle', 0),
        layoutItem('engine', 'right', 0),
      ],
    }),
  );
  assert.deepEqual(page.columns.map(column => column.id), ['middle']);
  assert.equal(page.columns[0]!.width, 100);
  assert.equal(
    page.layout.find(entry => entry.type === 'engine')!.column,
    'middle',
    'items in removed columns move to the primary column',
  );
});

test('component compatibility is centralized', () => {
  const permanent = createDefaultPages().pages[0]!;
  assert.equal(canAddComponent(permanent, 'editorBoard'), false);
  assert.match(componentAvailability(permanent, 'editorBoard').reason ?? '', /permanent/i);

  const editor = createPage('editor', 'Editor');
  assert.equal(canAddComponent(editor, 'analysisBoard'), false);
  assert.equal(canAddComponent(editor, 'arrowLayers'), false, 'arrow layers are analysis-only');
  assert.equal(canAddComponent(editor, 'whitePieces'), false, 'already present');

  const bare = removeComponentFromPage(editor, 'editorBoard');
  assert.equal(canAddComponent(bare, 'whitePieces'), false);
  assert.match(componentAvailability(bare, 'whitePieces').reason ?? '', /board editor/i);
});

test('removing the board editor also removes its piece selectors', () => {
  const editor = createPage('editor', 'Editor');
  const next = removeComponentFromPage(editor, 'editorBoard');
  assert.ok(!next.layout.some(entry => entry.type === 'editorBoard'));
  assert.ok(!next.layout.some(entry => entry.type === 'whitePieces'));
  assert.ok(!next.layout.some(entry => entry.type === 'blackPieces'));
});

test('the permanent analysis board cannot be removed', () => {
  const permanent = createDefaultPages().pages[0]!;
  const next = removeComponentFromPage(permanent, 'analysisBoard');
  assert.equal(next.layout.some(entry => entry.type === 'analysisBoard'), true);
});

test('presets move hidden-column components into the visible structure', () => {
  const page = createPage('analysis', 'A');
  const full = applyPreset(page, 'full');
  assert.deepEqual(full.columns.map(column => column.id), ['middle']);
  assert.equal(full.scroll, 'shared');
  assert.equal(full.preset, 'full');
  assert.ok(full.layout.every(entry => entry.column === 'middle'));

  const two = applyPreset(page, 'two');
  assert.deepEqual(two.columns.map(column => column.id), ['left', 'middle']);
  assert.ok(two.layout.every(entry => entry.column !== 'right'));

  const three = applyPreset(two, 'three');
  assert.deepEqual(three.columns.map(column => column.id), ['left', 'middle', 'right']);
});

test('column widths and column visibility are user controlled', () => {
  const page = createPage('analysis', 'A');
  const resized = setColumnWidths(page, { left: 15, middle: 60, right: 25 });
  assert.equal(resized.preset, 'custom');
  assert.deepEqual(
    resized.columns.map(column => Math.round(column.width)),
    [15, 60, 25],
  );

  const hidden = setColumnEnabled(page, 'right', false);
  assert.deepEqual(hidden.columns.map(column => column.id), ['left', 'middle']);
  assert.ok(hidden.layout.every(entry => entry.column !== 'right'));
  assert.equal(hidden.preset, 'custom');

  const shown = setColumnEnabled(hidden, 'right', true);
  assert.deepEqual(shown.columns.map(column => column.id), ['left', 'middle', 'right']);
});

test('sanitizePages repairs the permanent page and migrates old data', () => {
  const state = sanitizePages({
    version: 1,
    defaultPageId: 'missing',
    pages: [
      {
        id: 'one',
        name: 'One',
        kind: 'analysis',
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      } as AnalysisPage,
      { id: 'one', name: 'Duplicate id', kind: 'analysis', layout: [] },
      { id: '', name: 'No id', kind: 'analysis', layout: [] },
      {
        id: 'two',
        name: 'Two',
        kind: 'editor',
        layout: [layoutItem('editorBoard', 'middle', 0)],
      } as AnalysisPage,
    ],
  } as unknown as PagesState);
  assert.equal(state.version, 6);
  assert.deepEqual(
    state.pages.map(page => page.id),
    [
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      'one',
      'two',
    ],
  );
  assert.equal(state.defaultPageId, DEFAULT_ANALYSIS_PAGE_ID);
  assert.equal(state.pages[0]!.permanent, true);
  assert.ok(state.pages[0]!.layout.some(entry => entry.type === 'analysisBoard'));
  assert.equal(state.pages[1]!.permanent, false);
});

test('legacy layouts receive inner and outer boxes equal to their old size', () => {
  const state = sanitizePages({
    version: 3 as unknown as PagesState['version'],
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        kind: 'analysis',
        permanent: true,
        layout: [layoutItem('engine', 'right', 0, { width: 60, height: 320 })],
      }),
    ],
  });
  const engine = state.pages[0]!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(engine.outer.width, 60);
  assert.equal(engine.outer.height, 320);
  assert.equal(engine.inner.width, 100);
  assert.equal(engine.inner.height, null);
  assert.equal(engine.outer.padding, 0);
});

test('a Content Area is clamped to its Layout Container', () => {
  const page = createDefaultPages().pages[0]!;
  const container = setComponentBox(page, 'engine', 'outer', {
    padding: 12,
    height: 320,
  });
  const boxed = setComponentBox(container, 'engine', 'inner', { width: 90, height: 500 });
  const engine = boxed.layout.find(entry => entry.type === 'engine')!;
  assert.equal(engine.outer.width, 100);
  assert.equal(engine.outer.height, 320, 'the container is not resized by the content');
  assert.equal(engine.height, 320, 'the legacy mirror follows the container');
  assert.equal(engine.inner.width, 90);
  assert.equal(engine.inner.height, 296, 'content height is clipped to the container content box');
  assert.ok(engine.outer.minHeight >= engine.inner.minHeight + engine.outer.padding * 2);
});

test('resizing the Content Area never grows or moves the Layout Container', () => {
  const page = createDefaultPages().pages[0]!;
  const container = setComponentBox(page, 'engine', 'outer', {
    padding: 10,
    height: 200,
  });
  const boxed = setComponentBox(container, 'engine', 'inner', { height: 300 });
  const engine = boxed.layout.find(entry => entry.type === 'engine')!;
  assert.equal(engine.outer.height, 200, 'the container keeps its size');
  assert.equal(engine.height, 200, 'the legacy mirror keeps its size');
  assert.equal(engine.inner.height, 180, 'the content is clipped, not the container grown');
  assert.equal(engine.outer.padding, 10);
});

test('Content Area alignment is independent per axis with three states each', () => {
  const page = createDefaultPages().pages[0]!;
  const placed = setComponentAlignment(page, 'engine', 'horizontal', 'right');
  const withH = placed.layout.find(entry => entry.type === 'engine')!;
  assert.equal(withH.inner.alignH, 'right');
  assert.equal(withH.inner.alignV, 'top', 'the other axis is untouched');

  const both = setComponentAlignment(placed, 'engine', 'vertical', 'bottom');
  const withBoth = both.layout.find(entry => entry.type === 'engine')!;
  assert.equal(withBoth.inner.alignH, 'right');
  assert.equal(withBoth.inner.alignV, 'bottom');

  // A value from the wrong axis is ignored rather than corrupting the box.
  const ignored = setComponentAlignment(both, 'engine', 'horizontal', 'bottom' as never);
  assert.equal(ignored.layout.find(entry => entry.type === 'engine')!.inner.alignH, 'right');
});

test('free Content Area positions are additive and cleared by alignment', () => {
  const page = createDefaultPages().pages[0]!;
  const placed = setComponentPosition(page, 'engine', { x: 123, y: 45 });
  const free = placed.layout.find(entry => entry.type === 'engine')!;
  assert.equal(free.inner.x, 123);
  assert.equal(free.inner.y, 45);

  // Alignment is still persisted independently; it takes over placement again
  // and removes the offsets so the two models cannot disagree.
  const aligned = setComponentAlignment(placed, 'engine', 'horizontal', 'center');
  const flat = aligned.layout.find(entry => entry.type === 'engine')!;
  assert.equal(flat.inner.alignH, 'center');
  assert.equal(flat.inner.x, null);
  assert.equal(flat.inner.y, null);

  // Invalid/negative values fall back to alignment rather than corrupting the
  // saved layout.
  const cleaned = sanitizePage(
    setComponentPosition(page, 'engine', { x: -10, y: Number.NaN }),
  );
  const sanitized = cleaned.layout.find(entry => entry.type === 'engine')!;
  assert.equal(sanitized.inner.x, null);
  assert.equal(sanitized.inner.y, null);
});

test('cycleComponentAlignment walks the three placements on each axis', () => {
  let page = createDefaultPages().pages[0]!;
  const horizontal: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    page = cycleComponentAlignment(page, 'engine', 'horizontal');
    horizontal.push(page.layout.find(entry => entry.type === 'engine')!.inner.alignH);
  }
  // The captured Analysis page starts at center, so the cycle is right → left → center.
  assert.deepEqual(horizontal, ['right', 'left', 'center', 'right']);

  let vertical: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    page = cycleComponentAlignment(page, 'engine', 'vertical');
    vertical.push(page.layout.find(entry => entry.type === 'engine')!.inner.alignV);
  }
  assert.deepEqual(vertical, ['center', 'bottom', 'top', 'center']);
});

test('legacy single-axis alignment migrates to both axes', () => {
  const rawBox = (align: string, width: number): Record<string, unknown> => ({
    width,
    height: 300,
    padding: 4,
    align,
    minWidth: 40,
    minHeight: 40,
  });
  const state = sanitizePages({
    version: 6 as unknown as PagesState['version'],
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        kind: 'analysis',
        permanent: true,
        layout: [
          {
            ...layoutItem('engine', 'right', 0),
            width: 50,
            height: 300,
            outer: rawBox('end', 50),
            inner: rawBox('center', 100),
          } as unknown as LayoutItem,
        ],
      }),
    ],
  });
  const engine = state.pages[0]!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(engine.outer.alignH, 'right', 'end → right');
  assert.equal(engine.outer.alignV, 'bottom', 'end → bottom');
  assert.equal(engine.inner.alignH, 'center');
  assert.equal(engine.inner.alignV, 'center');
  // Widths below 100% keep their legacy centred appearance when no alignment
  // was recorded at all.
  const fresh = createLayoutBoxes('engine', 60, null);
  assert.equal(fresh.outer.alignH, 'center');
  assert.equal(fresh.outer.alignV, 'top');
});

test('version-2 pages gain the arrow selector exactly once', () => {
  const state = sanitizePages({
    version: 2 as unknown as PagesState['version'],
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        kind: 'analysis',
        permanent: true,
        layout: [layoutItem('analysisBoard', 'middle', 0), layoutItem('engine', 'right', 0)],
      }),
      withBase({
        id: 'editor',
        kind: 'editor',
        layout: [layoutItem('editorBoard', 'middle', 0)],
      }),
    ],
  });

  const analysis = state.pages[0]!;
  const layers = analysis.layout.filter(entry => entry.type === 'arrowLayers');
  assert.equal(layers.length, 1, 'the selector is added once');
  assert.equal(layers[0]!.column, 'right');
  assert.equal(layers[0]!.order, 0, 'it sits before the other right-column items');
  assert.equal(
    analysis.layout.find(entry => entry.type === 'engine')!.order,
    1,
    'existing right-column items move down',
  );
  const editor = state.pages.find(page => page.id === DEFAULT_EDITOR_PAGE_ID)!;
  assert.ok(!editor.layout.some(entry => entry.type === 'arrowLayers'));

  const reloaded = sanitizePages(state);
  assert.equal(
    reloaded.pages[0]!.layout.filter(entry => entry.type === 'arrowLayers').length,
    1,
    'current-version data is not migrated again',
  );
});

test('current-version data is left alone even without the arrow selector', () => {
  const state = sanitizePages({
    version: 6 as unknown as PagesState['version'],
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        kind: 'analysis',
        permanent: true,
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
    ],
  });
  assert.ok(!state.pages[0]!.layout.some(entry => entry.type === 'arrowLayers'));
});

test('older saves gain the captured Analysis (1) and Preparation once', () => {
  const store = memoryStore();
  const legacy = {
    version: 4,
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        name: 'Analysis',
        kind: 'analysis',
        permanent: true,
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_STUDY_PAGE_ID,
        name: 'Study',
        kind: 'analysis',
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_EDITOR_PAGE_ID,
        name: 'Board editor',
        kind: 'editor',
        layout: [layoutItem('editorBoard', 'middle', 0)],
      }),
    ],
  };

  const migrated = sanitizePages(legacy as unknown as PagesState);
  assert.equal(migrated.version, 6);
  assert.deepEqual(
    migrated.pages.map(page => page.id),
    [
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
      DEFAULT_EDITOR_PAGE_ID,
    ],
    'the new templates slot in after the permanent page',
  );
  // The existing pages keep their own layouts; only the new templates are added.
  assert.equal(migrated.pages[3]!.layout.length, 1);
  assert.equal(
    migrated.pages[1]!.layout.some(entry => entry.type === 'analysisBoard'),
    true,
  );

  // The current version is now persisted, so deleting a template stays
  // deleted instead of being re-added on the next load.
  savePages(store, migrated);
  const without = loadPages(store);
  assert.equal(removePage(without, DEFAULT_SECOND_ANALYSIS_PAGE_ID), true);
  assert.equal(removePage(without, DEFAULT_PREPARATION_PAGE_ID), true);
  savePages(store, without);
  assert.deepEqual(
    loadPages(store).pages.map(page => page.id),
    [DEFAULT_ANALYSIS_PAGE_ID, DEFAULT_STUDY_PAGE_ID, DEFAULT_EDITOR_PAGE_ID],
  );
});

test('version-5 stock pages are refreshed to the corrected arrangements', () => {
  const legacy = {
    version: 5,
    defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
    pages: [
      withBase({
        id: DEFAULT_ANALYSIS_PAGE_ID,
        name: 'Analysis',
        kind: 'analysis',
        permanent: true,
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_SECOND_ANALYSIS_PAGE_ID,
        name: 'Analysis (1)',
        kind: 'analysis',
        columns: [
          { id: 'left', width: 22, scroll: true },
          { id: 'middle', width: 56, scroll: true },
          { id: 'right', width: 22, scroll: true },
        ],
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_PREPARATION_PAGE_ID,
        name: 'Preparation',
        kind: 'analysis',
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_STUDY_PAGE_ID,
        name: 'Study',
        kind: 'analysis',
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: 'custom',
        name: 'My page',
        kind: 'analysis',
        layout: [layoutItem('analysisBoard', 'middle', 0)],
      }),
      withBase({
        id: DEFAULT_EDITOR_PAGE_ID,
        name: 'Board editor',
        kind: 'editor',
        layout: [layoutItem('editorBoard', 'middle', 0)],
      }),
    ],
  };

  const state = sanitizePages(legacy as unknown as PagesState);
  assert.equal(state.version, 6);
  const byId = (id: string) => state.pages.find(page => page.id === id)!;
  assert.equal(byId(DEFAULT_ANALYSIS_PAGE_ID).name, 'Analysis/Preparation');
  assert.deepEqual(
    byId(DEFAULT_SECOND_ANALYSIS_PAGE_ID).columns.map(column => column.id),
    ['left', 'middle'],
  );
  assert.deepEqual(
    byId(DEFAULT_PREPARATION_PAGE_ID).columns.map(column => column.id),
    ['left', 'middle', 'right'],
  );
  assert.deepEqual(
    byId(DEFAULT_STUDY_PAGE_ID).columns.map(column => column.id),
    ['left', 'middle'],
  );
  // Pages outside the stock set keep whatever the user had arranged.
  assert.equal(byId('custom').layout.length, 1);
  assert.equal(byId('custom').name, 'My page');

  // A stock page deleted before the update is not resurrected by it.
  const deleted = legacy.pages.filter(page => page.id !== DEFAULT_PREPARATION_PAGE_ID);
  const next = sanitizePages({ ...legacy, pages: deleted } as unknown as PagesState);
  assert.equal(next.pages.some(page => page.id === DEFAULT_PREPARATION_PAGE_ID), false);
});

test('only the permanent analysis page is protected from deletion', () => {
  const state = createDefaultPages();
  assert.equal(canDeletePage(state, DEFAULT_ANALYSIS_PAGE_ID), false);
  assert.equal(canDeletePage(state, DEFAULT_STUDY_PAGE_ID), true);
  assert.equal(canDeletePage(state, DEFAULT_EDITOR_PAGE_ID), true);
  assert.equal(removePage(state, DEFAULT_ANALYSIS_PAGE_ID), false);
  assert.equal(removePage(state, DEFAULT_STUDY_PAGE_ID), true);
  assert.equal(state.pages.some(page => page.id === DEFAULT_ANALYSIS_PAGE_ID), true);
});

test('duplicatePage deep-copies the layout and never becomes permanent', () => {
  const state = createDefaultPages();
  const source = state.pages.find(page => page.id === DEFAULT_EDITOR_PAGE_ID)!;
  const sourceBoard = source.layout.find(entry => entry.type === 'editorBoard')!;
  sourceBoard.width = 55;
  sourceBoard.collapsed = true;
  const copy = duplicatePage(state, DEFAULT_EDITOR_PAGE_ID)!;
  assert.equal(copy.name, 'Board editor copy');
  assert.equal(copy.kind, 'editor');
  assert.equal(copy.permanent, false);
  assert.notEqual(copy.id, source.id);
  assert.deepEqual(copy.layout, source.layout);
  const copyBoard = copy.layout.find(entry => entry.type === 'editorBoard')!;
  copyBoard.settings.swapPieceBoxes = false;
  copyBoard.collapsed = false;
  assert.equal(sourceBoard.settings.swapPieceBoxes, true, 'settings are not shared');
  assert.equal(sourceBoard.collapsed, true, 'collapsed state is not shared');
  assert.equal(state.pages[state.pages.indexOf(source) + 1]!.id, copy.id);
});

test('movePage reorders pages and clamps at the edges', () => {
  const state = createDefaultPages();
  assert.equal(movePage(state, DEFAULT_EDITOR_PAGE_ID, -1), true);
  assert.deepEqual(
    state.pages.map(page => page.id),
    [
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_EDITOR_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
    ],
  );
  assert.equal(movePage(state, DEFAULT_ANALYSIS_PAGE_ID, -1), false);
  assert.equal(movePage(state, DEFAULT_STUDY_PAGE_ID, 5), false);
});

test('movePageTo reorders pages to an absolute index', () => {
  const state = createDefaultPages();
  assert.equal(movePageTo(state, DEFAULT_EDITOR_PAGE_ID, 0), true);
  assert.deepEqual(
    state.pages.map(page => page.id),
    [
      DEFAULT_EDITOR_PAGE_ID,
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
    ],
  );
  assert.equal(movePageTo(state, DEFAULT_EDITOR_PAGE_ID, 99), true, 'out-of-range clamps to the end');
  assert.deepEqual(
    state.pages.map(page => page.id),
    [
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
      DEFAULT_EDITOR_PAGE_ID,
    ],
  );
  assert.equal(movePageTo(state, 'missing', 0), false);
});

test('reorderTemplate persists the new page order', () => {
  const store = memoryStore();
  const { stub } = stubLayout();
  const controller = new AnalysisPagesController({ store, layout: stub });
  controller.start();
  assert.equal(controller.reorderTemplate(DEFAULT_EDITOR_PAGE_ID, 0), true);
  assert.deepEqual(
    loadPages(store).pages.map(page => page.id),
    [
      DEFAULT_EDITOR_PAGE_ID,
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
    ],
  );
});

test('savePages/loadPages round-trip columns, scrolling and collapsed state', () => {
  const store = memoryStore();
  const state = createDefaultPages();
  const page = state.pages[0]!;
  page.layout[0]!.width = 42;
  page.layout[0]!.outer.width = 42;
  page.layout[0]!.collapsed = true;
  page.columns = [
    { id: 'left', width: 18, scroll: true },
    { id: 'middle', width: 62, scroll: false },
    { id: 'right', width: 20, scroll: true },
  ];
  page.scroll = 'custom';
  page.preset = 'custom';
  savePages(store, state);
  const loaded = loadPages(store);
  assert.deepEqual(loaded.pages[0]!.layout, page.layout);
  assert.deepEqual(loaded.pages[0]!.columns, page.columns);
  assert.equal(loaded.pages[0]!.scroll, 'custom');
  assert.equal(loaded.pages[0]!.preset, 'custom');
});

test('Layout Container and Content Area dimensions persist independently', () => {
  const store = memoryStore();
  const state = createDefaultPages();
  const page = state.pages[0]!;
  const engine = page.layout.find(entry => entry.type === 'engine')!;
  engine.outer.width = 60;
  engine.outer.height = 420;
  engine.width = 60;
  engine.height = 420;
  engine.inner.width = 100;
  engine.inner.widthPx = 380;
  engine.inner.height = 360;
  engine.inner.x = 24;
  engine.inner.y = 18;
  savePages(store, state);

  const loaded = loadPages(store);
  const stored = loaded.pages[0]!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(stored.outer.width, 60);
  assert.equal(stored.outer.height, 420);
  assert.equal(stored.inner.widthPx, 380);
  assert.equal(stored.inner.height, 360);
  assert.equal(stored.inner.x, 24, 'free X offset round-trips');
  assert.equal(stored.inner.y, 18, 'free Y offset round-trips');
});

test('older saves without free offsets still load with alignment placement', () => {
  const store = memoryStore();
  const state = createDefaultPages();
  const engine = state.pages[0]!.layout.find(entry => entry.type === 'engine')!;
  // Simulate a layout saved before free positioning existed.
  delete (engine.inner as { x?: number | null }).x;
  delete (engine.inner as { y?: number | null }).y;
  savePages(store, state);

  const stored = loadPages(store).pages[0]!.layout.find(entry => entry.type === 'engine')!;
  assert.equal(stored.inner.x, null);
  assert.equal(stored.inner.y, null);
  assert.equal(stored.inner.alignH, engine.inner.alignH, 'alignment survives untouched');
  assert.equal(stored.inner.alignV, engine.inner.alignV);
});

test('loadPages falls back to defaults for missing or corrupt data', () => {
  const store = memoryStore();
  assert.deepEqual(loadPages(store), createDefaultPages());

  store.setItem('analysis.pages', '{not json');
  assert.deepEqual(loadPages(store), createDefaultPages());

  store.setItem('analysis.pages', JSON.stringify({ version: 1, pages: [], defaultPageId: 'x' }));
  const repaired = loadPages(store);
  assert.deepEqual(repaired, createDefaultPages(), 'an empty stored list falls back to the stock pages');
});

// ------------------------------------------------------------ controller

const stubLayout = () => {
  const calls = { pages: [] as string[] };
  const stub = {
    setPage: (page: AnalysisPage) => {
      calls.pages.push(page.id);
    },
  };
  return { stub: stub as unknown as LayoutManager, calls };
};

test('controller selects the permanent page and mounts its layout', () => {
  const store = memoryStore();
  const { stub, calls } = stubLayout();
  const activated: string[] = [];
  const controller = new AnalysisPagesController({
    store,
    layout: stub,
    onActivate: page => activated.push(page.id),
  });

  controller.start();
  assert.equal(controller.currentPageId, DEFAULT_ANALYSIS_PAGE_ID);
  assert.deepEqual(calls.pages, [DEFAULT_ANALYSIS_PAGE_ID]);
  assert.deepEqual(activated, [DEFAULT_ANALYSIS_PAGE_ID]);

  controller.select(DEFAULT_EDITOR_PAGE_ID);
  assert.equal(controller.currentPageId, DEFAULT_EDITOR_PAGE_ID);
  assert.equal(controller.isEditorPage, true);
  assert.deepEqual(calls.pages, [DEFAULT_ANALYSIS_PAGE_ID, DEFAULT_EDITOR_PAGE_ID]);
});

test('saveLayout sanitizes and persists the complete draft', () => {
  const store = memoryStore();
  const { stub } = stubLayout();
  const controller = new AnalysisPagesController({ store, layout: stub });
  controller.start();

  const draft = clonePage(controller.currentPage);
  draft.layout = draft.layout.filter(entry => entry.type !== 'explorer');
  const draftBoard = draft.layout.find(entry => entry.type === 'analysisBoard')!;
  draftBoard.height = 600;
  draftBoard.outer.height = 600;
  draftBoard.collapsed = true;
  draft.columns = [
    { id: 'left', width: 20, scroll: true },
    { id: 'middle', width: 60, scroll: true },
    { id: 'right', width: 20, scroll: true },
  ];
  draft.scroll = 'shared';
  draft.preset = 'custom';

  const saved = controller.saveLayout(DEFAULT_ANALYSIS_PAGE_ID, draft);
  assert.ok(saved);

  const stored = loadPages(store).pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID)!;
  assert.ok(!stored.layout.some(entry => entry.type === 'explorer'));
  const board = stored.layout.find(entry => entry.type === 'analysisBoard')!;
  assert.equal(board.height, 600);
  assert.equal(board.collapsed, true);
  assert.deepEqual(stored.columns, draft.columns);
  assert.equal(stored.scroll, 'shared');
  assert.equal(stored.preset, 'custom');
});

test('saveLayout keeps the page identity and permanent flag', () => {  const store = memoryStore();
  const { stub } = stubLayout();
  const controller = new AnalysisPagesController({ store, layout: stub });
  controller.start();
  const draft = clonePage(controller.currentPage);
  draft.id = 'hacked';
  draft.name = 'Renamed in editor';
  draft.permanent = false;
  const saved = controller.saveLayout(DEFAULT_ANALYSIS_PAGE_ID, draft)!;
  assert.equal(saved.id, DEFAULT_ANALYSIS_PAGE_ID);
  assert.equal(saved.permanent, true);
  assert.equal(saved.name, 'Renamed in editor');
});

test('updateLayout persists a collapse change made outside the editor', () => {
  const store = memoryStore();
  const { stub } = stubLayout();
  const controller = new AnalysisPagesController({ store, layout: stub });
  controller.start();
  const layout = clonePage(controller.currentPage).layout.map(entry =>
    entry.type === 'engine' ? { ...entry, collapsed: true } : entry,
  );
  controller.updateLayout(layout);
  const stored = loadPages(store).pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID)!;
  assert.equal(stored.layout.find(entry => entry.type === 'engine')!.collapsed, true);
});
