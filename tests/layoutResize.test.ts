// Pointer interaction contract for the two layout boxes.
//
// jsdom has no layout engine, so this harness derives rectangles from the
// inline styles the manager writes. That is enough to exercise the real
// pointer handlers: container handles, Content Area handles, clamping,
// handle priority and the continuous-resize rule.
import assert from 'node:assert/strict';
import { afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { LayoutManager } from '../src/layout/layoutManager';
import {
  COMPONENT_DEFS,
  createPage,
  type AnalysisPage,
  type LayoutItem,
} from '../src/layout/layoutModel';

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

const px = (value: string): number | null => {
  const parsed = Number.parseFloat(value);
  return value.endsWith('px') && Number.isFinite(parsed) ? parsed : null;
};

const pct = (value: string): number | null => {
  const parsed = Number.parseFloat(value);
  return value.endsWith('%') && Number.isFinite(parsed) ? parsed : null;
};

interface Harness {
  manager: LayoutManager;
  page: AnalysisPage;
  component: HTMLElement;
  inner: HTMLElement;
  column: HTMLElement;
  changes: LayoutItem[][];
}

const harness = (
  type: AnalysisPage['layout'][number]['type'],
  options: {
    outerWidth: number;
    outerHeight: number;
    innerWidth: number;
    innerHeight: number;
    /** Leave the Content Area auto-sized so the manager measures the UI. */
    auto?: boolean;
  },
): Harness => {
  const columnWidth = 1000;
  const column = doc.createElement('div');
  column.dataset.layoutColumn = 'middle';
  doc.body.append(column);

  const component = doc.createElement('section');
  component.dataset.component = type;
  component.innerHTML = '<div class="stub-ui"><span>UI</span></div>';
  column.append(component);

  const page = createPage('analysis', 'Resize test', 'resize-test');
  page.columns = [{ id: 'middle', width: 100, scroll: true }];
  const item: LayoutItem = {
    ...page.layout[0]!,
    type,
    column: 'middle',
    order: 0,
    width: (options.outerWidth / columnWidth) * 100,
    height: options.outerHeight,
    outer: {
      ...page.layout[0]!.outer,
      width: (options.outerWidth / columnWidth) * 100,
      height: options.outerHeight,
      padding: 0,
      minWidth: COMPONENT_DEFS[type].minWidth,
      minHeight: COMPONENT_DEFS[type].minHeight,
    },
    inner: {
      ...page.layout[0]!.inner,
      width: 100,
      widthPx: options.auto ? null : options.innerWidth,
      height: options.auto ? null : options.innerHeight,
      minWidth: 10,
      minHeight: 10,
    },
  };
  page.layout = [item];

  const changes: LayoutItem[][] = [];
  const manager = new LayoutManager({
    root: column,
    columns: { left: doc.createElement('aside'), middle: column, right: doc.createElement('aside') },
    components: new Map([[type, { element: component }]]),
    onChange: layout => changes.push(layout),
  });

  const inner = component.querySelector<HTMLElement>(':scope > .layout-item__inner')!;
  const chrome = component.querySelector<HTMLElement>(':scope > .layout-item__chrome')!;
  chrome.getBoundingClientRect = () => rect(0, 0, options.outerWidth, 30);
  column.getBoundingClientRect = () => rect(0, 0, columnWidth, 2000);
  const styleValue = (element: HTMLElement, key: 'width' | 'height', available: number): number => {
    const raw = element.style[key];
    const asPx = px(raw);
    if (asPx !== null) return asPx;
    const asPct = pct(raw);
    if (asPct !== null) return (asPct / 100) * available;
    return 0;
  };
  component.getBoundingClientRect = () => {
    const width = styleValue(component, 'width', columnWidth);
    const height = styleValue(component, 'height', 0);
    return rect(0, 0, width, height);
  };
  inner.getBoundingClientRect = () => {
    const available = component.getBoundingClientRect();
    const width = styleValue(inner, 'width', available.width);
    const height = styleValue(inner, 'height', 0);
    // Free placement writes left/top relative to the container's padding box
    // (padding is 0 in this harness), which is what a real layout returns.
    return rect(px(inner.style.left) ?? 0, px(inner.style.top) ?? 0, width, height);
  };
  const ui = component.querySelector<HTMLElement>('.stub-ui')!;
  ui.getBoundingClientRect = () => rect(0, 0, options.innerWidth, options.innerHeight);

  manager.setPage(page);
  manager.setEditMode(true);
  return { manager, page, component, inner, column, changes };
};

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
    }),
  );
};

