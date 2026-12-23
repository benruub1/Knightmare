// prefs.ts: the Lichess-derived theme/piece catalogues, validated loading,
// persistence, and the CSS-variable application that repaints the board.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  BOARD_THEMES,
  DEFAULT_BOARD_THEME,
  DEFAULT_PIECE_SET,
  DEFAULT_PREFERENCES,
  PIECE_FILES,
  PIECE_SETS,
  applyPreferences,
  boardOptions,
  boardTheme,
  boardThemeUrl,
  loadPreferences,
  pieceSet,
  pieceUrl,
  savePreference,
  savePreferences,
  type AppPreferences,
} from '../src/prefs';
import { LS_KEYS } from '../src/settings';
import { defaultSoundVolumes, emptyCustomSounds } from '../src/soundEvents';

const makeStore = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
};

// ---------------------------------------------------------------- catalogues

test('every lila board theme is offered with unique ids and plain labels', () => {
  assert.equal(BOARD_THEMES.length, 25);
  assert.equal(new Set(BOARD_THEMES.map(theme => theme.id)).size, BOARD_THEMES.length);
  assert.ok(BOARD_THEMES.some(theme => theme.id === DEFAULT_BOARD_THEME));
  for (const theme of BOARD_THEMES) {
    assert.ok(theme.label.trim().length > 0, `${theme.id} has a label`);
    assert.match(theme.coordLight, /^#[0-9a-f]{6}$/i);
    assert.match(theme.coordDark, /^#[0-9a-f]{6}$/i);
  }
});

test('every offered board texture exists in assets/board', () => {
  for (const theme of BOARD_THEMES) {
    const file = `${process.cwd()}/assets/board/${theme.file}`;
    assert.ok(existsSync(file), `${theme.id}: missing ${theme.file}`);
  }
});

test('piece sets have unique ids, a recorded licence and both colours', () => {
  assert.ok(PIECE_SETS.length >= 16);
  assert.equal(new Set(PIECE_SETS.map(set => set.id)).size, PIECE_SETS.length);
  assert.ok(PIECE_SETS.some(set => set.id === DEFAULT_PIECE_SET));
  for (const set of PIECE_SETS) {
    assert.match(set.license, /\w/, `${set.id} records its licence`);
    assert.ok(set.author.trim().length > 0, `${set.id} records its author`);
  }
});

test('every offered piece set ships all 12 valid SVG pieces', () => {
  for (const set of PIECE_SETS) {
    for (const file of PIECE_FILES) {
      const path = `${process.cwd()}/assets/piece/${set.id}/${file}.svg`;
      assert.ok(existsSync(path), `${set.id}: missing ${file}.svg`);
      const head = readFileSync(path, 'utf8').slice(0, 200).trimStart();
      assert.ok(
        head.startsWith('<svg') || head.startsWith('<?xml'),
        `${set.id}/${file}.svg must be an SVG, not a placeholder`,
      );
    }
  }
});

test('unknown theme and piece ids fall back to the defaults', () => {
  assert.equal(boardTheme('nope').id, DEFAULT_BOARD_THEME);
  assert.equal(pieceSet('nope').id, DEFAULT_PIECE_SET);
  assert.match(boardThemeUrl(boardTheme('wood')), /assets\/board\/wood\.jpg$/);
  assert.match(pieceUrl('merida', 'wN'), /assets\/piece\/merida\/wN\.svg$/);
});

// -------------------------------------------------------------------- loads

test('missing preferences load as the documented defaults', () => {
  assert.deepEqual(loadPreferences(makeStore()), DEFAULT_PREFERENCES);
});

test('stored preferences load when valid', () => {
  const prefs = loadPreferences(
    makeStore({
      [LS_KEYS.boardTheme]: 'wood4',
      [LS_KEYS.pieceSet]: 'merida',
      [LS_KEYS.coordinates]: 'false',
      [LS_KEYS.evalBar]: 'false',
      [LS_KEYS.showEvalNodes]: 'true',
      [LS_KEYS.pieceAnimation]: 'false',
      [LS_KEYS.showDests]: 'false',
      [LS_KEYS.showLastMove]: 'false',
      [LS_KEYS.showCheck]: 'false',
      [LS_KEYS.clickSingleLegalMove]: 'true',
      [LS_KEYS.clickSquareFirst]: 'true',
      [LS_KEYS.soundEnabled]: 'false',
      [LS_KEYS.soundVolume]: '0.35',
      [LS_KEYS.fullscreen]: 'true',
      [LS_KEYS.reduceMotion]: 'true',
      [LS_KEYS.rememberPanel]: 'false',
    }),
  );
  assert.deepEqual(prefs, {
    boardTheme: 'wood4',
    pieceSet: 'merida',
    coordinates: false,
    evalBar: false,
    showEvalNodes: true,
    twoDecimalEval: false,
    pieceAnimation: false,
    showDests: false,
    showLastMove: false,
    showCheck: false,
    clickSingleLegalMove: true,
    clickSquareFirst: true,
    soundEnabled: false,
    soundVolume: 0.35,
    soundVolumes: defaultSoundVolumes(),
    soundCustom: emptyCustomSounds(),
    fullscreen: true,
    reduceMotion: true,
    rememberPanelOpen: false,
  });
});

test('garbage never reaches the board: ids, booleans and volume are validated', () => {
  const prefs = loadPreferences(
    makeStore({
      [LS_KEYS.boardTheme]: 'not-a-theme',
      [LS_KEYS.pieceSet]: 'not-a-set',
      [LS_KEYS.coordinates]: 'yes',
      [LS_KEYS.evalBar]: '1',
      [LS_KEYS.soundVolume]: 'loud',
      [LS_KEYS.reduceMotion]: '',
    }),
  );
  assert.equal(prefs.boardTheme, DEFAULT_BOARD_THEME);
  assert.equal(prefs.pieceSet, DEFAULT_PIECE_SET);
  assert.equal(prefs.coordinates, DEFAULT_PREFERENCES.coordinates);
  assert.equal(prefs.evalBar, DEFAULT_PREFERENCES.evalBar);
  assert.equal(prefs.soundVolume, DEFAULT_PREFERENCES.soundVolume);
  assert.equal(prefs.reduceMotion, DEFAULT_PREFERENCES.reduceMotion);
});

test('volume is clamped to 0..1 and rounded to two decimals', () => {
  assert.equal(loadPreferences(makeStore({ [LS_KEYS.soundVolume]: '4' })).soundVolume, 1);
  assert.equal(loadPreferences(makeStore({ [LS_KEYS.soundVolume]: '-2' })).soundVolume, 0);
  assert.equal(loadPreferences(makeStore({ [LS_KEYS.soundVolume]: '0.456' })).soundVolume, 0.46);
});

test('per-event volumes and custom cues load validated from JSON maps', () => {
  const prefs = loadPreferences(
    makeStore({
      [LS_KEYS.soundVolumes]: JSON.stringify({
        move: 0.2,
        capture: '0.55',
        promotion: 4,
        castling: 'loud',
        bogus: 0.5,
      }),
      [LS_KEYS.soundCustom]: JSON.stringify({
        move: 'data:audio/ogg;base64,AAAA',
        capture: 'https://example.com/sound.ogg',
        promotion: 42,
      }),
    }),
  );
  assert.equal(prefs.soundVolumes.move, 0.2);
  assert.equal(prefs.soundVolumes.capture, 0.55);
  assert.equal(prefs.soundVolumes.promotion, 1, 'out-of-range volume falls back');
  assert.equal(prefs.soundVolumes.castling, 1, 'malformed volume falls back');
  assert.equal(prefs.soundVolumes.enPassant, 1, 'missing event keeps the default');
  assert.equal(prefs.soundCustom.move, 'data:audio/ogg;base64,AAAA');
  assert.equal(prefs.soundCustom.capture, '', 'non-data URLs are rejected');
  assert.equal(prefs.soundCustom.promotion, '', 'non-string entries are rejected');
});

test('the two-decimal evaluation preference defaults off and round-trips', () => {
  assert.equal(DEFAULT_PREFERENCES.twoDecimalEval, false);
  const store = makeStore();
  assert.equal(loadPreferences(store).twoDecimalEval, false, 'off when never set');
  savePreference(store, 'twoDecimalEval', true);
  assert.equal(loadPreferences(store).twoDecimalEval, true, 'remembered when on');
  savePreference(store, 'twoDecimalEval', false);
  assert.equal(loadPreferences(store).twoDecimalEval, false, 'stays off when turned off');
});

test('malformed sound maps fall back to their defaults', () => {
  const prefs = loadPreferences(
    makeStore({
      [LS_KEYS.soundVolumes]: '{not json',
      [LS_KEYS.soundCustom]: '[]',
    }),
  );
  assert.deepEqual(prefs.soundVolumes, defaultSoundVolumes());
  assert.deepEqual(prefs.soundCustom, emptyCustomSounds());
});

// -------------------------------------------------------------------- saves

test('each preference persists under its own key and round-trips', () => {
  const store = makeStore();
  const prefs: AppPreferences = {
    ...DEFAULT_PREFERENCES,
    boardTheme: 'purple-diag',
    pieceSet: 'merida',
    coordinates: false,
    evalBar: false,
    soundVolume: 0.25,
  };
  savePreferences(store, prefs);
  assert.equal(store.map.get(LS_KEYS.boardTheme), 'purple-diag');
  assert.equal(store.map.get(LS_KEYS.pieceSet), 'merida');
  assert.equal(store.map.get(LS_KEYS.coordinates), 'false');
  assert.equal(store.map.get(LS_KEYS.evalBar), 'false');
  assert.equal(store.map.get(LS_KEYS.soundVolume), '0.25');
  assert.deepEqual(loadPreferences(store), prefs);
});

test('savePreference writes a single key without touching the rest', () => {
  const store = makeStore();
  savePreference(store, 'rememberPanelOpen', false);
  assert.equal(store.map.get(LS_KEYS.rememberPanel), 'false');
  assert.equal(store.map.size, 1);
});

test('per-event sound maps persist as JSON and round-trip', () => {
  const store = makeStore();
  const prefs: AppPreferences = {
    ...DEFAULT_PREFERENCES,
    soundVolumes: { ...DEFAULT_PREFERENCES.soundVolumes, capture: 0.4 },
    soundCustom: {
      ...DEFAULT_PREFERENCES.soundCustom,
      promotion: 'data:audio/mpeg;base64,AAAA',
    },
  };
  savePreferences(store, prefs);
  assert.equal(
    JSON.parse(store.map.get(LS_KEYS.soundVolumes)!).capture,
    0.4,
    'the volume map is stored as JSON, not [object Object]',
  );
  assert.equal(
    JSON.parse(store.map.get(LS_KEYS.soundCustom)!).promotion,
    'data:audio/mpeg;base64,AAAA',
  );
  assert.deepEqual(loadPreferences(store), prefs);
});

// ---------------------------------------------------------------- applying

const fakeTarget = () => {
  const dataset: Record<string, string> = {};
  const style = new Map<string, string>();
  return {
    dataset: dataset as DOMStringMap,
    style: {
      setProperty: (name: string, value: string) => void style.set(name, value),
      getPropertyValue: (name: string) => style.get(name) ?? '',
    },
    rawStyle: style,
  };
};

test('applying preferences paints data attributes and CSS variables', () => {
  const target = fakeTarget();
  applyPreferences(DEFAULT_PREFERENCES, target);

  assert.equal(target.dataset.boardTheme, 'brown');
  assert.equal(target.dataset.pieceSet, 'cburnett');
  assert.equal(target.dataset.coordinates, 'on');
  assert.equal(target.dataset.evalBar, 'on');
  assert.equal(target.dataset.reduceMotion, 'off');
  assert.equal(target.style.getPropertyValue('--board-image'), 'url("./assets/board/brown.png")');
  assert.equal(target.style.getPropertyValue('--board-coord-light'), '#f0d9b5');
  assert.equal(target.style.getPropertyValue('--board-coord-dark'), '#946f51');
  for (const file of PIECE_FILES) {
    assert.match(target.style.getPropertyValue(`--piece-${file}`), new RegExp(`/cburnett/${file}\\.svg`));
  }
});

test('changing a theme swaps the texture and the notation contrast', () => {
  const target = fakeTarget();
  applyPreferences({ ...DEFAULT_PREFERENCES, boardTheme: 'newspaper', coordinates: false, evalBar: false }, target);
  assert.equal(target.style.getPropertyValue('--board-image'), 'url("./assets/board/svg/newspaper.svg")');
  assert.equal(target.style.getPropertyValue('--board-coord-dark'), '#8d8d8d');
  assert.equal(target.dataset.coordinates, 'off');
  assert.equal(target.dataset.evalBar, 'off');
});

test('board options mirror the gameplay preferences', () => {
  const options = boardOptions({
    ...DEFAULT_PREFERENCES,
    pieceAnimation: false,
    showDests: false,
    showLastMove: true,
    showCheck: false,
    clickSingleLegalMove: true,
    clickSquareFirst: true,
  });
  assert.deepEqual(options, {
    animation: { enabled: false, duration: 200 },
    showDests: false,
    lastMove: true,
    check: false,
    clickSingleLegalMove: true,
    clickSquareFirst: true,
  });
});
