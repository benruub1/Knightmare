// Appearance and behaviour preferences: board theme, piece set, notation,
// engine bar, display, gameplay and sound.
//
// The catalogues mirror lila's real assets and preference values:
//   board themes  ui/lib/css/theme/board/_boards.scss ($board-themes-2d)
//   piece sets    modules/pref/src/main/PieceSet.scala
//   assets        public/images/board, public/piece
// Only sets whose licence is recorded in lila's COPYING.md are offered; the
// per-set licence text ships in THIRD_PARTY_NOTICES.md.
//
// Values are validated on read (an unknown id never reaches the board) and
// applied as data attributes + CSS custom properties, so changing them is a
// style-only operation: no Chessground re-init, no game state touched.

import { LS_KEYS, type KeyValueStore } from './settings';
import {
  DEFAULT_SOUND_VOLUME,
  SOUND_NAMES,
  defaultSoundVolumes,
  emptyCustomSounds,
  isSoundDataUrl,
  type CustomSounds,
  type SoundVolumes,
} from './soundEvents';

// ------------------------------------------------------------------ board

export interface BoardThemeDef {
  /** Stable id stored in preferences (lila's theme name). */
  id: string;
  label: string;
  /** File under `assets/board/`. */
  file: string;
  /** Notation colour on dark squares (lila's `coord-color-white`). */
  coordLight: string;
  /** Notation colour on light squares (lila's `coord-color-black`). */
  coordDark: string;
}

/** Every 2D board theme lila ships in this checkout, with lila's own
 *  coordinate colours (ui/lib/css/theme/board/_boards.scss). */
export const BOARD_THEMES: readonly BoardThemeDef[] = [
  { id: 'brown', label: 'Brown', file: 'brown.png', coordLight: '#f0d9b5', coordDark: '#946f51' },
  { id: 'blue', label: 'Blue', file: 'blue.png', coordLight: '#dee3e6', coordDark: '#788a94' },
  { id: 'blue2', label: 'Blue 2', file: 'blue2.jpg', coordLight: '#97b2c7', coordDark: '#546f82' },
  { id: 'blue3', label: 'Blue 3', file: 'blue3.jpg', coordLight: '#d9e0e6', coordDark: '#315991' },
  {
    id: 'blue-marble',
    label: 'Blue Marble',
    file: 'blue-marble.jpg',
    coordLight: '#eae6dd',
    coordDark: '#7c7f87',
  },
  { id: 'canvas', label: 'Canvas', file: 'canvas2.jpg', coordLight: '#d7daeb', coordDark: '#547388' },
  { id: 'wood', label: 'Wood', file: 'wood.jpg', coordLight: '#d8a45b', coordDark: '#9b4d0f' },
  { id: 'wood2', label: 'Wood 2', file: 'wood2.jpg', coordLight: '#a38b5d', coordDark: '#6c5017' },
  { id: 'wood3', label: 'Wood 3', file: 'wood3.jpg', coordLight: '#d0ceca', coordDark: '#755839' },
  { id: 'wood4', label: 'Wood 4', file: 'wood4.jpg', coordLight: '#caaf7d', coordDark: '#7b5330' },
  { id: 'maple', label: 'Maple', file: 'maple.jpg', coordLight: '#e8ceab', coordDark: '#bc7944' },
  { id: 'maple2', label: 'Maple 2', file: 'maple2.jpg', coordLight: '#e2c89f', coordDark: '#996633' },
  { id: 'leather', label: 'Leather', file: 'leather.jpg', coordLight: '#d1d1c9', coordDark: '#c28e16' },
  { id: 'green', label: 'Green', file: 'green.png', coordLight: '#ffffdd', coordDark: '#6d8753' },
  { id: 'pink', label: 'Pink', file: 'pink-pyramid.png', coordLight: '#e8e9b7', coordDark: '#ed7272' },
  { id: 'marble', label: 'Marble', file: 'marble.jpg', coordLight: '#93ab91', coordDark: '#4f644e' },
  {
    id: 'green-plastic',
    label: 'Green Plastic',
    file: 'green-plastic.png',
    coordLight: '#f2f9bb',
    coordDark: '#59935d',
  },
  { id: 'grey', label: 'Grey', file: 'grey.jpg', coordLight: '#b8b8b8', coordDark: '#7d7d7d' },
  { id: 'metal', label: 'Metal', file: 'metal.jpg', coordLight: '#c9c9c9', coordDark: '#727272' },
  { id: 'olive', label: 'Olive', file: 'olive.jpg', coordLight: '#b8b19f', coordDark: '#6d6655' },
  {
    id: 'newspaper',
    label: 'Newspaper',
    file: 'svg/newspaper.svg',
    coordLight: '#ffffff',
    coordDark: '#8d8d8d',
  },
  { id: 'purple', label: 'Purple', file: 'purple.png', coordLight: '#9f90b0', coordDark: '#7d4a8d' },
  {
    id: 'purple-diag',
    label: 'Purple Diag',
    file: 'purple-diag.png',
    coordLight: '#e5daf0',
    coordDark: '#957ab0',
  },
  { id: 'ic', label: 'IC', file: 'ic.png', coordLight: '#ececec', coordDark: '#c1c18e' },
  { id: 'horsey', label: 'Horsey', file: 'horsey.jpg', coordLight: '#f0d9b5', coordDark: '#946f51' },
];

