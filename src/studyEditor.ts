// Study editing reuses the normal analysis board and move tree. A study is
// one or more independent starting positions, each with its own complete
// tree; this module owns the move-tree header label and its popover panel,
// which switch positions, save the current tree, edit metadata, and
// recolour/remove board marks.
import type { App } from './app';
import { confirmDialog } from './dialogs';
import {
  openSavedPosition,
  type LibraryApi,
  type Position,
  type StudyPosition,
  type StudyWithPositions,
} from './libraryDb';
import { glyphsToNags } from './tree/glyphs';
import { renderFullPgn } from './tree/pgnExport';
import type { Shape, ShapeBrush } from './tree/types';
import { KM_ROOT_GLYPHS_HEADER, encodeKmRootGlyphs } from './positionTreeFormat';
import { studyPositionFormDialog } from './studyForm';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const BRUSHES: readonly ShapeBrush[] = ['green', 'red', 'blue', 'yellow'];

export interface StudyEditorOptions {
  api: LibraryApi;
  onError: (message: string) => void;
  /** Leave study mode (main clears the session and shows the Study view). */
  onExit: () => void;
}

export interface StudyEditor {
  root: HTMLElement;
  open(studyId: string): Promise<boolean>;
  /** Add a saved position to any study; refreshes the editor when it is open. */
  addSavedPosition(studyId: string, position: Position): Promise<void>;
  close(): void;
  isDirty(): boolean;
  confirmDiscard(): Promise<boolean>;
  /** Called after every board/tree redraw to keep save/mark chrome current. */
  sync(): void;
  /** Save the current starting position's tree. */
  save(): Promise<boolean>;
  currentStudy(): StudyWithPositions | null;
}

/** Study tree PGN: self-contained, no KMPath (opens at its root). */
export function studyTreePgn(app: App): string | null {
  const root = app.tree.root;
  const rootGlyphs = glyphsToNags(root.glyphs);
  const hasContent =
    root.children.length > 0 ||
    (root.comments?.length ?? 0) > 0 ||
    (root.shapes?.length ?? 0) > 0 ||
    rootGlyphs.length > 0;
  if (!hasContent && app.initialFen === START_FEN) return null;
  const headers: Array<[string, string]> = [];
  if (rootGlyphs.length > 0) headers.push([KM_ROOT_GLYPHS_HEADER, encodeKmRootGlyphs(rootGlyphs)]);
  return renderFullPgn(root, app.initialFen, app.variant, headers);
}

const brushOf = (shape: Shape): ShapeBrush => shape.brush ?? 'green';

