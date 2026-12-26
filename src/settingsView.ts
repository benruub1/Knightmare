// Settings view: a left-hand section menu (Board, Display, Gameplay, Sound,
// Other, Support & Feedback, Acknowledgements) and the controls for the
// selected section. Board
// themes and piece sets are generated from the lila-derived catalogues in
// prefs.ts, each with a live preview. Every control reports a preference patch;
// main.ts persists it and repaints the board immediately.

import {
  BOARD_THEMES,
  PIECE_SETS,
  boardThemeUrl,
  pieceUrl,
  type AppPreferences,
} from './prefs';
import { canDeletePage, type AnalysisPage, type PageKind } from './layout/layoutModel';
import { previewSound } from './sound';
import {
  MAX_CUSTOM_SOUND_BYTES,
  SOUND_EVENTS,
  SOUND_FILE_ACCEPT,
  isSupportedSoundFile,
  type SoundName,
} from './soundEvents';
import { confirmDialog } from './dialogs';
import { initExternalLinks } from './externalLinks';
import { CONFIGURED_ENGINE_PREFIX, type SystemLimits } from './settings';
import type {
  ConfigureOptionsResult,
  EngineConfig,
  EngineConfigInput,
  EngineConfigUpdate,
  EngineProbe,
} from './engineConfigRepository';
import { EngineConfigurationStore } from './engineConfiguration/state';
import type { EngineOptionSchema } from './engineConfiguration/types';
import { openEngineConfigurationDialog } from './engineConfiguration/view';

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

export interface EngineSettingsHandlers {
  list: () => Promise<EngineConfig[]>;
  create: (input: EngineConfigInput) => Promise<EngineConfig>;
  update: (input: EngineConfigUpdate) => Promise<EngineConfig>;
  remove: (id: string) => Promise<void>;
  test: (path: string) => Promise<EngineProbe>;
  /** Discover a configured engine's options for the configuration screen.
   *  Uses the live process when that engine is selected, a standalone probe
   *  otherwise. */
  options: (engine: EngineConfig) => Promise<EngineOptionSchema>;
  /** Latest hardware facts, used to cap spin ranges at this system. */
  systemLimits?: () => SystemLimits | null;
  /** Persist explicit values for an engine and apply them when it is the
   *  live selected engine. */
  configure: (
    engine: EngineConfig,
    values: Record<string, string>,
    actions: string[],
    reset: boolean,
  ) => Promise<ConfigureOptionsResult>;
  /** Native file picker; null when the user cancels or it is unavailable. */
  browse: () => Promise<string | null>;
  /** Select a configured engine for analysis, or the default built-in. */
  select: (engineId: string) => Promise<void> | void;
  /** The engine id currently stored in engine settings. */
  selectedEngineId: () => string;
  /** Called after create/update/remove so the registry and selectors refresh. */
  onChanged: () => Promise<void> | void;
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
  /** External UCI engine management (Settings → Engines). */
  engines?: EngineSettingsHandlers;
}

export interface SettingsView {
  /** Reflect the current preferences in every control. */
  update: (prefs: AppPreferences) => void;
  /** Re-render the template list after an external page change. */
  updateTemplates: () => void;
  /** Re-read the configured engine list after an external change. */
  refreshEngines: () => Promise<void>;
  /** Return to Options → Analysis (used after closing the layout editor). */
  openTemplates: () => void;
}

const TAB_ORDER = ['board', 'display', 'analysis', 'engines', 'gameplay', 'sound', 'other', 'support', 'acknowledgements'] as const;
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
      !canDeletePage({ version: 6, pages, defaultPageId: defaultId }, page.id),
      canDeletePage({ version: 6, pages, defaultPageId: defaultId }, page.id)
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

/** One Settings → Sound row per event: a name, the current source (Default or
 *  Custom), a volume slider and Choose/Use default/Test actions. The file
 *  input stays hidden; Choose opens it. */
