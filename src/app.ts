// Knightmare analysis controller — a slim adaptation of the wiring found in
// lila's ui/analyse/src/ctrl.ts (setPath/jump/userMove/showGround), reduced
// to board + tree + navigation. Studies reuse this editable tree through
// studyEditor.ts; there is no separate board or chapter model.
import { Chessground } from '@lichess-org/chessground';
import type { Api } from '@lichess-org/chessground/api';
import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';
import { parseSquare, parseUci, makeUci, type SquareName } from 'chessops';
import { makeFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';

import { completeNode } from './tree/node';
import { makeTree, type TreeWrapper } from './tree/tree';
import * as ops from './tree/ops';
import parsePgnToTree, { renderPgnError } from './tree/pgnImport';
import { renderFullPgn } from './tree/pgnExport';
import * as treePath from './tree/path';
import type { Glyph, Shape, ShapeBrush, TreeNode, TreePath } from './tree/types';

export type PromotionRole = 'q' | 'n' | 'r' | 'b';

export interface PromotionRequest {
  from: Key;
  to: Key;
  color: Color;
  /** Commit the move with the chosen piece. */
  choose: (role: PromotionRole) => void;
  /** Abandon the move and repaint the current node. */
  cancel: () => void;
}

export interface AppEvents {
  onJump: () => void;
  onError: (msg: string) => void;
  /** Ask the UI to show the promotion picker. The returned function dismisses
   *  the picker when navigation or a new position makes it stale. */
  onPromotion?: (request: PromotionRequest) => (() => void) | void;
}

const SHAPE_BRUSHES: readonly ShapeBrush[] = ['green', 'red', 'blue', 'yellow'];

// Comment ids created by the UI (pgnImport uses its own `c`-prefixed seq).
let commentSeq = 0;

const toShapeBrush = (brush: string | undefined): ShapeBrush =>
  SHAPE_BRUSHES.find(b => b === brush) ?? 'green';

export class App {
  tree!: TreeWrapper;
  initialFen!: FEN;
  variant: VariantKey = 'standard';
  headers: Array<[string, string]> = [];
  dirty = false;
  path: TreePath = '';
  node!: TreeNode;
  nodeList: TreeNode[] = [];
  orientation: Color = 'white';
  cg!: Api;
  /** Settings → Gameplay: a clicked piece whose only legal move is a single
   *  destination plays that move immediately. */
  private clickSingleLegalMove = false;
  events: AppEvents;
  /** Dismisses an open promotion overlay; set while a promotion is pending. */
  private pendingPromotion?: () => void;

  constructor(element: HTMLElement, events: AppEvents, pgn?: string) {
    this.events = events;
    this.cg = Chessground(element, this.makeCgConfig());
    this.setPgn(pgn ?? defaultPgn);
  }

  setPgn(pgn: string): boolean {
    try {
      const parsed = parsePgnToTree(pgn);
      this.tree = makeTree(parsed.root);
      this.initialFen = parsed.initialFen;
      this.variant = parsed.variant;
      this.headers = parsed.headers;
      this.dirty = false;
      this.path = '';
      this.syncNode();
      this.jump('');
      return true;
    } catch (e) {
      this.events.onError(renderPgnError((e as { message?: string })?.message ?? String(e)));
      return false;
    }
  }

  exportPgn(): string {
    return renderFullPgn(this.tree.root, this.initialFen, this.variant, this.headers);
  }

  private syncNode(): void {
    this.node = this.tree.nodeAtPath(this.path);
    this.nodeList = this.tree.getNodeList(this.path);
  }

  // like lila ctrl.jump: recompute denormalized state, update the board,
  // and reveal any collapsed branch the path travels through
  jump(path: TreePath): void {
    this.dismissPromotion();
    this.path = this.tree.longestValidPath(path);
    this.syncNode();
    ops.revealCollapsed(this.nodeList);
    this.showGround();
    this.events.onJump();
  }

  /** Close an open promotion overlay before the board changes underneath it. */
  private dismissPromotion(): void {
    const dismiss = this.pendingPromotion;
    this.pendingPromotion = undefined;
    dismiss?.();
  }

  userJump(path: TreePath): void {
    this.jump(path);
  }

  // Display-only toggle for a variation line (S2): flips the `collapsed` flag
  // on the sideline node. Never touches the position, path, or tree shape —
  // the redraw comes through onJump.
  userToggleCollapse(path: TreePath): void {
    const node = this.tree.updateAt(path, n => {
      n.collapsed = !n.collapsed;
    });
    if (node) this.events.onJump();
  }

  // Context-menu tree edit (lila ctrl.promote): swap the variation up one
  // level — or, toMainline, all the way onto the main line — and re-jump so
  // the board and move list redraw against the new shape. The path itself is
  // stable: promoting reorders children, it never renumbers ids.
  promoteVariation(path: TreePath, toMainline: boolean): void {
    this.tree.promoteAt(path, toMainline);
    this.dirty = true;
    this.jump(path);
  }

  // Context-menu tree edit (lila ctrl.deleteNode, minus the study socket):
  // drop the node and its whole subtree. When the current path lived inside
  // the deleted branch, fall back to the branch's parent, otherwise stay put
  // and just redraw.
  deleteNode(path: TreePath): void {
    this.tree.deleteNodeAt(path);
    this.dirty = true;
    if (treePath.contains(this.path, path)) this.jump(treePath.init(path));
    else this.jump(this.path);
  }

  // Context-menu comment editor: the dialog owns one text field per node, so
  // saving folds the node's comments into a single one (keeping the first
  // comment's identity) and empty text clears them all.
  setComment(path: TreePath, text: string): void {
    const trimmed = text.trim();
    const previous = [...(this.tree.nodeAtPath(path).comments ?? [])];
    if (!trimmed) {
      for (const c of previous) this.tree.deleteCommentAt(c.id, path);
    } else {
      const keep = previous[0] ?? { id: `u${++commentSeq}`, by: 'me', text: trimmed };
      this.tree.setCommentAt({ ...keep, text: trimmed }, path);
      for (const c of previous.slice(1)) this.tree.deleteCommentAt(c.id, path);
    }
    this.dirty = true;
    this.events.onJump();
  }

  // Context-menu glyph toggle: replace the node's glyph set wholesale.
  setGlyphs(path: TreePath, glyphs: Glyph[]): void {
    this.tree.setGlyphsAt(glyphs, path);
    this.dirty = true;
    this.events.onJump();
  }

  next(): void {
    const child = this.node.children[0];
    if (child) this.jump(this.path + child.id);
  }

  flip(): void {
    this.orientation = this.orientation === 'white' ? 'black' : 'white';
    this.cg.set({ orientation: this.orientation });
  }

  /** Apply Settings → Gameplay live: animation, legal-move dots and the
   *  highlight toggles. Style-only — the position and tree are untouched. */
  setBoardOptions(options: {
    animation: { enabled: boolean; duration: number };
    showDests: boolean;
    lastMove: boolean;
    check: boolean;
    clickSingleLegalMove: boolean;
  }): void {
    this.clickSingleLegalMove = options.clickSingleLegalMove;
    this.cg.set({
      animation: options.animation,
      movable: { showDests: options.showDests },
      highlight: { lastMove: options.lastMove, check: options.check },
    });
    // set() repaints through Chessground's normal animation path.
  }

  prev(): void {
    this.jump(treePath.init(this.path));
  }

  first(): void {
    this.jump('');
  }

  last(): void {
    let node = this.tree.root;
    let path: TreePath = '';
    while (node.children[0]) {
      path += node.children[0].id;
      node = node.children[0];
    }
    this.jump(path);
  }

  // like lila ctrl.userMove → sendMove → addNode
  userMove(from: Key, to: Key, promotionRole?: PromotionRole): void {
    // node.pos() memoizes one shared Position instance; makeSanAndPlay
    // mutates it, so play on a clone — otherwise every move played from this
    // node corrupts the node's own position (wrong FENs for later sidelines,
    // empty dests, garbage boards).
    const pos = this.node.pos().unwrap(
      p => p.clone(),
      () => undefined,
    );
    if (!pos) return;
    const piece = pos.board.get(parseSquare(from as SquareName));
    if (!piece) return;
    const promotion = piece.role === 'pawn' && (to[1] === '8' || to[1] === '1');

    // Never assume queen. When a pawn reaches the last rank, ask the UI for
    // the piece; the move is committed only after a choice. The handler may
    // return a dismissal function for navigation/position changes.
    if (promotion && !promotionRole) {
      const request: PromotionRequest = {
        from,
        to,
        color: piece.color,
        choose: role => {
          this.pendingPromotion = undefined;
          this.userMove(from, to, role);
        },
        cancel: () => {
          this.pendingPromotion = undefined;
          this.jump(this.path);
        },
      };
      this.dismissPromotion();
      this.pendingPromotion = this.events.onPromotion?.(request) ?? undefined;
      // Without a picker there is nothing to commit; restore the board rather
      // than leaving the pawn visually stranded on the last rank.
      if (!this.pendingPromotion) this.jump(this.path);
      return;
    }

    const move = parseUci(from + to + (promotion && promotionRole ? promotionRole : ''));
    if (!move) return;
    const san = makeSanAndPlay(pos, move);
    const fen = makeFen(pos.toSetup());
    const uci = makeUci(move);
    const newNode = completeNode(this.variant)({
      ply: this.node.ply + 1,
      san,
      fen,
      uci,
      children: [],
    });
    const newPath = this.tree.addNode(newNode, this.path);
    if (newPath) {
      this.dirty = true;
      this.jump(newPath);
    }
  }

  // like lila ctrl.playUci: play a known UCI (engine PV click) as a real
  // move in the tree. The promotion is taken from the UCI itself, so
  // underpromotions from PVs are preserved (userMove assumes queen).
  playUci(uci: string): void {
    const pos = this.node.pos().unwrap(
      p => p.clone(),
      () => undefined,
    );
    if (!pos) return;
    const move = parseUci(uci);
    if (!move || !pos.isLegal(move)) return;
    let san: string;
    try {
      san = makeSanAndPlay(pos, move);
    } catch {
      return; // illegal from the current node — stop the sequence
    }
    const fen = makeFen(pos.toSetup());
    const newNode = completeNode(this.variant)({
      ply: this.node.ply + 1,
      san,
      fen,
      uci: makeUci(move),
      children: [],
    });
    const newPath = this.tree.addNode(newNode, this.path);
    if (newPath) {
      this.dirty = true;
      this.jump(newPath);
    }
  }

  // like lila ctrl.playUciList: play PV moves sequentially; each jump
  // repositions this.node, so the next move extends the line just created
  // (replaying known moves is cheap — addNode returns the existing path).
  playUciList(ucis: string[]): void {
    for (const uci of ucis) this.playUci(uci);
  }

  // chessground's drawable.onChange sink: drawings (arrows/circles) are
  // committed onto the node at the current path and mark the game dirty.
  // Programmatic syncs (showGround) never route through here, so navigation
  // alone never sets the flag.
  userShapes(shapes: DrawShape[]): void {
    this.setShapes(
      shapes.map(shape => ({
        orig: shape.orig,
        ...(shape.dest ? { dest: shape.dest } : {}),
        brush: toShapeBrush(shape.brush),
      })),
    );
  }

  /** Replace the committed annotations on the current node. */
  setShapes(shapes: Shape[]): void {
    this.tree.setShapes(shapes.map(shape => ({ ...shape })), this.path);
    this.dirty = true;
    this.events.onJump();
  }

  // Programmatic board arrows (engine, explorer, opening theory) live in
  // chessground's autoShapes, separate from the user drawable: showGround()'s
  // set({drawable: {shapes}}) touches only the user shapes, and
  // drawable.onChange (userShapes) only reports those, so arrow layers never
  // enter the annotation pipeline — or vice versa.
  setEngineArrows(shapes: DrawShape[]): void {
    this.cg.setAutoShapes(shapes);
  }

  lastMove(): [Key, Key] | undefined {
    return this.node.uci ? ([this.node.uci.slice(0, 2), this.node.uci.slice(2, 4)] as [Key, Key]) : undefined;
  }

  private showGround(): void {
    this.cg.set({
      fen: this.node.fen,
      orientation: this.orientation,
      turnColor: this.turnColor(),
      movable: {
        color: this.turnColor(),
        dests: this.node.dests(),
      },
      check: this.node.check(),
      lastMove: this.lastMove(),
      // Repopulate the drawable from the node on every jump. chessground
      // resets drawable.shapes whenever a fen is set (configure()), so
      // without this the node's annotations would vanish on navigation and
      // any leftover drawing could survive a position change. A fresh array
      // copy keeps chessground's in-place pushes out of the tree.
      drawable: { shapes: this.node.shapes ? [...this.node.shapes] : [] },
    });
  }

  private turnColor(): Color {
    return this.node.ply % 2 === 0 ? 'white' : 'black';
  }

  private clearDragHover(): void {
    this.cg.state.dom.elements.board
      .querySelectorAll('square.hover')
      .forEach(el => el.classList.remove('hover'));
  }

  private makeCgConfig(): CgConfig {
    return {
      fen: this.tree?.root.fen ?? undefined,
      orientation: this.orientation,
      animation: { enabled: true, duration: 200 },
      movable: {
        free: false,
        color: 'white',
        showDests: true,
      },
      events: {
        move: (orig, dest) => {
          this.clearDragHover();
          this.userMove(orig, dest);
        },
        select: key => {
          if (!this.clickSingleLegalMove) return;
          // Chessground defers its event callbacks, so by now a click that
          // selected `key` has already updated the board state. A click on a
          // destination (or a deselect) leaves another key selected or none.
          if (this.cg.state.selected !== key) return;
          const targets = this.node.dests().get(key);
          if (!targets || targets.length !== 1) return;
          this.userMove(key, targets[0]);
        },
      },
      draggable: { showGhost: true },
      highlight: { lastMove: true, check: true },
      disableContextMenu: true,
      drawable: {
        onChange: shapes => this.userShapes(shapes),
        // Like lila's study mode: clicking a piece must not erase the node's
        // committed annotations; shapes are removed only by re-drawing the
        // same endpoints (chessground's toggle) or by editing the PGN.
        eraseOnMovablePieceClick: false,
      },
      // accept synthetic events so the jsdom integration harness (and any
      // webdriver tooling) can drive the board; harmless for a local app
      trustAllEvents: true,
      jsHover: true,
    };
  }
}

// The application opens on the starting position with an empty move tree.
// `*` is a valid, move-less PGN game, so it parses without inventing moves.
const defaultPgn = '*';
