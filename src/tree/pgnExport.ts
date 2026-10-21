// Adapted from Lichess lila (ui/lib/src/game/nodePGN.ts + ui/analyse/src/pgnExport.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: dropped snabbdom views and lila Game metadata; FEN/Variant
// tags derived from the parsed PGN; fixCrazySan replaced with identity
// (crazyhouse is not supported in this build).
import { INITIAL_FEN } from 'chessops/fen';

import type { TreeNodeLite } from './types';

const fixCrazySan = (san: string): string => san;

export const plyPrefix = (node: TreeNodeLite): string =>
  `${Math.floor((node.ply + 1) / 2)}${node.ply % 2 === 1 ? '. ' : '... '}`;

export function renderNodesTxt(node: TreeNodeLite, forcePly: boolean, includeVariations = true): string {
  const first = node.children[0];
  if (!first || (!includeVariations && first.forceVariation)) return '';

  let s = '';
  if (forcePly || first.ply % 2 === 1) s += plyPrefix(first);
  s += fixCrazySan(first.san!);

  if (includeVariations) {
    for (let i = 1; i < node.children.length; i++) {
      const child = node.children[i];
      s += ` (${plyPrefix(child)}${fixCrazySan(child.san!)}`;
      const variation = renderNodesTxt(child, false, includeVariations);
      if (variation) s += ' ' + variation;
      s += ')';
    }
  }

  const mainline = renderNodesTxt(first, s.endsWith(')'), includeVariations);
  if (mainline) s += ' ' + mainline;

  return s;
}

export function renderPgnTags(initialFen: FEN, variant: VariantKey): string {
  const tags: Array<[string, string]> = [];
  if (variant !== 'standard') tags.push(['Variant', variant]);
  if (initialFen && initialFen !== INITIAL_FEN) tags.push(['FEN', initialFen]);
  return tags.length ? tags.map(t => '[' + t[0] + ' "' + t[1] + '"]').join('\n') + '\n\n' : '';
}

export const renderFullPgn = (root: TreeNodeLite, initialFen: FEN, variant: VariantKey): string =>
  renderPgnTags(initialFen, variant) + renderNodesTxt(root, true);