const renderSoundEvents = (container: HTMLElement): void => {
  const doc = container.ownerDocument;
  container.replaceChildren();
  for (const event of SOUND_EVENTS) {
    const row = doc.createElement('div');
    row.className = 'sound-event';
    row.dataset.soundEvent = event.name;

    const head = doc.createElement('div');
    head.className = 'sound-event__head';
    const name = doc.createElement('span');
    name.className = 'sound-event__name';
    name.textContent = event.label;
    const file = doc.createElement('span');
    file.className = 'sound-event__file';
    file.dataset.soundFileLabel = event.name;
    file.textContent = 'Default';
    head.append(name, file);

    const controls = doc.createElement('div');
    controls.className = 'sound-event__controls';

    const volume = doc.createElement('label');
    volume.className = 'settings__slider sound-event__volume';
    const volumeText = doc.createElement('span');
    volumeText.textContent = 'Volume';
    const range = doc.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.step = '1';
    range.dataset.soundVolume = event.name;
    range.setAttribute('aria-label', `${event.label} volume`);
    const output = doc.createElement('output');
    output.className = 'settings__slider-value';
    output.dataset.soundVolumeValue = event.name;
    volume.append(volumeText, range, output);

    const actions = doc.createElement('div');
    actions.className = 'sound-event__actions';
    const makeButton = (label: string, action: 'choose' | 'clear' | 'test'): HTMLButtonElement => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'settings__button';
      button.textContent = label;
      if (action === 'choose') button.dataset.soundChoose = event.name;
      else if (action === 'clear') {
        button.dataset.soundClear = event.name;
        button.hidden = true;
      } else button.dataset.soundTest = event.name;
      return button;
    };
    const fileInput = doc.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = SOUND_FILE_ACCEPT;
    fileInput.hidden = true;
    fileInput.dataset.soundFile = event.name;
    actions.append(
      makeButton('Choose file…', 'choose'),
      makeButton('Use default', 'clear'),
      makeButton('Test', 'test'),
      fileInput,
    );

    const status = doc.createElement('p');
    status.className = 'sound-event__status';
    status.dataset.soundStatus = event.name;
    status.setAttribute('aria-live', 'polite');

    controls.append(volume, actions, status);
    row.append(head, controls);
    container.append(row);
  }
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
  const soundEvents = root.querySelector<HTMLElement>('[data-sound-events]');
  if (!themeGrid || !pieceGrid || !soundEvents) throw new Error('settings markup is incomplete');

  renderBoardThemes(themeGrid, initial.boardTheme);
  renderPieceSets(pieceGrid, initial.pieceSet);
  renderSoundEvents(soundEvents);
  initExternalLinks(root);

  // The most recent preferences, used by the per-event handlers to build a
  // new map without dropping the other entries.
  let currentPrefs = initial;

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

  // --- sound events ----------------------------------------------------
  const soundStatus = (
    name: SoundName,
    message: string,
    state: 'ok' | 'error' = 'ok',
  ): void => {
    const status = soundEvents.querySelector<HTMLElement>(`[data-sound-status="${name}"]`);
    if (!status) return;
    status.textContent = message;
    if (state === 'error') status.dataset.state = 'error';
    else delete status.dataset.state;
  };

  const applySoundPatch = (name: SoundName, patch: Partial<AppPreferences>): boolean => {
    try {
      handlers.onChange(patch);
      // Keep the next event's map patch based on this one even when the
      // host does not immediately push preferences back through update().
      currentPrefs = { ...currentPrefs, ...patch };
      return true;
    } catch (error) {
      const quota = error instanceof Error && /quota/i.test(error.name);
      soundStatus(
        name,
        quota
          ? 'Not enough local storage for this file. Remove another custom sound and try again.'
          : error instanceof Error
            ? error.message
            : 'Could not save the sound.',
        'error',
      );
      return false;
    }
  };

  const readSoundFile = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () =>
        reject(reader.error ?? new Error('Could not read the audio file.'));
      reader.readAsDataURL(file);
    });

  soundEvents.addEventListener('click', event => {
    const target = (event.target as Element | null)?.closest<HTMLElement>(
      '[data-sound-choose],[data-sound-clear],[data-sound-test]',
    );
    if (!target) return;
    const name = (target.dataset.soundChoose ??
      target.dataset.soundClear ??
      target.dataset.soundTest) as SoundName;
    if (target.dataset.soundTest) {
      previewSound(name);
      return;
    }
    if (target.dataset.soundClear) {
      if (applySoundPatch(name, { soundCustom: { ...currentPrefs.soundCustom, [name]: '' } })) {
        soundStatus(name, 'Default sound restored.');
      }
      return;
    }
    soundEvents.querySelector<HTMLInputElement>(`[data-sound-file="${name}"]`)?.click();
  });

  soundEvents.addEventListener('input', event => {
    const range = (event.target as Element | null)?.closest<HTMLInputElement>(
      '[data-sound-volume]',
    );
    if (!range) return;
    const name = range.dataset.soundVolume as SoundName;
    applySoundPatch(name, {
      soundVolumes: { ...currentPrefs.soundVolumes, [name]: Number(range.value) / 100 },
    });
  });

  soundEvents.addEventListener('change', event => {
    const input = (event.target as Element | null)?.closest<HTMLInputElement>(
      '[data-sound-file]',
    );
    const file = input?.files?.[0];
    if (!input || !file) return;
    const name = input.dataset.soundFile as SoundName;
    void (async () => {
      if (!isSupportedSoundFile(file.name)) {
        soundStatus(name, 'Choose an .ogg, .wav or .mp3 file.', 'error');
        input.value = '';
        return;
      }
      if (file.size > MAX_CUSTOM_SOUND_BYTES) {
        soundStatus(name, 'Choose an audio file smaller than 1 MB.', 'error');
        input.value = '';
        return;
      }
      try {
        const dataUrl = await readSoundFile(file);
        if (!dataUrl.startsWith('data:')) throw new Error('Could not read the audio file.');
        if (
          applySoundPatch(name, {
            soundCustom: { ...currentPrefs.soundCustom, [name]: dataUrl },
          })
        ) {
          soundStatus(name, 'Custom sound saved.');
        }
      } catch (error) {
        soundStatus(
          name,
          error instanceof Error ? error.message : 'Could not read the audio file.',
          'error',
        );
      } finally {
        input.value = '';
      }
    })();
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

  // --- external engines -----------------------------------------------
  const engineList = root.querySelector<HTMLElement>('[data-engine-list]');
  const engineForm = root.querySelector<HTMLFormElement>('[data-engine-form]');
  const engineIdInput = root.querySelector<HTMLInputElement>('[data-engine-id]');
  const engineNameInput = root.querySelector<HTMLInputElement>('[data-engine-name]');
  const enginePathInput = root.querySelector<HTMLInputElement>('[data-engine-path]');
  const engineBrowse = root.querySelector<HTMLButtonElement>('[data-engine-browse]');
  const engineTest = root.querySelector<HTMLButtonElement>('[data-engine-test]');
  const engineSave = root.querySelector<HTMLButtonElement>('[data-engine-save]');
  const engineCancel = root.querySelector<HTMLButtonElement>('[data-engine-cancel]');
  const engineFormTitle = root.querySelector<HTMLElement>('[data-engine-form-title]');
  const engineFormStatus = root.querySelector<HTMLElement>('[data-engine-form-status]');
  const engineConfigurationStore = new EngineConfigurationStore();
  const engineHandlers = handlers.engines;

  const availabilityLabel = (engine: EngineConfig): string => {
    switch (engine.availabilityStatus) {
      case 'available':
        return 'Executable found';
      case 'missing-file':
        return 'Executable missing';
      case 'not-executable':
        return 'File is not executable';
      case 'not-a-file':
        return 'Path is not a file';
      case 'invalid-path':
        return 'Path is not absolute';
    }
  };

  const setFormStatus = (text: string, state: 'info' | 'error' | 'ok' = 'info'): void => {
    if (!engineFormStatus) return;
    engineFormStatus.textContent = text;
    engineFormStatus.dataset.state = state;
  };

  const resetEngineForm = (): void => {
    if (engineIdInput) engineIdInput.value = '';
    if (engineNameInput) engineNameInput.value = '';
    if (enginePathInput) enginePathInput.value = '';
    if (engineFormTitle) engineFormTitle.textContent = 'Add an engine';
    if (engineSave) engineSave.textContent = 'Add engine';
    if (engineCancel) engineCancel.hidden = true;
    setFormStatus('');
  };

  let engineCache: readonly EngineConfig[] = [];

  /** Open the modal configuration window for one engine. Discovery, layout,
   *  and late-response handling live in the dialog; this only wires the
   *  handler (live process or probe) and focus restoration. */
  const openEngineConfiguration = (engine: EngineConfig, trigger?: HTMLElement): void => {
    if (!engineHandlers) return;
    openEngineConfigurationDialog({
      engine,
      loadSchema: () => engineHandlers.options(engine),
      store: engineConfigurationStore,
      systemLimits: engineHandlers.systemLimits?.() ?? null,
      persistAndApply: async ({ values, actions, reset }) =>
        engineHandlers.configure(engine, values, actions, reset),
      doc: root.ownerDocument,
      onClose: () => {
        // After the click dispatch finishes: the removed Close button would
        // otherwise take focus to <body> instead of the trigger.
        queueMicrotask(() => {
          if (trigger?.isConnected) trigger.focus();
        });
      },
    });
  };

  const renderEngineList = (engines: readonly EngineConfig[]): void => {
    if (!engineList) return;
    engineCache = engines;
    const doc = root.ownerDocument;
    const selectedId = engineHandlers?.selectedEngineId() ?? '';
    engineList.replaceChildren();
    if (engines.length === 0) {
      const empty = doc.createElement('p');
      empty.className = 'settings__group-hint';
      empty.textContent = 'No external engines configured yet.';
      engineList.append(empty);
      return;
    }
    for (const engine of engines) {
      const row = doc.createElement('div');
      row.className = 'engine-row';
      row.dataset.engineId = engine.id;
      const configuredId = `${CONFIGURED_ENGINE_PREFIX}${engine.id}`;
      row.classList.toggle('is-selected', configuredId === selectedId);

      const main = doc.createElement('div');
      main.className = 'engine-row__main';
      const head = doc.createElement('div');
      head.className = 'engine-row__head';
      const name = doc.createElement('span');
      name.className = 'engine-row__name';
      name.textContent = engine.displayName;
      const version = doc.createElement('span');
      version.className = 'engine-row__version';
      version.textContent = engine.detectedVersion ?? 'version unknown';
      head.append(name, version);
      if (configuredId === selectedId) {
        const badge = doc.createElement('span');
        badge.className = 'engine-row__selected';
        badge.textContent = 'Selected';
        head.append(badge);
      }

      const meta = doc.createElement('div');
      meta.className = 'engine-row__meta';
      const author = engine.detectedAuthor ?? 'author unknown';
      const detected = engine.detectedName ?? 'identification unavailable';
      meta.textContent = `${detected} · ${author}`;

      const path = doc.createElement('code');
      path.className = 'engine-row__path';
      path.textContent = engine.executablePath;
      path.title = engine.executablePath;

      const availability = doc.createElement('div');
      availability.className = `engine-row__availability engine-row__availability--${engine.availabilityStatus}`;
      availability.textContent = availabilityLabel(engine);
      if (engine.availabilityDetail) availability.title = engine.availabilityDetail;

      const status = doc.createElement('div');
      status.className = 'engine-row__status';
      status.dataset.engineStatus = '';
      status.setAttribute('aria-live', 'polite');

      main.append(head, meta, path, availability, status);

      const actions = doc.createElement('div');
      actions.className = 'engine-row__actions';
      const action = (name: string, label: string, kind = ''): HTMLButtonElement => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = `settings__button engine-row__action${kind ? ` settings__button--${kind}` : ''}`;
        button.dataset.engineAction = name;
        button.textContent = label;
        return button;
      };
      const configure = action('configure', 'Configure');
      configure.disabled = engine.availabilityStatus !== 'available';
      if (configure.disabled) {
        configure.title = 'The engine executable must be available to read its options.';
      }
      actions.append(
        action('test', 'Test'),
        configure,
        action('select', 'Use for analysis'),
        action('edit', 'Edit'),
        action('remove', 'Remove', 'danger'),
      );

      row.append(main, actions);
      engineList.append(row);
    }
  };

  const loadEngines = async (): Promise<void> => {
    if (!engineHandlers) return;
    try {
      renderEngineList(await engineHandlers.list());
    } catch (error) {
      if (engineList) {
        engineList.replaceChildren();
        const message = root.ownerDocument.createElement('p');
        message.className = 'settings__group-hint settings__group-hint--error';
        message.textContent = `Could not load engines: ${String(error)}`;
        engineList.append(message);
      }
    }
  };

  if (engineHandlers) {
    resetEngineForm();
    void loadEngines();

    engineBrowse?.addEventListener('click', () => {
      if (!engineBrowse) return;
      void (async () => {
        const label = engineBrowse.textContent || 'Browse…';
        engineBrowse.disabled = true;
        engineBrowse.textContent = 'Opening…';
        setFormStatus('Opening the file picker…', 'info');
        try {
          const picked = await engineHandlers.browse();
          if (picked) {
            // The picker result is passed on exactly as returned; never rewrite
            // path separators for a different platform.
            if (enginePathInput) enginePathInput.value = picked;
            setFormStatus(`Selected ${picked}`, 'info');
          } else {
            setFormStatus(
              'No file selected. You can still type a complete absolute path.',
              'info',
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setFormStatus(`Could not open the file browser: ${message}`, 'error');
        } finally {
          engineBrowse.disabled = false;
          engineBrowse.textContent = label;
        }
      })();
    });

    const testPath = async (rawPath: string, statusEl: HTMLElement | null): Promise<void> => {
      const path = rawPath.trim();
      const report = (text: string, state: 'info' | 'error' | 'ok'): void => {
        if (statusEl) {
          statusEl.textContent = text;
          statusEl.dataset.state = state;
        } else {
          setFormStatus(text, state);
        }
      };
      if (!path) {
        report('Choose an engine executable first.', 'error');
        return;
      }
      report('Testing engine…', 'info');
      try {
        const probe = await engineHandlers.test(path);
        const version = probe.version ?? 'version unknown';
        const name = probe.name ?? 'name unknown';
        const author = probe.author ? ` by ${probe.author}` : '';
        const count = probe.options.length;
        const options = `${count} option${count === 1 ? '' : 's'} discovered`;
        report(`UCI handshake OK — ${name} (${version})${author} · ${options}`, 'ok');
      } catch (error) {
        report(`Engine test failed: ${String(error)}`, 'error');
      }
    };

    engineTest?.addEventListener('click', () => {
      void testPath(enginePathInput?.value ?? '', null);
    });

    engineCancel?.addEventListener('click', resetEngineForm);

    engineForm?.addEventListener('submit', event => {
      event.preventDefault();
      const displayName = engineNameInput?.value.trim() ?? '';
      const executablePath = enginePathInput?.value.trim() ?? '';
      if (!displayName) {
        setFormStatus('Enter a display name for the engine.', 'error');
        engineNameInput?.focus();
        return;
      }
      if (!executablePath) {
        setFormStatus('Choose the engine executable.', 'error');
        enginePathInput?.focus();
        return;
      }
      const id = engineIdInput?.value ?? '';
      if (engineSave) engineSave.disabled = true;
      setFormStatus(id ? 'Saving changes…' : 'Adding engine…', 'info');
      void (async () => {
        try {
          if (id) {
            await engineHandlers.update({ id, displayName, executablePath });
          } else {
            await engineHandlers.create({ displayName, executablePath });
          }
          resetEngineForm();
          setFormStatus(id ? 'Engine updated.' : 'Engine added.', 'ok');
          await loadEngines();
          await engineHandlers.onChanged();
        } catch (error) {
          setFormStatus(String(error), 'error');
        } finally {
          if (engineSave) engineSave.disabled = false;
        }
      })();
    });

    engineList?.addEventListener('click', event => {
      const button = (event.target as Element | null)?.closest<HTMLButtonElement>(
        '[data-engine-action]',
      );
      const row = button?.closest<HTMLElement>('[data-engine-id]');
      const id = row?.dataset.engineId;
      if (!button || !row || !id) return;
      const status = row.querySelector<HTMLElement>('[data-engine-status]');
      const engine = engineCache.find(item => item.id === id);
      const action = button.dataset.engineAction;
      if (action === 'test') {
        const path = engine?.executablePath ?? '';
        void testPath(path, status);
        return;
      }
      if (action === 'configure' && engine) {
        openEngineConfiguration(engine, button);
        return;
      }
      if (action === 'select') {
        void (async () => {
          try {
            await engineHandlers.select(`${CONFIGURED_ENGINE_PREFIX}${id}`);
            await loadEngines();
          } catch (error) {
            if (status) {
              status.textContent = String(error);
              status.dataset.state = 'error';
            }
          }
        })();
        return;
      }
      if (action === 'edit' && engine) {
        if (engineIdInput) engineIdInput.value = engine.id;
        if (engineNameInput) engineNameInput.value = engine.displayName;
        if (enginePathInput) enginePathInput.value = engine.executablePath;
        if (engineFormTitle) engineFormTitle.textContent = 'Edit engine';
        if (engineSave) engineSave.textContent = 'Save changes';
        if (engineCancel) engineCancel.hidden = false;
        setFormStatus('Changing the executable reruns identification.', 'info');
        if (typeof engineForm?.scrollIntoView === 'function') {
          engineForm.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        engineNameInput?.focus();
        return;
      }
      if (action === 'remove' && engine) {
        void (async () => {
          const confirmed = await confirmDialog(
            `Remove “${engine.displayName}” from Knightmare? The executable file is not deleted.`,
            'Remove engine',
          );
          if (!confirmed) return;
          try {
            await engineHandlers.remove(engine.id);
            await loadEngines();
            await engineHandlers.onChanged();
          } catch (error) {
            if (status) {
              status.textContent = String(error);
              status.dataset.state = 'error';
            }
          }
        })();
      }
    });
  }

  // --- state reflection ----------------------------------------------
  const update = (prefs: AppPreferences): void => {
    currentPrefs = prefs;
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
    for (const event of SOUND_EVENTS) {
      const volume = prefs.soundVolumes[event.name] ?? 1;
      const range = soundEvents.querySelector<HTMLInputElement>(
        `[data-sound-volume="${event.name}"]`,
      );
      if (range) range.value = String(Math.round(volume * 100));
      const output = soundEvents.querySelector<HTMLElement>(
        `[data-sound-volume-value="${event.name}"]`,
      );
      if (output) output.textContent = `${Math.round(volume * 100)}%`;
      const custom = Boolean(prefs.soundCustom[event.name]);
      const clear = soundEvents.querySelector<HTMLButtonElement>(
        `[data-sound-clear="${event.name}"]`,
      );
      if (clear) clear.hidden = !custom;
      const label = soundEvents.querySelector<HTMLElement>(
        `[data-sound-file-label="${event.name}"]`,
      );
      if (label) label.textContent = custom ? 'Custom' : 'Default';
    }
    if (fullscreen) fullscreen.checked = prefs.fullscreen;
  };

  selectTab('board');
  update(initial);

  return {
    update,
    updateTemplates: renderTemplatesView,
    refreshEngines: loadEngines,
    openTemplates: () => selectTab('analysis'),
  };
};
