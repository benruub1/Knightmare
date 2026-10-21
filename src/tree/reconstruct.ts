// Adapted from Lichess lila (ui/analyse/src/util.ts — treeReconstruct)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: standalone signature returning the completed root node.
import { completeNode } from './node';
import type { TreeNode, TreeNodeBase } from './types';

export function treeReconstruct(
  parts: TreeNodeBase[],
  variant: VariantKey,
  sidelines?: TreeNode[][],
): TreeNode {
  const completer = completeNode(variant);
  const root = completer(parts[0]);
  let node = root;
  for (let i = 1; i < parts.length; i++) {
    const n = completer(parts[i]);
    const variations = sidelines ? sidelines[i] : [];
    node.children.unshift(n, ...variations);
    node = n;
  }
  return root;
}
