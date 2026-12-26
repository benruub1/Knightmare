// Adapted from Lichess lila (ui/analyse/src/pgnImport.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: returns the parsed headers alongside the tree (lila gets
// game metadata from its server envelope); reads comments from every place
// chessops puts them (game comments, leading comments, trailing comments);
// converts NAGs to glyphs and %cal/%csl directives to per-node shapes;
// parsePgnGames() exposes every game of a multi-game file with per-game
// error isolation. Headers are parsed with emptyHeaders() so only tags
// present in the source are preserved.
import { makeSquare, makeUci } from 'chessops';
import { IllegalSetup, type Position } from 'chessops/chess';
import { lichessVariant } from 'chessops/compat';
import { makeFen, INITIAL_FEN } from 'chessops/fen';
import {
  emptyHeaders,
  parseComment,
  parsePgn,
  startingPosition,
  type ChildNode,
  type Game,
  type PgnNodeData,
} from 'chessops/pgn';
import { makeSanAndPlay, parseSan } from 'chessops/san';

import { completeNode } from './node';
import { nagsToGlyphs } from './glyphs';
import { treeReconstruct } from './reconstruct';
import type { Shape, TreeComment, TreeNode } from './types';

export interface ParsedPgn {
  root: TreeNode;
  initialFen: FEN;
  variant: VariantKey;
  headers: Array<[string, string]>;
}

export type GameParseResult =
  | { ok: true; index: number; game: ParsedPgn }
  | { ok: false; index: number; error: string; headers: Array<[string, string]> };

type CommentFactory = (texts: string[]) => TreeComment[];

/**
 * The game-level comment represented by a parsed PGN or analysis session:
 * leading root brace comments first (just as the backend extractor does),
 * falling back to a case-insensitive `[comments "…"]` / `[comment "…"]`
 * header. Empty/shape-only comments yield null.
 */
export const gameCommentFromTree = (
  root: Pick<TreeNode, 'comments'>,
  headers: ReadonlyArray<readonly [string, string]>,
): string | null => {
  const texts = (root.comments ?? [])
    .map(comment => comment.text.trim())
    .filter(Boolean);
  if (texts.length) return texts.join('\n');
  for (const [key, value] of headers) {
    const lowered = key.toLowerCase();
    if (lowered !== 'comments' && lowered !== 'comment') continue;
    const text = value.trim();
    if (text) return text;
  }
  return null;
};

// The exact shape-directive grammar chessops' parseComment() accepts
// (colors G/R/Y/B, one or more square or arrow specs). Anything else
// (e.g. %eval, unknown directives) is left untouched in the comment text.
const SHAPE_DIRECTIVE =
  /\s?\[%(?:csl|cal)\s[RGYB][a-h][1-8](?:[a-h][1-8])?(?:,[RGYB][a-h][1-8](?:[a-h][1-8])?)*\]\s?/g;

interface ReadComments {
  comments: TreeComment[];
  shapes: Shape[];
}

// Split raw comment strings into visible text (shape directives removed and
// trimmed; %eval and other directives preserved verbatim) plus structured
// shapes for the board. Comments that end up empty contribute no entry.
const readComments = (texts: readonly string[], mkComments: CommentFactory): ReadComments => {
  const shapes: Shape[] = [];
  const kept: string[] = [];
  for (const raw of texts) {
    for (const shape of parseComment(raw).shapes) {
      const orig = makeSquare(shape.from);
      const converted: Shape = { orig, brush: shape.color };
      if (shape.to !== shape.from) converted.dest = makeSquare(shape.to);
      shapes.push(converted);
    }
    const text = raw.replace(SHAPE_DIRECTIVE, ' ').trim();
    if (text) kept.push(text);
  }
  return { comments: mkComments(kept), shapes };
};

