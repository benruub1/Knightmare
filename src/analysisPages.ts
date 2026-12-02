// Analysis page management and persistence.
//
// Page management lives in Options → Analysis. Editing a page's layout is
// handled by layout/layoutEditor.ts, which works on a temporary copy and
// commits through saveLayout. This controller never navigates to the analysis
// view by itself.

import { confirmDialog, promptDialog } from './dialogs';
import type { KeyValueStore } from './settings';
import {
  canDeletePage,
  clonePage,
  createPage,
  loadPages,
  movePageTo,
  pageById,
  removePage,
  resetPageLayout,
  sanitizePage,
  savePages,
  type AnalysisPage,
  type LayoutItem,
  type PageKind,
  type PagesState,
} from './layout/layoutModel';
import type { LayoutManager } from './layout/layoutManager';

export interface AnalysisPagesOptions {
  store: KeyValueStore;
  layout: LayoutManager;
  /** Called after the page has been made current and its layout mounted. */
  onActivate?: (page: AnalysisPage) => void;
}

export class AnalysisPagesController {
  private readonly store: KeyValueStore;
  private readonly layout: LayoutManager;
  private readonly opts: AnalysisPagesOptions;
  private readonly listeners = new Set<() => void>();
  private state: PagesState;
  private currentId: string;

  constructor(opts: AnalysisPagesOptions) {
    this.opts = opts;
    this.store = opts.store;
    this.layout = opts.layout;
    this.state = loadPages(this.store);
    this.currentId = this.state.defaultPageId;
  }

  get currentPage(): AnalysisPage {
    return pageById(this.state, this.currentId) ?? this.state.pages[0]!;
  }

  get currentPageId(): string {
    return this.currentId;
  }

  get defaultPageId(): string {
    return this.state.defaultPageId;
  }

  get pages(): AnalysisPage[] {
    return this.state.pages;
  }

  get isEditorPage(): boolean {
    return this.currentPage.kind === 'editor';
  }

  pageById(id: string): AnalysisPage | undefined {
    return pageById(this.state, id);
  }

  pageByNameOrId(nameOrId: string): AnalysisPage | undefined {
    return (
      this.state.pages.find(page => page.id === nameOrId) ??
      this.state.pages.find(page => page.name.toLowerCase() === nameOrId.toLowerCase())
    );
  }

  start(): void {
    this.select(this.state.defaultPageId);
  }

  select(id: string): void {
    const page = pageById(this.state, id);
    if (!page) return;
    this.currentId = id;
    this.layout.setPage(page);
    this.opts.onActivate?.(page);
    this.notify();
  }

  /** Commit a complete draft from the layout editor. */
  saveLayout(id: string, draft: AnalysisPage): AnalysisPage | undefined {
    const existing = pageById(this.state, id);
    if (!existing) return undefined;
    const clean = sanitizePage({
      ...clonePage(draft),
      id: existing.id,
      kind: existing.kind,
      permanent: existing.permanent,
    });
    existing.layout = clean.layout;
    existing.columns = clean.columns;
    existing.scroll = clean.scroll;
    existing.preset = clean.preset;
    existing.name = clean.name;
    this.save();
    if (this.currentId === id) this.layout.setPage(existing);
    return existing;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Persist a layout change made outside the editor (currently collapsing a
   * component from the analysis view). The editor owns writes while it is
   * open, so this is only called for the live page.
   */
  updateLayout(layout: LayoutItem[]): void {
    const page = this.currentPage;
    const clean = sanitizePage({ ...clonePage(page), layout });
    page.layout = clean.layout;
    this.save();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private save(): void {
    savePages(this.store, this.state);
    this.notify();
  }

  async createTemplate(kind: PageKind): Promise<AnalysisPage | undefined> {
    const name = await promptDialog(
      kind === 'editor' ? 'New board editor page' : 'New analysis page',
      kind === 'editor' ? 'Board editor' : 'Analysis',
      'Create',
    );
    if (name === null || !name.trim()) return undefined;
    const page = createPage(kind, name.trim());
    this.state.pages.push(page);
    this.save();
    return page;
  }

  async renameTemplate(id: string): Promise<void> {
    const page = pageById(this.state, id);
    if (!page) return;
    const name = await promptDialog('Rename page', page.name, 'Rename');
    if (name === null || !name.trim()) return;
    page.name = name.trim();
    this.save();
  }

  async deleteTemplate(id: string): Promise<void> {
    const page = pageById(this.state, id);
    if (!page) return;
    if (!canDeletePage(this.state, id)) {
      await confirmDialog('The permanent analysis page cannot be deleted.', 'OK');
      return;
    }
    const ok = await confirmDialog(`Delete “${page.name}”?`, 'Delete');
    if (!ok) return;
    const wasCurrent = this.currentId === id;
    if (!removePage(this.state, id)) return;
    this.save();
    if (wasCurrent) {
      this.select(this.state.defaultPageId);
    }
  }

  moveTemplate(id: string, delta: number): boolean {
    const index = this.state.pages.findIndex(page => page.id === id);
    return this.reorderTemplate(id, index + delta);
  }

  /** Put a page at its new position in the persisted order. */
  reorderTemplate(id: string, toIndex: number): boolean {
    if (!movePageTo(this.state, id, toIndex)) return false;
    this.save();
    return true;
  }

  async resetTemplateLayout(id: string): Promise<void> {
    const page = pageById(this.state, id);
    if (!page) return;
    const ok = await confirmDialog(`Restore the default layout for “${page.name}”?`, 'Restore');
    if (!ok) return;
    const clean = resetPageLayout(page);
    page.layout = clean.layout;
    page.columns = clean.columns;
    page.scroll = clean.scroll;
    page.preset = clean.preset;
    this.save();
    if (this.currentId === id) this.layout.setPage(page);
  }

  refresh(): void {
    this.notify();
  }
}
