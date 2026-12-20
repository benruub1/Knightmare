// Layout contracts for the Games filter bar and the Players toolbar.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');

test('the game library has player and opponent text fields with suggestion lists', () => {
  assert.equal((html.match(/class="games__browse-player"/g) ?? []).length, 0, 'old player select is gone');
  assert.equal(
    (html.match(/class="games__browse-opponent"/g) ?? []).length,
    1,
    'opponent is a text field, not a select',
  );
  assert.match(html, /<input class="games__browse-search"[^>]*role="combobox"/);
  assert.match(html, /<ul class="games__player-suggestions" role="listbox"/);
  assert.match(html, /<input class="games__browse-opponent"[^>]*role="combobox"/);
  assert.match(html, /<ul class="games__opponent-suggestions" role="listbox"/);
  assert.match(css, /\.games__player-suggestions,\s*\.games__opponent-suggestions\s*\{[^}]*position:\s*absolute/s);
});

test('collections always start the second row of the filter bar', () => {
  const breakIndex = html.indexOf('games__browse-break');
  const locationIndex = html.indexOf('games__browse-location');
  assert.ok(breakIndex > 0 && breakIndex < locationIndex);
  const breakRule = css.match(/\.games__browse-break\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(breakRule, /flex-basis:\s*100%/);
});

test('the players toolbar has no standalone Online accounts button', () => {
  assert.doesNotMatch(html, /players__accounts-btn/);
  assert.match(html, /class="players__add"/, 'Add player stays');
  assert.match(html, /class="players__accounts"/, 'per-profile account panel stays');
});


test('the games table width editor keeps resize handles above the page overlay', () => {
  const handleRule = css.match(/\.games__col-resize-handle\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(handleRule, /position:\s*absolute/);
  assert.match(handleRule, /cursor:\s*col-resize/);
  assert.match(handleRule, /right:\s*0/);
  assert.match(css, /\.is-width-editing \.games__browse-table\s*\{[^}]*z-index:\s*65/s);
});

test('the column-filter extras sit to the left of the anchored filter icon', () => {
  const actions = html.match(/<div class="games__filter-actions">([\s\S]*?)<\/div>/)?.[1] ?? '';
  const doneIndex = actions.indexOf('games__filter-done');
  const clearIndex = actions.indexOf('games__clear-column-filters');
  const funnelIndex = actions.indexOf('games__filter-button');
  assert.ok(doneIndex >= 0 && clearIndex >= 0 && funnelIndex >= 0);
  assert.ok(doneIndex < funnelIndex, 'Done sits left of the funnel icon');
  assert.ok(clearIndex < funnelIndex, 'Clear filters sits left of the funnel icon');
  const actionsRule = css.match(/\.games__filter-actions\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(actionsRule, /margin-left:\s*auto/);
  const funnelRule = css.match(/\.games__filter-button\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(funnelRule, /margin-left:\s*auto/, 'the icon is anchored by its actions wrapper');
});

test('the games filter toolbar controls share one box model', () => {
  const toolbarButtons =
    css.match(
      /\.games__browse-toolbar \.filter-dropdown__button,\s*\.games__advanced-button,\s*\.games__browse-clear\s*\{([^}]*)\}/,
    )?.[1] ?? '';
  assert.match(toolbarButtons, /min-height:\s*1\.9rem/);
  assert.match(toolbarButtons, /background:/);
  assert.match(toolbarButtons, /border:/);
  assert.match(toolbarButtons, /font-size:\s*0\.85rem/);
  assert.match(css, /\.games__advanced-button\.is-active\s*\{/);
});
