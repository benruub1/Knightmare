// Settings view: a left-hand section menu (Board, Display, Gameplay, Sound,
// Other) and the controls for the selected section. Board themes and piece
// sets are generated from the lila-derived catalogues in prefs.ts, each with a
// live preview. Every control reports a preference patch; main.ts persists it
// and repaints the board immediately.

import {
  BOARD_THEMES,
  PIECE_SETS,
  boardThemeUrl,
  pieceUrl,
  type AppPreferences,
} from './prefs';
import { canDeletePage, type AnalysisPage, type PageKind } from './layout/layoutModel';
import { previewSound } from './sound';

/**
 * Template management is owned by AnalysisPagesController. Settings renders
 * the list and delegates every change back to it, so the analysis view and
 * Settings never disagree about names, order, or the default template.
 */
export interface AnalysisTemplateHandlers {
  getPages: () => AnalysisPage[];
  getDefaultPageId: () => string;
  getCurrentPageId: () => string;
  create: (kind: PageKind) => Promise<void> | void;
  rename: (id: string) => Promise<void> | void;
  remove: (id: string) => Promise<void> | void;
  /** Move a page to an absolute position in the persisted page order. */
  move: (id: string, toIndex: number) => Promise<void> | void;
  editLayout: (id: string) => void;
}

export interface SettingsHandlers {
  /** A preference changed in the UI. */
  onChange: (patch: Partial<AppPreferences>) => void;
  /** Fullscreen is async (window API) and reports the settled state. */
  onFullscreen: (on: boolean) => void;
  /** Restore every preference to its default. */
  onReset: () => void;
  /** Analysis template management (Settings → Analysis). */
  templates?: AnalysisTemplateHandlers;
}

export interface SettingsView {
  /** Reflect the current preferences in every control. */
  update: (prefs: AppPreferences) => void;
  /** Re-render the template list after an external page change. */
  updateTemplates: () => void;
  /** Return to Options → Analysis (used after closing the layout editor). */
  openTemplates: () => void;
}

const TAB_ORDER = ['board', 'display', 'analysis', 'gameplay', 'sound', 'other'] as const;
type TabId = (typeof TAB_ORDER)[number];

/** Board and piece tiles are buttons with aria-pressed, so the selected one
 *  is announced and keyboard reachable. */
const makeChoiceButton = (
  doc: Document,
  className: string,
  label: string,
  pressed: boolean,
): HTMLButtonElement => {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = className;
  button.setAttribute('aria-pressed', String(pressed));
  button.title = label;
  return button;
};

const renderBoardThemes = (container: HTMLElement, selected: string): void => {
  const doc = container.ownerDocument;
  container.replaceChildren();
  for (const theme of BOARD_THEMES) {
    const button = makeChoiceButton(doc, 'board-theme', `${theme.label} board`, theme.id === selected);
    button.dataset.theme = theme.id;
    button.style.backgroundImage = `url("${boardThemeUrl(theme)}")`;
    const name = doc.createElement('span');
    name.className = 'board-theme__label';
    name.textContent = theme.label;
    button.append(name);
    container.append(button);
  }
};

const renderPieceSets = (container: HTMLElement, selected: string): void => {
  const doc = container.ownerDocument;
  container.replaceChildren();
  for (const set of PIECE_SETS) {
    const button = makeChoiceButton(doc, 'piece-set', `${set.label} pieces`, set.id === selected);
    button.dataset.pieces = set.id;
    const preview = doc.createElement('span');
    preview.className = 'piece-set__preview';
    for (const [file, alt] of [
      ['wN', 'White knight'],
      ['bN', 'Black knight'],
    ] as const) {
      const img = doc.createElement('img');
      img.src = pieceUrl(set.id, file);
      img.alt = alt;
      img.width = 28;
      img.height = 28;
      img.loading = 'lazy';
      preview.append(img);
    }
    const name = doc.createElement('span');
    name.className = 'piece-set__label';
    name.textContent = set.label;
    button.append(preview, name);
    container.append(button);
  }
};

