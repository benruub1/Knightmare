// Analysis top-nav hover menu.
//
// Mirrors the Library menu: hovering the section opens a list, and clicking an
// entry opens that page. The list follows the order configured in
// Settings → Analysis; the default page is marked with a star, but no longer
// forced to the front.

import type { AnalysisPage } from './layout/layoutModel';

export interface AnalysisMenuState {
  pages: readonly AnalysisPage[];
  defaultPageId: string;
  /** Highlighted entry, usually the template currently open. */
  currentPageId?: string;
}

/** Replace the menu contents with one link per template, in saved order. */
export const renderAnalysisMenu = (
  menu: HTMLElement,
  { pages, defaultPageId, currentPageId }: AnalysisMenuState,
): void => {
  const doc = menu.ownerDocument;
  menu.replaceChildren();

  for (const page of pages) {
    const link = doc.createElement('a');
    link.href = '#';
    link.dataset.view = 'analysis';
    link.dataset.pageId = page.id;
    link.setAttribute('role', 'menuitem');
    link.textContent = page.name;
    if (page.id === defaultPageId) {
      const star = doc.createElement('span');
      star.className = 'topnav__dropdown-default';
      star.title = 'Default template';
      star.textContent = '★';
      link.append(star);
    }
    if (page.id === currentPageId) {
      link.classList.add('active');
      link.setAttribute('aria-current', 'page');
    }
    menu.append(link);
  }
};