export const DEFAULT_BOARD_THEME = 'brown';

/** Resolve a stored theme id; unknown values fall back to the default. */
export const boardTheme = (id: string): BoardThemeDef =>
  BOARD_THEMES.find(theme => theme.id === id) ??
  BOARD_THEMES.find(theme => theme.id === DEFAULT_BOARD_THEME)!;

/** Relative URL of a theme's board texture (works in the webview and the
 *  browser: both serve the app from the same origin). */
export const boardThemeUrl = (theme: BoardThemeDef): string => `./assets/board/${theme.file}`;

// ----------------------------------------------------------------- pieces

export interface PieceSetDef {
  id: string;
  label: string;
  /** Licence recorded in lila's COPYING.md. */
  license: string;
  author: string;
}

/** Piece sets whose licence is documented in lila's COPYING.md and permits
 *  commercial use. Sets listed there as freeware-without-terms (chess7,
 *  companion, leipzig, reillycraig, riohacha), personal-use-only (alpha),
 *  non-derivative (shahi-ivory-brown) or non-commercial (CC BY-NC-SA, e.g.
 *  staunty, maestro, xkcd) are deliberately not offered. */
export const PIECE_SETS: readonly PieceSetDef[] = [
  { id: 'cburnett', label: 'Cburnett', license: 'GPLv2+', author: 'Colin M.L. Burnett' },
  { id: 'merida', label: 'Merida', license: 'GPLv2+', author: 'Armando Hernandez Marroquin' },
  { id: 'chessnut', label: 'Chessnut', license: 'Apache 2.0', author: 'Alexis Luengas' },
  { id: 'letter', label: 'Letter', license: 'AGPLv3+', author: 'usolando' },
  { id: 'pirouetti', label: 'Pirouetti', license: 'AGPLv3+', author: 'pirouetti' },
  { id: 'shapes', label: 'Shapes', license: 'CC BY-SA 4.0', author: 'flugsio' },
  { id: 'pixel', label: 'Pixel', license: 'AGPLv3+', author: 'therealqtpi' },
  { id: 'rhosgfx', label: 'RhosGFX', license: 'CC0 1.0', author: 'RhosGFX' },
  { id: 'fantasy', label: 'Fantasy', license: 'MIT', author: 'Maurizio Monge' },
  { id: 'spatial', label: 'Spatial', license: 'MIT', author: 'Maurizio Monge' },
  { id: 'celtic', label: 'Celtic', license: 'MIT', author: 'Maurizio Monge' },
  { id: 'kiwen-suwi', label: 'Kiwen Suwi', license: 'CC BY 4.0', author: 'neverRare' },
  { id: 'firi', label: 'Firi', license: 'CC BY 4.0', author: 'James Faure' },
  { id: 'mpchess', label: 'MPChess', license: 'GPLv3+', author: 'Maxime Chupin' },
  { id: 'totoy', label: 'Totoy', license: 'CC BY 4.0', author: 'Kosal Sen' },
  { id: 'papercut', label: 'Papercut', license: 'CC BY 4.0', author: 'Nikolay Anzarov' },
];

