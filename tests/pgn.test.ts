import assert from 'node:assert/strict';
import { test } from 'node:test';

import parsePgnToTree, { renderPgnError } from '../src/tree/pgnImport';
import { filterPgnForExport, renderFullPgn, renderLinePgn, renderNodesTxt } from '../src/tree/pgnExport';
import { makeTree } from '../src/tree/tree';
import type { TreePath } from '../src/tree/types';

test('round-trips a simple pgn', () => {
  const input = '1. e4 e5 2. Nf3 Nc6 *';
  const { root, initialFen, variant } = parsePgnToTree(input);
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(out.includes('1. e4 e5 2. Nf3 Nc6'));
});

test('renders variations in parentheses', () => {
  const { root, initialFen, variant } = parsePgnToTree('1. e4 e5 (1... c5) 2. Nf3 *');
  const out = renderFullPgn(root, initialFen, variant);
  assert.match(out, /1\. e4 e5 \(1\.\.\. c5\)/);
  assert.ok(out.includes('2. Nf3'));
});

test('renders a non-standard starting position as a FEN tag', () => {
  const { root, initialFen, variant } = parsePgnToTree('[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 *');
  assert.equal(variant, 'standard');
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(out.includes('[FEN "'));
  assert.ok(out.includes('1... e5'));
});

test('initial fen omitted from tags for the standard start', () => {
  const { root, initialFen, variant } = parsePgnToTree('1. e4 *');
  const out = renderFullPgn(root, initialFen, variant);
  assert.ok(!out.includes('[FEN'));
});

const exportSample = [
  '[Event "T"]',
  '[White "Player"]',
  '',
  '1. e4 { [%clk 0:01:00] (mainline note) } e5 (1... c5 { Sicilian } 2. Nf3 (2. Nc3)) 2. Nf3 ; trailing note',
  '2... Nc6 *',
].join('\n');

test('filterPgnForExport keeps everything when all options are on', () => {
  assert.equal(
    filterPgnForExport(exportSample, { gameInfo: true, variations: true, annotations: true }),
    exportSample,
  );
});

test('filterPgnForExport drops game info tag pairs', () => {
  const out = filterPgnForExport(exportSample, {
    gameInfo: false,
    variations: true,
    annotations: true,
  });
  assert.ok(!out.includes('[Event'), out);
  assert.ok(!out.includes('[White'), out);
  assert.ok(out.startsWith('1. e4'), out);
});

test('filterPgnForExport drops variations (RAVs) including nested ones', () => {
  const out = filterPgnForExport(exportSample, {
    gameInfo: true,
    variations: false,
    annotations: true,
  });
  assert.ok(!out.includes('c5'), out);
  assert.ok(!out.includes('Nc3'), out);
  assert.ok(out.includes('2. Nf3'), out);
  // A parenthesized remark inside a mainline comment is not a variation.
  assert.ok(out.includes('(mainline note)'), out);
});

test('filterPgnForExport drops annotations but keeps variations', () => {
  const out = filterPgnForExport(exportSample, {
    gameInfo: true,
    variations: true,
    annotations: false,
  });
  assert.ok(!out.includes('{'), out);
  assert.ok(!out.includes('%clk'), out);
  assert.ok(!out.includes('trailing note'), out);
  assert.ok(out.includes('(1... c5'), out);
  assert.ok(out.includes('2. Nf3'), out);
});

test('filterPgnForExport with everything off leaves bare movetext', () => {
  const out = filterPgnForExport(exportSample, {
    gameInfo: false,
    variations: false,
    annotations: false,
  });
  assert.equal(out, '1. e4 e5 2. Nf3\n2... Nc6 *');
});

test('renderNodesTxt skips empty trees', () => {
  assert.equal(renderNodesTxt({ id: '', ply: 0, fen: '', children: [] }, true), '');
});

test('renderPgnError falls back to the raw message', () => {
  assert.equal(renderPgnError(), 'PGN error: ');
  assert.ok(renderPgnError('some parse failure').includes('some parse failure'));
});

