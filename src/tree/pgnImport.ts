// Adapted from Lichess lila (ui/analyse/src/pgnImport.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: returns {root, initialFen, variant} instead of the lila
// AnalyseData envelope; game/player metadata dropped.
import { makeUci } from 'chessops';
import { IllegalSetup, type Position } from 'chessops/chess';
import { lichessVariant } from 'chessops/compat';
import { makeFen, INITIAL_FEN } from 'chessops/fen';
import { parsePgn, startingPosition, type ChildNode, type PgnNodeData } from 'chessops/pgn';
import { makeSanAndPlay, parseSan } from 'chessops/san';

import { completeNode } from './node';
import { treeReconstruct } from './reconstruct';
import type { TreeNode } from './types';

export interface ParsedPgn {
  root: TreeNode;
  initialFen: FEN;
  variant: VariantKey;
}

const readNode = (
  variant: VariantKey,
  node: ChildNode<PgnNodeData>,
  pos: Position,
  ply: Ply,
  withChildren = true,
): TreeNode => {
  const move = parseSan(pos, node.data.san);
  if (!move) throw new Error(`Can't play ${node.data.san} at move ${Math.ceil(ply / 2)}, ply ${ply}`);
  return completeNode(variant)({
    ply,
    san: makeSanAndPlay(pos, move),
    fen: makeFen(pos.toSetup()),
    uci: makeUci(move),
    children: withChildren ? node.children.map(child => readNode(variant, child, pos.clone(), ply + 1)) : [],
  });
};

export default function parsePgnToTree(pgn: string): ParsedPgn {
  const game = parsePgn(pgn)[0];
  const start = startingPosition(game.headers).unwrap();
  const fen = makeFen(start.toSetup());
  const variant: VariantKey = lichessVariant(start.rules);
  const initialPly = (start.toSetup().fullmoves - 1) * 2 + (start.turn === 'white' ? 0 : 1);
  const treeParts: TreeNode[] = [
    completeNode(variant)({
      id: '',
      ply: initialPly,
      fen,
      children: [],
    }),
  ];
  let tree = game.moves;
  const pos = start;
  const sidelines: TreeNode[][] = [[]];
  let index = 0;
  while (tree.children.length) {
    const [mainline, ...variations] = tree.children;
    const ply = initialPly + index + 1;
    sidelines.push(variations.map(variation => readNode(variant, variation, pos.clone(), ply)));
    treeParts.push(readNode(variant, mainline, pos, ply, false));
    tree = mainline;
    index += 1;
  }
  return {
    root: treeReconstruct(treeParts, variant, sidelines),
    initialFen: fen === INITIAL_FEN ? INITIAL_FEN : fen,
    variant,
  };
}

const illegalSetupMessages: Record<string, string> = {
  [IllegalSetup.Empty]: 'empty board',
  [IllegalSetup.OppositeCheck]: 'king in check',
  [IllegalSetup.PawnsOnBackrank]: 'pawns on back rank',
  [IllegalSetup.Kings]: 'king(s) missing',
  [IllegalSetup.Variant]: 'invalid Variant header',
};

export const renderPgnError = (error = '') => `PGN error: ${illegalSetupMessages[error] ?? error}`;