export const DEFAULT_PIECE_SET = 'cburnett';

/** Chessground's piece file names, in the order lila writes its CSS vars. */
export const PIECE_FILES = ['wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK'] as const;

/** Resolve a stored piece-set id; unknown values fall back to the default. */
export const pieceSet = (id: string): PieceSetDef =>
  PIECE_SETS.find(set => set.id === id) ?? PIECE_SETS.find(set => set.id === DEFAULT_PIECE_SET)!;

/** Relative URL of one piece in a set (e.g. `wN`). */
export const pieceUrl = (set: string, file: string): string => `./assets/piece/${set}/${file}.svg`;

// ------------------------------------------------------------ preferences

export interface AppPreferences {
  boardTheme: string;
  pieceSet: string;
  coordinates: boolean;
  evalBar: boolean;
  /** Append the engine's evaluated root-move count to the engine info bar. */
  showEvalNodes: boolean;
  /** Show engine evaluations with two decimals ("+0.10" instead of "+0.1"). */
  twoDecimalEval: boolean;
  pieceAnimation: boolean;
  showDests: boolean;
  showLastMove: boolean;
  showCheck: boolean;
  /** Clicking a piece with exactly one legal destination plays that move. */
  clickSingleLegalMove: boolean;
  /** A square is picked before the piece that moves to it. */
  clickSquareFirst: boolean;
  soundEnabled: boolean;
  /** Master volume, 0..1, multiplied by each event's own volume. */
  soundVolume: number;
  /** Per-event volume, 0..1, applied on top of the master volume. */
  soundVolumes: SoundVolumes;
  /** Per-event custom audio data URLs; '' plays the bundled/default cue. */
  soundCustom: CustomSounds;
  fullscreen: boolean;
  reduceMotion: boolean;
  /** Restore the Game Analysis panel's open/closed state on launch. */
  rememberPanelOpen: boolean;
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  boardTheme: DEFAULT_BOARD_THEME,
  pieceSet: DEFAULT_PIECE_SET,
  coordinates: true,
  evalBar: true,
  showEvalNodes: false,
  twoDecimalEval: false,
  pieceAnimation: true,
  showDests: true,
  showLastMove: true,
  showCheck: true,
  clickSingleLegalMove: false,
  clickSquareFirst: false,
  soundEnabled: true,
  soundVolume: 0.7,
  soundVolumes: defaultSoundVolumes(),
  soundCustom: emptyCustomSounds(),
  fullscreen: false,
  reduceMotion: false,
  rememberPanelOpen: true,
};

/** Read a stored boolean; anything but the two literals falls back. */
const readBool = (raw: string | null, fallback: boolean): boolean =>
  raw === 'true' ? true : raw === 'false' ? false : fallback;

/** Read a stored 0..1 volume, rounded to two decimals. */
const readVolume = (raw: string | null, fallback: number): number => {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
};

/** Read the per-event sound volume map. Missing, malformed or unknown values
 *  fall back to the default; each accepted value keeps the master's 0..1
 *  rounding rules. */
const readSoundVolumes = (raw: string | null): SoundVolumes => {
  const volumes = defaultSoundVolumes();
  if (raw === null) return volumes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return volumes;
  }
  if (typeof parsed !== 'object' || parsed === null) return volumes;
  const record = parsed as Record<string, unknown>;
  for (const name of SOUND_NAMES) {
    const value = record[name];
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    volumes[name] = readVolume(String(value), DEFAULT_SOUND_VOLUME);
  }
  return volumes;
};