test('illegal move throws a descriptive error', () => {
  assert.throws(() => parsePgnToTree('1. e5 *'), /Can't play e5/);
});

// ---------------------------------------------------------------------------
// Fixture roundtrip suite — Database/Extern.pgn is an optional local fixture
// (42 real games) kept in the git-ignored Database/ directory. Every test here
// locates it via process.cwd() and never writes it; the app itself must never
// treat this directory as storage. CI checkouts do not contain the fixture, so
// these tests skip when it is absent instead of failing the whole suite.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parsePgnGames } from '../src/tree/pgnImport';
import type { TreeNode } from '../src/tree/types';

const FIXTURE = join(process.cwd(), 'Database', 'Extern.pgn');
const FIXTURE_AVAILABLE = existsSync(FIXTURE);

const fixtureTest = (name: string, fn: () => void): void => {
  test(name, FIXTURE_AVAILABLE ? {} : { skip: `fixture not present at ${FIXTURE}` }, fn);
};

const readFixture = (): string => {
  assert.ok(existsSync(FIXTURE), `fixture missing at ${FIXTURE}`);
  return readFileSync(FIXTURE, 'utf8');
};

interface Snap {
  san: string;
  fen: FEN;
  comments: string[];
  glyphs: number[];
  shapes: string[];
  children: Snap[];
}

// Semantic snapshot of a whole tree: mainline + variations (in child order),
// plus every per-node fact M1 promises not to discard.
const snap = (n: TreeNode): Snap => ({
  san: n.san ?? '',
  fen: n.fen,
  comments: (n.comments ?? []).map(c => c.text),
  glyphs: (n.glyphs ?? []).map(g => g.id),
  shapes: (n.shapes ?? [])
    .map(s => `${s.orig}${s.dest ?? ''}:${s.brush ?? 'green'}`)
    .sort(),
  children: n.children.map(snap),
});

const headersOf = (game: Extract<ReturnType<typeof parsePgnGames>[number], { ok: true }>) =>
  [...game.game.headers];

fixtureTest('fixture: all 42 games parse with intact headers', () => {
  const results = parsePgnGames(readFixture());
  assert.equal(results.length, 42, `expected 42 games, got ${results.length}`);
  for (const r of results) {
    assert.ok(r.ok, `game ${r.ok ? r.index : r.index} failed: ${r.ok ? '' : r.error}`);
  }
  const first = results[0];
  assert.ok(first.ok);
  assert.ok(headersOf(first).some(([k]) => k === 'Event'), 'source Event header preserved');
});

fixtureTest('fixture: every game round trips headers, outcome, and tree semantics', () => {
  const before = readFixture();
  const results = parsePgnGames(before);
  assert.equal(results.length, 42);

  results.forEach((r, i) => {
    assert.ok(r.ok, `game ${i} failed to convert: ${r.ok ? '' : r.error}`);
    if (!r.ok) return;
    const first = r.game;
    const exported = renderFullPgn(first.root, first.initialFen, first.variant, first.headers);
    const again = parsePgnToTree(exported);

    assert.deepEqual(
      [...again.headers],
      first.headers,
      `game ${i}: headers lost or reordered`,
    );
    const result = first.headers.find(([k]) => k === 'Result')?.[1] ?? '*';
    assert.ok(exported.endsWith(result), `game ${i}: outcome '${result}' missing from ${JSON.stringify(exported.slice(-40))}`);
    assert.equal(again.variant, first.variant, `game ${i}: variant changed`);
    assert.equal(again.initialFen, first.initialFen, `game ${i}: initial fen changed`);
    assert.deepEqual(snap(again.root), snap(first.root), `game ${i}: tree semantics changed`);
  });

  assert.equal(readFixture(), before, 'fixture must not be modified by tests');
});

fixtureTest('fixture: comments, %eval, glyphs, and board shapes survive the round trip', () => {
  const results = parsePgnGames(readFixture());
  assert.equal(results.length, 42);

  let evalComments = 0;
  let glyphs = 0;
  let shapes = 0;
  let comments = 0;
  for (const r of results) {
    assert.ok(r.ok);
    if (!r.ok) continue;
    const walk = (n: TreeNode): void => {
      for (const c of n.comments ?? []) {
        comments += 1;
        if (c.text.includes('%eval')) evalComments += 1;
      }
      glyphs += (n.glyphs ?? []).length;
      shapes += (n.shapes ?? []).length;
      n.children.forEach(walk);
    };
    walk(r.game.root);
  }

  assert.ok(comments > 2000, `expected >2000 comments, got ${comments}`);
  assert.ok(evalComments > 1000, `expected >1000 %eval comments, got ${evalComments}`);
  assert.ok(glyphs > 300, `expected >300 glyphs, got ${glyphs}`);
  assert.ok(shapes > 0, 'expected board shapes from %cal/%csl directives');
});

test('an illegal game in a multi-game file does not affect its neighbours', () => {
  const pgn = [
    '[Event "ok1"]',
    '',
    '1. e4 e5 *',
    '',
    '[Event "broken"]',
    '',
    '1. e4 e5 2. Nf7 *',
    '',
    '[Event "ok2"]',
    '',
    '1. d4 d5 *',
    '',
  ].join('\n');
  const results = parsePgnGames(pgn);
  assert.equal(results.length, 3);
  assert.ok(results[0].ok, results[0].ok ? '' : results[0].error);
  assert.equal(results[1].ok, false, 'illegal game must fail');
  if (!results[1].ok) {
    assert.ok(results[1].error.includes('Nf7'), `unexpected error: ${results[1].error}`);
    assert.deepEqual(results[1].headers.find(([k]) => k === 'Event'), ['Event', 'broken']);
  }
  assert.ok(results[2].ok, results[2].ok ? '' : results[2].error);
  if (results[0].ok && results[2].ok) {
    assert.equal(results[0].game.root.children[0]?.san, 'e4');
    assert.equal(results[2].game.root.children[0]?.san, 'd4');
  }
});

// ---------------------------------------------------------------------------
// renderLinePgn — raw movetext for the move-tree context menu's copy action
// (lila's renderNodesPgn): root→clicked chain plus that node's continuation,
// raw (no { comments }, no $N nags, no result), sub-variations only when
// copying a variation, setup tags only for non-standard positions.
// ---------------------------------------------------------------------------

const LINE_PGN = '1. e4 e5 (1... c5 2. Nf3 (2. d4 d5 (2... e5)) d6) 2. Nf3 Nc6 *';

const pathOf = (root: TreeNode, sans: string[]): TreePath => {
  let path = '';
  let node = root;
  for (const san of sans) {
    const child = node.children.find(c => c.san === san);
    assert.ok(child, `pathOf: missing ${san}`);
    path += child.id;
    node = child;
  }
  return path;
};

test('renderLinePgn copies the full main line raw from any mainline point', () => {
  const parsed = parsePgnToTree(LINE_PGN);
  const tree = makeTree(parsed.root);
  const fromRoot = renderLinePgn(tree.getNodeList(''), false, parsed.initialFen, parsed.variant);
  assert.equal(fromRoot, '1. e4 e5 2. Nf3 Nc6');
  assert.ok(!fromRoot.includes('('), 'main-line copy must exclude sub-variations');
  // …and from a mid-line node the chain plus continuation is the same line
  const mid = pathOf(parsed.root, ['e4', 'e5']);
  assert.equal(
    renderLinePgn(tree.getNodeList(mid), false, parsed.initialFen, parsed.variant),
    '1. e4 e5 2. Nf3 Nc6',
  );
});

test('renderLinePgn copies a variation chain with its sub-variations', () => {
  const parsed = parsePgnToTree(LINE_PGN);
  const tree = makeTree(parsed.root);
  const d4 = pathOf(parsed.root, ['e4', 'c5', 'd4']);
  assert.equal(
    renderLinePgn(tree.getNodeList(d4), true, parsed.initialFen, parsed.variant),
    '1. e4 c5 2. d4 d5 (2... e5)',
  );
  // without sub-variations the chain flattens to just the sideline moves
  assert.equal(
    renderLinePgn(tree.getNodeList(d4), false, parsed.initialFen, parsed.variant),
    '1. e4 c5 2. d4 d5',
  );
});

test('renderLinePgn strips comments and glyphs (raw movetext)', () => {
  const parsed = parsePgnToTree('1. e4 { a note } e5 2. Nf3 { another } $1 *');
  const tree = makeTree(parsed.root);
  const out = renderLinePgn(tree.getNodeList(''), false, parsed.initialFen, parsed.variant);
  assert.equal(out, '1. e4 e5 2. Nf3');
  assert.ok(!out.includes('{') && !out.includes('}'), 'no comment braces in a raw copy');
  assert.ok(!out.includes('$'), 'no NAGs in a raw copy');
});

test('renderLinePgn tags only non-standard setups', () => {
  const fromPos = parsePgnToTree(
    '[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n\n1... e5 2. Nf3 *',
  );
  const tree = makeTree(fromPos.root);
  const path = pathOf(fromPos.root, ['e5', 'Nf3']);
  const tagged = renderLinePgn(tree.getNodeList(path), false, fromPos.initialFen, fromPos.variant);
  assert.equal(
    tagged,
    '[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]\n' +
      '[SetUp "1"]\n1... e5 2. Nf3',
  );
  // non-standard variant gets its own tag…
  const koth = parsePgnToTree('[Variant "King of the Hill"]\n\n1. e4 e5 *');
  assert.equal(koth.variant, 'kingOfTheHill');
  const kothTree = makeTree(koth.root);
  assert.equal(
    renderLinePgn(kothTree.getNodeList(''), false, koth.initialFen, koth.variant),
    '[Variant "kingOfTheHill"]\n1. e4 e5',
  );
  // …while the standard start stays bare
  const std = parsePgnToTree('1. e4 *');
  const stdOut = renderLinePgn(
    makeTree(std.root).getNodeList(''),
    false,
    std.initialFen,
    std.variant,
  );
  assert.equal(stdOut, '1. e4');
});

test('renderLinePgn renders an empty tree as empty movetext', () => {
  const parsed = parsePgnToTree('1. e4 *');
  assert.equal(
    renderLinePgn(
      [{ id: '', ply: 0, fen: parsed.initialFen, children: [] }],
      false,
      parsed.initialFen,
      'standard',
    ),
    '',
  );
});
