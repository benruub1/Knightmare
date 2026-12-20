// One normalization for player search: lowercase, whitespace removed, exact
// contiguous substring matching (never fuzzy or phonetic).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { matchesPlayerSearch, normalizePlayerSearch } from '../src/playerSearch';

test('normalization ignores case and whitespace', () => {
  assert.equal(normalizePlayerSearch('  Jan   DIJKE '), 'jandijke');
  assert.equal(normalizePlayerSearch('D I J K E'), 'dijke');
});

test('the required matching table', () => {
  const cases: Array<[string, string, boolean]> = [
    ['Dijke', 'Jan Dijke', true],
    ['dijke', 'Jan DIJKE', true],
    ['D I J K E', 'Jan Dijke', true],
    ['JanDijke', 'Jan Dijke', true],
    ['Dijke', 'Jan van Dijk', false],
    ['Dijke', 'Jan van Dijke', true],
    ['Dijk', 'Jan van Dijk', true],
    ['van Dijk', 'Jan van Dijk', true],
    ['Dijke', 'Jan van Dijkman', false],
  ];
  for (const [query, name, expected] of cases) {
    assert.equal(matchesPlayerSearch(name, query), expected, `${query} vs ${name}`);
  }
});

test('an empty query matches everything and nothing fuzzy matches', () => {
  assert.equal(matchesPlayerSearch('Jan Dijke', '   '), true);
  assert.equal(matchesPlayerSearch('Jan van Dijk', 'Dijker'), false);
  assert.equal(matchesPlayerSearch('Jan Dijke', 'dijek'), false);
});
