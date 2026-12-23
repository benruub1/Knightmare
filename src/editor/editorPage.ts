// Board-editor UI: Chessground free placement, metadata controls, spare-piece
// boxes, FEN import/export, and the Analyze hand-off to an Analysis page.
//
// The editor owns no game tree. It keeps one EditorStore for the whole app
// session; layouts decide which of these components are visible and where.

import { Chessground } from '@lichess-org/chessground';
import type { Api as CgApi } from '@lichess-org/chessground/api';
import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';
import { parseBoardFen } from 'chessops/fen';
import type { Color, Role, Square } from 'chessops/types';
import { makeSquare, parseSquare } from 'chessops/util';

import type { AnalysisPage } from '../layout/layoutModel';
import {
  CASTLING_RIGHTS,
  EditorStore,
  analyzeEligibility,
  castlingAvailability,
  castlingLabel,
  eligibleEnPassantTargets,
  introducedRestrictedPawn,
  placementAllowed,
  type CastlingRight,
  type EditorShape,
} from './editorState';

const ROLES: Array<{ role: Role; label: string }> = [
  { role: 'king', label: 'King' },
  { role: 'queen', label: 'Queen' },
  { role: 'rook', label: 'Rook' },
  { role: 'bishop', label: 'Bishop' },
  { role: 'knight', label: 'Knight' },
  { role: 'pawn', label: 'Pawn' },
];

const COLOR_LABEL: Record<Color, string> = { white: 'White', black: 'Black' };

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const button = (className: string, text: string): HTMLButtonElement => {
  const node = element('button', className, text);
  node.type = 'button';
  return node;
};

export interface EditorPageOptions {
  /** The element Chessground is mounted on. */
  boardEl: HTMLElement;
  positionInfoEl: HTMLElement;
  optionsEl: HTMLElement;
  whitePiecesEl: HTMLElement;
  blackPiecesEl: HTMLElement;
  fenIOEl: HTMLElement;
  /** Analysis pages available as the default Analyze destination. */
  getAnalysisPages: () => AnalysisPage[];
  onAnalyze: (fen: string, pageId: string) => void;
  onSavePosition: (fen: string) => void | Promise<void>;
  onOrientationChange?: (orientation: Color) => void;
  onError?: (message: string) => void;
  store?: EditorStore;
}

export class EditorPageController {
  readonly store: EditorStore;
  private readonly opts: EditorPageOptions;
  private readonly cg: CgApi;
  private readonly turnButtons = new Map<Color, HTMLButtonElement>();
  private readonly castlingInputs = new Map<CastlingRight, HTMLInputElement>();
  private readonly pieceButtons: HTMLButtonElement[] = [];
  private readonly handButtons: HTMLButtonElement[] = [];
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;
  private readonly analyzeButton: HTMLButtonElement;
  private readonly analyzeReason: HTMLElement;
  private readonly epSelect: HTMLSelectElement;
  private readonly halfmovesInput: HTMLInputElement;
  private readonly fullmovesInput: HTMLInputElement;
  private readonly fenInput: HTMLTextAreaElement;
  private readonly fenStatus: HTMLElement;
  private readonly cursorPiece: HTMLElement;
  private readonly cursorGlyph: HTMLElement;
  private feedback: HTMLElement | undefined;
  private feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private active = false;
  private lastOrientation: Color;
  private epSignature = '';
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private pointerKnown = false;
  private pointerX = 0;
  private pointerY = 0;

  private readonly handlePointerMove = (event: MouseEvent): void => {
    this.pointerX = event.clientX;
    this.pointerY = event.clientY;
    this.pointerKnown = true;
    this.updateCursorPiece();
  };

