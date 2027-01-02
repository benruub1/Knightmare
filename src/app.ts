// Knightmare analysis controller — a slim adaptation of the wiring found in
// lila's ui/analyse/src/ctrl.ts (setPath/jump/userMove/showGround), reduced
// to board + tree + navigation. Studies reuse this editable tree through
// studyEditor.ts; there is no separate board or chapter model.
import { Chessground } from '@lichess-org/chessground';
import type { Api } from '@lichess-org/chessground/api';
import type { DrawBrushes, DrawShape } from '@lichess-org/chessground/draw';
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
  /** Settings → Gameplay: a square can be picked before the piece. */
  private clickSquareFirst = false;
  /** Square picked in square-first mode; drawn like a selected piece. */
  private selectedSquare?: Key;
  /** The next `select` event was requested by square-first code and must not
   *  trigger the single-legal-move shortcut. */
  private suppressAutoPlay = false;
  /** Path at the last board click. A deferred select that sees a different
   *  path belongs to a click that already completed a move. */
  private clickPath?: TreePath;
  events: AppEvents;
  /** Dismisses an open promotion overlay; set while a promotion is pending. */
  private pendingPromotion?: () => void;

  constructor(element: HTMLElement, events: AppEvents, pgn?: string) {
    this.events = events;
    this.cg = Chessground(element, this.makeCgConfig());
    // Capture phase on the wrapper: square-first mode decides a click before
    // chessground's own piece-first handler on the board ever sees it.
    element.addEventListener('mousedown', this.onBoardMouseDown, true);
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
    this.clearSelectedSquare();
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

  /** Replace (or clear) the game-level root comment without moving the
   *  board or firing navigation events. Used to keep the save dialog's
   *  Comments field — and a reopened library game — in sync with the PGN's
   *  game comment. */
  setGameComment(text: string, options: { dirty?: boolean } = {}): void {
    const trimmed = text.trim();
    const previous = [...(this.tree.root.comments ?? [])];
    if (!trimmed) {
      for (const c of previous) this.tree.deleteCommentAt(c.id, '');
    } else {
      const keep = previous[0] ?? { id: `u${++commentSeq}`, by: 'me', text: trimmed };
      this.tree.setCommentAt({ ...keep, text: trimmed }, '');
      for (const c of previous.slice(1)) this.tree.deleteCommentAt(c.id, '');
    }
    if (options.dirty ?? true) this.dirty = true;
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

  /** Show one side at the bottom. The single place that keeps the stored
   *  orientation and the board in step (used by Flip and by opening a saved
   *  game with its recorded orientation). */
  setOrientation(orientation: Color): void {
    this.orientation = orientation;
    this.cg.set({ orientation });
  }

  flip(): void {
    this.setOrientation(this.orientation === 'white' ? 'black' : 'white');
  }

  /** Apply Settings → Gameplay live: animation, legal-move dots and the
   *  highlight toggles. Style-only — the position and tree are untouched. */
  setBoardOptions(options: {
    animation: { enabled: boolean; duration: number };
    showDests: boolean;
    lastMove: boolean;
    check: boolean;
    clickSingleLegalMove: boolean;
    clickSquareFirst: boolean;
  }): void {
    this.clickSingleLegalMove = options.clickSingleLegalMove;
    this.clickSquareFirst = options.clickSquareFirst;
    if (!this.clickSquareFirst) this.clearSelectedSquare();
    this.cg.set({
      animation: options.animation,
      movable: { showDests: options.showDests },
      highlight: { lastMove: options.lastMove, check: options.check },
    });
    // set() repaints through Chessground's normal animation path.
  }

  /** Square-first interaction (Settings → Gameplay): a left click picks a
   *  square, then a click on a piece plays the move when it is legal or
   *  selects the piece. Right clicks keep drawing and are ignored here. */
  private onBoardMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0 || event.shiftKey) return;
    // Remember where the tree stood before this click: the deferred select
    // callback can then tell a plain click from one that completed a move.
    this.clickPath = this.path;
    if (!this.clickSquareFirst) return;
    // A piece selected the normal way owns the click: chessground moves it,
    // re-selects it, or deselects it.
    if (this.cg.state.selected) return;
    const key = this.cg.getKeyAtDomPos([event.clientX, event.clientY]);
    if (!key) return;
    const pos = this.node.pos().unwrap(
      p => p,
      () => undefined,
    );
    const piece = pos?.board.get(parseSquare(key as SquareName));
    const own = piece !== undefined && piece.color === this.turnColor();

    if (this.selectedSquare) {
      event.preventDefault();
      event.stopPropagation();
      const from = this.selectedSquare;
      if (key === from) {
        this.clearSelectedSquare();
      } else if (own) {
        this.clearSelectedSquare();
        if ((this.node.dests().get(key) ?? []).includes(from)) {
          this.userMove(key, from);
        } else {
          // Not a legal move: the piece becomes the selection instead, but
          // never auto-plays through the single-move shortcut.
          this.suppressAutoPlay = true;
          this.cg.selectSquare(key);
        }
      } else {
        this.setSelectedSquare(key);
      }
      return;
    }

    // No prior selection: your own piece keeps the normal piece-first flow.
    if (own) return;
    event.preventDefault();
    event.stopPropagation();
    // A click that can only mean one move wins over picking the square, even
    // when square-first is also on.
    const source = this.uniqueSourceFor(key);
    if (source) this.userMove(source, key);
    else this.setSelectedSquare(key);
  };

  /** The only piece that can move to `key`, when the square holds no piece of
   *  the side to move and the single-move shortcut is enabled. Empty squares
   *  and capturable opponent pieces both count. */
  private uniqueSourceFor(key: Key): Key | undefined {
    if (!this.clickSingleLegalMove) return undefined;
    const pos = this.node.pos().unwrap(
      p => p,
      () => undefined,
    );
    const occupant = pos?.board.get(parseSquare(key as SquareName));
    if (!pos || (occupant !== undefined && occupant.color === this.turnColor())) {
      return undefined;
    }
    const sources = [...this.node.dests()]
      .filter(([, dests]) => dests.includes(key))
      .map(([from]) => from);
    return sources.length === 1 ? sources[0] : undefined;
  }

  /** Pick a square, painting it exactly like a selected piece. */
  private setSelectedSquare(key: Key): void {
    this.selectedSquare = key;
    this.cg.set({ highlight: { custom: new Map([[key, 'selected']]) } });
  }

  private clearSelectedSquare(): void {
    if (!this.selectedSquare) return;
    this.selectedSquare = undefined;
    this.cg.set({ highlight: { custom: new Map() } });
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
    // A piece selected on another position must not stay highlighted after
    // navigation; square-first mode also relies on a clean selection.
    if (this.cg.state.selected) this.cg.selectSquare(null);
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
          const clickPath = this.clickPath;
          this.clickPath = undefined;
          if (this.suppressAutoPlay) {
            this.suppressAutoPlay = false;
            return;
          }
          // The click already played a move (chessground's normal
          // piece-then-destination flow): never evaluate that square again for
          // the other side.
          if (clickPath !== undefined && clickPath !== this.path) return;
          if (!this.clickSingleLegalMove) return;
          // Chessground defers its event callbacks, so by now a click that
          // selected `key` has already updated the board state. A click on a
          // destination (or a deselect) leaves another key selected or none.
          const selected = this.cg.state.selected;
          if (selected === key) {
            const targets = this.node.dests().get(key);
            if (targets?.length === 1) this.userMove(key, targets[0]);
            return;
          }
          // Clicking a bare square can play the move when exactly one piece
          // can go there, even with another piece selected.
          const source = this.uniqueSourceFor(key);
          if (source) this.userMove(source, key);
        },
      },
      draggable: { showGhost: true },
      highlight: { lastMove: true, check: true },
      disableContextMenu: true,
      drawable: {
        // Theory arrows use a paler yellow than stock yellow (opacity 1):
        // at 0.55 they stay clearly visible underneath the engine and
        // explorer arrows (0.4/0.35) without dominating them.
        // Partial on purpose: chessground deep-merges brushes over its
        // defaults, so only the new theory brush needs naming here.
        brushes: {
          paleYellow: { key: 'py', color: '#e68f00', opacity: 0.55, lineWidth: 15 },
        } as unknown as DrawBrushes,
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
