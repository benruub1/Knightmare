// Promotion picker: four real choices on the promotion file, positioned for
// both orientations, with click and keyboard paths.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { showPromotionPicker } from '../src/promotion';

const setup = () => {
  const dom = new JSDOM('<!doctype html><html><body><div class="main-board"></div></body></html>');
  const doc = dom.window.document;
  const board = doc.querySelector<HTMLElement>('.main-board')!;
  return { dom, doc, board };
};

const open = (
  board: HTMLElement,
  color: Color = 'white',
  orientation: Color = 'white',
  dest: Key = 'a8',
) => {
  const chosen: string[] = [];
  let cancels = 0;
  const picker = showPromotionPicker({
    board,
    dest,
    color,
    orientation,
    onChoose: role => chosen.push(role),
    onCancel: () => {
      cancels += 1;
    },
  });
  return { picker, chosen, cancels: () => cancels };
};

test('offers queen, knight, rook and bishop on the promotion square', () => {
  const { board } = setup();
  const { picker } = open(board);
  const squares = [...picker.element.querySelectorAll<HTMLElement>('.promotion-choice__square')];

  assert.deepEqual(
    squares.map(square => square.dataset.promotion),
    ['q', 'n', 'r', 'b'],
  );
  assert.deepEqual(
    squares.map(square => square.style.left),
    ['0%', '0%', '0%', '0%'],
  );
  // White promoting on a8: top rank, choices stacked downwards.
  assert.deepEqual(
    squares.map(square => square.style.top),
    ['0%', '12.5%', '25%', '37.5%'],
  );
  assert.deepEqual(
    squares.map(square => square.querySelector('piece')!.className),
    ['queen white', 'knight white', 'rook white', 'bishop white'],
  );
  assert.equal(squares[0]!.getAttribute('aria-label'), 'Promote to queen');
});

test('mirrors the column and stack when the board is flipped', () => {
  const { board } = setup();
  const { picker } = open(board, 'white', 'black', 'a8');
  const squares = [...picker.element.querySelectorAll<HTMLElement>('.promotion-choice__square')];

  assert.deepEqual(
    squares.map(square => square.style.left),
    ['87.5%', '87.5%', '87.5%', '87.5%'],
  );
  assert.deepEqual(
    squares.map(square => square.style.top),
    ['87.5%', '75%', '62.5%', '50%'],
  );
});

test('clicking a piece reports the choice and closes the overlay', () => {
  const { board } = setup();
  const { picker, chosen, cancels } = open(board);
  const knight = picker.element.querySelector<HTMLButtonElement>('[data-promotion="n"]')!;
  knight.click();

  assert.deepEqual(chosen, ['n']);
  assert.equal(cancels(), 0);
  assert.equal(board.querySelector('.promotion-choice'), null);
  assert.equal(board.ownerDocument.querySelector('.promotion-choice'), null);
});

test('keyboard letters choose a piece and Escape cancels', () => {
  const { dom, doc, board } = setup();
  const first = open(board);
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'r', bubbles: true }));
  assert.deepEqual(first.chosen, ['r']);

  const second = open(board);
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(second.cancels(), 1);
  assert.deepEqual(second.chosen, []);
  assert.equal(board.querySelector('.promotion-choice'), null);
});

test('clicking the dimmed board cancels, and dismiss() is silent', () => {
  const { board } = setup();
  const first = open(board);
  first.picker.element.click();
  assert.equal(first.cancels(), 1);
  assert.equal(board.querySelector('.promotion-choice'), null);

  const second = open(board);
  second.picker.dismiss();
  assert.equal(second.cancels(), 0);
  assert.equal(board.querySelector('.promotion-choice'), null);
});