  constructor(opts: EditorPageOptions) {
    this.opts = opts;
    this.store = opts.store ?? new EditorStore();
    this.lastOrientation = this.store.orientation;
    this.cg = Chessground(opts.boardEl, {
      fen: this.store.fen,
      orientation: this.store.orientation,
      turnColor: 'white',
      coordinates: true,
      animation: { enabled: false },
      movable: { free: true, color: 'both', showDests: false },
      draggable: { enabled: true, showGhost: true, deleteOnDropOff: true },
      selectable: { enabled: true },
      highlight: { lastMove: false, check: false },
      drawable: {
        enabled: true,
        visible: true,
        onChange: shapes => this.onDraw(shapes),
      },
      events: {
        // Chessground reports both ordinary moves and drop-off deletions
        // through change; move would miss the latter.
        change: () => this.syncBoardFromCg(),
      },
      disableContextMenu: true,
      trustAllEvents: true,
      jsHover: true,
    });
    this.buildFeedback(opts.boardEl);
    this.bindBoard(opts.boardEl);

    const info = this.buildPositionInfo(opts.positionInfoEl);
    this.epSelect = info.epSelect;
    this.halfmovesInput = info.halfmoves;
    this.fullmovesInput = info.fullmoves;

    const options = this.buildOptions(opts.optionsEl);
    this.undoButton = options.undo;
    this.redoButton = options.redo;
    this.analyzeButton = options.analyze;
    this.analyzeReason = options.reason;

    this.buildPieces(opts.whitePiecesEl, 'white');
    this.buildPieces(opts.blackPiecesEl, 'black');

    const fen = this.buildFenIO(opts.fenIOEl);
    this.fenInput = fen.input;
    this.fenStatus = fen.status;

    this.cursorGlyph = element('span', 'editor-piece__glyph');
    this.cursorGlyph.setAttribute('aria-hidden', 'true');
    this.cursorPiece = element('div', 'editor-piece-cursor');
    this.cursorPiece.hidden = true;
    this.cursorPiece.setAttribute('aria-hidden', 'true');
    this.cursorPiece.append(this.cursorGlyph);
    document.body.append(this.cursorPiece);
    document.addEventListener('pointermove', this.handlePointerMove, { passive: true });
    document.addEventListener('mousemove', this.handlePointerMove, { passive: true });

    this.unsubscribe = this.store.subscribe(() => {
      if (this.active) this.render();
    });
    this.render();
  }

  get orientation(): Color {
    return this.store.orientation;
  }

  activate(): void {
    this.active = true;
    this.render();
    // The component may just have been re-parented into a column; recalculate
    // Chessground's board bounds once it is visible.
    this.cg.redrawAll();
  }

  deactivate(): void {
    this.active = false;
    this.cursorPiece.hidden = true;
  }

  refresh(): void {
    if (this.active) this.render();
  }

  applySettings(settings: Record<string, boolean>): void {
    this.store.setSwapPieceBoxes(settings.swapPieceBoxes ?? true);
  }

