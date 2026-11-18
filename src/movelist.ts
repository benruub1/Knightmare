// Simplified move-list view, in the spirit of lila's
// ui/analyse/src/treeView (inline mode): mainline moves with variations in
// parentheses on indented lines; click to jump. Plain DOM, no snabbdom.
// Sidelines are rendered recursively at any nesting depth: a sideline's own
// alternatives become further indented lines branching from it.
import type { App } from './app';
import { openMoveContextMenu } from './contextMenu';
import { GLYPH_CLASS } from './tree/glyphs';
import type { GameAnalysisResult, MoveAnalysis, MoveClassification } from './gameAnalysis';
import type { TreeNode, TreePath } from './tree/types';

export function renderMoveList(el: HTMLElement, app: App, analysis?: GameAnalysisResult): void {
  const previousScrollTop = typeof el.scrollTop === 'number' ? el.scrollTop : 0;
  const canMeasure = typeof el.scrollHeight === 'number' && typeof el.clientHeight === 'number';
  const wasAtBottom =
    canMeasure && el.scrollHeight > el.clientHeight &&
    el.scrollHeight - el.clientHeight - previousScrollTop <= 2;
  const previousActive = findActiveMove(el);
  const previousActivePath = previousActive?.dataset.path;

  el.innerHTML = '';
  const linesEl = document.createElement('div');
  linesEl.className = 'tview2';
  const moves = new Map(analysis?.moves.map(move => [move.ply, move]) ?? []);
  renderSegment(linesEl, app.tree.root, '', app, 0, moves);
  el.appendChild(linesEl);

  // Follow a growing line when the user is already at the bottom; otherwise
  // make sure a newly selected move (mainline or sideline) is visible.
  const active = findActiveMove(el);
  const activePath = active?.dataset.path;
  if (wasAtBottom) {
    el.scrollTop = el.scrollHeight;
  } else if (active && activePath !== previousActivePath) {
    active.scrollIntoView?.({ block: 'nearest' });
  } else if (typeof el.scrollTop === 'number') {
    el.scrollTop = previousScrollTop;
  }
}

const findActiveMove = (el: HTMLElement): HTMLElement | undefined => {
  if (typeof el.querySelectorAll !== 'function') return undefined;
  return [...el.querySelectorAll<HTMLElement>('move')].find(move => move.classList.contains('active'));
};

// Renders the children[0] chain starting at `node` (one segment), plus every
// sideline encountered along the way. `depth` is the variation nesting level
// of the segment being rendered (0 = main line). `seedLine`, when given, is a
// pre-opened variation line already containing "(<first sideline move>" that
// the segment continues on; otherwise a fresh line is created.
// Returns the line where the segment's last rendered content lives (the last
// move's line, or the last nested-sideline line when the segment ends with a
// sideline), so the caller can close its parenthesis there.
function renderSegment(
  linesEl: HTMLElement,
  node: TreeNode,
  path: TreePath,
  app: App,
  depth: number,
  moves: Map<number, MoveAnalysis>,
  seedLine?: HTMLElement,
): HTMLElement {
  let lineEl = seedLine ?? newLine(linesEl, depth);
  let lastLine = lineEl;
  let current = node;
  let currentPath = path;
  while (current.children[0]) {
    const main = current.children[0];
    const mainPath = currentPath + main.id;

    if (main.ply % 2 === 1) {
      // white move: on the main line it begins a numbered line; inside a
      // variation it continues the variation's line inline
      if (depth === 0 && lineEl.childElementCount > 0) lineEl = newLine(linesEl, depth);
      if (lineEl.childElementCount > 0) lineEl.appendChild(document.createTextNode(' '));
      appendIndex(lineEl, main.ply);
    } else if (lineEl.childElementCount === 0) {
      // black move starting a line without a preceding white move
      appendIndex(lineEl, main.ply);
    } else {
      lineEl.appendChild(document.createTextNode(' '));
    }
    lineEl.appendChild(
      moveEl(main, mainPath, app, depth === 0 ? moves.get(main.ply) : undefined),
    );
    appendComments(lineEl, main);
    lastLine = lineEl;

    // sidelines of `current` are alternatives to `main`, written after it
    const sidelines = current.children.slice(1);
    for (const sideline of sidelines) {
      const sidelinePath = currentPath + sideline.id;
      const varEl = newLine(linesEl, depth + 1);
      // moves hidden by a collapsed view, counted along the sideline's own
      // mainline; 0 means there is no body worth collapsing
      const rest = chainLength(sideline) - 1;
      if (rest > 0) varEl.appendChild(discloseEl(sidelinePath, !!sideline.collapsed, app));
      varEl.appendChild(document.createTextNode('('));
      appendIndex(varEl, sideline.ply);
      varEl.appendChild(moveEl(sideline, sidelinePath, app));
      appendComments(varEl, sideline);
      if (rest > 0 && sideline.collapsed) {
        // compact form: keep the first move (navigable) and show what's hidden
        varEl.appendChild(document.createTextNode(`… +${rest})`));
        lastLine = varEl;
      } else {
        lastLine = renderSegment(linesEl, sideline, sidelinePath, app, depth + 1, moves, varEl);
        lastLine.appendChild(document.createTextNode(')'));
      }
    }

    // mainline moves after a sideline go on a fresh line
    if (sidelines.length > 0 && main.children[0]) lineEl = newLine(linesEl, depth);

    current = main;
    currentPath = mainPath;
  }
  return lastLine;
}