const outerHandle = (component: HTMLElement, edge: string): HTMLElement =>
  component.querySelector<HTMLElement>(
    `.layout-item__resize--${edge}:not(.layout-item__resize--inner)`,
  )!;

const innerHandle = (component: HTMLElement, edge: string): HTMLElement =>
  component.querySelector<HTMLElement>(`.layout-item__resize--inner-${edge}`)!;

test('container handles resize the container without permanently resizing the content', () => {
  const h = harness('engine', { outerWidth: 500, outerHeight: 530, innerWidth: 500, innerHeight: 500 });
  assert.equal(h.inner.style.width, '500px');
  assert.equal(h.inner.style.height, '500px');

  pointer(outerHandle(h.component, 'se'), 'pointerdown', 500, 530);
  pointer(dom.window, 'pointermove', 300, 330);
  assert.equal(h.inner.style.width, '300px', 'shrink clips the content temporarily');
  assert.equal(h.inner.style.height, '330px', 'the header is outside the container, so all 330px stay available');
  pointer(dom.window, 'pointerup', 300, 330);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.widthPx, 300, 'the reduced size is committed on release');
  assert.equal(item.inner.height, 330);

  // A later, separate expansion must not grow the content again.
  pointer(outerHandle(h.component, 'se'), 'pointerdown', 300, 330);
  pointer(dom.window, 'pointermove', 700, 730);
  pointer(dom.window, 'pointerup', 700, 730);
  assert.equal(h.inner.style.width, '300px');
  assert.equal(h.inner.style.height, '330px');
  assert.equal(h.manager.page!.layout[0]!.inner.widthPx, 300);
  assert.equal(h.manager.page!.layout[0]!.inner.height, 330);
});

test('continuous container resizing restores the original content size before release', () => {
  const h = harness('engine', { outerWidth: 500, outerHeight: 530, innerWidth: 500, innerHeight: 500 });

  pointer(outerHandle(h.component, 'se'), 'pointerdown', 500, 530);
  pointer(dom.window, 'pointermove', 300, 330);
  assert.equal(h.inner.style.width, '300px', 'container 300 clips content to 300');
  assert.equal(h.inner.style.height, '330px', 'container 330 clips content to 330');
  pointer(dom.window, 'pointermove', 400, 430);
  assert.equal(h.inner.style.width, '400px', 'content recovers to 400 while the drag continues');
  assert.equal(h.inner.style.height, '430px', 'content recovers to 430 while the drag continues');
  pointer(dom.window, 'pointermove', 700, 730);
  assert.equal(h.inner.style.width, '500px', 'content never exceeds its original size');
  assert.equal(h.inner.style.height, '500px');
  pointer(dom.window, 'pointerup', 700, 730);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.widthPx, 500);
  assert.equal(item.inner.height, 500);
  assert.equal(item.outer.width, 70);
  assert.equal(item.outer.height, 730);
});

test('all eight container edges change only the requested axes', () => {
  for (const edge of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
    const h = harness('engine', {
      outerWidth: 500,
      outerHeight: 530,
      innerWidth: 300,
      innerHeight: 300,
    });
    const beforeWidth = h.component.style.width;
    const beforeHeight = h.component.style.height;
    const x = edge.includes('e') ? 500 : edge.includes('w') ? 0 : 250;
    const y = edge.includes('s') ? 530 : edge.includes('n') ? 0 : 265;
    pointer(outerHandle(h.component, edge), 'pointerdown', x, y);
    pointer(dom.window, 'pointermove', x + (edge.includes('e') ? 50 : edge.includes('w') ? -50 : 0), y + (edge.includes('s') ? 50 : edge.includes('n') ? -50 : 0));
    pointer(dom.window, 'pointerup', x, y);

    if (edge.includes('e') || edge.includes('w')) {
      assert.notEqual(h.component.style.width, beforeWidth, `${edge} resizes width`);
    } else {
      assert.equal(h.component.style.width, beforeWidth, `${edge} keeps width`);
    }
    if (edge.includes('n') || edge.includes('s')) {
      assert.notEqual(h.component.style.height, beforeHeight, `${edge} resizes height`);
    } else {
      assert.equal(h.component.style.height, beforeHeight, `${edge} keeps height`);
    }
  }
});