  /** Global shortcut hook. Returns true when the editor consumed the key. */
  handleKeydown(event: KeyboardEvent): boolean {
    if (isTypingTarget(event.target)) return false;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        this.store.undo();
        return true;
      }
      if (key === 'y' || (key === 'z' && event.shiftKey)) {
        this.store.redo();
        return true;
      }
      return false;
    }
    if (event.altKey || mod) return false;
    if (event.key === 'Escape') {
      this.store.deselect();
      return true;
    }
    if (event.key === 'f' || event.key === 'F') {
      this.store.flip();
      return true;
    }
    const role = roleForKey(event.key);
    if (role) {
      this.store.select({ color: event.shiftKey ? 'black' : 'white', role });
      return true;
    }
    return false;
  }

  dispose(): void {
    clearTimeout(this.statusTimer);
    clearTimeout(this.feedbackTimer);
    document.removeEventListener('pointermove', this.handlePointerMove);
    document.removeEventListener('mousemove', this.handlePointerMove);
    this.cursorPiece.remove();
    this.unsubscribe();
    this.cg.destroy();
  }

  private buildFeedback(boardEl: HTMLElement): void {
    const frame = boardEl.closest<HTMLElement>('.editor-board__frame');
    if (!frame) return;
    const feedback = element('div', 'editor-board__feedback');
    feedback.setAttribute('role', 'status');
    feedback.hidden = true;
    frame.append(feedback);
    this.feedback = feedback;
  }

  private showInvalidPawnFeedback(): void {
    if (!this.feedback) return;
    clearTimeout(this.feedbackTimer);
    this.feedback.textContent = 'Pawns cannot be placed on rank 1 or 8.';
    this.feedback.hidden = false;
    // Restart the animation so repeated attempts are still noticeable.
    this.feedback.classList.remove('editor-board__feedback--pulse');
    void this.feedback.offsetWidth;
    this.feedback.classList.add('editor-board__feedback--pulse');
    this.feedbackTimer = setTimeout(() => {
      if (this.feedback) this.feedback.hidden = true;
    }, 2400);
  }

  private bindBoard(boardEl: HTMLElement): void {
    // While a spare piece is selected, a click places it. Stop Chessground's
    // own mousedown/touchstart selection so a click on an occupied square
    // replaces the piece instead of starting a board move.
    const blockBoardGesture = (event: Event): void => {
      if (this.store.selected) event.stopPropagation();
    };
    boardEl.addEventListener('mousedown', blockBoardGesture, true);
    boardEl.addEventListener('touchstart', blockBoardGesture, { capture: true, passive: true });

    boardEl.addEventListener('click', event => {
      const selected = this.store.selected;
      if (!selected) return;
      const square = this.squareAt(event);
      if (square === undefined) return;
      if (!placementAllowed(square, selected)) {
        this.showInvalidPawnFeedback();
        return;
      }
      this.store.place(square, selected);
    });

    boardEl.addEventListener('contextmenu', event => {
      event.preventDefault();
      const square = this.squareAt(event);
      if (square !== undefined) this.store.remove(square);
    });
  }

  private squareAt(event: MouseEvent | TouchEvent): ReturnType<typeof parseSquare> {
    const key = this.keyAt(event);
    return key ? parseSquare(key) : undefined;
  }

  private keyAt(event: MouseEvent | TouchEvent): Key | undefined {
    const point =
      'clientX' in event
        ? ([event.clientX, event.clientY] as [number, number])
        : event.touches[0]
          ? ([event.touches[0].clientX, event.touches[0].clientY] as [number, number])
          : undefined;
    if (point) {
      const key = this.cg.getKeyAtDomPos(point);
      if (key) return key;
    }
    const target = event.target as Element | null;
    const square = target?.closest?.('square') as HTMLElement | null;
    return (square?.dataset.key as Key | undefined) ?? undefined;
  }

  private syncBoardFromCg(): void {
    const parsed = parseBoardFen(this.cg.getFen());
    if (parsed.isErr) {
      this.opts.onError?.(parsed.error.message);
      return;
    }
    if (introducedRestrictedPawn(this.store.snapshot.board, parsed.value) !== undefined) {
      // Free dragging can drop a pawn on its promotion rank. Reject the
      // board, snap Chessground back to the last valid position, and explain
      // why. The store enforces the same rule for every other caller.
      this.showInvalidPawnFeedback();
      // Restoring the FEN through set() also resets chessground's user
      // shapes, so pass the store's annotations back to keep the drawing.
      this.cg.set({ fen: this.store.fen, drawable: { shapes: this.drawShapes() } });
      return;
    }
    this.store.syncBoard(parsed.value);
  }

  private onDraw(shapes: DrawShape[]): void {
    const converted: EditorShape[] = [];
    for (const shape of shapes) {
      const orig = parseSquare(shape.orig);
      if (orig === undefined) continue;
      const dest = shape.dest ? parseSquare(shape.dest) : undefined;
      converted.push({
        orig,
        ...(dest !== undefined ? { dest } : {}),
        ...(shape.brush ? { brush: shape.brush } : {}),
      });
    }
    this.store.setShapes(converted);
  }

  private buildPositionInfo(root: HTMLElement): {
    epSelect: HTMLSelectElement;
    halfmoves: HTMLInputElement;
    fullmoves: HTMLInputElement;
  } {
    root.replaceChildren();
    const panel = element('div', 'editor-panel');
    panel.append(element('h3', 'editor-panel__title', 'Position Information'));

    const turnField = element('div', 'editor-field');
    turnField.append(element('span', 'editor-field__label', 'Side to move'));
    const segmented = element('div', 'editor-segmented');
    for (const color of ['white', 'black'] as const) {
      const toggle = button('editor-segmented__option', COLOR_LABEL[color]);
      toggle.setAttribute('aria-pressed', 'false');
      toggle.addEventListener('click', () => this.store.setTurn(color));
      this.turnButtons.set(color, toggle);
      segmented.append(toggle);
    }
    turnField.append(segmented);

    const castling = element('fieldset', 'editor-castling');
    castling.append(element('legend', undefined, 'Castling rights'));
    for (const right of CASTLING_RIGHTS) {
      const label = element('label', 'editor-castling__option');
      const input = element('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => {
        if (!this.store.setCastling(right, input.checked)) input.checked = false;
      });
      const text = element('span', undefined, castlingLabel(right));
      label.append(input, text);
      this.castlingInputs.set(right, input);
      castling.append(label);
    }

    const epField = element('label', 'editor-field');
    epField.append(element('span', 'editor-field__label', 'En passant target'));
    const epSelect = element('select', 'editor-field__control');
    epSelect.addEventListener('change', () => {
      const value = epSelect.value;
      this.store.setEnPassant(value ? parseSquare(value) : undefined);
    });
    epField.append(epSelect);

    const counters = element('div', 'editor-field editor-field--row');
    const halfLabel = element('label', 'editor-counter');
    const halfTitle = element('span', 'editor-counter__label');
    const halfInfo = element('span', 'editor-info');
    halfInfo.textContent = 'ⓘ';
    halfInfo.title =
      'Number of halfmoves (plies) since the last pawn move or capture. Used for the 50-move rule: 100 consecutive halfmoves without a pawn move or capture result in a draw.';
    halfInfo.setAttribute('role', 'img');
    halfInfo.setAttribute('aria-label', `Halfmove clock information: ${halfInfo.title}`);
    halfTitle.append('Halfmove clock', ' ', halfInfo);
    halfLabel.append(halfTitle);
    const halfmoves = element('input', 'editor-field__control');
    halfmoves.type = 'number';
    halfmoves.min = '0';
    halfmoves.max = '9999';
    halfmoves.step = '1';
    halfmoves.addEventListener('change', () => this.store.setHalfmoves(Number(halfmoves.value)));
    halfLabel.append(halfmoves);

    const fullLabel = element('label', 'editor-counter');
    fullLabel.append(element('span', undefined, 'Fullmove number'));
    const fullmoves = element('input', 'editor-field__control');
    fullmoves.type = 'number';
    fullmoves.min = '1';
    fullmoves.max = '9999';
    fullmoves.step = '1';
    fullmoves.addEventListener('change', () => this.store.setFullmoves(Number(fullmoves.value)));
    fullLabel.append(fullmoves);

    counters.append(halfLabel, fullLabel);
    panel.append(turnField, castling, epField, counters);
    root.append(panel);
    return { epSelect, halfmoves, fullmoves };
  }

  private buildOptions(root: HTMLElement): {
    undo: HTMLButtonElement;
    redo: HTMLButtonElement;
    analyze: HTMLButtonElement;
    reason: HTMLElement;
  } {
    root.replaceChildren();
    const panel = element('div', 'editor-panel');
    panel.append(element('h3', 'editor-panel__title', 'Editor Options'));

    const actions = element('div', 'editor-options');
    const undo = button('editor-option', 'Undo');
    const redo = button('editor-option', 'Redo');
    const flip = button('editor-option', 'Flip');
    const start = button('editor-option', 'Starting Position');
    const clear = button('editor-option', 'Clear Board');
    const analyze = button('editor-option editor-option--primary', 'Analyze');
    undo.addEventListener('click', () => this.store.undo());
    redo.addEventListener('click', () => this.store.redo());
    flip.addEventListener('click', () => this.store.flip());
    start.addEventListener('click', () => this.store.startPosition());
    clear.addEventListener('click', () => this.store.clearBoard());
    analyze.addEventListener('click', () => this.openAnalyze());
    actions.append(undo, redo, flip, start, clear, analyze);

    const reason = element('p', 'editor-options__reason');
    reason.setAttribute('aria-live', 'polite');
    panel.append(actions, reason);
    root.append(panel);
    return { undo, redo, analyze, reason };
  }

  private buildPieces(root: HTMLElement, color: Color): void {
    root.replaceChildren();
    const panel = element('div', 'editor-panel editor-pieces');
    const grid = element('div', 'editor-pieces__grid');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', `${COLOR_LABEL[color]} pieces`);

    // The hand is the neutral tool: it clears the active piece just like
    // Escape, so the user can move pieces on the board without placing a new
    // one. It is the first cell and shares the piece grid's compact shape.
    const hand = button('editor-piece editor-piece--hand', '');
    hand.title = 'Deselect piece (hand tool)';
    hand.setAttribute('aria-label', 'Deselect piece');
    hand.setAttribute('aria-pressed', 'true');
    hand.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6.5a1.5 1.5 0 0 0-3 0V10"/><path d="M15 10V5a1.5 1.5 0 0 0-3 0v5"/><path d="M12 10V4.5a1.5 1.5 0 0 0-3 0V12"/><path d="M9 11.5 7.3 9.8a1.5 1.5 0 0 0-2.1 2.1l3.6 3.6A5 5 0 0 0 12.3 17H14a5 5 0 0 0 5-5v-1"/></svg>';
    hand.addEventListener('click', () => this.store.deselect());
    this.handButtons.push(hand);
    grid.append(hand);

    for (const { role, label } of ROLES) {
      const pick = button('editor-piece', '');
      pick.dataset.color = color;
      pick.dataset.role = role;
      pick.title = `${COLOR_LABEL[color]} ${label.toLowerCase()}`;
      pick.setAttribute('aria-label', pick.title);
      pick.setAttribute('aria-pressed', 'false');
      const glyph = element('span', `editor-piece__glyph ${color} ${role}`);
      glyph.setAttribute('aria-hidden', 'true');
      pick.append(glyph);
      pick.addEventListener('click', () => {
        const selected = this.store.selected;
        if (selected?.color === color && selected.role === role) this.store.deselect();
        else this.store.select({ color, role });
      });
      this.pieceButtons.push(pick);
      grid.append(pick);
    }
    panel.append(grid);
    root.append(panel);
  }

  private updateCursorPiece(): void {
    const selected = this.store.selected;
    if (!this.active || !selected || !this.pointerKnown) {
      this.cursorPiece.hidden = true;
      return;
    }
    this.cursorGlyph.className = `editor-piece__glyph ${selected.color} ${selected.role}`;
    this.cursorPiece.style.left = `${Math.round(this.pointerX) + 12}px`;
    this.cursorPiece.style.top = `${Math.round(this.pointerY) + 12}px`;
    this.cursorPiece.hidden = false;
  }

  private buildFenIO(root: HTMLElement): {
    input: HTMLTextAreaElement;
    status: HTMLElement;
  } {
    root.replaceChildren();
    const panel = element('div', 'editor-panel editor-fen');
    panel.append(element('h3', 'editor-panel__title', 'FEN'));

    const label = element('label', 'editor-field');
    label.append(element('span', 'editor-field__label', 'Position FEN'));
    const input = element('textarea', 'editor-fen__input');
    input.rows = 3;
    input.spellcheck = false;
    input.placeholder = 'Paste a FEN to load it on the board';
    input.addEventListener('input', () => this.onFenInput());
    input.addEventListener('blur', () => this.onFenBlur());
    label.append(input);

    const actions = element('div', 'editor-fen__actions');
    const copyButton = button('editor-option', 'Copy FEN');
    const saveButton = button('editor-option editor-option--primary', 'Save Position');
    copyButton.addEventListener('click', () => void this.copyFen());
    saveButton.addEventListener('click', () => void this.savePosition());
    actions.append(copyButton, saveButton);

    const status = element('p', 'editor-fen__status');
    status.setAttribute('role', 'status');
    panel.append(label, actions, status);
    root.append(panel);
    return { input, status };
  }

  private onFenInput(): void {
    const value = this.fenInput.value.trim();
    if (!value || value === this.store.fen) {
      this.fenInput.removeAttribute('aria-invalid');
      this.clearStatus();
      return;
    }
    try {
      this.store.importFen(value);
      this.fenInput.removeAttribute('aria-invalid');
      this.setStatus('FEN updated.', 'ok');
    } catch (error) {
      this.fenInput.setAttribute('aria-invalid', 'true');
      this.setStatus(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  private onFenBlur(): void {
    if (this.fenInput.value === this.store.fen) return;
    this.fenInput.value = this.store.fen;
    this.fenInput.removeAttribute('aria-invalid');
    if (this.fenStatus.dataset.kind === 'error') this.clearStatus();
  }

  private async copyFen(): Promise<void> {
    const fen = this.store.fen;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(fen);
      } else {
        this.fenInput.focus();
        this.fenInput.select();
        document.execCommand('copy');
      }
      this.setStatus('FEN copied.', 'ok');
    } catch {
      this.setStatus('Could not copy the FEN. Select it and copy manually.', 'error');
    }
  }

  private async savePosition(): Promise<void> {
    try {
      await this.opts.onSavePosition(this.store.fen);
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  private openAnalyze(): void {
    const eligibility = analyzeEligibility(this.store.snapshot);
    if (!eligibility.ok) {
      this.opts.onError?.(eligibility.reason ?? 'This position cannot be analysed.');
      return;
    }
    const pages = this.opts.getAnalysisPages().filter(page => page.kind === 'analysis');
    const target = pages[0];
    if (!target) {
      this.opts.onError?.('Create an Analysis page before sending a position to analysis.');
      return;
    }
    this.opts.onAnalyze(this.store.fen, target.id);
  }

  private clearStatus(): void {
    clearTimeout(this.statusTimer);
    this.fenStatus.textContent = '';
    delete this.fenStatus.dataset.kind;
  }

  private setStatus(message: string, kind: 'ok' | 'error'): void {
    clearTimeout(this.statusTimer);
    this.fenStatus.textContent = message;
    this.fenStatus.dataset.kind = kind;
    if (kind === 'ok') {
      this.statusTimer = setTimeout(() => {
        if (this.fenStatus.textContent === message) {
          this.fenStatus.textContent = '';
          delete this.fenStatus.dataset.kind;
        }
      }, 4_000);
    }
  }

  private render(): void {
    const snapshot = this.store.snapshot;
    const orientationChanged = this.lastOrientation !== this.store.orientation;
    this.lastOrientation = this.store.orientation;

    this.cg.set({
      fen: this.store.fen,
      orientation: this.store.orientation,
      turnColor: snapshot.turn,
      drawable: { shapes: this.drawShapes() },
      movable: { free: true, color: 'both', showDests: false },
      highlight: { lastMove: false, check: false, custom: this.invalidRankHighlights() },
    });
    if (orientationChanged) this.opts.onOrientationChange?.(this.store.orientation);

    for (const [color, toggle] of this.turnButtons) {
      toggle.setAttribute('aria-pressed', String(snapshot.turn === color));
    }

    const available = castlingAvailability(snapshot);
    for (const right of CASTLING_RIGHTS) {
      const input = this.castlingInputs.get(right);
      if (!input) continue;
      input.checked = snapshot.castling[right];
      input.disabled = !available[right];
      input.title = available[right]
        ? castlingLabel(right)
        : `${castlingLabel(right)} needs the king and rook on their original squares`;
    }

    const targets = eligibleEnPassantTargets(snapshot);
    this.renderEnPassant(targets, snapshot.epSquare);

    if (document.activeElement !== this.halfmovesInput) {
      this.halfmovesInput.value = String(snapshot.halfmoves);
    }
    if (document.activeElement !== this.fullmovesInput) {
      this.fullmovesInput.value = String(snapshot.fullmoves);
    }

    this.undoButton.disabled = !this.store.canUndo;
    this.redoButton.disabled = !this.store.canRedo;

    const eligibility = analyzeEligibility(snapshot);
    this.analyzeButton.disabled = !eligibility.ok;
    this.analyzeButton.title = eligibility.ok ? 'Send this position to an Analysis page' : eligibility.reason ?? '';
    this.analyzeReason.textContent = eligibility.ok ? '' : eligibility.reason ?? '';

    const selected = this.store.selected;
    for (const pick of this.pieceButtons) {
      const on = selected?.color === pick.dataset.color && selected?.role === pick.dataset.role;
      pick.setAttribute('aria-pressed', String(on));
    }
    for (const hand of this.handButtons) {
      hand.setAttribute('aria-pressed', String(!selected));
    }

    if (document.activeElement !== this.fenInput) {
      this.fenInput.value = this.store.fen;
      this.fenInput.removeAttribute('aria-invalid');
    }
    this.updateCursorPiece();
  }

  /** Tint rank 1/8 while a pawn is selected, so the restriction is visible
   *  before a click or drop is attempted. */
  private invalidRankHighlights(): Map<Key, string> | undefined {
    if (this.store.selected?.role !== 'pawn') return undefined;
    const highlights = new Map<Key, string>();
    for (const file of 'abcdefgh') {
      highlights.set(`${file}1` as Key, 'pawn-invalid');
      highlights.set(`${file}8` as Key, 'pawn-invalid');
    }
    return highlights;
  }

  private renderEnPassant(targets: Square[], epSquare: Square | undefined): void {
    const values = ['', ...targets.map(square => makeSquare(square))];
    const signature = values.join(',');
    if (signature !== this.epSignature) {
      this.epSignature = signature;
      this.epSelect.replaceChildren();
      const none = element('option', undefined, 'None');
      none.value = '';
      this.epSelect.append(none);
      for (const value of values.slice(1)) {
        const option = element('option', undefined, value);
        option.value = value;
        this.epSelect.append(option);
      }
    }
    this.epSelect.value = epSquare === undefined ? '' : makeSquare(epSquare);
    this.epSelect.disabled = targets.length === 0;
  }

  private drawShapes(): DrawShape[] {
    return this.store.shapes.map(shape => ({
      orig: makeSquare(shape.orig),
      ...(shape.dest !== undefined ? { dest: makeSquare(shape.dest) } : {}),
      ...(shape.brush ? { brush: shape.brush } : {}),
    }));
  }
}

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest('input, textarea, select, [contenteditable="true"]') ||
      target.isContentEditable,
  );
};

const roleForKey = (key: string): Role | undefined => {
  switch (key.toLowerCase()) {
    case 'k':
      return 'king';
    case 'q':
      return 'queen';
    case 'r':
      return 'rook';
    case 'b':
      return 'bishop';
    case 'n':
      return 'knight';
    case 'p':
      return 'pawn';
    default:
      return undefined;
  }
};

export const initEditorPage = (opts: EditorPageOptions): EditorPageController =>
  new EditorPageController(opts);
