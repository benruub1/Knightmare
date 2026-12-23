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
  return css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
};

test('the Analysis navigation icon is the supplied outlined pawn artwork', () => {
  const nav = html.match(/<a[^>]+data-nav-group="analysis"[\s\S]*?<\/a>/)?.[0] ?? '';
  // The traced silhouette is rendered as an outline: no fill, a currentColor
  // stroke, and a padded viewBox so the stroke is never clipped.
  assert.match(nav, /<svg[^>]*fill="none"/);
  assert.match(nav, /<svg[^>]*stroke="currentColor"/);
  assert.match(nav, /<svg[^>]*viewBox="-100 -100 1200 1990"/);
  const path = nav.match(/<path d="([^"]+)"/)?.[1] ?? '';
  assert.ok(path.length > 1000, 'the traced silhouette path is present');
  assert.match(path, /^M/);
  assert.match(path, /Z$/);
  // The head is a wide rounded dome, so the topmost points straddle the
  // center line before the contour sweeps down the collar and body.
  assert.match(path, /M5\d\d(\.\d)? 0/);
  assert.doesNotMatch(nav, /<(rect|circle|ellipse|polygon)\b/);
});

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

test('scrollable columns and components hide their scrollbars everywhere', () => {
  const global = rule('*');
  assert.match(global, /scrollbar-width:\s*none/, 'Firefox hides every bar');
  assert.match(global, /-ms-overflow-style:\s*none/, 'legacy Edge hides every bar');
  const webkit = rule('*::-webkit-scrollbar');
  assert.match(webkit, /width:\s*0/, 'WebKit bars take no width');
  assert.match(webkit, /height:\s*0/, 'WebKit bars take no height');
  assert.match(webkit, /display:\s*none/, 'WebKit does not paint the bar');

  // Scrolling itself stays enabled: columns may still overflow vertically.
  assert.match(rule('.analyse__board-col'), /overflow-y:\s*auto/);
  assert.match(rule('.analyse__engine'), /overflow:\s*auto/);
  assert.match(rule('.analyse__explorer'), /overflow:\s*auto/);
  assert.match(rule('.analysis-filter__game-list'), /overflow:\s*auto/);
});

