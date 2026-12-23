// Layout renderer for Analysis pages and the layout editor.
//
// Components are ordinary DOM elements. The manager never recreates them:
// switching pages or containers detaches and re-parents the same live nodes,
// so board, engine, tree and editor state survive navigation and editing.

import { beginDragGesture, layoutDragDebug } from './layoutDrag';
import {
  COMPONENT_DEFS,
  COMPONENT_TYPES,
  LAYOUT_COLUMNS,
  columnScroll,
  isPermanentPage,
  setComponentAlignment,
  setComponentCollapsed,
  setComponentPosition,
  type AnalysisPage,
  type ComponentType,
  type HorizontalAlignment,
  type LayoutColumn,
  type LayoutItem,
  type VerticalAlignment,
} from './layoutModel';

export interface LayoutComponent {
  element: HTMLElement;
  /**
   * Selector for the element that is the actual rendered UI. The Content Area
   * is measured against this element, not against an oversized panel wrapper.
   * Without it the first element child is used.
   */
  contentRoot?: string;
  /** The Content Area height follows its rendered content by default. A
   *  vertical Content Area resize opts into a fixed height, which is stored
   *  and clamped like the board's. */
  autoHeight?: boolean;
  /** Clear styles written by onResize before the manager measures or
   *  re-applies this component. */
  resetSize?: (element: HTMLElement) => void;
  onActivate?: () => void;
  onDeactivate?: () => void;
  applySettings?: (settings: Record<string, boolean>) => void;
  /** Called after the component receives a new size (width/height). */
  onResize?: (element: HTMLElement, item: LayoutItem) => void;
  /**
   * Layout-editor only. Called when the editor opens/closes so the component
   * can swap in a stable template (mock players, maximum engine footprint,
   * compact panels) without reading or mutating live analysis state.
   */
  setTemplate?: (active: boolean) => void;
}

