// Milestone 7: study library and editor. Real shell markup, a real App, and
// an in-memory command backend reached through the same LibraryApi surface
// the Tauri commands expose.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { App } from '../src/app';
import type {
  FolderWithCounts,
  LibraryApi,
  Study,
  StudyCreateInput,
  StudyPosition,
  StudyPositionCreateInput,
  StudyPositionUpdateInput,
  StudyQuery,
  StudyUpdateInput,
  StudyWithPositions,
  StudyType,
} from '../src/libraryDb';

let dom: JSDOM;
let doc: Document;
let win: JSDOM['window'];
let pristine: HTMLElement;

before(() => {
  dom = new JSDOM(readFileSync(join(process.cwd(), 'index.html'), 'utf8'), {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  win = dom.window;
  doc = win.document;
  for (const key of [
    'document',
    'HTMLElement',
    'SVGElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'CustomEvent',
    'getComputedStyle',
    'DOMRect',
  ] as const) {
    if (!(key in globalThis))
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = win.document;
  globalThis.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  if (!win.devicePixelRatio)
    Object.defineProperty(win, 'devicePixelRatio', { value: 1, configurable: true });
  pristine = doc.querySelector<HTMLElement>('.studies')!.cloneNode(true) as HTMLElement;
});

after(() => win.close());

type AppConstructor = new (
  element: HTMLElement,
  events: { onJump: () => void; onError: (msg: string) => void },
  pgn?: string,
) => App;

let AppCtor: AppConstructor;
let initStudiesView: (typeof import('../src/studiesView'))['initStudiesView'];
let initStudyEditor: (typeof import('../src/studyEditor'))['initStudyEditor'];
let studyTreePgn: (typeof import('../src/studyEditor'))['studyTreePgn'];
let openSavedPosition: (typeof import('../src/libraryDb'))['openSavedPosition'];
let nagToGlyph: (typeof import('../src/tree/glyphs'))['nagToGlyph'];

before(async () => {
  ({ App: AppCtor } = await import('../src/app'));
  ({ initStudiesView } = await import('../src/studiesView'));
  ({ initStudyEditor, studyTreePgn } = await import('../src/studyEditor'));
  ({ openSavedPosition } = await import('../src/libraryDb'));
  ({ nagToGlyph } = await import('../src/tree/glyphs'));
});

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const ENDGAME = '8/8/8/8/8/5QK1/8/6k1 w - - 0 1';

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
const flush = async (): Promise<void> => {
  await tick();
  await tick();
  await tick();
};

const click = (el: Element): void => {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
};

const makeApp = (pgn?: string): App => {
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return new AppCtor(el, { onJump: () => {}, onError: () => {} }, pgn);
};

const dlgButton = (text: string): HTMLButtonElement => {
  const button = [...doc.querySelectorAll<HTMLButtonElement>('.cm-overlay button')].find(
    item => item.textContent === text,
  );
  assert.ok(button, `dialog button ${text}`);
  return button;
};

const field = <T extends HTMLElement>(name: string): T => {
  const el = doc.querySelector<T>(`[data-field="${name}"]`);
  assert.ok(el, `field ${name}`);
  return el;
};

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

class FakeStudyBackend {
  calls: Call[] = [];
  folders: FolderWithCounts[] = [
    {
      id: 'default:positions',
      name: 'Positions',
      parentId: null,
      sortOrder: 3,
      createdAt: 1,
      positionCount: 0,
      subfolderCount: 0,
    },
  ];
  studies = new Map<string, Study>();
  positions = new Map<string, StudyPosition>();
  seq = 0;

  constructor() {
    this.addStudy('Opening lab', 'opening', null, [
      { name: 'Main', fen: START, treePgn: '1. e4 e5 *' },
      { name: 'Endgame', fen: ENDGAME, treePgn: null },
    ]);
  }

  private now(): number {
    return 1000 + ++this.seq;
  }

  addStudy(
    title: string,
    type: StudyType,
    folderId: string | null,
    positions: Array<{ name: string | null; fen: string; treePgn: string | null }>,
  ): StudyWithPositions {
    const id = `s${++this.seq}`;
    const study: Study = {
      id,
      title,
      description: null,
      type,
      folderId,
      positionCount: positions.length,
      createdAt: this.now(),
      modifiedAt: this.now(),
    };
    this.studies.set(id, study);
    positions.forEach((item, index) => {
      const position: StudyPosition = {
        id: `p${++this.seq}`,
        studyId: id,
        savedPositionId: null,
        name: item.name,
        description: null,
        fen: item.fen,
        treePgn: item.treePgn,
        sortOrder: index,
        createdAt: this.now(),
        modifiedAt: this.now(),
      };
      this.positions.set(position.id, position);
      if (index === 0 && title === 'Opening lab') this.firstPositionId = position.id;
      if (index === 1 && title === 'Opening lab') this.secondPositionId = position.id;
    });
    return this.getStudy(id);
  }

  firstPositionId = '';
  secondPositionId = '';

  private withStudy(study: Study): Study {
    return {
      ...study,
      positionCount: [...this.positions.values()].filter(p => p.studyId === study.id).length,
    };
  }

  getStudy(id: string): StudyWithPositions {
    const study = this.studies.get(id);
    assert.ok(study, `study ${id}`);
    return {
      ...this.withStudy(study),
      positions: [...this.positions.values()]
        .filter(position => position.studyId === id)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)),
    };
  }

  async info(): Promise<never> { throw new Error('unused'); }
  async listFolders(): Promise<FolderWithCounts[]> { return this.folders.map(f => ({ ...f })); }
  async createStudy(input: StudyCreateInput): Promise<StudyWithPositions> {
    this.calls.push({ cmd: 'db_study_create', args: { input } });
    return this.addStudy(input.title, input.studyType ?? 'opening', input.folderId ?? null, [
      { name: input.positionName ?? null, fen: input.fen ?? START, treePgn: input.treePgn ?? null },
    ]);
  }
  async queryStudies(input: StudyQuery = {}): Promise<Study[]> {
    this.calls.push({ cmd: 'db_study_query', args: { input } });
    const search = (input.search ?? '').trim().toLowerCase();
    return [...this.studies.values()]
      .filter(study =>
        (!input.folderId || study.folderId === input.folderId) &&
        (!input.unfiled || study.folderId === null) &&
        (!input.kind || study.type === input.kind) &&
        (!search ||
          study.title.toLowerCase().includes(search) ||
          (study.description ?? '').toLowerCase().includes(search)))
      .map(study => this.withStudy(study));
  }
  async updateStudy(input: StudyUpdateInput): Promise<Study> {
    this.calls.push({ cmd: 'db_study_update', args: { input } });
    const study = this.studies.get(input.id);
    assert.ok(study);
    const next = {
      ...study,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.studyType !== undefined ? { type: input.studyType } : {}),
      ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
      modifiedAt: this.now(),
    };
    this.studies.set(next.id, next);
    return this.withStudy(next);
  }
  async moveStudy(id: string, folderId: string | null = null): Promise<Study> {
    return this.updateStudy({ id, folderId });
  }
  async deleteStudy(id: string): Promise<void> {
    this.calls.push({ cmd: 'db_study_delete', args: { id } });
    this.studies.delete(id);
    for (const [positionId, position] of this.positions) {
      if (position.studyId === id) this.positions.delete(positionId);
    }
  }
  async addStudyPosition(input: StudyPositionCreateInput): Promise<StudyPosition> {
    this.calls.push({ cmd: 'db_study_position_add', args: { input } });
    const study = this.studies.get(input.studyId);
    assert.ok(study);
    const position: StudyPosition = {
      id: `p${++this.seq}`,
      studyId: input.studyId,
      savedPositionId: input.savedPositionId ?? null,
      name: input.name ?? null,
      description: input.description ?? null,
      fen: input.fen ?? START,
      treePgn: input.treePgn ?? null,
      sortOrder: [...this.positions.values()].filter(p => p.studyId === input.studyId).length,
      createdAt: this.now(),
      modifiedAt: this.now(),
    };
    this.positions.set(position.id, position);
    return position;
  }
  async updateStudyPosition(input: StudyPositionUpdateInput): Promise<StudyPosition> {
    this.calls.push({ cmd: 'db_study_position_update', args: { input } });
    const position = this.positions.get(input.id);
    assert.ok(position);
    const next: StudyPosition = {
      ...position,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.fen !== undefined ? { fen: input.fen } : {}),
      ...(input.treePgn !== undefined ? { treePgn: input.treePgn } : {}),
      modifiedAt: this.now(),
    };
    this.positions.set(next.id, next);
    return next;
  }
  async removeStudyPosition(id: string): Promise<void> {
    this.calls.push({ cmd: 'db_study_position_remove', args: { id } });
    this.positions.delete(id);
  }
  async reorderStudyPosition(studyId: string, positionId: string, toIndex: number): Promise<void> {
    this.calls.push({ cmd: 'db_study_position_reorder', args: { studyId, positionId, toIndex } });
    const ordered = [...this.positions.values()]
      .filter(position => position.studyId === studyId)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const from = ordered.findIndex(position => position.id === positionId);
    const [moved] = ordered.splice(from, 1);
    ordered.splice(toIndex, 0, moved!);
    ordered.forEach((position, index) => this.positions.set(position.id, { ...position, sortOrder: index }));
  }
}