test('player bars surround the board inside the board row, without a separate header', () => {
  assert.doesNotMatch(html, /analyse__game-header/, 'no separate header above the board');
  const boardRow = html.indexOf('analyse__board-row');
  const topStrip = html.indexOf('analyse__player-strip--top');
  const board = html.indexOf('analyse__board main-board');
  const bottomStrip = html.indexOf('analyse__player-strip--bottom');
  assert.ok(boardRow < topStrip && topStrip < board && board < bottomStrip);

  assert.match(rule('.analyse__board-frame'), /position:\s*relative/);
  assert.match(rule('.analyse__board-frame'), /display:\s*flex/);
  assert.match(rule('.analyse__board-frame'), /flex-direction:\s*column/, 'strips stack above and below the board');
  assert.match(rule('.analyse__board-frame'), /width:\s*min\(calc\(100% - 2rem\)/);
  assert.match(
    rule('.analyse__board-frame'),
    /--player-strip-height:\s*1\.6rem/,
    'the height is declared on the frame that contains the strips',
  );
  assert.match(rule('.analyse__player-strip'), /position:\s*relative/);
  assert.match(rule('.analyse__player-strip'), /height:\s*var\(--player-strip-height\)/);
  assert.match(rule('.analyse__player-strip'), /flex:\s*none/, 'strips keep their own height');
  assert.doesNotMatch(
    rule('.analyse__player-strip--top'),
    /top:\s*calc\(/,
    'the top strip sits in normal flow inside the frame',
  );
  assert.doesNotMatch(
    rule('.analyse__player-strip--bottom'),
    /bottom:\s*calc\(/,
    'the bottom strip sits in normal flow inside the frame',
  );
  // Hidden strips keep their space so the board never shifts when player
  // information is missing.
  assert.match(rule('.analyse__player-strip[hidden]'), /visibility:\s*hidden/);
  assert.doesNotMatch(rule('.analyse__player-strip[hidden]'), /display:\s*none/);
  assert.match(rule('.analyse__board'), /width:\s*100%/);
});

test('boards and piece selectors keep a continuous grey Content Area boundary', () => {
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  for (const type of ['analysisBoard', 'editorBoard', 'whitePieces', 'blackPieces']) {
    const selector = `.layout-edit .analyse__component[data-component='${type}'] > .layout-item__inner`;
    const body = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^{]*\\{([^}]*)\\}`))?.[1] ?? '';
    assert.match(body, /outline:\s*1px solid var\(--c-font-dim\)/, `${type} has a solid grey Content Area line`);
  }
});

test('the board frame does not stretch and keeps the bottom player bar glued to it', () => {
  // A stretched frame is what pushed the bottom strip away from the board
  // whenever the board column or component had spare height.
  assert.match(rule('.analyse__board-row'), /align-items:\s*flex-start/);
  assert.match(rule('.analyse__board-frame'), /align-self:\s*flex-start/);
  const sizedRow = rule(".layout-item--sized[data-component='analysisBoard'] .analyse__board-row");
  assert.match(sizedRow, /flex:\s*0 0 auto/, 'the row keeps the board height, not the component height');
});

test('the board uses the native mouse cursor', () => {
  assert.doesNotMatch(css, /cursor:\s*url\(/, 'no custom SVG cursor anywhere');
  const board = css.match(/\.cg-wrap\.manipulable cg-board,[\s\S]*?\{([^}]*)\}/)?.[1] ?? '';
  assert.match(board, /cursor:\s*auto/, "chessground's custom cursors are replaced");
});

test('the player bar orders score, separator, bold name and plain rating', () => {
  assert.match(rule('.player-strip__score--loss'), /color:\s*#e06c6c/, 'loss score is red');
  assert.match(rule('.player-strip__score--draw'), /color:\s*#9aa0a6/, 'draw score is grey');
  assert.match(rule('.player-strip__separator'), /color:\s*var\(--c-font-dim/, 'separator is light grey');
  assert.match(rule('.player-strip__separator'), /margin-inline:\s*0\.2rem/, 'spaces around the separator');
  assert.match(rule('.player-strip__score--win'), /color:\s*#629924/, 'win score uses the darker green');
  assert.match(rule('.player-strip__name'), /font-weight:\s*700/, 'name is bold');
  assert.match(rule('.player-strip__rating'), /font-weight:\s*400/, 'rating is not bold');
  assert.match(
    rule('.player-strip__rating'),
    /margin-inline-start:\s*0\.35em/,
    'the rating is separated from the name inside the flex strip',
  );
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
  assert.match(rule('.analyse__board-frame'), /width:\s*min\(calc\(100% - [^)]+\)/);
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

test('the board editor uses the same on-square notation, including when flipped', () => {
  assert.match(
    html,
    /class="editor-board__board main-board"/,
    'the editor board shares the analysis board notation selectors',
  );
  // Those selectors are orientation-qualified, so chessground's own flip logic
  // keeps the labels on the right squares in both orientations.
  assert.match(css, /\.cg-wrap\.orientation-white coords\.ranks coord:nth-child\(odd\)/);
  assert.match(css, /\.cg-wrap\.orientation-black coords\.ranks coord:nth-child\(even\)/);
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
  assert.deepEqual(order, [
    'board',
    'display',
    'analysis',
    'engines',
    'gameplay',
    'sound',
    'other',
    'support',
    'acknowledgements',
  ]);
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

test('engine lines share one score column, so their moves start at the same x', () => {
  const score = rule('.pv strong');
  assert.match(score, /flex:\s*0 0 3\.4rem/, 'the score column cannot grow or shrink');
  assert.match(score, /width:\s*3\.4rem/);
  assert.match(score, /min-width:\s*3\.4rem/);
  assert.match(score, /text-align:\s*right/);
  assert.match(score, /font-variant-numeric:\s*tabular-nums/);
});

test('the layout editor paints no developer debug outline', () => {
  assert.doesNotMatch(css, /--layout-content-debug-outline/);
  assert.doesNotMatch(css, /#ff3b30/);
  assert.doesNotMatch(rule('.layout-edit .layout-item__inner'), /outline:/);
});

test('the editor header floats above its container and never eats content space', () => {
  const chrome = rule('.layout-edit .layout-item__chrome');
  assert.match(chrome, /position:\s*absolute/, 'the header is out of the container flow');
  assert.match(chrome, /bottom:\s*calc\(100% \+ 0\.15rem\)/, 'it sits directly above the container');
  const column = rule('.layout-edit .layout-column');
  assert.match(
    column,
    /gap:\s*calc\(var\(--layout-editor-chrome-height\) \+ 0\.15rem\)/,
    'the column gap fits exactly one header',
  );
  assert.match(column, /padding-top:\s*calc\(/, 'the first header stays visible');
  const container = rule('.layout-edit .analyse__component');
  assert.match(container, /outline:\s*1px dashed/, 'the container outline starts below the header');
  assert.doesNotMatch(css, /\.layout-column__head/, 'no LEFT/MIDDLE/RIGHT header styling remains');
});

test('the Content Area clips widget content in a viewport separate from its handles', () => {
  const viewport = rule('.layout-item__viewport');
  assert.match(viewport, /overflow:\s*(clip|hidden)/, 'widget content cannot escape the Content Area');
  assert.match(viewport, /min-height:\s*0/);
  assert.match(viewport, /display:\s*flex/);

  // The engine settings card and PV preview escape the clip by positioning
  // themselves fixed; the inner wrapper itself carries no debug outline.
  assert.doesNotMatch(rule('.layout-edit .layout-item__inner'), /outline:/);
  assert.match(rule('.ceval__settings'), /position:\s*fixed/);

  // The engine template no longer opts out of clipping.
  const engineTemplate = rule(
    ".layout-edit .layout-item--template[data-component='engine'] .analyse__engine",
  );
  assert.doesNotMatch(engineTemplate, /overflow:\s*visible/);
  assert.match(engineTemplate, /overflow:\s*hidden/);
  assert.match(engineTemplate, /height:\s*auto/, 'the five-line template still sets its own height');

  // Compact template sizing belongs to the Content Area (layout manager), not
  // to the rendered child; stretching the child is what moved the Arrow Layers
  // pills away from the Content Area.
  assert.doesNotMatch(
    css,
    /\.layout-item--template[^{]*\.layout-item__inner\s*>\s*:not\(\.layout-item__resize\)[^{]*\{[^}]*min-height/,
    'the template must not force a min-height on the live child',
  );

  // The board's gauge intentionally sits beside the square, so its viewport
  // keeps overflow visible while every other component clips.
  assert.match(
    rule(".analyse__component[data-component='analysisBoard'] .layout-item__viewport"),
    /overflow:\s*visible/,
  );
});

test('preview hides the whole layout-editor bar, not just its panels', () => {
  const preview = css.match(/\.layout-editor--preview \.layout-editor__bar,[\s\S]*?\{([^}]*)\}/)?.[1] ?? '';
  assert.match(preview, /display:\s*none !important/);
  assert.match(
    css,
    /\.layout-editor--preview \.layout-editor__bar,/,
    'the bar is part of the hidden set',
  );
  assert.match(
    css,
    /\.layout-editor__preview-exit\s*\{\s*position:\s*fixed/,
    'the exit button stays available during preview',
  );
});

test('the desktop window does not let Tauri intercept layout dragging', () => {
  // Tauri installs its own WebView2 drag-drop handler by default, which
  // intercepts in-page drag gestures. The layout editor uses pointer/mouse
  // events and the app does not consume Tauri DragDropEvents, so the native
  // handler must stay off in every channel's window configuration.
  for (const file of ['tauri.conf.json', 'tauri.dev.conf.json']) {
    const config = JSON.parse(
      readFileSync(`${process.cwd()}/src-tauri/${file}`, 'utf8'),
    ) as { app?: { windows?: Array<{ dragDropEnabled?: boolean }> } };
    assert.equal(
      config.app?.windows?.[0]?.dragDropEnabled,
      false,
      `${file} must set dragDropEnabled to false so components can be dragged on Windows`,
    );
  }

  // `tauri dev` serves dist/ as-is. Without a build hook it runs stale assets,
  // making source fixes appear broken during Windows verification.
  const prod = JSON.parse(
    readFileSync(`${process.cwd()}/src-tauri/tauri.conf.json`, 'utf8'),
  ) as { build?: { beforeDevCommand?: string } };
  assert.match(
    prod.build?.beforeDevCommand ?? '',
    /scripts\/build\.mjs/,
    'tauri dev must rebuild the frontend before launching',
  );
});

test('the Engine/Explorer/Theory selector is standalone and compact', () => {
  const group = rule('.arrow-layer-selector');
  assert.match(group, /display:\s*inline-flex/);
  assert.match(group, /border-radius:\s*999px/, 'one rounded-rectangle background');
  assert.match(group, /background:\s*var\(--c-bg-raised\)/);
  assert.doesNotMatch(group, /flex-direction:\s*column/, 'options stay horizontal');

  const active = rule(".arrow-layer-selector__option[aria-pressed='true']");
  assert.match(active, /background:\s*color-mix/);
  assert.match(active, /color:\s*var\(--c-font-bright\)/);
  assert.match(rule('.arrow-layer-selector__option'), /border-radius:\s*999px/);
  assert.match(
    css,
    /\.analyse__component\[data-component='arrowLayers'\],/,
    'the wrapper does not grow to fill the column',
  );
  assert.match(html, /data-component="arrowLayers"/, 'the selector is a layout component');
});

test('the game-analysis header names the displayed profile at the top right', () => {
  const head = html.match(/<summary class="game-analysis__head">([\s\S]*?)<\/summary>/)?.[1] ?? '';
  const order = ['game-analysis__title', 'game-analysis__engine', 'game-analysis__chevron'].map(
    name => head.indexOf(name),
  );
  assert.ok(order.every(index => index >= 0), 'title, profile label and chevron exist');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the profile sits before the chevron');
  assert.equal(html.includes('game-analysis__badge'), false, 'the source badge is gone');

  const controls =
    html.match(/<div class="game-analysis__controls">([\s\S]*?)<\/div>/)?.[1] ?? '';
  assert.ok(controls.indexOf('game-analysis__live') < controls.indexOf('game-analysis__analyze'));
  assert.equal(controls.includes('game-analysis__engine'), false, 'no duplicate label in the controls');
});