const readNode = (
  variant: VariantKey,
  node: ChildNode<PgnNodeData>,
  pos: Position,
  ply: Ply,
  mkComments: CommentFactory,
  withChildren = true,
): TreeNode => {
  const move = parseSan(pos, node.data.san);
  if (!move) throw new Error(`Can't play ${node.data.san} at move ${Math.ceil(ply / 2)}, ply ${ply}`);
  // Comments in text order: leading comments (written before this move's SAN,
  // e.g. at the start of a variation) followed by trailing ones.
  const { comments, shapes } = readComments(
    [...(node.data.startingComments ?? []), ...(node.data.comments ?? [])],
    mkComments,
  );
  return completeNode(variant)({
    ply,
    san: makeSanAndPlay(pos, move),
    fen: makeFen(pos.toSetup()),
    uci: makeUci(move),
    children: withChildren
      ? node.children.map(child => readNode(variant, child, pos.clone(), ply + 1, mkComments))
      : [],
    ...(comments.length ? { comments } : {}),
    ...(shapes.length ? { shapes } : {}),
    ...(node.data.nags?.length ? { glyphs: nagsToGlyphs(node.data.nags) } : {}),
  });
};

const gameToParsed = (game: Game<PgnNodeData>): ParsedPgn => {
  const start = startingPosition(game.headers).unwrap();
  const fen = makeFen(start.toSetup());
  const variant: VariantKey = lichessVariant(start.rules);
  const initialPly = (start.toSetup().fullmoves - 1) * 2 + (start.turn === 'white' ? 0 : 1);
  let commentSeq = 0;
  const mkComments: CommentFactory = texts =>
    texts.map(text => ({ id: `c${commentSeq++}`, by: 'pgn', text }));
  // Comments written before the first move live on the game itself in
  // chessops; they belong to the tree root.
  const rootComments = readComments(game.comments ?? [], mkComments);
  const treeParts: TreeNode[] = [
    completeNode(variant)({
      id: '',
      ply: initialPly,
      fen,
      children: [],
      ...(rootComments.comments.length ? { comments: rootComments.comments } : {}),
      ...(rootComments.shapes.length ? { shapes: rootComments.shapes } : {}),
    }),
  ];
  let tree = game.moves;
  const pos = start;
  const sidelines: TreeNode[][] = [[]];
  let index = 0;
  while (tree.children.length) {
    const [mainline, ...variations] = tree.children;
    const ply = initialPly + index + 1;
    sidelines.push(variations.map(variation => readNode(variant, variation, pos.clone(), ply, mkComments)));
    treeParts.push(readNode(variant, mainline, pos, ply, mkComments, false));
    tree = mainline;
    index += 1;
  }
  return {
    root: treeReconstruct(treeParts, variant, sidelines),
    initialFen: fen === INITIAL_FEN ? INITIAL_FEN : fen,
    variant,
    headers: [...game.headers],
  };
};

export default function parsePgnToTree(pgn: string): ParsedPgn {
  const games = parsePgn(pgn, emptyHeaders);
  if (!games.length) throw new Error('no game found in PGN');
  return gameToParsed(games[0]);
}

// Every game of a multi-game file. Games that fail to convert (illegal move
// positions, broken setups) are reported per game; other games are unaffected.
export const parsePgnGames = (pgn: string): GameParseResult[] => {
  const games = parsePgn(pgn, emptyHeaders);
  if (!games.length) return [{ ok: false, index: 0, error: 'no game found in PGN', headers: [] }];
  return games.map((game, index) => {
    try {
      return { ok: true, index, game: gameToParsed(game) };
    } catch (e) {
      return {
        ok: false,
        index,
        error: (e as { message?: string })?.message ?? String(e),
        headers: [...game.headers],
      };
    }
  });
};

const illegalSetupMessages: Record<string, string> = {
  [IllegalSetup.Empty]: 'empty board',
  [IllegalSetup.OppositeCheck]: 'king in check',
  [IllegalSetup.PawnsOnBackrank]: 'pawns on back rank',
  [IllegalSetup.Kings]: 'king(s) missing',
  [IllegalSetup.Variant]: 'invalid Variant header',
};

export const renderPgnError = (error = '') => `PGN error: ${illegalSetupMessages[error] ?? error}`;
