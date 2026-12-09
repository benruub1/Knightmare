// Workspace layout editor for Options → Analysis.
//
// The editor works on a temporary copy of a saved page. Live analysis
// components are re-parented into the editor workspace by LayoutManager and
// restored when the editor closes, so no board/engine/tree state is lost.

import { confirmDialog, dialogShell } from '../dialogs';
import { beginDragGesture, layoutDragDebug } from './layoutDrag';
import {
  COLUMN_LABELS,
  COMPONENT_CATEGORIES,
  COMPONENT_DEFS,
  COMPONENT_TYPES,
  LAYOUT_COLUMNS,
  addComponentToPage,
  applyPreset,
  clonePage,
  componentAvailability,
  componentSetting,
  layoutFingerprint,
  removeComponentFromPage,
  setColumnEnabled,
  setColumnScroll,
  setColumnWidths,
  setComponentSettings,
  setComponentBox,
  setComponentAlignment,
  setScrollMode,
  type AnalysisPage,
  type ComponentType,
  type HorizontalAlignment,
  type LayoutColumn,
  type LayoutItem,
  type LayoutPreset,
  type ScrollMode,
  type VerticalAlignment,
} from './layoutModel';
import type { LayoutContainer, LayoutManager } from './layoutManager';
import type { AnalysisPagesController } from '../analysisPages';
import {
  loadLayoutLibraryCollapsed,
  saveLayoutLibraryCollapsed,
  type KeyValueStore,
} from '../settings';

export interface LayoutEditorOptions {
  root: HTMLElement;
  layout: LayoutManager;
  pages: AnalysisPagesController;
  analysisContainer: LayoutContainer;
  onClose: (saved: boolean) => void;
  /** Persists the remaining library visibility control across sessions. */
  store?: KeyValueStore;
}

interface EditorColumn {
  id: LayoutColumn;
  element: HTMLElement;
}

const clone = (page: AnalysisPage): AnalysisPage => clonePage(page);

export class LayoutEditor {
  private readonly root: HTMLElement;
  private readonly layout: LayoutManager;
  private readonly pages: AnalysisPagesController;
  private readonly analysisContainer: LayoutContainer;
  private readonly opts: LayoutEditorOptions;
  private readonly store: KeyValueStore;
  private readonly editorContainer: LayoutContainer;
  private readonly bar: HTMLElement;
  private readonly pageName: HTMLElement;
  private readonly dirtyLabel: HTMLElement;
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;
  private readonly saveButton: HTMLButtonElement;
  private readonly previewExit: HTMLButtonElement;
  private readonly libraryBody: HTMLElement;
  private readonly reopenButton: HTMLButtonElement;
  private readonly grid: HTMLElement;
  private readonly columns = new Map<LayoutColumn, EditorColumn>();
  private readonly dividers = new Map<string, HTMLElement>();
  private saved: AnalysisPage | undefined;
  private draft: AnalysisPage | undefined;
  private undoStack: AnalysisPage[] = [];
  private redoStack: AnalysisPage[] = [];
  private openState = false;
  private preview = false;
  private libraryCollapsed: boolean;
  /** Swallows the click that follows a library drag, so it cannot also add
   *  the component to its default column. */
  private suppressLibraryClick = false;
  private libraryDragActive = false;

