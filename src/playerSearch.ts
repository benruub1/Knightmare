// Player search text.
//
// One normalization for player search fields: lowercase with all whitespace
// removed, so "D I J K E", "dijke" and "Dijke" are the same query. Matching is
// an exact contiguous substring test on that form - no fuzzy, phonetic or
// approximate matching ("Dijke" never matches "van Dijk").

export const normalizePlayerSearch = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, '');

/** True when the normalized query occurs contiguously in the normalized name.
 *  An empty query matches everything. */
export const matchesPlayerSearch = (name: string, query: string): boolean => {
  const needle = normalizePlayerSearch(query);
  if (!needle) return true;
  return normalizePlayerSearch(name).includes(needle);
};