const renderTemplates = (
  container: HTMLElement,
  handlers: AnalysisTemplateHandlers,
): void => {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const pages = handlers.getPages();
  const defaultId = handlers.getDefaultPageId();
  const currentId = handlers.getCurrentPageId();

  if (pages.length === 0) {
    const empty = doc.createElement('p');
    empty.className = 'settings__group-hint';
    empty.textContent = 'No analysis pages yet.';
    container.append(empty);
    return;
  }

  for (const page of pages) {
    const row = doc.createElement('div');
    row.className = 'analysis-template';
    row.dataset.templateId = page.id;
    row.classList.toggle('is-default', page.id === defaultId);
    row.classList.toggle('is-current', page.id === currentId);

    const head = doc.createElement('div');
    head.className = 'analysis-template__head';
    const grip = doc.createElement('button');
    grip.type = 'button';
    grip.className = 'analysis-template__grip';
    grip.dataset.templateGrip = '';
    grip.title = 'Drag to reorder pages';
    grip.setAttribute('aria-label', `Reorder ${page.name}`);
    grip.textContent = '⠿';
    const name = doc.createElement('span');
    name.className = 'analysis-template__name';
    name.textContent = page.name;
    const badges = doc.createElement('span');
    badges.className = 'analysis-template__badges';
    if (page.id === defaultId) badges.append(templateBadge(doc, 'Default', 'default'));
    if (page.id === currentId) badges.append(templateBadge(doc, 'Open', 'current'));
    if (page.kind === 'editor') badges.append(templateBadge(doc, 'Board editor', 'kind'));
    if (page.permanent) badges.append(templateBadge(doc, 'Permanent', 'permanent'));
    // The reorder handle is the last item on the row, at its far right.
    head.append(name, badges, grip);

    const actions = doc.createElement('div');
    actions.className = 'analysis-template__actions';
    const addAction = (
      action: string,
      label: string,
      disabled = false,
      title?: string,
    ): void => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'settings__button analysis-template__action';
      button.dataset.templateAction = action;
      button.textContent = label;
      button.disabled = disabled;
      if (title) button.title = title;
      actions.append(button);
    };
    addAction('edit', 'Edit layout', false, 'Open this page in the layout editor');
    addAction('rename', 'Rename');
    addAction(
      'delete',
      'Delete',
      !canDeletePage({ version: 4, pages, defaultPageId: defaultId }, page.id),
      canDeletePage({ version: 4, pages, defaultPageId: defaultId }, page.id)
        ? undefined
        : 'The permanent analysis page cannot be deleted',
    );

    row.append(head, actions);
    container.append(row);
  }
};

const templateBadge = (doc: Document, text: string, kind: string): HTMLElement => {
  const badge = doc.createElement('span');
  badge.className = `analysis-template__badge analysis-template__badge--${kind}`;
  badge.textContent = text;
  return badge;
};