/** Read the per-event custom audio map. Anything that is not a persisted data
 *  URL is ignored, so a tampered key can never point at an arbitrary URL. */
const readCustomSounds = (raw: string | null): CustomSounds => {
  const sounds = emptyCustomSounds();
  if (raw === null) return sounds;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return sounds;
  }
  if (typeof parsed !== 'object' || parsed === null) return sounds;
  const record = parsed as Record<string, unknown>;
  for (const name of SOUND_NAMES) {
    const value = record[name];
    if (isSoundDataUrl(value)) sounds[name] = value;
  }
  return sounds;
};

/** Load every preference, validated. Unknown theme/piece ids and malformed
 *  values fall back to their defaults rather than leaking into the board. */
export function loadPreferences(store: KeyValueStore): AppPreferences {
  const theme = store.getItem(LS_KEYS.boardTheme) ?? DEFAULT_PREFERENCES.boardTheme;
  const pieces = store.getItem(LS_KEYS.pieceSet) ?? DEFAULT_PREFERENCES.pieceSet;
  return {
    boardTheme: BOARD_THEMES.some(t => t.id === theme) ? theme : DEFAULT_PREFERENCES.boardTheme,
    pieceSet: PIECE_SETS.some(s => s.id === pieces) ? pieces : DEFAULT_PREFERENCES.pieceSet,
    coordinates: readBool(store.getItem(LS_KEYS.coordinates), DEFAULT_PREFERENCES.coordinates),
    evalBar: readBool(store.getItem(LS_KEYS.evalBar), DEFAULT_PREFERENCES.evalBar),
    showEvalNodes: readBool(
      store.getItem(LS_KEYS.showEvalNodes),
      DEFAULT_PREFERENCES.showEvalNodes,
    ),
    twoDecimalEval: readBool(
      store.getItem(LS_KEYS.twoDecimalEval),
      DEFAULT_PREFERENCES.twoDecimalEval,
    ),
    pieceAnimation: readBool(
      store.getItem(LS_KEYS.pieceAnimation),
      DEFAULT_PREFERENCES.pieceAnimation,
    ),
    showDests: readBool(store.getItem(LS_KEYS.showDests), DEFAULT_PREFERENCES.showDests),
    showLastMove: readBool(store.getItem(LS_KEYS.showLastMove), DEFAULT_PREFERENCES.showLastMove),
    showCheck: readBool(store.getItem(LS_KEYS.showCheck), DEFAULT_PREFERENCES.showCheck),
    clickSingleLegalMove: readBool(
      store.getItem(LS_KEYS.clickSingleLegalMove),
      DEFAULT_PREFERENCES.clickSingleLegalMove,
    ),
    clickSquareFirst: readBool(
      store.getItem(LS_KEYS.clickSquareFirst),
      DEFAULT_PREFERENCES.clickSquareFirst,
    ),
    soundEnabled: readBool(store.getItem(LS_KEYS.soundEnabled), DEFAULT_PREFERENCES.soundEnabled),
    soundVolume: readVolume(store.getItem(LS_KEYS.soundVolume), DEFAULT_PREFERENCES.soundVolume),
    soundVolumes: readSoundVolumes(store.getItem(LS_KEYS.soundVolumes)),
    soundCustom: readCustomSounds(store.getItem(LS_KEYS.soundCustom)),
    fullscreen: readBool(store.getItem(LS_KEYS.fullscreen), DEFAULT_PREFERENCES.fullscreen),
    reduceMotion: readBool(store.getItem(LS_KEYS.reduceMotion), DEFAULT_PREFERENCES.reduceMotion),
    rememberPanelOpen: readBool(
      store.getItem(LS_KEYS.rememberPanel),
      DEFAULT_PREFERENCES.rememberPanelOpen,
    ),
  };
}

