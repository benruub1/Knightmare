// transferDialogs.ts: the PGN import window (paste or browse) and the
// export window (game info / variations / annotations toggles, live).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { pgnLoadDialog, textExportDialog } from '../src/transferDialogs';

const dom = new JSDOM('<!doctype html><body></body>', {
  pretendToBeVisual: true,
  url: 'http://localhost/',
});
const doc = dom.window.document;
const win = dom.window as unknown as Record<string, unknown> & typeof dom.window;

for (const key of [
  'document',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'getComputedStyle',
  'DOMRect',
] as const) {
  if (!(key in globalThis)) (globalThis as Record<string, unknown>)[key] = win[key];
}
(globalThis as Record<string, unknown>).window = win;
(globalThis as Record<string, unknown>).document = win.document;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
};

test('import window resolves pasted PGN text', async () => {
  const promise = pgnLoadDialog();
  const area = doc.querySelector<HTMLTextAreaElement>('[data-field="import-text"]')!;
  const importButton = doc.querySelector<HTMLButtonElement>('[data-action="import"]')!;
  assert.equal(importButton.disabled, true, 'nothing to import yet');
  area.value = '1. e4 e5 2. Nf3 Nc6 *';
  area.dispatchEvent(new dom.window.Event('input'));
  assert.equal(importButton.disabled, false);
  importButton.click();
  assert.equal(await promise, '1. e4 e5 2. Nf3 Nc6 *');
  assert.equal(doc.querySelector('.cm-overlay'), null, 'the window closed');
});

test('import window resolves a browsed file (.pgn/.txt/.text)', async () => {
  const promise = pgnLoadDialog();
  const fileInput = doc.querySelector<HTMLInputElement>('input[type="file"]')!;
  assert.match(fileInput.accept, /\.pgn/);
  assert.match(fileInput.accept, /\.txt/);
  assert.match(fileInput.accept, /\.text/);
  const fakeFile = {
    name: 'game.txt',
    size: 13,
    text: async () => '1. d4 d5 *',
  };
  Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true });
  fileInput.dispatchEvent(new dom.window.Event('change'));
  await settle();
  const info = doc.querySelector('.pgn-import__file-info')!;
  assert.match(info.textContent ?? '', /game\.txt/);
  doc.querySelector<HTMLButtonElement>('[data-action="import"]')!.click();
  assert.equal(await promise, '1. d4 d5 *');
});

test('import window cancels with null', async () => {
  const promise = pgnLoadDialog();
  doc.querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
  assert.equal(await promise, null);
});

const SAMPLE_PGN = '[White "A"]\n[Black "B"]\n\n1. e4 { note } e5 (1... c5) *';
const toggle = (field: string, checked: boolean): void => {
  const box = doc.querySelector<HTMLInputElement>(`input[data-field="${field}"]`)!;
  box.checked = checked;
  box.dispatchEvent(new dom.window.Event('change'));
};
const closeExportWindow = async (promise: Promise<void>): Promise<void> => {
  const close = [...doc.querySelectorAll<HTMLButtonElement>('button')].find(
    button => button.textContent === 'Close',
  )!;
  close.click();
  await promise;
  assert.equal(doc.querySelector('.cm-overlay'), null, 'the window closed');
};

test('PGN export window toggles game info, variations and annotations live', async () => {
  const promise = textExportDialog('Export PGN', SAMPLE_PGN, 'game.pgn', true);
  const area = doc.querySelector<HTMLTextAreaElement>('[data-field="export-text"]')!;
  const gameInfo = doc.querySelector<HTMLInputElement>('input[data-field="game-info"]')!;
  const variations = doc.querySelector<HTMLInputElement>('input[data-field="variations"]')!;
  const annotations = doc.querySelector<HTMLInputElement>('input[data-field="annotations"]')!;
  assert.deepEqual([gameInfo.checked, variations.checked, annotations.checked], [true, true, true]);
  assert.deepEqual(
    [...doc.querySelectorAll('.pgn-export-option')].map(row => row.textContent?.trim()),
    ['Game info', 'Variations', 'Annotations'],
    'one short labelled row per option',
  );
  assert.equal(area.value, SAMPLE_PGN, 'everything is included by default');

  toggle('variations', false);
  assert.ok(!area.value.includes('c5'), area.value);
  assert.ok(area.value.includes('[White "A"]'), area.value);
  assert.ok(area.value.includes('{ note }'), area.value);

  toggle('annotations', false);
  assert.ok(!area.value.includes('{'), area.value);

  toggle('game-info', false);
  assert.ok(area.value.startsWith('1. e4'), area.value);

  toggle('variations', true);
  toggle('annotations', true);
  toggle('game-info', true);
  assert.equal(area.value, SAMPLE_PGN, 're-checking restores the full PGN');
  await closeExportWindow(promise);
});

test('plain text export window has no PGN options', async () => {
  const promise = textExportDialog('Export FEN', '8/8/8/8/8/8/8/8 w - - 0 1', 'position.fen');
  assert.equal(doc.querySelector('input[data-field="game-info"]'), null);
  assert.equal(
    doc.querySelector<HTMLTextAreaElement>('[data-field="export-text"]')!.value,
    '8/8/8/8/8/8/8/8 w - - 0 1',
  );
  await closeExportWindow(promise);
});
