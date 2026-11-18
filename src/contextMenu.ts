// Right-click context menu on the move tree — a plain-DOM port of lila's
// ui/analyse/src/treeView/contextMenu.ts (menu items + predicates + viewport
// flip positioning) with our own dialogs: lila leans on study wiring and
// native confirm()/prompt(), which are unreliable inside WebKitGTK/Tauri, so
// promote/copy are immediate while comment/glyph/delete run through small
// promise-based modals rendered onto the body.
import type { App } from './app';
import { confirmDialog, dialogShell } from './dialogs';
import { countChildrenAndComments } from './tree/ops';
import { renderLinePgn } from './tree/pgnExport';
import { MOVE_GLYPH_IDS, nagToGlyph } from './tree/glyphs';
import type { TreeNode, TreePath } from './tree/types';

interface Coords {
  x: number;
  y: number;
}

const MENU_ID = 'move-cm';
// lila counts subtree moves before prompting (it uses 10); 5 keeps the
// dialog for branches that are actually lossy while trivial edits stay fast.
const DELETE_CONFIRM_THRESHOLD = 5;

interface ActiveMenu {
  el: HTMLElement;
  cleanup: () => void;
}

let active: ActiveMenu | null = null;

const nodeFullName = (node: TreeNode): string =>
  node.san
    ? `${Math.floor((node.ply + 1) / 2)}${node.ply % 2 === 1 ? '.' : '...'} ${node.san}`
    : 'Initial position';

const plural = (nb: number, noun: string): string => `${nb} ${nb === 1 ? noun : `${noun}s`}`;

export function closeMoveContextMenu(): void {
  if (!active) return;
  active.el.remove();
  active.cleanup();
  active = null;
}

// lila positionMenu: keep the menu inside the viewport by flipping it back
// toward the window when the cursor sits too close to the right/bottom edge.
function positionMenu(menu: HTMLElement, coords: Coords): void {
  const menuWidth = menu.offsetWidth + 4;
  const menuHeight = menu.offsetHeight + 4;
  const windowWidth = window.innerWidth;
  const windowHeight = window.innerHeight;

  menu.style.left =
    windowWidth - coords.x < menuWidth ? `${windowWidth - menuWidth}px` : `${coords.x}px`;
  menu.style.top =
    windowHeight - coords.y < menuHeight ? `${windowHeight - menuHeight}px` : `${coords.y}px`;
}

function addItem(
  menu: HTMLElement,
  label: string,
  onClick: () => void,
  cls = '',
): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = cls ? `cm-item ${cls}` : 'cm-item';
  el.textContent = label;
  el.addEventListener('click', e => {
    e.stopPropagation(); // the document listener is for outside clicks only
    onClick();
  });
  menu.appendChild(el);
  return el;
}

function populateMenu(
  menu: HTMLElement,
  app: App,
  path: TreePath,
  reposition: () => void,
): void {
  const node = app.tree.nodeAtPath(path);
  const onMainline = app.tree.pathIsMainline(path) && !app.tree.pathIsForcedVariation(path);

  const title = document.createElement('p');
  title.className = 'title';
  title.textContent = nodeFullName(node);
  menu.appendChild(title);

  // lila canPromote: off the main line, and not already the head of the
  // first sideline hanging off the main line at the fork point (nothing
  // above it to swap with).
  let canPromote = !onMainline;
  for (let iter = app.tree.lastMainlineNode(path).children[1]; canPromote && iter; iter = iter.children[0]) {
    if (iter === node) canPromote = false;
  }

  if (path && canPromote) {
    addItem(menu, 'Promote variation', () => {
      closeMoveContextMenu();
      app.promoteVariation(path, false);
    });
  }
  if (path && !onMainline) {
    addItem(menu, 'Make main line', () => {
      closeMoveContextMenu();
      app.promoteVariation(path, true);
    });
  }
  if (path) {
    addItem(menu, 'Comment on this move', () => {
      closeMoveContextMenu();
      void openCommentDialog(app, path);
    });
  }

  if (path) populateGlyphGrid(menu, app, path, reposition);

  addItem(menu, onMainline ? 'Copy main line PGN' : 'Copy variation PGN', () => {
    closeMoveContextMenu();
    void copyLinePgn(app, path, !onMainline);
  });

  if (path) {
    addItem(
      menu,
      'Delete from here',
      () => {
        closeMoveContextMenu();
        void deleteFromHere(app, path);
      },
      'danger',
    );
  }
}

