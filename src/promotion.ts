// Promotion picker, adapted from lila's ui/lib/src/game/promotion.ts.
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: plain DOM instead of snabbdom, and the piece previews use
// the same CSS custom properties as the live board.
//
// The overlay sits over the board and offers queen, knight, rook and bishop.
// It never promotes on its own: the caller commits only after a choice, and
// dismissing the overlay restores the pre-move position.

import type { PromotionRole } from './app';

const PROMOTION_ROLES: readonly PromotionRole[] = ['q', 'n', 'r', 'b'];

const ROLE_LABELS: Record<PromotionRole, string> = {
  q: 'queen',
  n: 'knight',
  r: 'rook',
  b: 'bishop',
};

/** CSS class used by the board's piece rules (queen, knight, ...). */
const ROLE_CLASSES: Record<PromotionRole, string> = {
  q: 'queen',
  n: 'knight',
  r: 'rook',
  b: 'bishop',
};

const KEY_TO_ROLE: Record<string, PromotionRole> = {
  q: 'q',
  n: 'n',
  r: 'r',
  b: 'b',
};

export interface PromotionPickerOptions {
  /** The board element (`.main-board`, which is Chessground's `.cg-wrap`). */
  board: HTMLElement;
  /** Promotion square, e.g. `a8`. */
  dest: Key;
  /** Colour of the promoting pawn. */
  color: Color;
  /** Current board orientation. */
  orientation: Color;
  onChoose: (role: PromotionRole) => void;
  onCancel: () => void;
}

export interface PromotionPicker {
  /** Remove the overlay without reporting a choice or a cancellation. */
  dismiss: () => void;
  element: HTMLElement;
}

/** Screen column of the destination square, matching lila's overlay. */
const columnPercent = (dest: Key, orientation: Color): number => {
  const file = dest.charCodeAt(0) - 97;
  return (orientation === 'white' ? file : 7 - file) * 12.5;
};

/** Whether the promotion rank is drawn at the top of the board. */
const promotesAtTop = (color: Color, orientation: Color): boolean => color === orientation;

export function showPromotionPicker(options: PromotionPickerOptions): PromotionPicker {
  const doc = options.board.ownerDocument;
  const overlay = doc.createElement('div');
  overlay.className = 'promotion-choice';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Choose a promotion piece');

  const left = columnPercent(options.dest, options.orientation);
  const top = promotesAtTop(options.color, options.orientation);
  const buttons: HTMLButtonElement[] = [];

  let closed = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    overlay.remove();
    doc.removeEventListener('keydown', onKey, true);
  };

  const choose = (role: PromotionRole): void => {
    close();
    options.onChoose(role);
  };

  const cancel = (): void => {
    close();
    options.onCancel();
  };

  for (const [index, role] of PROMOTION_ROLES.entries()) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'promotion-choice__square';
    button.dataset.promotion = role;
    button.style.left = `${left}%`;
    button.style.top = `${(top ? index : 7 - index) * 12.5}%`;
    button.title = `Promote to ${ROLE_LABELS[role]}`;
    button.setAttribute('aria-label', button.title);

    const piece = doc.createElement('piece');
    piece.className = `${ROLE_CLASSES[role]} ${options.color}`;
    piece.setAttribute('aria-hidden', 'true');
    button.append(piece);

    button.addEventListener('click', event => {
      event.stopPropagation();
      choose(role);
    });
    buttons.push(button);
    overlay.append(button);
  }

  overlay.addEventListener('click', event => {
    // Clicking the dimmed area around the four choices cancels, like lila.
    if (event.target === overlay) cancel();
  });
  overlay.addEventListener('contextmenu', event => event.preventDefault());

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Tab') return; // keep keyboard focus navigation usable
    // The picker is modal: arrow keys, Home/End and f must not move the board
    // or flip it behind the overlay.
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
      return;
    }
    const role = KEY_TO_ROLE[event.key.toLowerCase()];
    if (role) {
      event.preventDefault();
      choose(role);
    }
  };

  doc.addEventListener('keydown', onKey, true);
  options.board.append(overlay);
  buttons[0]?.focus();

  return { dismiss: close, element: overlay };
}
