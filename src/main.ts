import { App } from './app';
import { renderMoveList } from './movelist';

const boardEl = document.querySelector<HTMLElement>('.board')!;
const movesEl = document.querySelector<HTMLElement>('.moves')!;
const pgnEl = document.querySelector<HTMLTextAreaElement>('.pgn-input')!;
const exportEl = document.querySelector<HTMLButtonElement>('.pgn-export')!;
const errorEl = document.querySelector<HTMLElement>('.error')!;

let app: App;

const redraw = (): void => {
  renderMoveList(movesEl, app);
};

app = new App(boardEl, {
  onJump: redraw,
  onError: msg => {
    errorEl.textContent = msg;
  },
});

pgnEl.value = app.exportPgn();

document.querySelector('.pgn-load')!.addEventListener('click', () => {
  errorEl.textContent = '';
  if (app.setPgn(pgnEl.value)) redraw();
});

exportEl.addEventListener('click', () => {
  pgnEl.value = app.exportPgn();
});

window.addEventListener('keydown', e => {
  if (e.target instanceof HTMLTextAreaElement) return;
  switch (e.key) {
    case 'ArrowLeft':
      app.prev();
      break;
    case 'ArrowRight':
      app.next();
      break;
    case 'Home':
      app.first();
      break;
    case 'End':
      app.last();
      break;
  }
});

redraw();