export const initSettingsView = (
  root: HTMLElement,
  handlers: SettingsHandlers,
  initial: AppPreferences,
): SettingsView => {
  const themeGrid = root.querySelector<HTMLElement>('[data-board-themes]');
  const pieceGrid = root.querySelector<HTMLElement>('[data-piece-sets]');
  const currentTheme = root.querySelector<HTMLElement>('[data-current-theme]');
  const currentPieces = root.querySelector<HTMLElement>('[data-current-pieces]');
  if (!themeGrid || !pieceGrid) throw new Error('settings markup is incomplete');

  renderBoardThemes(themeGrid, initial.boardTheme);
  renderPieceSets(pieceGrid, initial.pieceSet);

  // --- tabs ------------------------------------------------------------
  const tabButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')];
  const panels = [...root.querySelectorAll<HTMLElement>('[data-settings-panel]')];

  const selectTab = (id: string): void => {
    for (const button of tabButtons) {
      const on = button.dataset.settingsTab === id;
      button.classList.toggle('active', on);
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
    }
    for (const panel of panels) panel.hidden = panel.dataset.settingsPanel !== id;
  };

  for (const button of tabButtons) {
    button.addEventListener('click', () => selectTab(button.dataset.settingsTab ?? 'board'));
    button.addEventListener('keydown', event => {
      const index = TAB_ORDER.indexOf((button.dataset.settingsTab ?? 'board') as TabId);
      let next = -1;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % TAB_ORDER.length;
      else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        next = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
      } else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = TAB_ORDER.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const id = TAB_ORDER[next]!;
      selectTab(id);
      tabButtons.find(item => item.dataset.settingsTab === id)?.focus();
    });
  }

  // --- generated choices ----------------------------------------------
  themeGrid.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-theme]');
    if (button) handlers.onChange({ boardTheme: button.dataset.theme });
  });

  pieceGrid.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-pieces]');
    if (button) handlers.onChange({ pieceSet: button.dataset.pieces });
  });

  // --- plain preference controls --------------------------------------
  const prefInputs = [...root.querySelectorAll<HTMLInputElement>('[data-pref]')];
  const volumeLabel = root.querySelector<HTMLElement>('[data-sound-volume-label]');

  for (const input of prefInputs) {
    input.addEventListener('input', () => {
      const key = input.dataset.pref as keyof AppPreferences;
      if (key === 'soundVolume') {
        handlers.onChange({ soundVolume: Number(input.value) / 100 });
      } else if (input.type === 'checkbox') {
        handlers.onChange({ [key]: input.checked } as Partial<AppPreferences>);
      }
    });
  }

  const fullscreen = root.querySelector<HTMLInputElement>('[data-fullscreen]');
  fullscreen?.addEventListener('change', () => handlers.onFullscreen(fullscreen.checked));

  root.querySelector<HTMLButtonElement>('[data-sound-preview]')?.addEventListener('click', () => {
    previewSound('move');
  });

  root.querySelector<HTMLButtonElement>('[data-settings-reset]')?.addEventListener('click', () => {
    handlers.onReset();
  });

  // --- analysis templates ---------------------------------------------
  const templateList = root.querySelector<HTMLElement>('[data-analysis-templates]');
  const templates = handlers.templates;
  const renderTemplatesView = (): void => {
    if (templateList && templates) renderTemplates(templateList, templates);
  };
  if (templates && templateList) {
    renderTemplatesView();

    // Pointer drag: the row follows the pointer as a floating copy, a
    // placeholder marks the insertion point, and the other rows shift with a
    // short FLIP animation. Native HTML5 drag is deliberately not used: it
    // gives no control over the drag image and cannot animate siblings.
    let drag:
      | {
          id: string;
          row: HTMLElement;
          ghost: HTMLElement;
          placeholder: HTMLElement;
          offsetY: number;
        }
      | undefined;
    const doc = root.ownerDocument;
    const win = doc.defaultView;

    const rowsForLayout = (): HTMLElement[] =>
      [...templateList.querySelectorAll<HTMLElement>('.analysis-template:not(.is-dragging)')];

    const animateRows = (before: Map<HTMLElement, number>): void => {
      for (const row of rowsForLayout()) {
        const previous = before.get(row);
        if (previous === undefined) continue;
        const delta = previous - row.getBoundingClientRect().top;
        if (Math.abs(delta) < 1 || typeof row.animate !== 'function') continue;
        row.animate(
          [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }],
          { duration: 160, easing: 'ease' },
        );
      }
    };

    const placeAt = (clientY: number): void => {
      if (!drag) return;
      const rows = rowsForLayout();
      const before = new Map(rows.map(row => [row, row.getBoundingClientRect().top] as const));
      let target: HTMLElement | null = null;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          target = row;
          break;
        }
      }
      if (target) templateList.insertBefore(drag.placeholder, target);
      else templateList.append(drag.placeholder);
      animateRows(before);
    };

    const finishDrag = (commit: boolean): void => {
      if (!drag) return;
      const { id, row, ghost, placeholder } = drag;
      // The placeholder's position among the remaining rows is the page's
      // final array index; compute it before the placeholder is removed.
      const rows = rowsForLayout();
      const children = [...templateList.children];
      const placeholderIndex = children.indexOf(placeholder);
      const toIndex = rows.filter(
        candidate => children.indexOf(candidate) < placeholderIndex,
      ).length;
      const current = templates.getPages().findIndex(page => page.id === id);
      drag = undefined;
      win?.removeEventListener('pointermove', onPointerMove);
      win?.removeEventListener('pointerup', onPointerUp);
      win?.removeEventListener('pointercancel', onPointerCancel);
      ghost.remove();
      placeholder.remove();
      row.classList.remove('is-dragging');
      row.style.display = '';
      if (commit && toIndex !== current) {
        void Promise.resolve(templates.move(id, toIndex)).then(renderTemplatesView);
      }
    };

    function onPointerMove(event: PointerEvent): void {
      if (!drag) return;
      event.preventDefault();
      drag.ghost.style.top = `${event.clientY - drag.offsetY}px`;
      placeAt(event.clientY);
    }
    function onPointerUp(): void {
      finishDrag(true);
    }
    function onPointerCancel(): void {
      finishDrag(false);
    }

    templateList.addEventListener('pointerdown', event => {
      if (event.button !== 0 || drag) return;
      const grip = (event.target as Element | null)?.closest<HTMLElement>('[data-template-grip]');
      const row = grip?.closest<HTMLElement>('[data-template-id]');
      const id = row?.dataset.templateId;
      if (!grip || !row || !id) return;
      event.preventDefault();
      grip.focus();
      const rect = row.getBoundingClientRect();
      const placeholder = doc.createElement('div');
      placeholder.className = 'analysis-template__placeholder';
      placeholder.style.height = `${rect.height}px`;
      row.before(placeholder);
      row.classList.add('is-dragging');
      row.style.display = 'none';
      const ghost = row.cloneNode(true) as HTMLElement;
      ghost.classList.remove('is-dragging');
      ghost.classList.add('analysis-template--drag-ghost');
      ghost.setAttribute('aria-hidden', 'true');
      Object.assign(ghost.style, {
        position: 'fixed',
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        margin: '0',
        pointerEvents: 'none',
        zIndex: '1000',
      });
      doc.body.append(ghost);
      drag = { id, row, ghost, placeholder, offsetY: event.clientY - rect.top };
      win?.addEventListener('pointermove', onPointerMove);
      win?.addEventListener('pointerup', onPointerUp);
      win?.addEventListener('pointercancel', onPointerCancel);
    });

    // Keyboard parity for the same grip: accessible without a pointer.
    templateList.addEventListener('keydown', event => {
      const grip = (event.target as Element | null)?.closest<HTMLElement>('[data-template-grip]');
      const id = grip?.closest<HTMLElement>('[data-template-id]')?.dataset.templateId;
      if (!grip || !id || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? -1 : 1;
      const toIndex = templates.getPages().findIndex(page => page.id === id) + delta;
      void Promise.resolve(templates.move(id, toIndex)).then(renderTemplatesView);
    });

    root.addEventListener('click', event => {
      const target = event.target as Element | null;
      const createButton = target?.closest<HTMLElement>('[data-template-new]');
      if (createButton) {
        const kind = createButton.dataset.templateNew === 'editor' ? 'editor' : 'analysis';
        void Promise.resolve(templates.create(kind)).then(renderTemplatesView);
        return;
      }
      const actionButton = target?.closest<HTMLElement>('[data-template-action]');
      const row = actionButton?.closest<HTMLElement>('[data-template-id]');
      if (!actionButton || !row) return;
      const id = row.dataset.templateId;
      if (!id) return;
      switch (actionButton.dataset.templateAction) {
        case 'edit':
          templates.editLayout(id);
          break;
        case 'rename':
          void Promise.resolve(templates.rename(id)).then(renderTemplatesView);
          break;
        case 'remove':
        case 'delete':
          void Promise.resolve(templates.remove(id)).then(renderTemplatesView);
          break;
      }
    });
  }

  // --- state reflection ----------------------------------------------
  const update = (prefs: AppPreferences): void => {
    for (const button of themeGrid.querySelectorAll<HTMLButtonElement>('[data-theme]')) {
      button.setAttribute('aria-pressed', String(button.dataset.theme === prefs.boardTheme));
    }
    for (const button of pieceGrid.querySelectorAll<HTMLButtonElement>('[data-pieces]')) {
      button.setAttribute('aria-pressed', String(button.dataset.pieces === prefs.pieceSet));
    }
    const theme = BOARD_THEMES.find(item => item.id === prefs.boardTheme);
    const pieces = PIECE_SETS.find(item => item.id === prefs.pieceSet);
    if (currentTheme) currentTheme.textContent = theme?.label ?? prefs.boardTheme;
    if (currentPieces) currentPieces.textContent = pieces?.label ?? prefs.pieceSet;
    for (const input of prefInputs) {
      const key = input.dataset.pref as keyof AppPreferences;
      if (key === 'soundVolume') {
        input.value = String(Math.round(prefs.soundVolume * 100));
        if (volumeLabel) volumeLabel.textContent = `${Math.round(prefs.soundVolume * 100)}%`;
      } else if (input.type === 'checkbox') {
        input.checked = Boolean(prefs[key]);
      }
    }
    if (fullscreen) fullscreen.checked = prefs.fullscreen;
  };

  selectTab('board');
  update(initial);

  return {
    update,
    updateTemplates: renderTemplatesView,
    openTemplates: () => selectTab('analysis'),
  };
};
