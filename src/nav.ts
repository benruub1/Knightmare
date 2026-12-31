// Top navigation behavior: view selection and active-state bookkeeping.
// The markup in index.html renders sections that have no feature yet with
// aria-disabled and no href/data-view — they stay inert until their view
// lands (add data-view + register the panel, then drop aria-disabled).
// Structure lives in HTML, behavior here, like main.ts + movelist.ts.

export interface NavHandlers {
  /** `pageId` is set when a template entry in a section menu was clicked. */
  onSelect: (view: string, pageId?: string) => void;
}

export interface NavController {
  /** Block navigation (used while a layout editing session is open). */
  setLocked: (locked: boolean) => void;
  isLocked: () => boolean;
  /** Re-apply the active highlight after a programmatic view change
   *  (opening a game from the library or players moves the user to Analysis). */
  setActive: (view: string, pageId?: string) => void;
}

const viewOf = (el: Element): string | undefined => {
  const view = el.getAttribute('data-view');
  return view && !el.hasAttribute('aria-disabled') ? view : undefined;
};

const LIBRARY_VIEWS = new Set(['library', 'games', 'study']);

const setActive = (root: Document | Element, view: string, pageId?: string): void => {
  for (const link of root.querySelectorAll<HTMLElement>('[data-view]')) {
    const linkView = viewOf(link);
    // Statistics sub-pages share data-view="statistics" and are selected by
    // data-page-id; analysis template entries have their own render pass.
    if (link.hasAttribute('data-page-id')) {
      if (linkView === 'statistics') {
        const active =
          linkView === view &&
          link.getAttribute('data-page-id') === (pageId ?? 'dashboard');
        link.classList.toggle('active', active);
        if (active) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
      continue;
    }
    const group = link.dataset.navGroup;
    const on = group
      ? group === view ||
        (group === 'library' && LIBRARY_VIEWS.has(view)) ||
        (group === 'statistics' && view === 'statistics')
      : linkView === view;
    link.classList.toggle('active', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
};

export const initNav = (root: Document | Element, { onSelect }: NavHandlers): NavController => {
  let locked = false;

  // A clicked dropdown item keeps focus, which would keep :focus-within (and
  // often :hover) open. Dismiss the group until the pointer leaves it.
  for (const group of root.querySelectorAll<HTMLElement>('.topnav__group')) {
    group.addEventListener('mouseleave', () => group.classList.remove('dropdown-dismissed'));
  }

  root.addEventListener('click', e => {
    const item = (e.target as Element | null)?.closest?.('a[data-view], button[data-view]');
    if (!item || !root.contains(item)) return;
    const view = viewOf(item);
    if (!view) return;
    if (locked) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    const group = item.closest<HTMLElement>('.topnav__group');
    if (group) {
      group.classList.add('dropdown-dismissed');
      (item as HTMLElement).blur();
    }
    const pageId = item.getAttribute('data-page-id') ?? undefined;
    setActive(root, view, pageId);
    onSelect(view, pageId);
  });

  return {
    setLocked: (value: boolean): void => {
      locked = value;
      const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
      doc?.body.classList.toggle('layout-editing', value);
      for (const group of root.querySelectorAll<HTMLElement>('.topnav__group')) {
        group.classList.toggle('dropdown-dismissed', value);
      }
    },
    isLocked: () => locked,
    setActive: (view, pageId) => setActive(root, view, pageId),
  };
};
