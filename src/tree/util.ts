// Adapted from Lichess lila (ui/lib/src/common.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: extracted only memoize and defined.

export const defined = <T>(value?: T): value is T => value !== undefined;

export const memoize = <A>(compute: () => A): (() => A) => {
  let computed = false;
  let value: A;
  return () => {
    if (!computed) {
      computed = true;
      value = compute();
    }
    return value;
  };
};