// The six catalog glyphs as a toggle grid that stays open while the user
// clicks through assessments (lila's annotate affordance, moved into the
// menu per our design).
function populateGlyphGrid(
  menu: HTMLElement,
  app: App,
  path: TreePath,
  reposition: () => void,
): void {
  const wrap = document.createElement('div');
  wrap.className = 'cm-sub';

  const grid = document.createElement('div');
  grid.className = 'cm-glyphs';
  grid.hidden = true;

  const toggle = addItem(wrap, 'Annotate with glyphs', () => {
    grid.hidden = !grid.hidden;
    toggle.classList.toggle('active', !grid.hidden);
    reposition();
  });
  toggle.classList.add('cm-glyph-toggle');

  const refresh = (): void => {
    const current = app.tree.nodeAtPath(path);
    for (const btn of Array.from(grid.querySelectorAll<HTMLElement>('.cm-glyph'))) {
      const id = Number(btn.dataset.glyph);
      btn.classList.toggle('active', !!current.glyphs?.some(g => g.id === id));
    }
  };

  for (const id of MOVE_GLYPH_IDS) {
    const glyph = nagToGlyph(id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-glyph';
    btn.dataset.glyph = String(id);
    btn.title = glyph.name;
    btn.textContent = glyph.symbol;
    btn.addEventListener('click', e => {
      e.stopPropagation(); // keep the grid open; the document click would close us
      const current = app.tree.nodeAtPath(path);
      const present = !!current.glyphs?.some(g => g.id === id);
      const next = (current.glyphs ?? []).filter(g => g.id !== id);
      if (!present) next.push(glyph);
      next.sort((a, b) => a.id - b.id);
      app.setGlyphs(path, next);
      refresh();
    });
    grid.appendChild(btn);
  }

  wrap.appendChild(grid);
  menu.appendChild(wrap);
}

async function copyLinePgn(app: App, path: TreePath, withVariations: boolean): Promise<void> {
  // Raw movetext (no { comments }, no NAGs): see renderLinePgn.
  const pgn = renderLinePgn(
    app.tree.getNodeList(path),
    withVariations,
    app.initialFen,
    app.variant,
  );
  try {
    await navigator.clipboard.writeText(pgn);
  } catch {
    // jsdom, http origins, and hardened WebViews may lack the async clipboard;
    // fall back to a selectable text dialog like lila's share modal.
    textDialog(pgn);
  }
}

async function deleteFromHere(app: App, path: TreePath): Promise<void> {
  const count = countChildrenAndComments(app.tree.nodeAtPath(path));
  if (count.nodes > DELETE_CONFIRM_THRESHOLD) {
    const moves = plural(count.nodes, 'move');
    const comments = count.comments ? ` and ${plural(count.comments, 'comment')}` : '';
    if (!(await confirmDialog(`Delete ${moves}${comments}?`, 'Delete'))) return;
  }
  app.deleteNode(path);
}

async function openCommentDialog(app: App, path: TreePath): Promise<void> {
  const node = app.tree.nodeAtPath(path);
  const initial = (node.comments ?? []).map(c => c.text).join('\n');
  const text = await commentDialog(initial);
  if (text !== null) app.setComment(path, text);
}

// ---- dialogs ----

// One text field per node: prefilled with the node's comments joined by
// newlines; Save folds them into a single comment (App.setComment), empty
// text clears them, Cancel/Escape leave them untouched.
function commentDialog(initial: string): Promise<string | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    const label = document.createElement('p');
    label.textContent = 'Comment';
    const input = document.createElement('textarea');
    input.className = 'cm-input';
    input.rows = 4;
    input.value = initial;
    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary';
    save.textContent = 'Save';
    actions.append(cancel, save);
    panel.append(label, input, actions);

    const done = (value: string | null): void => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        done(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => done(null));
    save.addEventListener('click', () => done(input.value));
    input.focus();
  });
}

// Clipboard-unavailable fallback: the PGN in a readonly textarea the user can
// copy by hand.
function textDialog(text: string): void {
  const { overlay, panel } = dialogShell();
  const label = document.createElement('p');
  label.textContent = 'Copy PGN';
  const input = document.createElement('textarea');
  input.className = 'cm-input';
  input.readOnly = true;
  input.rows = 5;
  input.value = text;
  const actions = document.createElement('div');
  actions.className = 'cm-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'cm-btn';
  close.textContent = 'Close';
  actions.appendChild(close);
  panel.append(label, input, actions);

  const done = (): void => {
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      done();
    }
  };
  document.addEventListener('keydown', onKey, true);
  close.addEventListener('click', done);
  input.focus();
  input.select();
}

// ---- entry point (bound to the move elements in movelist.ts) ----

export function openMoveContextMenu(
  app: App,
  path: TreePath,
  clientX: number,
  clientY: number,
): void {
  closeMoveContextMenu();

  const menu = document.createElement('div');
  menu.id = MENU_ID;
  menu.addEventListener('contextmenu', e => e.preventDefault());
  const coords: Coords = { x: clientX, y: clientY };
  populateMenu(menu, app, path, () => positionMenu(menu, coords));
  document.body.appendChild(menu);
  positionMenu(menu, coords);

  // lila's close rule: any plain click dismisses (right-click never closes —
  // it reopens the menu on the new target instead).
  const onClick = (e: MouseEvent): void => {
    if (e.button === 2) return;
    closeMoveContextMenu();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closeMoveContextMenu();
  };
  document.addEventListener('click', onClick, false);
  document.addEventListener('keydown', onKey, false);

  active = {
    el: menu,
    cleanup: () => {
      document.removeEventListener('click', onClick, false);
      document.removeEventListener('keydown', onKey, false);
    },
  };
}