test('Content Area handles resize the content and never the container', () => {
  const h = harness('engine', { outerWidth: 600, outerHeight: 530, innerWidth: 300, innerHeight: 200 });
  const outerWidth = h.component.style.width;
  const outerHeight = h.component.style.height;

  pointer(innerHandle(h.component, 'se'), 'pointerdown', 300, 200);
  pointer(dom.window, 'pointermove', 450, 350);
  assert.equal(h.inner.style.width, '450px');
  assert.equal(h.inner.style.height, '350px');
  assert.equal(h.component.style.width, outerWidth, 'the container width is untouched');
  assert.equal(h.component.style.height, outerHeight, 'the container height is untouched');

  // Dragging beyond the container clamps instead of growing it.
  pointer(dom.window, 'pointermove', 2000, 2000);
  assert.equal(h.inner.style.width, '600px');
  assert.equal(h.inner.style.height, '530px');
  assert.equal(h.component.style.width, outerWidth);
  assert.equal(h.component.style.height, outerHeight);
  pointer(dom.window, 'pointerup', 2000, 2000);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.widthPx, 600);
  assert.equal(item.inner.height, 530);
  assert.equal(item.outer.width, 60);
  assert.equal(item.outer.height, 530);
});

test('board Content Areas resize freely because they include the player strips', () => {
  // The Content Area is the whole board frame (square + two player strips),
  // so a corner drag changes both axes independently instead of forcing a
  // square that would clip the strips.
  const h = harness('analysisBoard', {
    outerWidth: 600,
    outerHeight: 630,
    innerWidth: 500,
    innerHeight: 540,
  });

  pointer(innerHandle(h.component, 'se'), 'pointerdown', 500, 540);
  pointer(dom.window, 'pointermove', 560, 560);
  assert.equal(h.inner.style.width, '560px');
  assert.equal(h.inner.style.height, '560px');
  pointer(dom.window, 'pointerup', 560, 560);

  pointer(innerHandle(h.component, 'e'), 'pointerdown', 560, 280);
  pointer(dom.window, 'pointermove', 600, 280);
  assert.equal(h.inner.style.width, '600px');
  assert.equal(h.inner.style.height, '560px', 'a side drag changes only that axis');
  pointer(dom.window, 'pointerup', 600, 280);
  assert.equal(h.component.style.width, '60%', 'the container stays where it was');
  assert.equal(h.component.style.height, '630px');
});

test('Content Area follows the pointer 1:1 without resizing either box', () => {
  const h = harness('engine', { outerWidth: 600, outerHeight: 530, innerWidth: 300, innerHeight: 200 });
  const outerWidth = h.component.style.width;
  const outerHeight = h.component.style.height;
  const innerWidth = h.inner.style.width;
  const innerHeight = h.inner.style.height;

  pointer(h.inner, 'pointerdown', 100, 100);
  pointer(dom.window, 'pointermove', 150, 170);
  assert.equal(h.inner.style.left, '50px', 'grab offset is preserved while tracking');
  assert.equal(h.inner.style.top, '70px');
  pointer(dom.window, 'pointermove', 250, 270);
  assert.equal(h.inner.style.left, '150px', 'movement is exactly 1:1');
  assert.equal(h.inner.style.top, '170px');
  pointer(dom.window, 'pointerup', 250, 270);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.x, 150, 'the free position is persisted');
  assert.equal(item.inner.y, 170);
  assert.equal(h.inner.style.width, innerWidth);
  assert.equal(h.inner.style.height, innerHeight);
  assert.equal(h.component.style.width, outerWidth);
  assert.equal(h.component.style.height, outerHeight);
});

test('a click without movement leaves the Content Area untouched', () => {
  const h = harness('engine', { outerWidth: 600, outerHeight: 530, innerWidth: 300, innerHeight: 200 });
  const emitted = h.changes.length;
  const innerWidth = h.inner.style.width;
  const outerHeight = h.component.style.height;

  pointer(h.inner, 'pointerdown', 100, 100);
  pointer(dom.window, 'pointerup', 100, 100);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.x, null, 'a plain click commits no free offset');
  assert.equal(item.inner.y, null);
  assert.equal(h.inner.style.position, '', 'the Content Area stays in normal flow');
  assert.equal(h.inner.style.width, innerWidth);
  assert.equal(h.component.style.height, outerHeight);
  assert.equal(h.changes.length, emitted, 'a plain click emits no layout change');
});