/** The storage key behind each preference. Display-only preferences
 *  (fullscreen, rememberPanelOpen) persist here too. */
const KEY_OF: Record<keyof AppPreferences, string> = {
  boardTheme: LS_KEYS.boardTheme,
  pieceSet: LS_KEYS.pieceSet,
  coordinates: LS_KEYS.coordinates,
  evalBar: LS_KEYS.evalBar,
  showEvalNodes: LS_KEYS.showEvalNodes,
  twoDecimalEval: LS_KEYS.twoDecimalEval,
  pieceAnimation: LS_KEYS.pieceAnimation,
  showDests: LS_KEYS.showDests,
  showLastMove: LS_KEYS.showLastMove,
  showCheck: LS_KEYS.showCheck,
  clickSingleLegalMove: LS_KEYS.clickSingleLegalMove,
  clickSquareFirst: LS_KEYS.clickSquareFirst,
  soundEnabled: LS_KEYS.soundEnabled,
  soundVolume: LS_KEYS.soundVolume,
  soundVolumes: LS_KEYS.soundVolumes,
  soundCustom: LS_KEYS.soundCustom,
  fullscreen: LS_KEYS.fullscreen,
  reduceMotion: LS_KEYS.reduceMotion,
  rememberPanelOpen: LS_KEYS.rememberPanel,
};

/** Persist one preference, normalized through the loader's rules. */
export function savePreference<K extends keyof AppPreferences>(
  store: KeyValueStore,
  key: K,
  value: AppPreferences[K],
): void {
  // Per-event maps are persisted as JSON; scalar preferences keep their
  // plain string form so existing stored keys remain readable.
  const raw = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
  store.setItem(KEY_OF[key], raw);
}

/** Persist a whole preference set (used by Reset). */
export function savePreferences(store: KeyValueStore, prefs: AppPreferences): void {
  for (const key of Object.keys(prefs) as Array<keyof AppPreferences>) {
    savePreference(store, key, prefs[key]);
  }
}

// ---------------------------------------------------------------- applying

export interface PreferenceTarget {
  dataset: DOMStringMap;
  style: {
    setProperty(name: string, value: string): void;
  };
}

/** Paint preferences onto an element (the document body in the app, a fake
 *  element in tests). Data attributes drive layout toggles; custom properties
 *  paint the board and the pieces. */
export function applyPreferences(
  prefs: AppPreferences,
  target: PreferenceTarget = document.body,
): void {
  const theme = boardTheme(prefs.boardTheme);
  const pieces = pieceSet(prefs.pieceSet);
  const { dataset, style } = target;

  dataset.boardTheme = theme.id;
  dataset.pieceSet = pieces.id;
  dataset.coordinates = prefs.coordinates ? 'on' : 'off';
  dataset.evalBar = prefs.evalBar ? 'on' : 'off';
  dataset.reduceMotion = prefs.reduceMotion ? 'on' : 'off';

  style.setProperty('--board-image', `url("${boardThemeUrl(theme)}")`);
  style.setProperty('--board-coord-light', theme.coordLight);
  style.setProperty('--board-coord-dark', theme.coordDark);
  for (const file of PIECE_FILES) {
    style.setProperty(`--piece-${file}`, `url("${pieceUrl(pieces.id, file)}")`);
  }
}

/** Whether the board should animate pieces (and redraw transitions). */
export const boardOptions = (
  prefs: AppPreferences,
): {
  animation: { enabled: boolean; duration: number };
  showDests: boolean;
  lastMove: boolean;
  check: boolean;
  clickSingleLegalMove: boolean;
  clickSquareFirst: boolean;
} => ({
  animation: { enabled: prefs.pieceAnimation, duration: 200 },
  showDests: prefs.showDests,
  lastMove: prefs.showLastMove,
  check: prefs.showCheck,
  clickSingleLegalMove: prefs.clickSingleLegalMove,
  clickSquareFirst: prefs.clickSquareFirst,
});
