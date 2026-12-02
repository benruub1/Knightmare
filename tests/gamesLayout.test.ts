// Layout contracts for the Games filter bar and the Players toolbar.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');

test('the game library has one player text field with its own suggestion list', () => {
  assert.equal((html.match(/class="games__browse-player"/g) ?? []).length, 0, 'old player select is gone');
  assert.match(html, /class="games__browse-search"[^>]*role="combobox"/);
  assert.match(html, /<ul class="games__player-suggestions" role="listbox"/);
  assert.match(css, /\.games__player-suggestions\s*\{[^}]*position:\s*absolute/s);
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