test('editor templates size the Content Area without moving the live child', () => {
  const h = harness('arrowLayers', {
    outerWidth: 600,
    outerHeight: 530,
    innerWidth: 260,
    innerHeight: 30,
    auto: true,
  });
  // The harness applies edit mode after the first page render; re-apply so the
  // template-aware auto sizing runs with the template class present.
  h.manager.setPage(h.page);

  assert.equal(h.inner.style.height, '30px', 'the Content Area hugs naturally compact content');
  assert.equal(h.inner.style.width, '260px');
  const viewport = h.inner.querySelector<HTMLElement>(':scope > .layout-item__viewport')!;
  assert.ok(viewport, 'the live UI sits in a clipped viewport');
  const ui = h.component.querySelector<HTMLElement>('.stub-ui')!;
  assert.ok(viewport.contains(ui), 'the child keeps its normal origin inside the viewport');
  assert.equal(
    viewport.querySelectorAll('.layout-item__resize--inner').length,
    0,
    'resize handles stay outside the clipped viewport',
  );
  assert.equal(ui.style.minHeight, '', 'the template does not stretch the rendered child');
});

test('auto-height piece selectors can shrink the container to their content area', () => {
  const h = harness('whitePieces', {
    outerWidth: 300,
    outerHeight: 120,
    innerWidth: 300,
    innerHeight: 75,
    auto: true,
  });
  h.manager.setPage(h.page);
  assert.equal(h.inner.style.height, 'auto', 'the Content Area stays content-fitted');
  assert.equal(h.inner.style.minHeight, '0px', 'the Content Area does not inherit a minimum height');
  assert.equal(h.component.style.minHeight, '40px', 'the old 120px container floor is gone');

  pointer(outerHandle(h.component, 's'), 'pointerdown', 150, 120);
  pointer(dom.window, 'pointermove', 150, 75);
  pointer(dom.window, 'pointerup', 150, 75);

  assert.equal(h.component.style.height, '75px', 'the container shrinks to the Content Area');
  assert.equal(h.inner.style.height, 'auto');
  const item = h.manager.page!.layout[0]!;
  assert.equal(item.outer.height, 75);
  assert.equal(item.inner.height, null, 'the Content Area stays content-fitted');
});

test('auto-height piece selectors resize their Content Area when the container gets shorter', () => {
  const h = harness('whitePieces', {
    outerWidth: 300,
    outerHeight: 120,
    innerWidth: 300,
    innerHeight: 75,
    auto: true,
  });
  h.manager.setPage(h.page);

  pointer(outerHandle(h.component, 's'), 'pointerdown', 150, 120);
  pointer(dom.window, 'pointermove', 150, 50);
  assert.equal(h.component.style.height, '50px', 'the container border moved inside the content');
  assert.equal(h.inner.style.height, '50px', 'the Content Area shrinks with the container height');
  pointer(dom.window, 'pointermove', 150, 120);
  assert.equal(h.inner.style.height, 'auto', 'expanding again restores the content-fitted height');
  pointer(dom.window, 'pointermove', 150, 50);
  pointer(dom.window, 'pointerup', 150, 50);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.outer.height, 50);
  assert.equal(item.inner.height, null, 'auto-height content is still not stored as fixed');

  // Reopening the same layout clamps the content area to the persisted
  // shorter container instead of overflowing past its border.
  h.manager.setPage(h.manager.page!);
  assert.equal(h.inner.style.height, '50px');
});