function newLine(parent: HTMLElement, depth: number): HTMLElement {
  const el = document.createElement('div');
  el.className = 'line';
  if (depth > 0) {
    el.classList.add('variation');
    el.dataset.depth = String(depth);
    el.style.marginLeft = `${depth * 1.15}em`;
  }
  parent.appendChild(el);
  return el;
}

// Number of moves along a node's own mainline, including itself.
function chainLength(node: TreeNode): number {
  let n = 1;
  let cur = node;
  while (cur.children[0]) {
    n += 1;
    cur = cur.children[0];
  }
  return n;
}

// Unobtrusive per-variation collapse control (display state lives on the
// sideline node itself, so nested branches are independent by construction).
function discloseEl(path: TreePath, collapsed: boolean, app: App): HTMLElement {
  const el = document.createElement('span');
  el.className = 'disclose';
  el.textContent = collapsed ? '▸' : '▾';
  el.setAttribute('aria-label', collapsed ? 'Expand variation' : 'Collapse variation');
  el.addEventListener('pointerup', e => {
    e.preventDefault();
    e.stopPropagation();
    app.userToggleCollapse(path);
  });
  return el;
}

function appendIndex(lineEl: HTMLElement, ply: Ply): void {
  const index = document.createElement('index');
  index.textContent = ply % 2 === 1 ? `${Math.floor((ply + 1) / 2)}.` : `${Math.floor(ply / 2)}...`;
  lineEl.appendChild(index);
}

/** Comments render as siblings right after their move (lila's inline view),
 *  so the annotation reads "Nf3 { knight development }" in tree order.
 *  Engine eval directives stay in the stored/exported PGN but are hidden from
 *  the move tree: users want moves and notes, not engine bookkeeping. */
export function displayComment(text: string): string {
  return text
    .replace(/\s?\[%eval\s+[^\]]*\]\s?/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function appendComments(lineEl: HTMLElement, node: TreeNode): void {
  for (const comment of node.comments ?? []) {
    const text = displayComment(comment.text);
    if (!text) continue;
    const el = document.createElement('comment');
    el.textContent = text;
    lineEl.appendChild(el);
  }
}

function moveEl(
  node: TreeNode,
  path: TreePath,
  app: App,
  analysis?: MoveAnalysis,
): HTMLElement {
  const el = document.createElement('move');
  el.textContent = node.san!;
  // Assessment glyphs ride inside the move after the SAN (lila's
  // renderMoveNodes); class drives the symbol colour.
  for (const glyph of node.glyphs ?? []) {
    const g = document.createElement('glyph');
    g.textContent = glyph.symbol;
    g.title = glyph.name;
    g.className = GLYPH_CLASS[glyph.id] ?? 'extra';
    el.appendChild(g);
  }
  if (analysis?.classification && !hasMoveAssessment(node)) {
    el.appendChild(moveAnnotation(analysis.classification));
  }
  if (path === app.path) el.classList.add('active');
  if (node.ply % 2 === 0) el.classList.add('black');
  el.dataset.path = path;
  el.addEventListener('pointerup', e => {
    if (e.button !== 0) return; // right-click belongs to the context menu
    e.preventDefault();
    app.userJump(path);
  });
  el.addEventListener('contextmenu', e => {
    e.preventDefault();
    openMoveContextMenu(app, path, e.clientX, e.clientY);
  });
  return el;
}

const ASSESSMENT_GLYPHS = new Set([1, 2, 3, 4, 5, 6]);

const hasMoveAssessment = (node: TreeNode): boolean =>
  (node.glyphs ?? []).some(glyph => ASSESSMENT_GLYPHS.has(glyph.id));

const annotationSymbol = (classification: MoveClassification): string =>
  classification.judgement === 'inaccuracy'
    ? '?!'
    : classification.judgement === 'mistake'
      ? '?'
      : '??';

const annotationName = (classification: MoveClassification): string => {
  const name =
    classification.judgement === 'inaccuracy'
      ? 'Inaccuracy'
      : classification.judgement === 'mistake'
        ? 'Mistake'
        : 'Blunder';
  return classification.kind === 'mate' ? `${name} (mate)` : name;
};

const moveAnnotation = (classification: MoveClassification): HTMLElement => {
  const el = document.createElement('span');
  el.className = `move-annotation move-annotation--${classification.judgement}`;
  el.textContent = annotationSymbol(classification);
  el.title = annotationName(classification);
  el.setAttribute('aria-label', annotationName(classification));
  return el;
};
