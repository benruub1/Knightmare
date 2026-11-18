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
import { previewSound } from './sound';

export interface SettingsHandlers {
  /** A preference changed in the UI. */
  onChange: (patch: Partial<AppPreferences>) => void;
  /** Fullscreen is async (window API) and reports the settled state. */
  onFullscreen: (on: boolean) => void;
  /** Restore every preference to its default. */
  onReset: () => void;
}

export interface SettingsView {
  /** Reflect the current preferences in every control. */
  update: (prefs: AppPreferences) => void;
}

const TAB_ORDER = ['board', 'display', 'gameplay', 'sound', 'other'] as const;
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

  return { update };
};