const p = (app: App): string => app.exportPgn();

test('studyTreePgn is self-contained, keeps root annotations, and opens at the root', () => {
  const app = makeApp();
  app.setComment('', 'Root idea');
  app.setGlyphs('', [nagToGlyph(1)]);
  app.setShapes([{ orig: 'e2', dest: 'e4', brush: 'green' }]);
  app.playUci('e2e4');
  app.setComment(app.path, 'King pawn');
  const pgn = studyTreePgn(app);
  assert.ok(pgn);
  assert.ok(!pgn.includes('KMPath'), 'study trees never carry a saved-node path');
  assert.ok(pgn.includes('KMRootGlyphs'), 'root NAGs have their own header');
  assert.ok(pgn.includes('[%cal Ge2e4]'));
  assert.ok(pgn.includes('King pawn'));

  const loaded = makeApp();
  assert.equal(openSavedPosition(loaded, { fen: START, treePgn: pgn }), true);
  assert.equal(loaded.path, '');
  assert.equal(loaded.node.comments?.[0]?.text, 'Root idea');
  assert.equal(loaded.node.glyphs?.[0]?.id, 1);
  assert.equal(loaded.node.shapes?.[0]?.orig, 'e2');
  assert.ok(p(loaded).includes('e4'));
});

test('study library creates, filters, edits, and deletes studies', async () => {
  const backend = new FakeStudyBackend();
  const shell = pristine.cloneNode(true) as HTMLElement;
  doc.body.appendChild(shell);
  const opened: string[] = [];
  const view = initStudiesView(shell, {
    api: backend as unknown as LibraryApi,
    onOpen: id => opened.push(id),
  });
  await flush();
  assert.equal(shell.querySelectorAll('.studies__item').length, 1);
  assert.match(shell.querySelector('.studies__item')!.textContent ?? '', /Opening lab/);

  click(shell.querySelector('.studies__new')!);
  const title = field<HTMLInputElement>('title');
  title.value = 'Endgame technique';
  field<HTMLSelectElement>('type').value = 'endgame';
  click(dlgButton('Create'));
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(backend.studies.size, 2);
  const created = [...backend.studies.values()].find(study => study.title === 'Endgame technique');
  assert.ok(created);
  assert.equal(created!.type, 'endgame');

  await view.refresh();
  const kind = shell.querySelector<HTMLSelectElement>('.studies__kind')!;
  kind.value = 'endgame';
  kind.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.equal(shell.querySelectorAll('.studies__item').length, 1);

  const edit = [...shell.querySelectorAll<HTMLButtonElement>('.studies__item .cm-btn')].find(
    button => button.textContent === 'Edit',
  )!;
  click(edit);
  field<HTMLInputElement>('title').value = 'Rook endings';
  click(dlgButton('Save'));
  await flush();
  assert.ok([...backend.studies.values()].some(study => study.title === 'Rook endings'));

  const del = [...shell.querySelectorAll<HTMLButtonElement>('.studies__item .cm-btn')].find(
    button => button.textContent === 'Delete',
  )!;
  click(del);
  click(dlgButton('Delete'));
  await flush();
  assert.equal(backend.studies.size, 1);
  shell.remove();
});