type ResizeEdge = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const edges: readonly ResizeEdge[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const boardTypes = new Set<ComponentType>(['analysisBoard', 'editorBoard']);

export interface LayoutContainer {
  root: HTMLElement;
  columns: Record<LayoutColumn, HTMLElement>;
  mode: 'grid' | 'flex';
}

export interface LayoutManagerOptions {
  root: HTMLElement;
  columns: Record<LayoutColumn, HTMLElement>;
  store?: HTMLElement;
  components: Map<ComponentType, LayoutComponent>;
  onChange?: (layout: LayoutItem[]) => void;
  onSettings?: (type: ComponentType) => void;
  onRemove?: (type: ComponentType) => void;
}

const defaultSettings = (type: ComponentType): Record<string, boolean> => {
  const settings: Record<string, boolean> = {};
  for (const def of COMPONENT_DEFS[type].settings) settings[def.key] = def.default;
  return settings;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export class LayoutManager {
  private readonly opts: LayoutManagerOptions;
  private readonly components: Map<ComponentType, LayoutComponent>;
  private readonly store: HTMLElement | undefined;
  private container: LayoutContainer;
  private currentPage: AnalysisPage | undefined;
  private editMode = false;
  private swapPieceBoxes = true;
  private orientation: 'white' | 'black' = 'white';
  private draggingType: ComponentType | undefined;
  private placeholder: HTMLElement | undefined;
  private containerDragActive = false;
  private readonly active = new Set<ComponentType>();
  private readonly observers = new Map<ComponentType, ResizeObserver>();

  constructor(opts: LayoutManagerOptions) {
    this.opts = opts;
    this.components = opts.components;
    this.store = opts.store;
    this.container = { root: opts.root, columns: opts.columns, mode: 'grid' };
    for (const type of COMPONENT_TYPES) {
      const component = this.components.get(type);
      if (!component) continue;
      this.prepare(component.element, type);
      this.observe(type, component.element);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this.onWindowResize);
    }
  }

  private onWindowResize = (): void => {
    if (this.currentPage) this.applyPageConfig(this.currentPage);
  };

  private static isNarrow(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 900px)').matches
    );
  }

  get page(): AnalysisPage | undefined {
    return this.currentPage;
  }

  get isEditing(): boolean {
    return this.editMode;
  }

  get activeComponents(): ComponentType[] {
    return [...this.active];
  }

  private observe(type: ComponentType, element: HTMLElement): void {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const item = this.currentPage?.layout.find(entry => entry.type === type);
      if (item) this.components.get(type)?.onResize?.(element, item);
    });
    observer.observe(element);
    this.observers.set(type, observer);
  }

  private prepare(element: HTMLElement, type: ComponentType): void {
    const def = COMPONENT_DEFS[type];
    element.classList.add('layout-item');
    element.dataset.component = type;
    element.style.minWidth = `${def.minWidth}px`;
    element.style.minHeight = `${def.minHeight}px`;
    if (!element.querySelector(':scope > .layout-item__chrome')) {
      const chrome = document.createElement('div');
      chrome.className = 'layout-item__chrome';

      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'layout-item__grip';
      grip.title = 'Drag to move this component';
      grip.setAttribute('aria-label', `Move ${def.label}`);
      // Pointer-based dragging instead of HTML5 drag-and-drop: WebView2 on
      // Windows does not reliably deliver dragstart/drop events, which made
      // components impossible to move there. Both pointer and mouse starts
      // are accepted because embedded Chromium builds differ in which family
      // they surface for a mouse drag.
      grip.addEventListener('pointerdown', event => this.startContainerDrag(event, type));
      grip.addEventListener('mousedown', event => this.startContainerDrag(event, type));
      grip.textContent = '⠿';

      const collapse = document.createElement('button');
      collapse.type = 'button';
      collapse.className = 'layout-item__collapse';
      collapse.title = 'Collapse or expand this component';
      collapse.setAttribute('aria-label', `Collapse ${def.label}`);
      collapse.setAttribute('aria-expanded', 'true');
      collapse.textContent = '▾';

      const title = document.createElement('span');
      title.className = 'layout-item__title';
      title.textContent = def.label;

      const alignH = document.createElement('button');
      alignH.type = 'button';
      alignH.className = 'layout-item__align';
      alignH.dataset.alignAxis = 'horizontal';
      alignH.title = 'Center Content Area horizontally';
      alignH.setAttribute('aria-label', `Center ${def.label} horizontally`);
      alignH.setAttribute('aria-pressed', 'false');
      alignH.textContent = '↔';
      alignH.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleCenter(type, 'horizontal');
      });

      const alignV = document.createElement('button');
      alignV.type = 'button';
      alignV.className = 'layout-item__align';
      alignV.dataset.alignAxis = 'vertical';
      alignV.title = 'Center Content Area vertically';
      alignV.setAttribute('aria-label', `Center ${def.label} vertically`);
      alignV.setAttribute('aria-pressed', 'false');
      alignV.textContent = '↕';
      alignV.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleCenter(type, 'vertical');
      });

      chrome.append(grip, collapse, title, alignH, alignV);
      const settings = document.createElement('button');
      settings.type = 'button';
      settings.className = 'layout-item__settings';
      settings.title = 'Component settings and boundaries';
      settings.setAttribute('aria-label', `Settings for ${def.label}`);
      settings.textContent = '⚙';
      settings.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.opts.onSettings?.(type);
      });
      chrome.append(settings);
      // The title/empty chrome is also a drag surface; the buttons inside keep
      // their own click behaviour.
      const startFromChrome = (event: MouseEvent): void => {
        const target = event.target as Element | null;
        if (target?.closest('button')) return;
        this.startContainerDrag(event, type);
      };
      chrome.addEventListener('pointerdown', startFromChrome);
      chrome.addEventListener('mousedown', startFromChrome);
      if (!def.mandatory) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'layout-item__remove';
        remove.title = 'Remove component';
        remove.setAttribute('aria-label', `Remove ${def.label}`);
        remove.textContent = '×';
        remove.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          this.opts.onRemove?.(type);
        });
        chrome.append(remove);
      }
      element.prepend(chrome);

      collapse.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.toggleCollapsed(type);
      });

      // Eight container handles: corners resize both axes, edges one axis.
      for (const edge of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const) {
        const handle = document.createElement('div');
        handle.className = `layout-item__resize layout-item__resize--${edge}`;
        handle.dataset.resizeBox = 'outer';
        handle.title = 'Resize the Layout Container';
        handle.addEventListener('pointerdown', event => this.startResize(event, element, type, edge));
        element.append(handle);
      }

      // The inner box is the Content Area: it owns the live UI and its own
      // measured/persisted dimensions. The outer element owns layout space.
      //
      // The live UI lives in a viewport child that is exactly the Content
      // Area's size. The viewport clips overflowing content (an engine shrunk
      // between PV lines, for example) in every mode, while the resize handles
      // and the Content Area edges stay on the inner wrapper and are never clipped.
      const inner = document.createElement('div');
      inner.className = 'layout-item__inner';
      const viewport = document.createElement('div');
      viewport.className = 'layout-item__viewport';
      for (const child of [...element.children]) {
        if (
          child.classList.contains('layout-item__chrome') ||
          child.classList.contains('layout-item__resize')
        ) {
          continue;
        }
        viewport.append(child);
      }
      inner.append(viewport);
      const chromeEl = element.querySelector<HTMLElement>(':scope > .layout-item__chrome');
      if (chromeEl) chromeEl.after(inner);
      else element.append(inner);

      // In the editor the Content Area itself is the drag surface: no separate
      // grip icon and no reserved chrome space. Its children are inert through
      // CSS, so a press here can only start a move.
      inner.addEventListener('pointerdown', event => {
        if (!this.editMode) return;
        const target = event.target as Element | null;
        if (target?.closest('.layout-item__chrome, .layout-item__resize')) return;
        this.startInnerMove(event, inner, type);
      });

      // The Content Area has the same eight handles as the container. They
      // live inside the Content Area, so only an un-overlapped edge is hit;
      // the outer handles sit above them when the two boundaries coincide.
      for (const edge of edges) {
        const innerHandle = document.createElement('div');
        innerHandle.className = `layout-item__resize layout-item__resize--inner layout-item__resize--inner-${edge}`;
        innerHandle.dataset.resizeBox = 'inner';
        innerHandle.dataset.resizeEdge = edge;
        innerHandle.title = 'Resize the Content Area';
        innerHandle.addEventListener('pointerdown', event =>
          this.startInnerResize(event, inner, type, edge),
        );
        inner.append(innerHandle);
      }
    }
  }

  private toggleCenter(type: ComponentType, axis: 'horizontal' | 'vertical'): void {
    if (!this.editMode || !this.currentPage) return;
    const item = this.currentPage.layout.find(entry => entry.type === type);
    if (!item) return;
    const centered = axis === 'horizontal' ? item.inner.alignH === 'center' : item.inner.alignV === 'center';
    // Only centre or the default edge: no left/right or top/bottom cycling.
    // Alignment never touches width, height or padding.
    const value: HorizontalAlignment | VerticalAlignment = axis === 'horizontal'
      ? centered ? 'left' : 'center'
      : centered ? 'top' : 'center';
    this.currentPage = setComponentAlignment(this.currentPage, type, axis, value);
    const entry = this.currentPage.layout.find(entry => entry.type === type);
    const element = this.components.get(type)?.element;
    if (entry && element) this.applyInner(element, entry);
    this.emitChange();
  }

  private static horizontalToFlex(value: HorizontalAlignment): string {
    if (value === 'center') return 'center';
    if (value === 'right') return 'flex-end';
    return 'flex-start';
  }

  private static autoContent(item: LayoutItem): boolean {
    // New/legacy defaults (100%, no explicit height) mean "fit the actual UI".
    // Once the user resizes the area, captureLayout records pixels and the
    // area keeps those dimensions independently of the container.
    return item.inner.widthPx === null || item.inner.widthPx === undefined
      ? item.inner.width >= 100 && item.inner.height === null
      : false;
  }

  private autoHeight(type: ComponentType): boolean {
    const component = this.components.get(type);
    return component?.autoHeight ?? COMPONENT_DEFS[type].autoHeight === true;
  }

  private contentRoot(element: HTMLElement, type: ComponentType): HTMLElement {
    const selector = this.components.get(type)?.contentRoot;
    const selected = selector ? element.querySelector<HTMLElement>(selector) : null;
    if (selected) return selected;
    const inner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    const viewport = inner?.querySelector<HTMLElement>(':scope > .layout-item__viewport');
    if (viewport) {
      const first = viewport.firstElementChild;
      return first instanceof HTMLElement ? first : viewport;
    }
    const first = inner?.firstElementChild;
    return first instanceof HTMLElement ? first : (inner ?? element);
  }

  private availableContentSize(element: HTMLElement, item: LayoutItem): {
    width: number;
    height: number;
  } {
    const rect = element.getBoundingClientRect();
    const padding = item.outer.padding;
    // The header is out of flow above the container in edit mode, so the
    // container's own box is exactly the Content Area's available space.
    return {
      width: Math.max(1, rect.width - padding * 2),
      height: Math.max(1, rect.height - padding * 2),
    };
  }

  /** Give the Content Area the intrinsic size of the actual UI the first time
   *  it is shown. This is what keeps the Content Area around the board square
   *  or the small arrow selector instead of a large background panel. */
  /** Total height of the board's visible player strips inside the frame. */
  private playerStripHeight(root: HTMLElement): number {
    let total = 0;
    for (const selector of [
      '.analyse__player-strip--top',
      '.analyse__player-strip--bottom',
    ]) {
      const strip = root.querySelector<HTMLElement>(selector);
      if (!strip || strip.hidden) continue;
      total += strip.getBoundingClientRect().height || strip.offsetHeight;
    }
    return total;
  }

  private sizeAutoContent(element: HTMLElement, inner: HTMLElement, item: LayoutItem): void {
    const available = this.availableContentSize(element, item);
    const root = this.contentRoot(element, item.type);
    const rect = root.getBoundingClientRect();
    const def = COMPONENT_DEFS[item.type];
    let width = rect.width > 0 ? rect.width : available.width;
    let height = rect.height > 0 ? rect.height : def.defaultHeight ?? available.height;
    if (boardTypes.has(item.type)) {
      // The Content Area is the board frame: a square board plus both player
      // strips. Size it to the largest square that fits, so the Content Area
      // hugs the real board footprint instead of the full column width.
      const strips = this.playerStripHeight(root);
      const square = Math.max(40, Math.min(available.width, available.height - strips));
      width = square;
      height = Math.min(available.height, square + strips);
    } else {
      width = Math.min(width, available.width);
      height = Math.min(height, available.height);
      // Editor templates use a compact, stable footprint so every Content
      // Area stays easy to grab. The cap applies to the Content Area, not to
      // the live child: naturally compact content (Arrow Layers, a collapsed
      // panel) keeps its own height and origin, while tall panels are capped
      // and clipped by the viewport.
      if (
        this.editMode &&
        element.classList.contains('layout-item--template') &&
        item.type !== 'engine'
      ) {
        const min = Math.min(24, available.height);
        const max = Math.min(180, available.height);
        height = clamp(height, min, max);
      }
    }
    if (!Number.isFinite(width) || width <= 0) width = available.width;
    if (!Number.isFinite(height) || height <= 0) height = available.height;
    inner.style.width = `${Math.round(width)}px`;
    inner.style.height = `${Math.round(height)}px`;
    inner.style.flex = '0 0 auto';
  }

  /** Height the rendered component naturally needs at its current width. */
  private naturalContentHeight(element: HTMLElement, type: ComponentType): number {
    const root = this.contentRoot(element, type);
    return Math.max(root.getBoundingClientRect().height || 0, root.scrollHeight || 0);
  }

  /** True while an auto-height Content Area should stay fitted to its live
   *  content. Dragging its bottom/top inner border opts into a fixed height. */
  private autoHeightContent(element: HTMLElement, type: ComponentType): boolean {
    if (!this.autoHeight(type)) return false;
    const inner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    return inner?.dataset.heightAuto !== 'false';
  }

  /** Keep an auto-height Content Area content-fitted while unconstrained, but
   *  let the container's height border clip/resize it when it gets shorter. */
  private fitAutoHeight(element: HTMLElement, inner: HTMLElement, item: LayoutItem): void {
    if (!this.autoHeightContent(element, item.type)) return;
    // Measure the natural UI at the Content Area's current width before
    // clipping it to a shorter container.
    this.components.get(item.type)?.resetSize?.(element);
    inner.style.height = 'auto';
    const outerHeight = element.getBoundingClientRect().height;
    if (!(outerHeight > 0)) return;
    const natural = this.naturalContentHeight(element, item.type);
    if (!(natural > 0)) return;
    const available = this.availableContentSize(element, item);
    if (natural > available.height + 0.5) {
      inner.style.height = `${Math.max(1, Math.floor(available.height))}px`;
    }
  }

  private clampContent(element: HTMLElement, inner: HTMLElement, item: LayoutItem): void {
    const available = this.availableContentSize(element, item);
    const rect = inner.getBoundingClientRect();
    let width = rect.width || LayoutManager.stylePixels(inner.style.width, available.width);
    if (Number.isFinite(width) && width > available.width) {
      width = Math.floor(available.width);
      inner.style.width = `${width}px`;
    }
    let height = rect.height || LayoutManager.stylePixels(inner.style.height, available.height);
    if (this.autoHeightContent(element, item.type)) {
      // Content-fitted heights stay auto while they fit, then clamp to the
      // container's height border just like a fixed Content Area. The UI can
      // fit inside the wider or taller leftover side of the area.
      this.fitAutoHeight(element, inner, item);
      const natural = this.naturalContentHeight(element, item.type);
      if (natural > 0) height = Math.min(natural, available.height);
    } else if (Number.isFinite(height) && height > available.height) {
      height = Math.floor(available.height);
      inner.style.height = `${height}px`;
    }
    // A free position must stay valid when its container shrinks too.
    if (inner.style.position === 'absolute') {
      const padding = item.outer.padding;
      const currentX = Number.parseFloat(inner.style.left) - padding;
      const currentY = Number.parseFloat(inner.style.top) - padding;
      const x = clamp(Number.isFinite(currentX) ? currentX : 0, 0, Math.max(0, available.width - width));
      const y = clamp(Number.isFinite(currentY) ? currentY : 0, 0, Math.max(0, available.height - height));
      inner.style.left = `${padding + x}px`;
      inner.style.top = `${padding + y}px`;
    }
  }

  /** When the Content Area reaches an edge it exactly overlaps the Layout
   *  Container handle. Container handles win, so the coinciding inner handles
   *  are disabled until the container is expanded. */
  private updateContentAvailability(element: HTMLElement, inner: HTMLElement, item: LayoutItem): void {
    const available = this.availableContentSize(element, item);
    const styleWidth = inner.style.width;
    const styleHeight = inner.style.height;
    const width = inner.getBoundingClientRect().width ||
      (styleWidth.endsWith('%')
        ? (Number.parseFloat(styleWidth) / 100) * available.width
        : Number.parseFloat(styleWidth));
    let height = inner.getBoundingClientRect().height ||
      (styleHeight.endsWith('px') ? Number.parseFloat(styleHeight) : 0);
    if (!(height > 0) && this.autoHeight(item.type)) {
      const natural = this.naturalContentHeight(element, item.type);
      if (natural > 0) height = Math.min(natural, available.height);
    }
    const tolerance = 2;
    element.classList.toggle(
      'layout-item--content-full-w',
      Number.isFinite(width) && width >= available.width - tolerance,
    );
    element.classList.toggle(
      'layout-item--content-full-h',
      Number.isFinite(height) && height >= available.height - tolerance,
    );
  }

  private applyInner(element: HTMLElement, item: LayoutItem): void {
    const inner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    if (!inner) return;
    this.components.get(item.type)?.resetSize?.(element);
    const autoHeight = this.autoHeight(item.type);
    const fixedAutoHeight = autoHeight && item.inner.height !== null;
    inner.style.minWidth = `${item.inner.minWidth}px`;
    // A content-fitted Content Area must not inherit the box's minimum height:
    // that is what would leave empty space above and below the piece row.
    inner.style.minHeight = autoHeight ? '0' : `${item.inner.minHeight}px`;
    inner.dataset.heightAuto = autoHeight && !fixedAutoHeight ? 'true' : 'false';
    inner.dataset.alignH = item.inner.alignH;
    inner.dataset.alignV = item.inner.alignV;
    const auto = LayoutManager.autoContent(item);
    // A dragged Content Area stores a free pixel offset on both axes. It is
    // positioned against the container's content box and clamped at render
    // time, so even an old/out-of-range save can never leave the container.
    const free =
      !auto &&
      typeof item.inner.x === 'number' &&
      typeof item.inner.y === 'number';
    element.classList.toggle('layout-item--content-auto', auto);
    element.classList.toggle('layout-item--content-fixed', !auto);
    element.classList.toggle('layout-item--content-free', free);
    if (auto) {
      inner.style.position = '';
      inner.style.left = '';
      inner.style.top = '';
      inner.style.alignSelf = LayoutManager.horizontalToFlex(item.inner.alignH);
      inner.style.marginTop =
        item.inner.alignV === 'bottom' || item.inner.alignV === 'center' ? 'auto' : '';
      inner.style.marginBottom =
        item.inner.alignV === 'top' || item.inner.alignV === 'center' ? 'auto' : '';
      inner.style.width = '100%';
      inner.style.height = 'auto';
      inner.style.flex = '0 0 auto';
      this.sizeAutoContent(element, inner, item);
      if (autoHeight) this.fitAutoHeight(element, inner, item);
    } else {
      inner.style.width =
        item.inner.widthPx !== null && item.inner.widthPx !== undefined
          ? `${item.inner.widthPx}px`
          : `${item.inner.width}%`;
      inner.style.height =
        autoHeight && !fixedAutoHeight
          ? 'auto'
          : item.inner.height === null
            ? 'auto'
            : `${item.inner.height}px`;
      inner.style.flex = '0 0 auto';
      this.clampContent(element, inner, item);
      if (free) {
        this.placeFreeContent(element, inner, item);
      } else {
        inner.style.position = '';
        inner.style.left = '';
        inner.style.top = '';
        inner.style.alignSelf = LayoutManager.horizontalToFlex(item.inner.alignH);
        inner.style.marginTop =
          item.inner.alignV === 'bottom' || item.inner.alignV === 'center' ? 'auto' : '';
        inner.style.marginBottom =
          item.inner.alignV === 'top' || item.inner.alignV === 'center' ? 'auto' : '';
      }
    }
    this.updateContentAvailability(element, inner, item);
    const root = this.contentRoot(element, item.type);
    inner.dataset.contentRoot = root.classList[0] ?? root.tagName.toLowerCase();
  }

  private static stylePixels(value: string, basis: number): number {
    if (value.endsWith('px')) {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (value.endsWith('%')) {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? (parsed / 100) * basis : 0;
    }
    return 0;
  }

  /** Absolute placement of a freely dragged Content Area inside the
   *  container's content box. Offsets are clamped at paint time so a stale
   *  saved position is normalised as soon as the page is shown. */
  private placeFreeContent(element: HTMLElement, inner: HTMLElement, item: LayoutItem): void {
    const available = this.availableContentSize(element, item);
    const rect = inner.getBoundingClientRect();
    const width =
      rect.width ||
      LayoutManager.stylePixels(inner.style.width, available.width) ||
      available.width;
    const height =
      rect.height ||
      LayoutManager.stylePixels(inner.style.height, available.height) ||
      available.height;
    const x = clamp(item.inner.x ?? 0, 0, Math.max(0, available.width - width));
    const y = clamp(item.inner.y ?? 0, 0, Math.max(0, available.height - height));
    inner.style.position = 'absolute';
    // For abs-positioned children the containing block is the padding box,
    // so the content box starts `padding` pixels inside it.
    inner.style.left = `${item.outer.padding + x}px`;
    inner.style.top = `${item.outer.padding + y}px`;
    inner.style.alignSelf = '';
    inner.style.marginTop = '';
    inner.style.marginBottom = '';
  }

  private startContainerDrag(event: MouseEvent, type: ComponentType): void {
    if (!this.editMode || event.button !== 0 || this.containerDragActive) return;
    const component = this.components.get(type);
    if (!component) return;
    // Do not preventDefault() the press: cancelling pointerdown also cancels
    // the compatibility mouse events that some WebView2 builds rely on. The
    // gesture cancels the movement instead.
    event.stopPropagation();
    this.containerDragActive = true;
    let lastTarget = '';

    beginDragGesture(
      event,
      {
        onStart: () => {
          this.draggingType = type;
          component.element.classList.add('layout-item--dragging');
          this.container.root.classList.add('layout-dragging');
          layoutDragDebug('container:start', { type });
        },
        onMove: (clientX, clientY) => {
          const column = this.columnAt(clientX, clientY);
          if (!column) return;
          this.autoScroll(column, clientY);
          this.placePlaceholder(column, clientY);
          const children = [...column.children];
          const placeholderIndex = this.placeholder
            ? children.indexOf(this.placeholder)
            : -1;
          const index =
            placeholderIndex >= 0
              ? children
                  .slice(0, placeholderIndex)
                  .filter(
                    child =>
                      child instanceof HTMLElement &&
                      child.classList.contains('layout-item'),
                  ).length
              : -1;
          const id = column.dataset.layoutColumn ?? '';
          const key = `${id}:${index}`;
          if (key !== lastTarget) {
            lastTarget = key;
            layoutDragDebug('container:target', { type, column: id, index });
          }
        },
        onDrop: (clientX, clientY) => {
          const target = this.columnAt(clientX, clientY);
          let dropped = false;
          if (target) {
            // A release can arrive in a column that never received a move
            // event (fast drag, or the pointer jumped across the divider).
            // Always recompute the insertion point from the release position
            // so the component lands where the pointer was let go.
            this.placePlaceholder(target, clientY);
            const placeholder = this.placeholder;
            if (placeholder?.parentElement === target) {
              target.insertBefore(component.element, placeholder);
              dropped = true;
            }
          }
          layoutDragDebug('container:drop', {
            type,
            target: target?.dataset.layoutColumn,
            committed: dropped,
          });
          this.endDrag();
          if (dropped) this.emitChange();
        },
        onCancel: () => {
          layoutDragDebug('container:cancel', { type });
          this.endDrag();
        },
        onEnd: () => {
          this.containerDragActive = false;
        },
      },
      { label: `container:${type}`, capture: this.container.root },
    );
  }

  /** Column under the pointer. Geometry is used instead of elementFromPoint so
   *  the dragged element itself can never become the drop target. */
  private columnAt(clientX: number, clientY: number): HTMLElement | undefined {
    for (const id of LAYOUT_COLUMNS) {
      const column = this.container.columns[id];
      if (!column || column.hidden) continue;
      const rect = column.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return column;
      }
    }
    return undefined;
  }

  private endDrag(): void {
    this.placeholder?.remove();
    this.placeholder = undefined;
    if (this.draggingType) {
      this.components.get(this.draggingType)?.element.classList.remove('layout-item--dragging');
    }
    this.draggingType = undefined;
    this.container.root.classList.remove('layout-dragging');
  }

  private autoScroll(column: HTMLElement, clientY: number): void {
    const rect = column.getBoundingClientRect();
    const edge = 52;
    if (clientY < rect.top + edge) column.scrollTop -= 24;
    else if (clientY > rect.bottom - edge) column.scrollTop += 24;
  }

  private placePlaceholder(column: HTMLElement, clientY: number): void {
    if (!this.placeholder) {
      this.placeholder = document.createElement('div');
      this.placeholder.className = 'layout-placeholder';
      this.placeholder.setAttribute('aria-hidden', 'true');
    }
    const dragging = this.draggingType
      ? this.components.get(this.draggingType)?.element
      : undefined;
    const siblings = [...column.children].filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement &&
        child.classList.contains('layout-item') &&
        child !== dragging,
    );
    let before: HTMLElement | null = null;
    for (const child of siblings) {
      const rect = child.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        before = child;
        break;
      }
    }
    if (before) column.insertBefore(this.placeholder, before);
    else column.append(this.placeholder);
  }

  private startResize(
    event: PointerEvent,
    element: HTMLElement,
    type: ComponentType,
    edge: ResizeEdge,
  ): void {
    if (!this.editMode) return;
    event.preventDefault();
    event.stopPropagation();
    const def = COMPONENT_DEFS[type];
    const column = element.parentElement;
    if (!column) return;
    const item = this.currentPage?.layout.find(entry => entry.type === type);
    if (!item) return;
    const padding = item.outer.padding;
    const inner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    if (!inner) return;
    const innerRect = inner.getBoundingClientRect();
    const columnWidth = column.getBoundingClientRect().width || 1;
    const rect = element.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidthPct = (rect.width / columnWidth) * 100;
    const startHeight = rect.height;
    const resizeX = edge.includes('e') || edge.includes('w');
    const resizeY = edge.includes('n') || edge.includes('s');
    const growX = edge.includes('e');
    const growY = edge.includes('s');
    // The original Content Area size is captured once, at pointerdown. During
    // the drag it is the preferred maximum, so shrinking the container clips
    // it temporarily while expanding again restores it. Only pointerup
    // commits the resulting size.
    const preferredWidth =
      innerRect.width || Number.parseFloat(inner.style.width) || rect.width - padding * 2;
    const preferredHeight =
      innerRect.height ||
      Number.parseFloat(inner.style.height) ||
      rect.height - padding * 2;
    const minWidthPct = clamp(def.minWidth / columnWidth * 100, 0, 100);
    // The header lives outside the container, so it never takes height away
    // from the Content Area while the container is being resized.
    const minHeight = Math.max(def.minHeight, 24);
    const board = boardTypes.has(type);
    element.classList.add('layout-item--resizing');
    inner.classList.add('layout-item--resizing');

    const constrainContent = (): void => {
      const available = this.availableContentSize(element, item);
      if (board) {
        // The board's Content Area wraps the square plus its player strips,
        // so it is not forced square; keep the preferred footprint and let
        // the container clip it as it shrinks.
        inner.style.width = `${Math.floor(Math.min(preferredWidth, available.width))}px`;
        inner.style.height = `${Math.floor(Math.min(preferredHeight, available.height))}px`;
      } else {
        if (resizeX) {
          inner.style.width = `${Math.floor(Math.min(preferredWidth, available.width))}px`;
        }
        const autoHeight = this.autoHeight(type);
        const fixedAutoHeight = autoHeight && inner.dataset.heightAuto === 'false';
        if (resizeY && (!autoHeight || fixedAutoHeight)) {
          inner.style.height = `${Math.floor(Math.min(preferredHeight, available.height))}px`;
        }
        if (autoHeight && !fixedAutoHeight) inner.style.height = 'auto';
      }
      inner.style.flex = '0 0 auto';
      element.classList.add('layout-item--content-fixed');
      element.classList.remove('layout-item--content-auto');
      this.clampContent(element, inner, item);
      this.updateContentAvailability(element, inner, item);
      this.components.get(type)?.onResize?.(element, item);
    };

    const move = (moveEvent: PointerEvent): void => {
      if (resizeX) {
        const delta = ((moveEvent.clientX - startX) / columnWidth) * 100;
        const width = clamp(startWidthPct + (growX ? delta : -delta), minWidthPct, 100);
        element.style.width = `${Math.round(width * 10) / 10}%`;
      }
      if (resizeY) {
        const delta = moveEvent.clientY - startY;
        element.style.height = `${Math.max(
          minHeight,
          Math.round(startHeight + (growY ? delta : -delta)),
        )}px`;
        element.style.flex = '0 0 auto';
        element.classList.add('layout-item--sized');
      }
      constrainContent();
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      element.classList.remove('layout-item--resizing');
      inner.classList.remove('layout-item--resizing');
      // Commit the size that survived the drag. A later container expansion
      // must not grow the Content Area again.
      this.clampContent(element, inner, item);
      this.updateContentAvailability(element, inner, item);
      this.emitChange();
      this.fit(type, element);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  /** Resize the Content Area. The Layout Container and its neighbours are
   *  never modified: the drag is clamped to the container's content box. */
  private startInnerResize(
    event: PointerEvent,
    inner: HTMLElement,
    type: ComponentType,
    edge: ResizeEdge,
  ): void {
    if (!this.editMode) return;
    event.preventDefault();
    event.stopPropagation();
    const outer = inner.parentElement;
    if (!outer) return;
    const item = this.currentPage?.layout.find(entry => entry.type === type);
    if (!item) return;
    // A content-driven container would otherwise grow with its content and
    // move every following neighbour. Freeze its current height first; the
    // visual size is unchanged, but the Content Area now owns the resize.
    if (item.outer.height === null) {
      const height = outer.getBoundingClientRect().height;
      if (height > 0) {
        outer.style.height = `${Math.round(height)}px`;
        outer.style.flex = '0 0 auto';
        outer.classList.add('layout-item--sized');
      }
    }
    // Coinciding boundaries belong to the container. This explicit guard is
    // the JS counterpart of the CSS/z-index priority rule.
    if (
      (edge.includes('e') || edge.includes('w')) &&
      outer.classList.contains('layout-item--content-full-w')
    ) {
      return;
    }
    if (
      (edge.includes('n') || edge.includes('s')) &&
      outer.classList.contains('layout-item--content-full-h')
    ) {
      return;
    }
    const autoHeight = this.autoHeight(type);
    let fixedAutoHeight = autoHeight && inner.dataset.heightAuto === 'false';
    const rect = inner.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = rect.width || Number.parseFloat(inner.style.width) || 1;
    const startHeight = rect.height || Number.parseFloat(inner.style.height) || 1;
    const resizeX = edge.includes('e') || edge.includes('w');
    const resizeY = edge.includes('n') || edge.includes('s');
    const growX = edge.includes('e');
    const growY = edge.includes('s');
    inner.classList.add('layout-item--resizing');
    outer.classList.add('layout-item--resizing');

    const move = (moveEvent: PointerEvent): void => {
      const available = this.availableContentSize(outer, item);
      let width = startWidth + (resizeX ? (growX ? 1 : -1) * (moveEvent.clientX - startX) : 0);
      let height = startHeight + (resizeY ? (growY ? 1 : -1) * (moveEvent.clientY - startY) : 0);
      if (!resizeX) width = startWidth;
      if (!resizeY) height = startHeight;
      const minWidth = Math.min(available.width, Math.max(40, item.inner.minWidth));
      width = clamp(width, minWidth, available.width);
      height = clamp(height, 40, available.height);
      inner.style.width = `${Math.floor(width)}px`;
      if (autoHeight) {
        // Width-only resizes keep a content-fitted height. Touching a vertical
        // handle opts into a fixed Content Area height, just like the board.
        if (resizeY) fixedAutoHeight = true;
        inner.dataset.heightAuto = fixedAutoHeight ? 'false' : 'true';
        inner.style.height = fixedAutoHeight ? `${Math.floor(height)}px` : 'auto';
      } else {
        inner.style.height = `${Math.floor(height)}px`;
      }
      inner.style.flex = '0 0 auto';
      outer.classList.add('layout-item--content-fixed');
      outer.classList.remove('layout-item--content-auto');
      this.clampContent(outer, inner, item);
      this.updateContentAvailability(outer, inner, item);
      this.components.get(type)?.onResize?.(outer, item);
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      inner.classList.remove('layout-item--resizing');
      outer.classList.remove('layout-item--resizing');
      this.clampContent(outer, inner, item);
      this.updateContentAvailability(outer, inner, item);
      this.emitChange();
      this.fit(type, outer);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  /** Drag the Content Area with 1:1 pointer tracking inside its container.
   *  The grab offset is recorded once on pointer down; every move maps the
   *  pointer straight to a pixel position and clamps it strictly to the
   *  container's content box. Moving past an edge changes nothing, and moving
   *  back inside resumes immediately because no extra state is accumulated. */
  private startInnerMove(
    event: PointerEvent,
    inner: HTMLElement,
    type: ComponentType,
  ): void {
    if (!this.editMode || !this.currentPage) return;
    event.preventDefault();
    event.stopPropagation();
    const outer = inner.parentElement;
    if (!outer) return;
    const item = this.currentPage.layout.find(entry => entry.type === type);
    if (!item) return;
    const outerRect = outer.getBoundingClientRect();
    if (outerRect.width <= 0 || outerRect.height <= 0) return;

    const padding = item.outer.padding;
    const contentLeft = outerRect.left + padding;
    const contentTop = outerRect.top + padding;
    const availableWidth = Math.max(1, outerRect.width - padding * 2);
    const availableHeight = Math.max(1, outerRect.height - padding * 2);
    const rect = inner.getBoundingClientRect();
    const width = Math.min(
      Math.max(1, Math.round(rect.width || availableWidth)),
      availableWidth,
    );
    const height = Math.min(
      Math.max(1, Math.round(rect.height || availableHeight)),
      availableHeight,
    );
    // Pointer offset inside the Content Area, recorded once.
    const grabX = event.clientX - rect.left;
    const grabY = event.clientY - rect.top;
    const maxX = Math.max(0, availableWidth - width);
    const maxY = Math.max(0, availableHeight - height);
    let nextX = clamp(rect.left - contentLeft, 0, maxX);
    let nextY = clamp(rect.top - contentTop, 0, maxY);
    let started = false;

    const paint = (): void => {
      inner.style.position = 'absolute';
      inner.style.left = `${padding + nextX}px`;
      inner.style.top = `${padding + nextY}px`;
      inner.style.alignSelf = '';
      inner.style.marginTop = '';
      inner.style.marginBottom = '';
    };
    const autoHeight = this.autoHeight(type);
    const fixedAutoHeight = autoHeight && inner.dataset.heightAuto === 'false';
    const begin = (): void => {
      started = true;
      // Freeze the measured Content Area size; moving must never resize it.
      inner.style.width = `${width}px`;
      inner.style.height = autoHeight && !fixedAutoHeight ? 'auto' : `${height}px`;
      inner.style.flex = '0 0 auto';
      // The Content Area becomes absolutely positioned while it is free. Freeze
      // a content-driven container so it cannot collapse around it.
      if (item.outer.height === null) {
        outer.style.height = `${Math.round(outerRect.height)}px`;
        outer.style.flex = '0 0 auto';
        outer.classList.add('layout-item--sized');
      }
      paint();
      outer.classList.add('layout-item--content-fixed');
      outer.classList.remove('layout-item--content-auto');
      outer.classList.add('layout-item--content-free');
      inner.classList.add('layout-item--moving');
      this.container.root.classList.add('layout-moving');
    };

    const move = (moveEvent: PointerEvent): void => {
      // A click that never moves must not turn an auto-sized, aligned
      // component into a frozen free-positioned one. Only start once the
      // pointer has really travelled.
      if (!started) {
        if (Math.hypot(moveEvent.clientX - event.clientX, moveEvent.clientY - event.clientY) < 3) {
          return;
        }
        begin();
      }
      nextX = clamp(moveEvent.clientX - contentLeft - grabX, 0, maxX);
      nextY = clamp(moveEvent.clientY - contentTop - grabY, 0, maxY);
      paint();
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!started) return;
      inner.classList.remove('layout-item--moving');
      this.container.root.classList.remove('layout-moving');
      if (!this.currentPage) return;
      this.currentPage = setComponentPosition(this.currentPage, type, {
        x: Math.round(nextX),
        y: Math.round(nextY),
      });
      // Commit the frozen container height and the clamped offsets together.
      this.emitChange();
      const entry = this.currentPage?.layout.find(candidate => candidate.type === type);
      if (entry) this.applyItem(outer, entry);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  setContainer(container: LayoutContainer): void {
    if (
      this.container.root === container.root &&
      this.container.columns === container.columns
    ) {
      return;
    }
    this.detachAll();
    this.container = container;
  }

  setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    this.container.root.classList.toggle('layout-edit', enabled);
    this.container.root.classList.toggle('layout-preview', false);
    // Editor-only depiction: components swap to stable templates instead of
    // whatever game/engine happens to be loaded in the live Analysis view.
    for (const component of this.components.values()) {
      component.element.classList.toggle('layout-item--template', enabled);
      component.setTemplate?.(enabled);
    }
  }

  setPreview(enabled: boolean): void {
    this.container.root.classList.toggle('layout-preview', enabled);
    if (enabled) this.container.root.classList.remove('layout-edit');
    else this.container.root.classList.toggle('layout-edit', this.editMode);
  }

  setSwapPieceBoxes(enabled: boolean): void {
    if (this.swapPieceBoxes === enabled) return;
    this.swapPieceBoxes = enabled;
    if (this.currentPage?.kind === 'editor') this.setPage(this.currentPage);
  }

  setOrientation(orientation: 'white' | 'black'): void {
    if (this.orientation === orientation) return;
    this.orientation = orientation;
    if (this.currentPage?.kind === 'editor') this.setPage(this.currentPage);
  }

  refreshPage(): void {
    if (this.currentPage) this.setPage(this.currentPage);
  }

  /** Re-apply one component in place, without detaching or re-parenting the
   *  others. Used when its natural footprint changes (for example the board
   *  gaining or losing its player strips). */
  refreshItem(type: ComponentType): void {
    const item = this.currentPage?.layout.find(entry => entry.type === type);
    const component = this.components.get(type);
    if (!item || !component) return;
    this.applyItem(component.element, item);
  }

  private effectiveLayout(page: AnalysisPage): LayoutItem[] {
    const layout = page.layout.map(entry => ({
      ...entry,
      settings: { ...entry.settings },
    }));
    if (page.kind !== 'editor' || !this.swapPieceBoxes || this.orientation !== 'black') return layout;
    const white = layout.find(entry => entry.type === 'whitePieces');
    const black = layout.find(entry => entry.type === 'blackPieces');
    if (!white || !black) return layout;
    const whiteColumn = white.column;
    const whiteOrder = white.order;
    white.column = black.column;
    white.order = black.order;
    black.column = whiteColumn;
    black.order = whiteOrder;
    return layout;
  }

  applyPageConfig(page: AnalysisPage): void {
    const root = this.container.root;
    const narrow = LayoutManager.isNarrow();
    root.dataset.layoutScroll = page.scroll;
    root.dataset.layoutPreset = page.preset;
    root.classList.toggle('layout-shared-scroll', page.scroll === 'shared');
    if (this.container.mode === 'grid') {
      // Below 900px the stylesheet stacks the columns; leave its rule in
      // charge instead of pinning proportional tracks inline.
      root.style.gridTemplateColumns = narrow
        ? ''
        : page.columns.map(column => `minmax(0, ${column.width}fr)`).join(' ');
    }
    for (const id of LAYOUT_COLUMNS) {
      const column = this.container.columns[id];
      const config = page.columns.find(entry => entry.id === id);
      column.hidden = !config;
      column.dataset.layoutColumn = id;
      column.dataset.scroll = String(columnScroll(page, id));
      column.classList.toggle('layout-column--inactive', !config);
      if (this.container.mode === 'flex') {
        if (config && !narrow) {
          column.style.flexGrow = String(config.width);
          column.style.flexBasis = '0px';
          column.style.flexShrink = '1';
        } else {
          column.style.flexGrow = '';
          column.style.flexBasis = '';
          column.style.flexShrink = '';
        }
      }
    }
  }

  setPage(page: AnalysisPage): void {
    this.detachAll();
    this.currentPage = page;
    this.applyPageConfig(page);
    const layout = this.effectiveLayout(page);
    const sorted = [...layout].sort(
      (a, b) =>
        LAYOUT_COLUMNS.indexOf(a.column) - LAYOUT_COLUMNS.indexOf(b.column) || a.order - b.order,
    );
    for (const item of sorted) {
      const component = this.components.get(item.type);
      if (!component) continue;
      const column = this.container.columns[item.column];
      if (!column || column.hidden) continue;
      column.append(component.element);
      this.applyItem(component.element, item);
      component.applySettings?.(item.settings);
      component.onActivate?.();
      this.active.add(item.type);
    }
    this.container.root.classList.toggle('layout-edit', this.editMode);
  }

  private detachAll(): void {
    for (const type of this.active) {
      this.components.get(type)?.onDeactivate?.();
    }
    this.active.clear();
    for (const component of this.components.values()) {
      if (!component.element.parentElement) continue;
      if (this.store) this.store.append(component.element);
      else component.element.remove();
    }
  }

  private applyItem(element: HTMLElement, item: LayoutItem): void {
    element.dataset.component = item.type;
    element.dataset.layoutColumn = item.column;
    const outer = item.outer;
    element.style.boxSizing = 'border-box';
    element.style.minWidth = `${outer.minWidth}px`;
    element.style.minHeight = `${outer.minHeight}px`;
    element.style.padding = `${outer.padding}px`;
    element.style.width = `${outer.width}%`;
    element.style.alignSelf = LayoutManager.horizontalToFlex(outer.alignH);
    if (outer.height !== null) {
      element.style.height = `${outer.height}px`;
      element.style.flex = '0 0 auto';
      element.classList.add('layout-item--sized');
    } else {
      element.style.height = '';
      element.style.flex = '';
      element.classList.remove('layout-item--sized');
    }
    this.applyInner(element, item);
    const alignH = element.querySelector<HTMLElement>(
      ':scope > .layout-item__chrome [data-align-axis="horizontal"]',
    );
    if (alignH) {
      const centered = item.inner.alignH === 'center';
      alignH.textContent = '↔';
      alignH.title = centered
        ? 'Content Area is centred horizontally (click to restore the left edge)'
        : 'Centre the Content Area horizontally';
      alignH.setAttribute('aria-pressed', String(centered));
    }
    const alignV = element.querySelector<HTMLElement>(
      ':scope > .layout-item__chrome [data-align-axis="vertical"]',
    );
    if (alignV) {
      const centered = item.inner.alignV === 'center';
      alignV.textContent = '↕';
      alignV.title = centered
        ? 'Content Area is centred vertically (click to restore the top edge)'
        : 'Centre the Content Area vertically';
      alignV.setAttribute('aria-pressed', String(centered));
    }
    element.classList.toggle('layout-item--collapsed', item.collapsed);
    const remove = element.querySelector<HTMLElement>(
      ':scope > .layout-item__chrome .layout-item__remove',
    );
    if (remove) {
      // The permanent analysis page must keep its analysis board; don't offer
      // a remove button that the save rules would reject.
      remove.hidden =
        item.type === 'analysisBoard' && this.currentPage
          ? isPermanentPage(this.currentPage)
          : false;
    }
    const collapse = element.querySelector<HTMLElement>(':scope > .layout-item__chrome .layout-item__collapse');
    if (collapse) {
      collapse.textContent = item.collapsed ? '▸' : '▾';
      collapse.setAttribute('aria-expanded', String(!item.collapsed));
    }
    this.fit(item.type, element, item);
    const inner = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
    if (inner) this.updateContentAvailability(element, inner, item);
  }

  private fit(type: ComponentType, element: HTMLElement, item?: LayoutItem): void {
    const resolved = item ?? this.currentPage?.layout.find(entry => entry.type === type);
    if (!resolved) return;
    const run = (): void => {
      this.components.get(type)?.onResize?.(element, resolved);
    };
    run();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  }

  toggleCollapsed(type: ComponentType): void {
    const item = this.currentPage?.layout.find(entry => entry.type === type);
    if (!item) return;
    const collapsed = !item.collapsed;
    const element = this.components.get(type)?.element;
    element?.classList.toggle('layout-item--collapsed', collapsed);
    const collapse = element?.querySelector<HTMLElement>(
      ':scope > .layout-item__chrome .layout-item__collapse',
    );
    if (collapse) {
      collapse.textContent = collapsed ? '▸' : '▾';
      collapse.setAttribute('aria-expanded', String(!collapsed));
    }
    if (this.currentPage) {
      this.currentPage = setComponentCollapsed(this.currentPage, type, collapsed);
    }
    this.emitChange();
  }

  captureLayout(): LayoutItem[] {
    if (!this.currentPage) return [];
    const previous = new Map(this.currentPage.layout.map(entry => [entry.type, entry]));
    const items: LayoutItem[] = [];
    for (const column of LAYOUT_COLUMNS) {
      const columnEl = this.container.columns[column];
      if (!columnEl || columnEl.hidden) continue;
      let order = 0;
      for (const child of [...columnEl.children]) {
        if (!(child instanceof HTMLElement)) continue;
        if (!child.classList.contains('layout-item')) continue;
        const type = child.dataset.component as ComponentType | undefined;
        if (!type || !COMPONENT_DEFS[type]) continue;
        const def = COMPONENT_DEFS[type];
        const old = previous.get(type);
        const widthRaw = child.style.width;
        const width = widthRaw.endsWith('%') ? Number.parseFloat(widthRaw) : 100;
        const heightRaw = child.style.height;
        const height = heightRaw.endsWith('px') ? Number.parseFloat(heightRaw) : null;
        const outerWidth = Number.isFinite(width) ? clamp(width, 25, 100) : 100;
        const outerHeight =
          height !== null && Number.isFinite(height) ? Math.max(def.minHeight, height) : null;
        const innerEl = child.querySelector<HTMLElement>(':scope > .layout-item__inner');
        const innerWidthRaw = innerEl?.style.width ?? '';
        const innerHeightRaw = innerEl?.style.height ?? '';
        const innerWidthPct = innerWidthRaw.endsWith('%')
          ? Number.parseFloat(innerWidthRaw)
          : null;
        const innerWidthPx = innerWidthRaw.endsWith('px')
          ? Number.parseFloat(innerWidthRaw)
          : null;
        const innerHeight = innerHeightRaw.endsWith('px')
          ? Number.parseFloat(innerHeightRaw)
          : null;
        const padding = old?.outer.padding ?? 0;
        const free = innerEl?.style.position === 'absolute';
        const freeLeft = free ? Number.parseFloat(innerEl!.style.left) : Number.NaN;
        const freeTop = free ? Number.parseFloat(innerEl!.style.top) : Number.NaN;
        let innerX =
          free && Number.isFinite(freeLeft) ? Math.max(0, Math.round(freeLeft - padding)) : null;
        let innerY =
          free && Number.isFinite(freeTop) ? Math.max(0, Math.round(freeTop - padding)) : null;
        // Normalise an out-of-range saved position against the live container
        // when the browser has real geometry (skip jsdom/hidden measurements).
        const outerRect = child.getBoundingClientRect();
        const availableW = outerRect.width - padding * 2;
        const availableH = outerRect.height - padding * 2;
        if (innerX !== null && availableW > 0) {
          const contentW = innerWidthPx ?? availableW;
          innerX = clamp(innerX, 0, Math.max(0, availableW - contentW));
        }
        if (innerY !== null && availableH > 0) {
          const contentH = innerHeight ?? availableH;
          innerY = clamp(innerY, 0, Math.max(0, availableH - contentH));
        }
        const outer = {
          width: outerWidth,
          height: outerHeight,
          padding: old?.outer.padding ?? 0,
          alignH: old?.outer.alignH ?? (outerWidth < 100 ? 'center' : 'left'),
          alignV: old?.outer.alignV ?? 'top',
          minWidth: old?.outer.minWidth ?? def.minWidth,
          minHeight: old?.outer.minHeight ?? def.minHeight,
        };
        const autoHeight = this.autoHeight(type);
        const heightAuto =
          autoHeight && innerEl?.dataset.heightAuto !== 'false';
        const inner = {
          ...(old?.inner ?? {
            width: 100,
            widthPx: null,
            height: null,
            x: null,
            y: null,
            padding: 0,
            alignH: 'left' as const,
            alignV: 'top' as const,
            minWidth: def.minWidth,
            minHeight: def.minHeight,
          }),
          width: clamp(
            Number.isFinite(innerWidthPct as number) ? (innerWidthPct as number) : (old?.inner.width ?? 100),
            10,
            100,
          ),
          widthPx:
            innerWidthPx !== null && Number.isFinite(innerWidthPx)
              ? Math.max(1, Math.round(innerWidthPx))
              : null,
          height:
            !heightAuto && innerHeight !== null && Number.isFinite(innerHeight)
              ? Math.max(20, Math.round(innerHeight))
              : null,
          x: innerX,
          y: innerY,
        };
        outer.width = clamp(outer.width, 25, 100);
        // The Content Area is clamped by the container, never the reverse.
        if (inner.height !== null && outer.height !== null) {
          inner.height = Math.min(
            inner.height,
            Math.max(20, outer.height - outer.padding * 2),
          );
        }
        items.push({
          type,
          column,
          order: order++,
          width: outer.width,
          height: outer.height,
          settings: old?.settings ? { ...old.settings } : defaultSettings(type),
          collapsed: child.classList.contains('layout-item--collapsed'),
          outer,
          inner,
        });
      }
    }
    // When the piece boxes are visually swapped, store their real layout
    // positions rather than the temporary swap.
    if (this.currentPage.kind === 'editor' && this.swapPieceBoxes && this.orientation === 'black') {
      const white = items.find(entry => entry.type === 'whitePieces');
      const black = items.find(entry => entry.type === 'blackPieces');
      if (white && black) {
        const column = white.column;
        const order = white.order;
        white.column = black.column;
        white.order = black.order;
        black.column = column;
        black.order = order;
      }
    }
    this.currentPage = { ...this.currentPage, layout: items };
    return items;
  }

  private emitChange(): void {
    if (!this.currentPage) return;
    const layout = this.captureLayout();
    layoutDragDebug(
      'layout:emit',
      layout.map(entry => `${entry.type}@${entry.column}:${entry.order}`),
    );
    this.opts.onChange?.(layout);
  }

  /** Adopt a layout captured from the DOM after an in-place drag. Components
   *  already sit in their final positions, so this only refreshes the model;
   *  it deliberately does not re-parent or re-sort anything. */
  adoptLayout(layout: LayoutItem[]): void {
    if (!this.currentPage) return;
    this.currentPage = { ...this.currentPage, layout };
  }

  destroy(): void {
    for (const observer of this.observers.values()) observer.disconnect();
    this.observers.clear();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this.onWindowResize);
    }
  }
}
