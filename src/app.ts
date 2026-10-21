// Knightmare analysis controller — a slim adaptation of the wiring found in
// lila's ui/analyse/src/ctrl.ts (setPath/jump/userMove/showGround), reduced
// to board + tree + navigation. No socket, engine, explorer, or study yet.
import { Chessground } from '@lichess-org/chessground';
import type { Api } from '@lichess-org/chessground/api';
import type { Key } from '@lichess-org/chessground/types';
import { parseSquare, parseUci, makeUci, type SquareName } from 'chessops';
import { makeFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';

import { completeNode } from './tree/node';
import { makeTree, type TreeWrapper } from './tree/tree';
import parsePgnToTree, { renderPgnError } from './tree/pgnImport';
import { renderFullPgn } from './tree/pgnExport';
import * as treePath from './tree/path';
import type { TreeNode, TreePath } from './tree/types';

export interface AppEvents {
  onJump: () => void;
  onError: (msg: string) => void;
}

export class App {
  tree!: TreeWrapper;
  initialFen!: FEN;
  variant: VariantKey = 'standard';
  path: TreePath = '';
  node!: TreeNode;
  nodeList: TreeNode[] = [];
  cg!: Api;
  events: AppEvents;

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
    return renderFullPgn(this.tree.root, this.initialFen, this.variant);
  }

  private syncNode(): void {
    this.node = this.tree.nodeAtPath(this.path);
    this.nodeList = this.tree.getNodeList(this.path);
  }

  // like lila ctrl.jump: recompute denormalized state, then update the board
  jump(path: TreePath): void {
    this.path = this.tree.longestValidPath(path);
    this.syncNode();
    this.showGround();
    this.events.onJump();
  }

  userJump(path: TreePath): void {
    this.jump(path);
  }

  next(): void {
    const child = this.node.children[0];
    if (child) this.jump(this.path + child.id);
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
  userMove(from: Key, to: Key): void {
    const pos = this.node.pos().unwrap(
      p => p,
      () => undefined,
    );
    if (!pos) return;
    const piece = pos.board.get(parseSquare(from as SquareName));
    if (!piece) return;
    const promotion = piece.role === 'pawn' && (to[1] === '8' || to[1] === '1');
    const move = parseUci(from + to + (promotion ? 'q' : ''));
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
    if (newPath) this.jump(newPath);
  }

  lastMove(): [Key, Key] | undefined {
    return this.node.uci ? ([this.node.uci.slice(0, 2), this.node.uci.slice(2, 4)] as [Key, Key]) : undefined;
  }

  private showGround(): void {
    this.cg.set({
      fen: this.node.fen,
      turnColor: this.turnColor(),
      movable: {
        color: this.turnColor(),
        dests: this.node.dests(),
      },
      check: this.node.check(),
      lastMove: this.lastMove(),
    });
  }

  private turnColor(): Color {
    return this.node.ply % 2 === 0 ? 'white' : 'black';
  }

  private makeCgConfig(): CgConfig {
    return {
      fen: this.tree?.root.fen ?? undefined,
      orientation: 'white',
      animation: { enabled: true, duration: 200 },
      movable: {
        free: false,
        color: 'white',
        showDests: true,
      },
      events: {
        move: (orig, dest) => this.userMove(orig, dest),
      },
      draggable: { showGhost: true },
      highlight: { lastMove: true, check: true },
      disableContextMenu: true,
    };
  }
}

const defaultPgn = `[Event "Sample"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 (5... Nxe4 { open variation })
 6. Re1 b5 7. Bb3 d6 8. c3 O-O *`;
