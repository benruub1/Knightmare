// Top navigation behavior: view selection and active-state bookkeeping.
// The markup in index.html renders sections that have no feature yet with
// aria-disabled and no href/data-view — they stay inert until their view
// lands (add data-view + register the panel, then drop aria-disabled).
// Structure lives in HTML, behavior here, like main.ts + movelist.ts.

export interface NavHandlers {
  onSelect: (view: string) => void;
}

const viewOf = (el: Element): string | undefined => {
  const view = el.getAttribute('data-view');
  return view && !el.hasAttribute('aria-disabled') ? view : undefined;
};

const LIBRARY_VIEWS = new Set(['library', 'games', 'study']);

const setActive = (root: Document | Element, view: string): void => {
  for (const link of root.querySelectorAll<HTMLElement>('[data-view]')) {
    const linkView = viewOf(link);
    const group = link.dataset.navGroup;
    const on = group
      ? group === view || (group === 'library' && LIBRARY_VIEWS.has(view))
      : linkView === view;
    link.classList.toggle('active', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
};

export const initNav = (root: Document | Element, { onSelect }: NavHandlers): void => {
  root.addEventListener('click', e => {
    const item = (e.target as Element | null)?.closest?.('a[data-view], button[data-view]');
    if (!item || !root.contains(item)) return;
    const view = viewOf(item);
    if (!view) return;
    e.preventDefault();
    setActive(root, view);
    onSelect(view);
  });
};