test('piece selector Content Areas can be taller than their UI and resize vertically like a board', () => {
  const h = harness('whitePieces', {
    outerWidth: 600,
    outerHeight: 240,
    innerWidth: 300,
    innerHeight: 100,
  });
  h.manager.setPage(h.page);
  assert.equal(h.inner.style.height, '100px', 'a fixed Content Area keeps its height');
  assert.equal(h.inner.dataset.heightAuto, 'false');

  pointer(innerHandle(h.component, 's'), 'pointerdown', 300, 100);
  pointer(dom.window, 'pointermove', 300, 180);
  assert.equal(h.inner.style.height, '180px', 'the bottom Content Area border resizes height');
  pointer(dom.window, 'pointermove', 300, 400);
  assert.equal(h.inner.style.height, '240px', 'growth is capped by the container height');
  pointer(dom.window, 'pointerup', 300, 400);
  assert.equal(h.manager.page!.layout[0]!.inner.height, 240);

  pointer(outerHandle(h.component, 's'), 'pointerdown', 300, 240);
  pointer(dom.window, 'pointermove', 300, 120);
  assert.equal(h.inner.style.height, '120px', 'the shorter container height shrinks the Content Area');
  pointer(dom.window, 'pointerup', 300, 120);
  const item = h.manager.page!.layout[0]!;
  assert.equal(item.outer.height, 120);
  assert.equal(item.inner.height, 120, 'the constrained Content Area height is persisted');
});

test('editor templates cap tall panels but leave the engine footprint alone', () => {
  const tall = harness('library', {
    outerWidth: 600,
    outerHeight: 530,
    innerWidth: 300,
    innerHeight: 400,
    auto: true,
  });
  tall.manager.setPage(tall.page);
  assert.equal(tall.inner.style.height, '180px', 'tall panels use the compact cap');

  const engine = harness('engine', {
    outerWidth: 600,
    outerHeight: 530,
    innerWidth: 300,
    innerHeight: 420,
    auto: true,
  });
  engine.manager.setPage(engine.page);
  assert.equal(engine.inner.style.height, '420px', 'the engine keeps its full template height');
});

test('free Content Area dragging clamps strictly to the container and resumes', () => {
  const h = harness('engine', { outerWidth: 600, outerHeight: 530, innerWidth: 300, innerHeight: 200 });

  pointer(h.inner, 'pointerdown', 40, 40);
  // Far outside every edge: the content stops at the bottom-right corner.
  pointer(dom.window, 'pointermove', 2000, 2000);
  assert.equal(h.inner.style.left, '300px', 'max x = container width - content width');
  assert.equal(h.inner.style.top, '330px', 'max y = container height - content height');
  // Further movement past the border has no extra effect.
  pointer(dom.window, 'pointermove', 3000, 3000);
  assert.equal(h.inner.style.left, '300px');
  assert.equal(h.inner.style.top, '330px');
  // Coming back inside resumes immediately from the pointer position.
  pointer(dom.window, 'pointermove', 100, 100);
  assert.equal(h.inner.style.left, '60px');
  assert.equal(h.inner.style.top, '60px');
  // And the top-left corner clamps too.
  pointer(dom.window, 'pointermove', -1000, -1000);
  assert.equal(h.inner.style.left, '0px');
  assert.equal(h.inner.style.top, '0px');
  pointer(dom.window, 'pointerup', -1000, -1000);

  const item = h.manager.page!.layout[0]!;
  assert.equal(item.inner.x, 0);
  assert.equal(item.inner.y, 0);
});

test('coinciding boundaries give the container priority, then expose inner handles', () => {
  const h = harness('engine', { outerWidth: 500, outerHeight: 530, innerWidth: 500, innerHeight: 500 });
  assert.ok(h.component.classList.contains('layout-item--content-full-w'));

  // The inner edge handle is guarded while it overlaps the container handle.
  const widthBefore = h.inner.style.width;
  pointer(innerHandle(h.component, 'e'), 'pointerdown', 500, 250);
  pointer(dom.window, 'pointermove', 650, 250);
  pointer(dom.window, 'pointerup', 650, 250);
  assert.equal(h.inner.style.width, widthBefore, 'the overlapping inner handle does nothing');

  // Expanding the container removes the overlap and makes the inner handles
  // usable; the content keeps its original 500px preferred width.
  pointer(outerHandle(h.component, 'e'), 'pointerdown', 500, 250);
  pointer(dom.window, 'pointermove', 700, 250);
  pointer(dom.window, 'pointerup', 700, 250);
  assert.equal(h.component.classList.contains('layout-item--content-full-w'), false);
  assert.equal(h.inner.style.width, '500px');

  pointer(innerHandle(h.component, 'e'), 'pointerdown', 500, 250);
  pointer(dom.window, 'pointermove', 600, 250);
  pointer(dom.window, 'pointerup', 600, 250);
  assert.equal(h.inner.style.width, '600px');
  assert.equal(h.component.style.width, '70%', 'the container did not move');
});
