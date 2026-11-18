// Layout contract for the analysis view: the Game Analysis layer collapses to
// a strip so the board can grow, the board keeps its size whether the panel is
// open or not, the panel's header never moves, the board does not scroll
// sideways, and the notation sits in the corners of the squares it names.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');

const rule = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
};

test('the Game Analysis layer starts collapsed, leaving only its header strip', () => {
  assert.match(html, /<details class="game-analysis">/, 'the panel must not start open');
  assert.doesNotMatch(html, /<details class="game-analysis" open>/);
});

test('the Game Analysis panel is border-box, so it cannot overflow its column', () => {
  assert.match(rule('.game-analysis'), /box-sizing:\s*border-box/);
});

test('the board column does not scroll sideways', () => {
  const column = rule('.analyse__board-col');
  assert.match(column, /overflow-x:\s*(clip|hidden)/);
  assert.match(column, /overflow-y:\s*auto/);
});

test('the panel has no bottom status row', () => {
  assert.doesNotMatch(css, /\.game-analysis__note\b/);
});

test('the board keeps the same size whether the panel is open or not', () => {
  assert.doesNotMatch(
    css,
    /game-analysis\[open\][^{]*\.analyse__board/,
    'the panel must not shrink the board',
  );
  // The board is maximized, but always leaves a strip of background on both
  // sides so it never touches the panels next to it.
  assert.match(rule('.analyse__board'), /width:\s*min\(calc\(100% - [^)]+\)/);
  assert.match(rule('.analyse__board-row'), /justify-content:\s*center/);
});

test("the panel's header keeps its place: the panel is not docked to the bottom", () => {
  assert.doesNotMatch(
    css,
    /\.game-analysis\[open\]\s*\{[^}]*margin-top/,
    'docking the panel would move its header when it opens',
  );
  assert.doesNotMatch(rule('.analyse__board-col'), /align-self:\s*start/);
});

test('the notation sits in the corner of the square it names', () => {
  // The rank number: top-left corner of the first column.
  const ranks = rule('.main-board coords.ranks');
  assert.match(ranks, /top:\s*0/, 'the rank strip lines up with the squares');
  const rankCoord = rule('.main-board coords.ranks coord');
  assert.match(rankCoord, /transform:\s*none/, 'the number sits at the top of its square');
  assert.match(rankCoord, /text-align:\s*left/);

  // The file letter: bottom-right corner of the first row.
  const files = rule('.main-board coords.files');
  assert.match(files, /left:\s*0/, 'the file strip covers the first rank exactly');
  const fileCoord = rule('.main-board coords.files coord');
  assert.match(fileCoord, /text-align:\s*right/, 'the letter sits in the right-hand corner');
});

test('the board has rounded corners', () => {
  const board = rule('.main-board cg-board');
  assert.match(board, /border-radius:\s*\d/);
  assert.match(board, /overflow:\s*hidden/, 'the board image must be clipped to the radius');
});

test('the board texture and piece images are preference-driven custom properties', () => {
  assert.match(rule('cg-board'), /background-image:\s*var\(--board-image/);
  assert.match(rule('cg-board'), /background-size:\s*cover/);
  for (const file of ['wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK']) {
    const pieceRule = css.match(new RegExp(`\\.cg-wrap piece\\.[a-z]+\\.(?:white|black) \\{\\s*background-image: var\\(--piece-${file}\\)`, 'm'));
    assert.ok(pieceRule, `piece ${file} is painted from its preference variable`);
  }
});

test('notation and the engine bar can be hidden without touching the layout', () => {
  assert.match(
    css,
    /body\[data-coordinates='off'\] coords\s*\{[^}]*display:\s*none/,
    'hiding notation only hides the coordinate strips',
  );
  assert.match(
    css,
    /body\[data-eval-bar='off'\] \.eval-gauge\s*\{[^}]*display:\s*none/,
    'hiding the engine bar removes the gauge',
  );
});

test('notation contrast follows the square it sits on, in both orientations', () => {
  assert.doesNotMatch(css, /coords[^{}]*\{[^}]*text-shadow/, 'notation has no shadow');
  assert.match(
    css,
    /\.cg-wrap\.orientation-white coords\.ranks coord,[^{]*\{[^}]*color:\s*var\(--board-coord-dark/,
    'labels on light squares take the theme dark colour',
  );
  const light = css.match(
    /\.cg-wrap\.orientation-white coords\.ranks coord:nth-child\(odd\),[^{]*\{([^}]*)\}/,
  )?.[1] ?? '';
  assert.match(light, /color:\s*var\(--board-coord-light/);
  // Flipped, the odd labels land on light squares: the colours swap.
  assert.match(
    css,
    /\.cg-wrap\.orientation-black coords\.ranks coord:nth-child\(even\),[^{]*\{[^}]*var\(--board-coord-light/,
  );
});

test('the settings view offers the required sections, Board first', () => {
  const order = [...html.matchAll(/data-settings-tab="([a-z]+)"/g)].map(match => match[1]);
  assert.deepEqual(order, ['board', 'display', 'gameplay', 'sound', 'other']);
  assert.match(html, /<main class="settings" hidden aria-label="Settings">/);
  assert.match(html, /data-view="settings"/, 'reachable from the main navigation bar');
  for (const pref of [
    'coordinates',
    'evalBar',
    'pieceAnimation',
    'showDests',
    'showLastMove',
    'showCheck',
    'soundEnabled',
    'soundVolume',
    'reduceMotion',
    'rememberPanelOpen',
  ]) {
    assert.match(html, new RegExp(`data-pref="${pref}"`), `settings expose ${pref}`);
  }
  assert.match(html, /data-fullscreen/, 'full-screen lives under Display');
  assert.ok(
    html.indexOf('data-settings-panel="display"') < html.indexOf('data-fullscreen'),
    'full-screen is part of Display, not Board',
  );
  assert.ok(
    html.indexOf('data-settings-panel="board"') < html.indexOf('data-pref="evalBar"'),
    'the engine bar is part of Board',
  );
});

test('the settings view has a sidebar/content layout that stacks on narrow screens', () => {
  const settings = rule('.settings');
  assert.match(settings, /grid-template-columns:\s*190px minmax\(0, 780px\)/);
  const narrow = css.match(/@media \(max-width: 760px\) \{\s*\.settings \{([^}]*)\}/)?.[1] ?? '';
  assert.match(narrow, /grid-template-columns:\s*minmax\(0, 1fr\)/);
});