export function initStudyEditor(
  app: App,
  root: HTMLElement,
  opts: StudyEditorOptions,
): StudyEditor {
  const titleEl = root.querySelector<HTMLElement>('.study-bar__title')!;
  const typeEl = root.querySelector<HTMLElement>('.study-bar__type')!;
  const toggleEl = root.querySelector<HTMLButtonElement>('.study-bar__toggle')!;
  const panelEl = root.querySelector<HTMLElement>('.study-bar__panel')!;
  const backEl = root.querySelector<HTMLButtonElement>('.study-bar__back')!;
  const selectEl = root.querySelector<HTMLSelectElement>('.study-bar__position-select')!;
  const addEl = root.querySelector<HTMLButtonElement>('.study-bar__add')!;
  const renameEl = root.querySelector<HTMLButtonElement>('.study-bar__rename')!;
  const upEl = root.querySelector<HTMLButtonElement>('.study-bar__up')!;
  const downEl = root.querySelector<HTMLButtonElement>('.study-bar__down')!;
  const removeEl = root.querySelector<HTMLButtonElement>('.study-bar__remove')!;
  const statusEl = root.querySelector<HTMLElement>('.study-bar__status')!;
  const paletteEl = root.querySelector<HTMLElement>('.study-bar__palette')!;
  const chipsEl = root.querySelector<HTMLElement>('.study-bar__shape-chips')!;
  const clearEl = root.querySelector<HTMLButtonElement>('.study-bar__clear-marks')!;

  let study: StudyWithPositions | null = null;
  let currentId: string | null = null;
  let busy = false;
  let panelOpen = false;

  const setPanel = (open: boolean): void => {
    panelOpen = open;
    panelEl.hidden = !open;
    toggleEl.setAttribute('aria-expanded', String(open));
  };

  const showBar = (on: boolean): void => {
    root.hidden = !on;
    if (!on) setPanel(false);
  };

  const labelOf = (position: StudyPosition, index: number): string =>
    position.name?.trim() || `Starting position ${index + 1}`;

  const current = (): StudyPosition | null =>
    study?.positions.find(position => position.id === currentId) ?? null;

  const renderSelect = (): void => {
    selectEl.innerHTML = '';
    const positions = study?.positions ?? [];
    for (let i = 0; i < positions.length; i++) {
      const option = document.createElement('option');
      option.value = positions[i]!.id;
      option.textContent = labelOf(positions[i]!, i);
      selectEl.appendChild(option);
    }
    if (currentId) selectEl.value = currentId;
    const at = positions.findIndex(position => position.id === currentId);
    upEl.disabled = at <= 0;
    downEl.disabled = at < 0 || at >= positions.length - 1;
    removeEl.disabled = positions.length <= 1;
    renameEl.disabled = !current();
    addEl.disabled = busy;
  };

  const renderHeader = (): void => {
    titleEl.textContent = study?.title ?? '';
    typeEl.textContent = study?.type === 'endgame' ? 'Endgame' : study?.type === 'general' ? 'Study' : 'Opening';
  };

  const renderDirty = (): void => {
    const dirty = !!study && app.dirty;
    statusEl.textContent = busy ? 'Saving…' : dirty ? 'Unsaved changes' : 'All changes saved';
    statusEl.classList.toggle('study-bar__status--dirty', dirty);
  };

  const shapeLabel = (shape: Shape): string =>
    shape.dest ? `${shape.orig}→${shape.dest}` : `${shape.orig}`;

  const renderMarks = (): void => {
    const shapes = app.node?.shapes ?? [];
    paletteEl.innerHTML = '';
    for (const brush of BRUSHES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `study-bar__swatch study-bar__swatch--${brush}`;
      button.title = `Recolour all marks ${brush}`;
      button.setAttribute('aria-label', `Recolour all marks ${brush}`);
      button.disabled = shapes.length === 0;
      button.addEventListener('click', () => {
        app.setShapes(shapes.map(shape => ({ ...shape, brush })));
      });
      paletteEl.appendChild(button);
    }
    chipsEl.innerHTML = '';
    if (shapes.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'study-bar__marks-empty';
      empty.textContent = 'Right-click-drag on the board to draw arrows or circles.';
      chipsEl.appendChild(empty);
    }
    for (let i = 0; i < shapes.length; i++) {
      const shape = shapes[i]!;
      const chip = document.createElement('span');
      chip.className = `study-bar__shape study-bar__shape--${brushOf(shape)}`;
      const cycle = document.createElement('button');
      cycle.type = 'button';
      cycle.className = 'study-bar__shape-label';
      cycle.textContent = shapeLabel(shape);
      cycle.title = 'Click to cycle mark colour';
      cycle.addEventListener('click', () => {
        const next = BRUSHES[(BRUSHES.indexOf(brushOf(shape)) + 1) % BRUSHES.length]!;
        const changed = shapes.map((item, index) => (index === i ? { ...item, brush: next } : item));
        app.setShapes(changed);
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'study-bar__shape-remove';
      remove.textContent = '×';
      remove.title = 'Remove mark';
      remove.setAttribute('aria-label', `Remove mark ${shapeLabel(shape)}`);
      remove.addEventListener('click', () => {
        app.setShapes(shapes.filter((_, index) => index !== i));
      });
      chip.append(cycle, remove);
      chipsEl.appendChild(chip);
    }
    clearEl.disabled = shapes.length === 0;
  };

  const renderAll = (): void => {
    renderHeader();
    renderSelect();
    renderDirty();
    renderMarks();
  };

  const openPosition = (position: StudyPosition): boolean => {
    if (!openSavedPosition(app, { fen: position.fen, treePgn: position.treePgn })) return false;
    app.dirty = false;
    currentId = position.id;
    renderAll();
    return true;
  };

  const save = async (): Promise<boolean> => {
    const position = current();
    if (!position || busy) return false;
    busy = true;
    renderAll();
    try {
      const updated = await opts.api.updateStudyPosition({
        id: position.id,
        fen: app.initialFen,
        treePgn: studyTreePgn(app),
      });
      study = {
        ...study!,
        positions: study!.positions.map(item => (item.id === updated.id ? updated : item)),
      };
      app.dirty = false;
      renderAll();
      return true;
    } catch (e) {
      opts.onError(String(e));
      return false;
    } finally {
      busy = false;
      renderAll();
    }
  };

  const selectPosition = async (id: string): Promise<void> => {
    if (id === currentId) return;
    const position = study?.positions.find(item => item.id === id);
    if (!position) return;
    if (!(await confirmDiscard())) {
      renderSelect();
      return;
    }
    if (!openPosition(position)) renderSelect();
  };

  const addCurrent = async (): Promise<void> => {
    if (!study) return;
    const values = await studyPositionFormDialog({ name: null, description: null });
    if (!values) return;
    try {
      const created = await opts.api.addStudyPosition({
        studyId: study.id,
        name: values.name || null,
        description: values.description || null,
        fen: app.node.fen,
        treePgn: null,
      });
      study = { ...study, positions: [...study.positions, created] };
      renderAll();
      statusEl.textContent = 'Starting position added. Save the current tree separately.';
    } catch (e) {
      opts.onError(String(e));
    }
  };

  const renameCurrent = async (): Promise<void> => {
    const position = current();
    if (!position) return;
    const values = await studyPositionFormDialog(position);
    if (!values) return;
    try {
      const updated = await opts.api.updateStudyPosition({
        id: position.id,
        name: values.name || null,
        description: values.description || null,
      });
      study = {
        ...study!,
        positions: study!.positions.map(item => (item.id === updated.id ? updated : item)),
      };
      renderAll();
    } catch (e) {
      opts.onError(String(e));
    }
  };

  const move = async (delta: number): Promise<void> => {
    if (!study || !currentId) return;
    const index = study.positions.findIndex(position => position.id === currentId);
    const to = index + delta;
    if (index < 0 || to < 0 || to >= study.positions.length) return;
    const positions = [...study.positions];
    const [item] = positions.splice(index, 1);
    positions.splice(to, 0, item!);
    try {
      await opts.api.reorderStudyPosition(study.id, currentId, to);
      study = { ...study, positions };
      renderAll();
    } catch (e) {
      opts.onError(String(e));
    }
  };

  const removeCurrent = async (): Promise<void> => {
    if (!study || !currentId || study.positions.length <= 1) return;
    const position = current();
    if (!position) return;
    if (!(await confirmDialog(`Remove "${labelOf(position, 0)}" and its move tree?`, 'Remove'))) return;
    try {
      const removedAt = study.positions.findIndex(item => item.id === position.id);
      await opts.api.removeStudyPosition(position.id);
      const remaining = study.positions.filter(item => item.id !== position.id);
      study = { ...study, positions: remaining };
      const next = remaining[Math.min(removedAt, remaining.length - 1)];
      currentId = null;
      if (next && openPosition(next)) return;
      renderAll();
    } catch (e) {
      opts.onError(String(e));
    }
  };

  const open = async (studyId: string): Promise<boolean> => {
    try {
      const next = await opts.api.getStudy(studyId);
      if (next.positions.length === 0) {
        opts.onError('Study has no starting positions.');
        return false;
      }
      study = next;
      currentId = next.positions[0]!.id;
      showBar(true);
      if (!openPosition(next.positions[0]!)) {
        study = null;
        currentId = null;
        showBar(false);
        return false;
      }
      return true;
    } catch (e) {
      opts.onError(String(e));
      return false;
    }
  };

  const addSavedPosition = async (studyId: string, position: Position): Promise<void> => {
    try {
      const created = await opts.api.addStudyPosition({
        studyId,
        savedPositionId: position.id,
        name: position.name,
        description: position.description,
        fen: position.fen,
        treePgn: position.treePgn,
      });
      if (study?.id === studyId) {
        study = { ...study, positions: [...study.positions, created] };
        renderAll();
      }
    } catch (e) {
      opts.onError(String(e));
    }
  };

  const confirmDiscard = async (): Promise<boolean> =>
    !app.dirty || confirmDialog('Discard unsaved changes to this study position?', 'Discard');

  const close = (): void => {
    study = null;
    currentId = null;
    showBar(false);
  };

  toggleEl.addEventListener('click', () => setPanel(!panelOpen));
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && panelOpen) setPanel(false);
  });
  document.addEventListener('pointerdown', event => {
    if (!panelOpen || !(event.target instanceof Node)) return;
    if (!root.contains(event.target)) setPanel(false);
  });
  backEl.addEventListener('click', () => void opts.onExit());
  selectEl.addEventListener('change', () => void selectPosition(selectEl.value));
  addEl.addEventListener('click', () => void addCurrent());
  renameEl.addEventListener('click', () => void renameCurrent());
  upEl.addEventListener('click', () => void move(-1));
  downEl.addEventListener('click', () => void move(1));
  removeEl.addEventListener('click', () => void removeCurrent());
  clearEl.addEventListener('click', () => app.setShapes([]));

  paletteEl.setAttribute('aria-label', 'Mark colour palette');
  showBar(false);

  return {
    root,
    open,
    addSavedPosition,
    close,
    isDirty: () => !!study && app.dirty,
    confirmDiscard,
    sync(): void {
      if (!study) return;
      renderDirty();
      renderMarks();
    },
    save,
    currentStudy: () => study,
  };
}
