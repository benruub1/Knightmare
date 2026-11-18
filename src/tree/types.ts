// Adapted from Lichess lila (ui/lib/src/tree/types.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: none of substance; trimmed unused puzzle fields only.
import type { Result } from '@badrap/result';
import type { Outcome, Position } from 'chessops';

export type TreeNodeId = string;
export type TreePath = string;

interface ClientEvalBase extends EvalScore {
  bestmove?: Uci | '(none)';
  ponder?: Uci;
  fen: FEN;
  depth: number;
  nodes: number;
  pvs: PvData[];
}
export interface CloudEval extends ClientEvalBase {
  cloud: true;
  millis?: undefined;
  engineId?: string;
}
export interface LocalEval extends ClientEvalBase {
  cloud?: false;
  millis: number;
  engineId: string;
}
export type ClientEval = CloudEval | LocalEval;

export interface ServerEval extends EvalScore {
  best?: Uci | '(none)';
  fen: FEN;
  knodes: number;
  depth: number;
  pvs: PvDataServer[];
}

export interface PvDataServer extends EvalScore {
  moves: string;
}

export interface PvData extends EvalScore {
  moves: string[];
}

export interface TablebaseHit {
  winner?: Color;
  best?: Uci;
}

export interface TreeNodeBase {
  id?: TreeNodeId;
  children?: TreeNodeBase[];
  ply: Ply;
  uci?: Uci;
  fen: FEN;
  comments?: TreeComment[];
  threat?: LocalEval;
  ceval?: ClientEval;
  eval?: ServerEval;
  tbhit?: TablebaseHit | null;
  glyphs?: Glyph[];
  clock?: Clock;
  parentClock?: Clock;
  forceVariation?: boolean;
  shapes?: Shape[];
  comp?: boolean;
  san?: string;
  threefold?: boolean;
  crazy?: NodeCrazy;
  collapsed?: boolean;
  pos?: () => PositionResult; // precomputed
  dests?: () => Dests;
  drops?: () => Key[] | undefined;
  check?: () => boolean;
  outcome?: () => Outcome | undefined;
}

// eval score, as used across lila (cp or mate)
interface EvalScore {
  cp?: number;
  mate?: number;
}

type TreeNodeFunctionProps<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: any) => any ? K : never;
}[keyof T];

export interface TreeNodeLite extends Omit<TreeNodeBase, TreeNodeFunctionProps<TreeNodeBase>> {
  id: TreeNodeId;
  children: TreeNodeLite[];
}

export type PositionResult = Result<Position>;

export interface TreeNode extends TreeNodeLite {
  children: TreeNode[];
  pos: () => PositionResult;
  dests: () => Dests;
  drops: () => Key[] | undefined;
  check: () => boolean;
  outcome: () => Outcome | undefined;
}

export interface NodeCrazy {
  pockets: [CrazyPocket, CrazyPocket];
}

export type CrazyPocket = Record<Exclude<Role, 'king'>, number>;

export interface TreeComment {
  id: string;
  by:
    | string
    | {
        id: string;
        name: string;
      };
  text: string;
  comp?: boolean;
}

export type GlyphId = number;

export interface Glyph {
  id: GlyphId;
  comp?: boolean;
  name: string;
  symbol: string;
}

export type Clock = number;

// PGN-encoded annotations only survive in four colors (%cal/%csl letter codes
// G/R/Y/B), which match chessground's drawing brush palette exactly.
export type ShapeBrush = 'green' | 'red' | 'blue' | 'yellow';

export interface Shape {
  orig: Key;
  dest?: Key;
  brush?: ShapeBrush;
}
