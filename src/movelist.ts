// Simplified move-list view, in the spirit of lila's
// ui/analyse/src/treeView (inline mode): mainline moves with variations in
// parentheses on indented lines; click to jump. Plain DOM, no snabbdom.
import type { App } from './app';
import type { TreeNode, TreePath } from './tree/types';

export function renderMoveList(el: HTMLElement, app: App): void {
  el.innerHTML = '';
  const linesEl = document.createElement('div');
  linesEl.className = 'tview2';
  let lineEl = newLine(linesEl);

  const walk = (node: TreeNode, parentPath: TreePath): void => {
    const main = node.children[0];
    if (!main) return;
    const mainPath = parentPath + main.id;

    if (main.ply % 2 === 1) {
      // white move: begin a numbered line
      if (lineEl.childElementCount > 0) lineEl = newLine(linesEl);
      appendIndex(lineEl, main.ply);
    } else if (lineEl.childElementCount === 0) {
      // black move starting a line without a preceding white move
      appendIndex(lineEl, main.ply);
    }
    lineEl.appendChild(moveEl(main, mainPath, app));

    const variations = node.children.slice(1);
    for (const variation of variations) {
      const varPath = parentPath + variation.id;
      const varEl = document.createElement('div');
      varEl.className = 'line variation';
      appendIndex(varEl, variation.ply);
      varEl.appendChild(moveEl(variation, varPath, app));
      appendVariationTail(varEl, variation, varPath, app);
      linesEl.appendChild(varEl);
    }

    // keep DOM order: mainline moves after a variation go on a fresh line
    if (variations.length > 0 && main.children[0]) lineEl = newLine(linesEl);

    walk(main, mainPath);
  };

  walk(app.tree.root, '');
  el.appendChild(linesEl);
}

function appendVariationTail(el: HTMLElement, node: TreeNode, path: TreePath, app: App): void {
  let current = node;
  let currentPath = path;
  while (current.children[0]) {
    current = current.children[0];
    currentPath += current.id;
    el.appendChild(document.createTextNode(' '));
    if (current.ply % 2 === 1) {
      const index = document.createElement('index');
      index.textContent = `${Math.floor((current.ply + 1) / 2)}.`;
      el.appendChild(index);
      el.appendChild(document.createTextNode(' '));
    }
    el.appendChild(moveEl(current, currentPath, app));
  }
}

function newLine(parent: HTMLElement): HTMLElement {
  const el = document.createElement('div');
  el.className = 'line';
  parent.appendChild(el);
  return el;
}

function appendIndex(lineEl: HTMLElement, ply: Ply): void {
  const index = document.createElement('index');
  index.textContent = ply % 2 === 1 ? `${Math.floor((ply + 1) / 2)}.` : `${Math.floor(ply / 2)}...`;
  lineEl.appendChild(index);
}

function moveEl(node: TreeNode, path: TreePath, app: App): HTMLElement {
  const el = document.createElement('move');
  el.textContent = node.san!;
  if (path === app.path) el.classList.add('active');
  if (node.ply % 2 === 0) el.classList.add('black');
  el.dataset.path = path;
  el.addEventListener('pointerup', e => {
    e.preventDefault();
    app.userJump(path);
  });
  return el;
}