  constructor(opts: LayoutEditorOptions) {
    this.opts = opts;
    this.store = opts.store ?? {
      getItem: () => null,
      setItem: () => undefined,
    };
    this.libraryCollapsed = loadLayoutLibraryCollapsed(this.store);
    this.root = opts.root;
    this.layout = opts.layout;
    this.pages = opts.pages;
    this.analysisContainer = opts.analysisContainer;

    this.bar = this.mustFind('.layout-editor__bar');
    this.pageName = this.mustFind('.layout-editor__page-name');
    this.dirtyLabel = this.mustFind('.layout-editor__dirty');
    this.undoButton = this.mustFind<HTMLButtonElement>('[data-editor-action="undo"]');
    this.redoButton = this.mustFind<HTMLButtonElement>('[data-editor-action="redo"]');
    this.saveButton = this.mustFind<HTMLButtonElement>('[data-editor-action="save"]');
    this.previewExit = this.mustFind<HTMLButtonElement>('.layout-editor__preview-exit');
    this.libraryBody = this.mustFind('.layout-editor__library-body');
    this.reopenButton = this.mustFind<HTMLButtonElement>('.layout-editor__library-reopen');
    this.grid = this.mustFind('.layout-editor__grid');

    this.buildColumns();
    this.editorContainer = {
      root: this.grid,
      columns: {
        left: this.columns.get('left')!.element,
        middle: this.columns.get('middle')!.element,
        right: this.columns.get('right')!.element,
      },
      mode: 'flex',
    };
    this.bind();
    this.root.classList.toggle('layout-editor--library-collapsed', this.libraryCollapsed);
    this.reopenButton.hidden = !this.libraryCollapsed;
  }

