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

/** Which parts of a PGN the export includes. All default on in the UI. */
export interface PgnExportOptions {
  /** Tag pairs (game info), e.g. `[White "Player"]`. */
  gameInfo: boolean;
  /** Recursive annotation variations (RAVs), e.g. `(1... c5)`. */
  variations: boolean;
  /** `{ … }` comments (eval/clock/symbols) and `;` line comments. */
  annotations: boolean;
}

const splitTagSection = (pgn: string): { prefix: string; movetext: string } => {
  const lines = pgn.split('\n');
  let end = 0;
  while (end < lines.length && lines[end]!.trim().startsWith('[')) end += 1;
  if (end === 0) return { prefix: '', movetext: pgn };
  if (lines[end]?.trim() === '') end += 1;
  return {
    prefix: lines.slice(0, end).join('\n'),
    movetext: lines.slice(end).join('\n'),
  };
};

/**
 * Remove the selected parts from a rendered PGN string for export.
 *
 * Tag pairs are only ever the leading section, so game-info removal is a
 * line cut. Movetext is scanned with comments as units: parentheses inside
 * `{ … }` comments never affect variation matching, and dropping a segment
 * also drops one preceding space so no double spaces remain.
 */
export function filterPgnForExport(pgn: string, options: PgnExportOptions): string {
  const { prefix, movetext } = splitTagSection(pgn);
  let body = movetext;
  if (!options.variations || !options.annotations) {
    let out = '';
    let i = 0;
    const dropPrecedingSpace = (): void => {
      if (out.endsWith(' ')) out = out.slice(0, -1);
    };
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === '{' || ch === ';') {
        const end =
          ch === '{'
            ? (() => {
                const close = body.indexOf('}', i + 1);
                return close === -1 ? body.length : close + 1;
              })()
            : (() => {
                const newline = body.indexOf('\n', i);
                return newline === -1 ? body.length : newline;
              })();
        if (options.annotations) out += body.slice(i, end);
        else dropPrecedingSpace();
        i = end;
        continue;
      }
      if (ch === '(' && !options.variations) {
        let depth = 0;
        let j = i;
        while (j < body.length) {
          const inner = body[j]!;
          if (inner === '{') {
            const close = body.indexOf('}', j + 1);
            j = close === -1 ? body.length : close + 1;
            continue;
          }
          if (inner === '(') depth += 1;
          else if (inner === ')') {
            depth -= 1;
            if (depth === 0) {
              j += 1;
              break;
            }
          }
          j += 1;
        }
        dropPrecedingSpace();
        i = j;
        continue;
      }
      out += ch;
      i += 1;
    }
    body = out
      .replace(/ {2,}/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .trim();
  }
  const head = options.gameInfo ? prefix : '';
  return (head ? `${head}\n${body}` : body).trim();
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