test('study editor saves trees, switches positions, manages order, and edits marks', async () => {
  const backend = new FakeStudyBackend();
  const shell = doc.querySelector<HTMLElement>('.analyse')!.cloneNode(true) as HTMLElement;
  doc.body.appendChild(shell);
  const bar = shell.querySelector<HTMLElement>('.study-bar')!;
  const app = makeApp();
  const errors: string[] = [];
  let exited = false;
  const editor = initStudyEditor(app, bar, {
    api: backend as unknown as LibraryApi,
    onError: message => errors.push(message),
    onExit: () => {
      exited = true;
    },
  });
  assert.equal(await editor.open('s1'), true);
  assert.equal(bar.hidden, false);
  assert.equal(shell.querySelector('.analyse > .study-bar'), null, 'no study block above the pages');
  assert.ok(bar.closest('.analyse__moves-head'), 'the study name lives in the move-tree header');
  const panel = bar.querySelector<HTMLElement>('.study-bar__panel')!;
  assert.equal(panel.hidden, true, 'the editor panel starts collapsed');
  click(bar.querySelector('.study-bar__toggle')!);
  assert.equal(panel.hidden, false);
  click(bar.querySelector('.study-bar__toggle')!);
  assert.equal(panel.hidden, true);
  assert.equal(app.node.fen, START);

  app.playUci('e2e4');
  app.setComment(app.path, 'Take the centre');
  app.setGlyphs(app.path, [nagToGlyph(1)]);
  app.setShapes([{ orig: 'e2', dest: 'e4', brush: 'green' }]);
  editor.sync();
  assert.equal(editor.isDirty(), true);
  assert.equal(shell.querySelectorAll('.study-bar__shape').length, 1);

  assert.equal(await editor.save(), true);
  assert.equal(editor.isDirty(), false);
  const first = backend.positions.get(backend.firstPositionId)!;
  assert.ok(first.treePgn?.includes('e4'));
  assert.ok(first.treePgn?.includes('Take the centre'));
  assert.ok(first.treePgn?.includes('$1'));
  assert.ok(first.treePgn?.includes('[%cal Ge2e4]'));
  assert.ok(!first.treePgn?.includes('KMPath'));

  // Recolouring and removing a mark both commit to the tree and dirty it.
  editor.sync();
  const swatches = [...shell.querySelectorAll<HTMLButtonElement>('.study-bar__swatch')];
  click(swatches[1]!);
  assert.equal(app.node.shapes?.[0]?.brush, 'red');
  editor.sync();
  click(shell.querySelector<HTMLButtonElement>('.study-bar__shape-remove')!);
  assert.equal(app.node.shapes?.length, 0);
  click(shell.querySelector<HTMLButtonElement>('.study-bar__clear-marks')!);

  // Unsaved edits guard a position switch until discarded.
  app.playUci('e7e5');
  const select = shell.querySelector<HTMLSelectElement>('.study-bar__position-select')!;
  select.value = backend.secondPositionId;
  select.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.ok(doc.querySelector('.cm-overlay'));
  click(dlgButton('Discard'));
  await flush();
  assert.equal(app.initialFen, ENDGAME);

  // Add the current board as a new independent starting position.
  click(shell.querySelector('.study-bar__add')!);
  field<HTMLInputElement>('position-name').value = 'Queen mate';
  click(dlgButton('Save'));
  await flush();
  assert.equal(backend.positions.get(backend.firstPositionId)!.studyId, 's1');
  assert.equal(
    [...backend.positions.values()].filter(position => position.studyId === 's1').length,
    3,
  );
  assert.ok([...backend.positions.values()].some(position => position.name === 'Queen mate'));

  // Move the selected position and remove another one.
  select.value = backend.secondPositionId;
  select.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  click(shell.querySelector('.study-bar__down')!);
  await flush();
  assert.ok(backend.calls.some(call => call.cmd === 'db_study_position_reorder'));

  click(shell.querySelector('.study-bar__remove')!);
  click(dlgButton('Remove'));
  await flush();
  assert.equal(
    [...backend.positions.values()].filter(position => position.studyId === 's1').length,
    2,
  );

  click(shell.querySelector('.study-bar__back')!);
  assert.equal(exited, true);
  editor.close();
  assert.equal(bar.hidden, true);
  assert.equal(errors.length, 0);
  shell.remove();
});