  private mustFind<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) throw new Error(`Missing layout editor element: ${selector}`);
    return element;
  }

  get isOpen(): boolean {
    return this.openState;
  }

  get isDirty(): boolean {
    if (!this.saved || !this.draft) return false;
    return layoutFingerprint(this.saved) !== layoutFingerprint(this.draft);
  }

  get isPreview(): boolean {
    return this.preview;
  }

  get currentPage(): AnalysisPage | undefined {
    return this.draft;
  }

  private buildColumns(): void {
    this.grid.replaceChildren();
    const addDivider = (key: string, before: LayoutColumn): void => {
      const divider = document.createElement('div');
      divider.className = 'layout-column-divider';
      divider.dataset.divider = key;
      divider.setAttribute('role', 'separator');
      divider.setAttribute('aria-orientation', 'vertical');
      divider.setAttribute('aria-label', 'Resize columns');
      divider.tabIndex = 0;
      divider.addEventListener('pointerdown', event => this.startColumnResize(event, before));
      this.grid.append(divider);
      this.dividers.set(key, divider);
    };
    for (const [index, id] of LAYOUT_COLUMNS.entries()) {
      if (index > 0) addDivider(`before-${id}`, id);
      const element = document.createElement('div');
      element.className = 'layout-column';
      element.dataset.layoutColumn = id;
      this.grid.append(element);
      this.columns.set(id, { id, element });
    }
  }

  private bind(): void {
    this.root.addEventListener('click', event => {
      const target = event.target as Element | null;
      const action = target?.closest<HTMLElement>('[data-editor-action]')?.dataset.editorAction;
      if (action) {
        this.runAction(action);
        return;
      }
      const preset = target?.closest<HTMLElement>('[data-layout-preset]')?.dataset.layoutPreset;
      if (preset) {
        this.setPreset(preset as LayoutPreset);
        return;
      }
      const add = target?.closest<HTMLElement>('[data-add-component]')?.dataset.addComponent;
      if (add && add in COMPONENT_DEFS) {
        if (this.suppressLibraryClick) {
          this.suppressLibraryClick = false;
          return;
        }
        this.addComponent(add as ComponentType);
        return;
      }
      const toggle = target?.closest<HTMLElement>('.layout-editor__library-toggle');
      if (toggle) {
        this.setLibraryCollapsed(true);
      }
    });

    this.reopenButton.addEventListener('click', () => this.setLibraryCollapsed(false));

    this.libraryBody.addEventListener('change', event => {
      const target = event.target as HTMLInputElement | null;
      if (!target || !this.draft) return;
      if (target.dataset.scrollMode) {
        this.commit(setScrollMode(this.draft, target.value as ScrollMode));
        return;
      }
      if (target.dataset.columnToggle) {
        const column = target.dataset.columnToggle as LayoutColumn;
        this.commit(setColumnEnabled(this.draft, column, target.checked));
        return;
      }
      if (target.dataset.columnScroll) {
        const column = target.dataset.columnScroll as LayoutColumn;
        this.commit(setColumnScroll(this.draft, column, target.checked));
      }
    });

    this.undoButton.disabled = false;
    this.redoButton.disabled = false;
    this.previewExit.addEventListener('click', () => this.setPreview(false));

    document.addEventListener('keydown', this.onKeyDown, true);
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (!this.openState) return;
    if (event.key === 'Escape' && this.preview) {
      event.preventDefault();
      event.stopPropagation();
      this.setPreview(false);
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === 'z' && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      this.undo();
    } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      this.redo();
    }
  };

  private runAction(action: string): void {
    switch (action) {
      case 'undo':
        this.undo();
        break;
      case 'redo':
        this.redo();
        break;
      case 'preview':
        this.setPreview(true);
        break;
      case 'reset':
        this.reset();
        break;
      case 'clear':
        void this.clear();
        break;
      case 'cancel':
        void this.cancel();
        break;
      case 'save':
        this.save();
        break;
    }
  }

  open(pageId: string): boolean {
    if (this.openState) return false;
    const page = this.pages.pageById(pageId);
    if (!page) return false;
    this.saved = clone(page);
    this.draft = clone(page);
    this.undoStack = [];
    this.redoStack = [];
    this.preview = false;
    this.openState = true;
    this.root.hidden = false;
    this.root.classList.remove('layout-editor--preview');
    this.root.classList.toggle('layout-editor--library-collapsed', this.libraryCollapsed);
    this.reopenButton.hidden = !this.libraryCollapsed;
    this.layout.setContainer(this.editorContainer);
    this.layout.setEditMode(true);
    this.render();
    this.bar.scrollTop = 0;
    return true;
  }

  close(): void {
    if (!this.openState) return;
    this.setPreview(false);
    this.layout.setEditMode(false);
    this.layout.setContainer(this.analysisContainer);
    this.layout.setPage(this.pages.currentPage);
    this.openState = false;
    this.root.hidden = true;
    this.saved = undefined;
    this.draft = undefined;
    this.undoStack = [];
    this.redoStack = [];
    this.opts.onClose(false);
  }

  handleLayoutChange(layout: LayoutItem[]): void {
    if (!this.openState || !this.draft) return;
    layoutDragDebug(
      'editor:layout',
      layout.map(entry => `${entry.type}@${entry.column}:${entry.order}`),
    );
    const next = { ...this.draft, layout };
    if (layoutFingerprint(next) === layoutFingerprint(this.draft)) {
      layoutDragDebug('editor:layout-unchanged');
      return;
    }
    this.undoStack.push(clone(this.draft));
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    this.draft = next;
    // Keep the manager's model in step with the DOM it just captured, so a
    // second drag or a settings change starts from the moved layout.
    this.layout.adoptLayout(layout);
    this.afterDraftChange(false);
    layoutDragDebug('editor:layout-applied');
  }

  private commit(next: AnalysisPage): void {
    if (!this.draft) return;
    if (layoutFingerprint(next) === layoutFingerprint(this.draft)) return;
    this.undoStack.push(clone(this.draft));
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    this.draft = next;
    this.afterDraftChange(true);
  }

  private afterDraftChange(renderLayout: boolean): void {
    if (!this.draft) return;
    if (renderLayout) this.layout.setPage(this.draft);
    this.layout.applyPageConfig(this.draft);
    this.renderChrome();
    this.renderLibrary();
    this.renderColumns();
  }

  private render(): void {
    if (!this.draft) return;
    this.layout.setPage(this.draft);
    this.layout.applyPageConfig(this.draft);
    this.renderChrome();
    this.renderLibrary();
    this.renderColumns();
  }

  private renderChrome(): void {
    if (!this.draft) return;
    this.pageName.textContent = this.draft.name;
    const dirty = this.isDirty;
    this.dirtyLabel.hidden = !dirty;
    this.dirtyLabel.textContent = dirty ? 'Unsaved changes' : 'All changes saved';
    this.undoButton.disabled = this.undoStack.length === 0;
    this.redoButton.disabled = this.redoStack.length === 0;
    this.saveButton.disabled = !dirty;
    this.root.dataset.dirty = String(dirty);
  }

  private renderColumns(): void {
    if (!this.draft) return;
    const active = new Set(this.draft.columns.map(column => column.id));
    for (const [id, column] of this.columns) {
      const config = this.draft.columns.find(entry => entry.id === id);
      column.element.hidden = !config;
      column.element.classList.toggle('layout-column--active', Boolean(config));
    }
    for (const [key, divider] of this.dividers) {
      const id = key.replace('before-', '') as LayoutColumn;
      const index = LAYOUT_COLUMNS.indexOf(id);
      const previous = index > 0 ? LAYOUT_COLUMNS[index - 1]! : undefined;
      divider.hidden = !active.has(id) || !previous || !active.has(previous);
    }
  }

  private setLibraryCollapsed(collapsed: boolean): void {
    if (this.libraryCollapsed !== collapsed) {
      this.libraryCollapsed = collapsed;
      saveLayoutLibraryCollapsed(this.store, collapsed);
    }
    this.root.classList.toggle('layout-editor--library-collapsed', collapsed);
    this.reopenButton.hidden = !collapsed;
  }

  private renderLibrary(): void {
    if (!this.draft) return;
    const draft = this.draft;
    this.libraryBody.replaceChildren();

    const layoutSection = document.createElement('details');
    layoutSection.className = 'layout-library__category';
    layoutSection.open = true;
    const layoutSummary = document.createElement('summary');
    layoutSummary.textContent = 'Layout';
    layoutSection.append(layoutSummary);
    const layoutBody = document.createElement('div');
    layoutBody.className = 'layout-library__body';

    const presets = document.createElement('div');
    presets.className = 'layout-library__presets';
    const presetLabels: Record<LayoutPreset, string> = {
      three: 'Three columns',
      two: 'Two columns',
      full: 'Full page',
      custom: 'Custom',
    };
    for (const preset of ['three', 'two', 'full', 'custom'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'layout-library__preset';
      button.dataset.layoutPreset = preset;
      button.textContent = presetLabels[preset];
      button.setAttribute('aria-pressed', String(draft.preset === preset));
      presets.append(button);
    }

    const scrollLabel = document.createElement('label');
    scrollLabel.className = 'layout-library__field';
    const scrollText = document.createElement('span');
    scrollText.textContent = 'Scrolling';
    const scroll = document.createElement('select');
    scroll.dataset.scrollMode = 'true';
    for (const [value, label] of [
      ['independent', 'Independent columns'],
      ['shared', 'One shared page'],
      ['custom', 'Custom per column'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      option.selected = draft.scroll === value;
      scroll.append(option);
    }
    scrollLabel.append(scrollText, scroll);

    const columnsRow = document.createElement('div');
    columnsRow.className = 'layout-library__columns';
    for (const id of LAYOUT_COLUMNS) {
      const label = document.createElement('label');
      label.className = 'layout-library__check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.columnToggle = id;
      input.checked = draft.columns.some(column => column.id === id);
      const text = document.createElement('span');
      text.textContent = COLUMN_LABELS[id];
      label.append(input, text);
      columnsRow.append(label);
    }

    layoutBody.append(presets, scrollLabel, columnsRow);

    if (draft.scroll === 'custom') {
      const scrollRow = document.createElement('div');
      scrollRow.className = 'layout-library__columns';
      for (const column of draft.columns) {
        const label = document.createElement('label');
        label.className = 'layout-library__check';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.columnScroll = column.id;
        input.checked = column.scroll;
        const text = document.createElement('span');
        text.textContent = `${COLUMN_LABELS[column.id]} scrolls`;
        label.append(input, text);
        scrollRow.append(label);
      }
      layoutBody.append(scrollRow);
    }
    layoutSection.append(layoutBody);
    this.libraryBody.append(layoutSection);

    for (const category of COMPONENT_CATEGORIES) {
      const types = COMPONENT_TYPES.filter(
        type => COMPONENT_DEFS[type].category === category.id,
      );
      if (types.length === 0) continue;
      const section = document.createElement('details');
      section.className = 'layout-library__category';
      section.open = true;
      const summary = document.createElement('summary');
      summary.textContent = category.label;
      section.append(summary);
      const body = document.createElement('div');
      body.className = 'layout-library__body';
      for (const type of types) {
        const def = COMPONENT_DEFS[type];
        const availability = componentAvailability(draft, type);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'layout-library__component';
        button.dataset.addComponent = type;
        button.disabled = !availability.available;
        if (!availability.available && availability.reason) {
          button.title = availability.reason;
        }
        const name = document.createElement('span');
        name.className = 'layout-library__component-name';
        name.textContent = def.label;
        const description = document.createElement('span');
        description.className = 'layout-library__component-description';
        description.textContent = availability.available
          ? def.description
          : availability.reason ?? 'Unavailable on this page.';
        button.append(name, description);
        // Pointer-based dragging, like the layout container grip. HTML5 drag
        // events are not dependable inside WebView2 on Windows, which left the
        // library unusable for placing a component in a chosen column. Both
        // pointer and mouse starts are accepted for the same reason as the
        // container grip.
        button.addEventListener('pointerdown', event => this.startLibraryDrag(event, type));
        button.addEventListener('mousedown', event => this.startLibraryDrag(event, type));
        body.append(button);
      }
      section.append(body);
      this.libraryBody.append(section);
    }
  }

  private addComponent(type: ComponentType, column?: LayoutColumn): void {
    if (!this.draft) return;
    const next = addComponentToPage(this.draft, type);
    if (!next) return;
    if (column) {
      const layout = next.layout.map(entry => {
        if (entry.type !== type) return entry;
        const order = next.layout.filter(other => other.column === column).length;
        return { ...entry, column, order };
      });
      this.commit({ ...next, layout });
    } else {
      this.commit(next);
    }
  }

  /** Insert a newly added component at the pointer-derived index in `column`. */
  private addComponentAt(type: ComponentType, column: LayoutColumn, index: number): void {
    if (!this.draft) return;
    const next = addComponentToPage(this.draft, type);
    if (!next) return;
    const added = next.layout[next.layout.length - 1];
    if (!added || added.type !== type) return;
    const layout = next.layout.filter(entry => entry !== added);
    const ordered = layout
      .filter(entry => entry.column === column)
      .sort((a, b) => a.order - b.order);
    const at = Math.max(0, Math.min(index, ordered.length));
    added.column = column;
    ordered.splice(at, 0, added);
    ordered.forEach((entry, order) => {
      entry.order = order;
    });
    layout.push(added);
    this.commit({ ...next, layout });
  }

  /** Drag a component from the library into a column. Pointer and mouse events
   *  are both accepted for the same reason as the container grip: WebView2 on
   *  Windows does not reliably deliver HTML5 drag events. */
  private startLibraryDrag(event: MouseEvent, type: ComponentType): void {
    if (!this.openState || this.preview || !this.draft) return;
    if (event.button !== 0 || this.libraryDragActive) return;
    const button = event.currentTarget as HTMLButtonElement | null;
    if (!button || button.disabled) return;
    this.libraryDragActive = true;
    this.suppressLibraryClick = false;
    let placeholder: HTMLElement | undefined;
    let target: { column: LayoutColumn; index: number } | undefined;
    let lastKey = '';

    beginDragGesture(
      event,
      {
        onStart: () => {
          // A press that never travels stays a normal click-to-add.
          this.suppressLibraryClick = true;
          button.classList.add('layout-library__component--dragging');
          this.root.classList.add('layout-library-dragging');
          layoutDragDebug('library:start', { type });
        },
        onMove: (clientX, clientY) => {
          const column = this.columnAt(clientX, clientY);
          if (!column) return;
          const columnRect = column.element.getBoundingClientRect();
          if (clientY < columnRect.top + 52) column.element.scrollTop -= 24;
          else if (clientY > columnRect.bottom - 52) column.element.scrollTop += 24;
          if (!placeholder) {
            placeholder = document.createElement('div');
            placeholder.className = 'layout-placeholder';
            placeholder.setAttribute('aria-hidden', 'true');
          }
          const before = this.itemBefore(column.element, clientY, placeholder);
          if (before) column.element.insertBefore(placeholder, before);
          else column.element.append(placeholder);
          const children = [...column.element.children];
          target = {
            column: column.id,
            index: children
              .slice(0, children.indexOf(placeholder))
              .filter(
                child =>
                  child instanceof HTMLElement &&
                  child.classList.contains('layout-item'),
              ).length,
          };
          const key = `${target.column}:${target.index}`;
          if (key !== lastKey) {
            lastKey = key;
            layoutDragDebug('library:target', { type, ...target });
          }
        },
        onDrop: (clientX, clientY) => {
          const column = this.columnAt(clientX, clientY);
          let dropped: { column: LayoutColumn; index: number } | undefined;
          if (column) {
            // Derive the insertion index from the release position. A release
            // can arrive without a preceding move event in this column.
            const before = this.itemBefore(
              column.element,
              clientY,
              placeholder ?? column.element,
            );
            const items = [...column.element.children].filter(
              (child): child is HTMLElement =>
                child instanceof HTMLElement &&
                child.classList.contains('layout-item'),
            );
            const index = before ? items.indexOf(before) : items.length;
            dropped = { column: column.id, index: Math.max(0, index) };
            target = dropped;
          }
          layoutDragDebug('library:drop', {
            type,
            column: column?.id,
            target,
            committed: dropped,
          });
          if (dropped) this.addComponentAt(type, dropped.column, dropped.index);
        },
        onCancel: () => {
          layoutDragDebug('library:cancel', { type });
          // A cancelled gesture does not produce a trailing click; make sure
          // the guard cannot swallow the next real click.
          this.suppressLibraryClick = false;
        },
        onEnd: () => {
          this.libraryDragActive = false;
          button.classList.remove('layout-library__component--dragging');
          this.root.classList.remove('layout-library-dragging');
          placeholder?.remove();
          placeholder = undefined;
        },
      },
      { label: `library:${type}`, capture: this.root },
    );
  }

  private columnAt(clientX: number, clientY: number): EditorColumn | undefined {
    for (const column of this.columns.values()) {
      if (column.element.hidden) continue;
      const rect = column.element.getBoundingClientRect();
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

  private itemBefore(
    column: HTMLElement,
    clientY: number,
    placeholder: HTMLElement,
  ): HTMLElement | null {
    for (const child of [...column.children]) {
      if (child === placeholder) continue;
      if (!(child instanceof HTMLElement) || !child.classList.contains('layout-item')) continue;
      const rect = child.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) return child;
    }
    return null;
  }

  remove(type: ComponentType): void {
    if (!this.draft) return;
    this.commit(removeComponentFromPage(this.draft, type));
  }

  private setPreset(preset: LayoutPreset): void {
    if (!this.draft) return;
    this.commit(applyPreset(this.draft, preset));
  }

  private undo(): void {
    if (!this.draft || this.undoStack.length === 0) return;
    const previous = this.undoStack.pop()!;
    this.redoStack.push(clone(this.draft));
    this.draft = previous;
    this.render();
  }

  private redo(): void {
    if (!this.draft || this.redoStack.length === 0) return;
    const next = this.redoStack.pop()!;
    this.undoStack.push(clone(this.draft));
    this.draft = next;
    this.render();
  }

  private reset(): void {
    if (!this.saved) return;
    this.draft = clone(this.saved);
    this.undoStack = [];
    this.redoStack = [];
    this.render();
  }

  private async clear(): Promise<void> {
    if (!this.draft) return;
    const ok = await confirmDialog('Remove every component from this page?', 'Clear page');
    if (!ok || !this.draft) return;
    let next = clone(this.draft);
    for (const entry of [...next.layout]) {
      next = removeComponentFromPage(next, entry.type);
    }
    this.commit(next);
  }

  private async cancel(): Promise<void> {
    if (this.isDirty) {
      const ok = await confirmDialog(
        'Discard the unsaved changes to this page layout?',
        'Discard changes',
      );
      if (!ok) return;
    }
    this.close();
  }

  private save(): void {
    if (!this.draft) return;
    const committed = this.pages.saveLayout(this.draft.id, this.draft);
    if (!committed) return;
    this.saved = clone(committed);
    this.draft = clone(committed);
    this.undoStack = [];
    this.redoStack = [];
    this.close();
  }

  setPreview(enabled: boolean): void {
    if (!this.openState) return;
    this.preview = enabled;
    this.root.classList.toggle('layout-editor--preview', enabled);
    this.previewExit.hidden = !enabled;
    this.layout.setPreview(enabled);
    if (!enabled) this.layout.applyPageConfig(this.draft!);
  }

  openComponentSettings(type: ComponentType): void {
    if (!this.draft || this.preview) return;
    const def = COMPONENT_DEFS[type];
    const item = this.draft.layout.find(entry => entry.type === type);
    if (!item) return;
    const { overlay, panel } = dialogShell();
    const title = document.createElement('p');
    title.textContent = `${def.label} settings`;
    const form = document.createElement('div');
    form.className = 'component-settings';
    const inputs = new Map<string, HTMLInputElement>();
    for (const setting of def.settings) {
      const label = document.createElement('label');
      label.className = 'settings__check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = componentSetting(item, setting.key) ?? setting.default;
      inputs.set(setting.key, input);
      const text = document.createElement('span');
      text.textContent = setting.label;
      label.append(input, text);
      form.append(label);
    }
    const boxFields = new Map<string, HTMLInputElement>();
    const boxInitial = new Map<string, string>();
    const addBoxField = (
      labelText: string,
      box: 'outer' | 'inner',
      key: 'width' | 'height' | 'padding',
      value: number,
    ): void => {
      const label = document.createElement('label');
      label.className = 'settings__field';
      const input = document.createElement('input');
      input.type = 'number';
      input.min = key === 'width' ? '10' : '0';
      input.max = key === 'width' ? '100' : '512';
      input.value = String(value);
      boxFields.set(`${box}.${key}`, input);
      boxInitial.set(`${box}.${key}`, input.value);
      const text = document.createElement('span');
      text.textContent = labelText;
      label.append(input, text);
      form.append(label);
    };
    const note = document.createElement('p');
    note.className = 'component-settings__note';
    note.textContent =
      'The Layout Container owns space in the column. The Content Area can be moved and resized inside it.';
    form.append(note);

    addBoxField('Layout Container width %', 'outer', 'width', item.outer.width);
    addBoxField('Layout Container height px', 'outer', 'height', item.outer.height ?? 0);
    addBoxField('Layout Container padding px', 'outer', 'padding', item.outer.padding);
    addBoxField('Content Area width %', 'inner', 'width', item.inner.width);
    addBoxField('Content Area height px', 'inner', 'height', item.inner.height ?? 0);

    // Only two alignment choices remain: centre on each axis or leave the
    // Content Area at its default edge. Alignment changes placement only; it
    // never touches either box's width or height.
    let alignH: HorizontalAlignment = item.inner.alignH;
    let alignV: VerticalAlignment = item.inner.alignV;
    const addCenterToggle = (
      labelText: string,
      axis: 'horizontal' | 'vertical',
    ): void => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'component-settings__align';
      button.dataset.centerAxis = axis;
      button.textContent = labelText;
      const sync = (): void => {
        const centered = axis === 'horizontal' ? alignH === 'center' : alignV === 'center';
        button.setAttribute('aria-pressed', String(centered));
      };
      button.addEventListener('click', () => {
        if (axis === 'horizontal') alignH = alignH === 'center' ? 'left' : 'center';
        else alignV = alignV === 'center' ? 'top' : 'center';
        sync();
      });
      sync();
      form.append(button);
    };
    addCenterToggle('Center horizontally', 'horizontal');
    addCenterToggle('Center vertically', 'vertical');

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = 'Save';
    actions.append(cancel, save);
    panel.append(title, form, actions);

    let closed = false;
    const done = (apply: boolean): void => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      if (apply && this.draft) {
        const settings: Record<string, boolean> = {};
        for (const [key, input] of inputs) settings[key] = input.checked;
        let next = setComponentSettings(this.draft, type, settings);
        for (const [key, input] of boxFields) {
          // Untouched fields must not overwrite a measured pixel width with
          // the legacy percentage default.
          if (input.value === boxInitial.get(key)) continue;
          const [box, field] = key.split('.') as ['outer' | 'inner', 'width' | 'height' | 'padding'];
          const value = Number(input.value);
          if (!Number.isFinite(value)) continue;
          const patch =
            field === 'height'
              ? { height: value > 0 ? Math.round(value) : null }
              : { [field]: Math.round(value) };
          next = setComponentBox(next, type, box, patch);
        }
        next = setComponentAlignment(next, type, 'horizontal', alignH);
        next = setComponentAlignment(next, type, 'vertical', alignV);
        this.commit(next);
      }
      overlay.remove();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      done(false);
    };
    cancel.addEventListener('click', () => done(false));
    save.addEventListener('click', () => done(true));
    overlay.addEventListener('click', event => {
      if (event.target === overlay) done(false);
    });
    document.addEventListener('keydown', onKey, true);
  }

  private startColumnResize(event: PointerEvent, before: LayoutColumn): void {
    if (!this.draft || this.preview) return;
    event.preventDefault();
    const index = LAYOUT_COLUMNS.indexOf(before);
    const leftId = LAYOUT_COLUMNS[index - 1];
    const rightId = before;
    if (!leftId) return;
    const left = this.draft.columns.find(column => column.id === leftId);
    const right = this.draft.columns.find(column => column.id === rightId);
    if (!left || !right) return;
    const startX = event.clientX;
    const total = left.width + right.width;
    const gridWidth = this.grid.getBoundingClientRect().width || 1;
    const snapshot = clone(this.draft);
    let moved = false;
    const divider = this.dividers.get(`before-${before}`);
    divider?.classList.add('layout-column-divider--active');

    const move = (moveEvent: PointerEvent): void => {
      if (!this.draft) return;
      const delta = ((moveEvent.clientX - startX) / gridWidth) * 100;
      const leftWidth = Math.min(total - 12, Math.max(12, left.width + delta));
      const rightWidth = total - leftWidth;
      const widths: Record<LayoutColumn, number> = {
        left: this.draft.columns.find(c => c.id === 'left')?.width ?? 0,
        middle: this.draft.columns.find(c => c.id === 'middle')?.width ?? 0,
        right: this.draft.columns.find(c => c.id === 'right')?.width ?? 0,
      };
      widths[leftId] = leftWidth;
      widths[rightId] = rightWidth;
      this.draft = setColumnWidths(this.draft, widths);
      moved = true;
      this.layout.applyPageConfig(this.draft);
      this.renderColumns();
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      divider?.classList.remove('layout-column-divider--active');
      if (moved && this.draft) {
        this.undoStack.push(snapshot);
        this.redoStack = [];
        this.afterDraftChange(false);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }
}
