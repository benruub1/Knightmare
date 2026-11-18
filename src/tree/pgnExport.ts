// Adapted from Lichess lila (ui/lib/src/game/nodePGN.ts + ui/analyse/src/pgnExport.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: header/result serialization and movetext assembly delegated
// to chessops' makePgn() (tag escaping, ply prefixes, variation state
// machine, $N nags, and the outcome token); this module now maps the
// Knightmare tree (comments/glyphs/shapes) onto chessops PgnNodeData.
// The hand-rolled renderNodesTxt() remains for callers that need bare
// movetext without headers.
import { parseSquare, type SquareName } from 'chessops';
import { INITIAL_FEN } from 'chessops/fen';
import {
  ChildNode,
  makeComment,
  makePgn,
  Node,
  type CommentShape,
  type Game,
  type PgnNodeData,
} from 'chessops/pgn';

import { glyphsToNags } from './glyphs';
import type { Shape, TreeNodeLite } from './types';

const fixCrazySan = (san: string): string => san;

export const plyPrefix = (node: TreeNodeLite): string =>
  `${Math.floor((node.ply + 1) / 2)}${node.ply % 2 === 1 ? '. ' : '... '}`;

// Rendered by the node's parent frame, right after the node's SAN (a PGN
// comment sits in the same text region whether written before or after the
// move it follows in tree order).
export const renderComments = (node: TreeNodeLite): string =>
  (node.comments ?? []).map(c => ` { ${c.text} }`).join('');

export function renderNodesTxt(
  node: TreeNodeLite,
  forcePly: boolean,
  includeVariations = true,
  includeComments = true,
): string {
  const first = node.children[0];
  if (!first || (!includeVariations && first.forceVariation)) return '';

  let s = '';
  if (forcePly || first.ply % 2 === 1) s += plyPrefix(first);
  s += fixCrazySan(first.san!) + (includeComments ? renderComments(first) : '');

  let variationEnded = false;
  if (includeVariations) {
    for (let i = 1; i < node.children.length; i++) {
      const child = node.children[i];
      s += ` (${plyPrefix(child)}${fixCrazySan(child.san!)}${includeComments ? renderComments(child) : ''}`;
      const variation = renderNodesTxt(child, false, includeVariations, includeComments);
      if (variation) s += ' ' + variation;
      s += ')';
      variationEnded = true;
    }
  }

  const mainline = renderNodesTxt(first, variationEnded, includeVariations, includeComments);
  if (mainline) s += ' ' + mainline;

  return s;
}

const toCommentShapes = (shapes: readonly Shape[]): CommentShape[] =>
  shapes.map(shape => {
    const from = parseSquare(shape.orig as SquareName);
    const to = shape.dest ? parseSquare(shape.dest as SquareName) : from;
    return { color: shape.brush ?? 'green', from, to };
  });

// One tree node -> chessops move-node data. Board shapes ride along as an
// extra comment ({ [%csl …] [%cal …] }), mirroring how they are parsed.
const toPgnNode = (node: TreeNodeLite): ChildNode<PgnNodeData> => {
  const data: PgnNodeData = { san: fixCrazySan(node.san!) };
  const comments = (node.comments ?? []).map(comment => comment.text);
  const shapes = node.shapes ?? [];
  if (shapes.length) comments.push(makeComment({ shapes: toCommentShapes(shapes) }));
  if (comments.length) data.comments = comments;
  const nags = glyphsToNags(node.glyphs);
  if (nags.length) data.nags = nags;
  const pgnNode = new ChildNode(data);
  for (const child of node.children) pgnNode.children.push(toPgnNode(child));
  return pgnNode;
};

// chessops' makePgn space-joins every token, so variation delimiters come out
// as "( " and " )". Compact them to the conventional "(3. d4" / "Nxd4)" form
// the fixture and lila use — comment regions ({ … }) are scanned as units
// (safeComment() strips '}' from text, so brace depth is unambiguous) and
// never touched, since comment texts may legitimately contain parens.
const compactVariationParens = (pgn: string): string => {
  let out = '';
  let depth = 0;
  for (let i = 0; i < pgn.length; i++) {
    const ch = pgn[i]!;
    if (depth > 0) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      out += ch;
      continue;
    }
    if (ch === '{') {
      depth = 1;
      out += ch;
    } else if (ch === '(' && pgn[i + 1] === ' ') {
      out += '(';
      i += 1;
    } else if (ch === ')' && pgn[i - 1] === ' ' && out.endsWith(' ')) {
      out = `${out.slice(0, -1)})`;
    } else {
      out += ch;
    }
  }
  return out;
};

// headers: the game's parsed tag list (in source order). When omitted the
// export is bare movetext plus whatever setup tags the derived position
// needs — result/outcome still emitted by makePgn (defaults to '*').
export function renderFullPgn(
  root: TreeNodeLite,
  initialFen: FEN,
  variant: VariantKey,
  headers?: ReadonlyArray<[string, string]>,
): string {
  const tags = new Map<string, string>(headers);
  // Derived setup tags; a FEN tag from the source (via headers) wins.
  if (initialFen && initialFen !== INITIAL_FEN && !tags.has('FEN')) {
    tags.set('FEN', initialFen);
    tags.set('SetUp', '1');
  }
  if (variant !== 'standard' && !tags.has('Variant')) tags.set('Variant', variant);
  const game: Game<PgnNodeData> = { headers: tags, moves: new Node<PgnNodeData>() };
  game.moves.children = root.children.map(child => toPgnNode(child));
  const rootTexts = (root.comments ?? []).map(comment => comment.text);
  if (root.shapes?.length) rootTexts.push(makeComment({ shapes: toCommentShapes(root.shapes) }));
  if (rootTexts.length) game.comments = rootTexts;
  return compactVariationParens(makePgn(game)).replace(/\n$/, '');
}

// Raw movetext for the "copy line PGN" context-menu actions — lila's
// renderNodesPgn: the SAN chain from the root to the clicked node plus that
// node's continuation, with sub-variations only when copying a variation.
// Deliberately raw: no { comments }, no NAGs, no result — just moves (plus
// setup tags so a non-standard position re-imports).
export function renderLinePgn(
  nodeList: readonly TreeNodeLite[],
  includeSubVariations: boolean,
  initialFen: FEN,
  variant: VariantKey,
): string {
  const chain = nodeList.filter(n => n.san);
  let movetext = '';
  if (chain.length > 0) {
    const first = chain[0]!;
    movetext += plyPrefix(first) + first.san + ' ';
    for (let i = 1; i < chain.length; i++) {
      const n = chain[i]!;
      if (n.ply % 2 === 1) movetext += `${Math.floor((n.ply + 1) / 2)}. `;
      movetext += `${n.san} `;
    }
  }
  const last = nodeList[nodeList.length - 1];
  if (last) movetext += renderNodesTxt(last, chain.length === 0, includeSubVariations, false);

  const tags: string[] = [];
  if (initialFen && initialFen !== INITIAL_FEN) {
    tags.push(`[FEN "${initialFen}"]`, '[SetUp "1"]');
  }
  if (variant !== 'standard') tags.push(`[Variant "${variant}"]`);
  const text = movetext.replace(/\s+/g, ' ').trim();
  return tags.length > 0 ? `${tags.join('\n')}\n${text}` : text;
}
