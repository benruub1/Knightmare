// Mainline reconstruction for analysis. Uses the existing PGN importer,
// TreeNode model and Milestone 3 position identity; it never creates a
// second chess implementation or mutates the editable tree.

import { oppositeColor } from '../gameAnalysis';
import parsePgnToTree from '../tree/pgnImport';
import { mainlineNodeList } from '../tree/ops';
import type { TreeNode } from '../tree/types';
import { positionKeyFromFen, type PositionKey } from './positionIdentity';

export type SideToMove = 'w' | 'b';

export interface MainlinePosition {
  ply: number;
  fen: string;
  positionKey: PositionKey;
  stm: SideToMove;
}

export interface MainlineMove {
  ply: number;
  san?: string;
  /** Exact played move, used for occurrence-revision identity. */
  uci?: string;
  color: Color;
  beforePositionKey: PositionKey;
  afterPositionKey: PositionKey;
}

export interface GameMainline {
  startPly: number;
  startColor: Color;
  positions: MainlinePosition[];
  moves: MainlineMove[];
}

const sideToMove = (fen: string): SideToMove => (fen.split(/\s+/)[1] === 'b' ? 'b' : 'w');

export const mainlineFromTree = (root: TreeNode): GameMainline => {
  const nodes = mainlineNodeList(root);
  const startColor = root.pos().unwrap().turn;
  const positions: MainlinePosition[] = nodes.map(node => ({
    ply: node.ply,
    fen: node.fen,
    positionKey: positionKeyFromFen(node.fen),
    stm: sideToMove(node.fen),
  }));
  const moves: MainlineMove[] = nodes.slice(1).map((node, index) => ({
    ply: node.ply,
    ...(node.san ? { san: node.san } : {}),
    ...(node.uci ? { uci: node.uci } : {}),
    color: index % 2 === 0 ? startColor : oppositeColor(startColor),
    beforePositionKey: positions[index]!.positionKey,
    afterPositionKey: positions[index + 1]!.positionKey,
  }));
  return {
    startPly: root.ply,
    startColor,
    positions,
    moves,
  };
};

export const mainlineFromPgn = (pgn: string): GameMainline =>
  mainlineFromTree(parsePgnToTree(pgn).root);
