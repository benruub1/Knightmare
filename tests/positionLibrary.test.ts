// Milestone 2 + 3: Position Library + Save Position workflow tests.
//
// Real DOM (the actual index.html shell), real App instances, and a fake
// Tauri backend behind the real createLibraryApi wrapper — so the tests
// exercise the exact command names/arg shapes the Rust side receives.
// Covers: saving (metadata + full-game tree with KMPath/KMRootGlyphs +
// tags + folder), positions with and without trees, annotation round-trips,
// server-side browse/search/sort/pagination, folder navigation, multi-tag
// filtering, editing, delete confirmation, folder/tag management, bulk
// move, opening into an analysis session without touching another one, and
// folder creation. Restart persistence lives in the Rust suite
// (positions_and_tags_persist_across_reopen); these tests cover everything
// the UI writes around it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { JSDOM } from 'jsdom';

import type { App } from '../src/app';
import type {
  Folder,
  Invoke,
  LibraryApi,
  Position,
  Tag,
} from '../src/libraryDb';
import type { TreeNode } from '../src/tree/types';

// --- jsdom environment (must be in place before chessground touches it) ---
let dom: JSDOM;
let doc: Document;
let win: JSDOM['window'];

// The pristine library shell, captured once and re-cloned per test so
// each initLibraryView starts from markup without stale listeners/state.
let pristineShell: HTMLElement;
let shell: HTMLElement;

before(() => {
  const htmlPath = join(process.cwd(), 'index.html');
  assert.ok(existsSync(htmlPath), `index.html missing at ${htmlPath}`);
  dom = new JSDOM(readFileSync(htmlPath, 'utf8'), {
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

  const initial = doc.querySelector<HTMLElement>('.library');
  assert.ok(initial, 'index.html must contain the library shell');
  pristineShell = initial!.cloneNode(true) as HTMLElement;
});

after(() => {
  win.close();
});

// --- dynamic imports (after jsdom globals exist) ---

type AppConstructor = new (
  element: HTMLElement,
  events: { onJump: () => void; onError: (msg: string) => void },
  pgn?: string,
) => App;

let AppCtor: AppConstructor;
let saveCurrentPosition: (typeof import('../src/positionSave'))['saveCurrentPosition'];
let positionTreePgn: (typeof import('../src/positionSave'))['positionTreePgn'];
let initLibraryView: (typeof import('../src/libraryView'))['initLibraryView'];
let openSavedPosition: (typeof import('../src/libraryDb'))['openSavedPosition'];
let fenOnlyPgn: (typeof import('../src/libraryDb'))['fenOnlyPgn'];
let createLibraryApi: (typeof import('../src/libraryDb'))['createLibraryApi'];
let parsePgnToTree: (typeof import('../src/tree/pgnImport'))['default'];
let renderFullPgn: (typeof import('../src/tree/pgnExport'))['renderFullPgn'];
let nagToGlyph: (typeof import('../src/tree/glyphs'))['nagToGlyph'];

before(async () => {
  ({ App: AppCtor } = await import('../src/app'));
  ({ saveCurrentPosition, positionTreePgn } = await import('../src/positionSave'));
  ({ initLibraryView } = await import('../src/libraryView'));
  ({ openSavedPosition, fenOnlyPgn, createLibraryApi } = await import('../src/libraryDb'));
  parsePgnToTree = (await import('../src/tree/pgnImport')).default;
  ({ renderFullPgn } = await import('../src/tree/pgnExport'));
  ({ nagToGlyph } = await import('../src/tree/glyphs'));
});

// --- fixtures & helpers ---

const FEN_ENDGAME = '8/8/8/8/8/5QK1/8/6k1 w - - 0 1';
const FEN_KINGS = '4k3/8/8/8/8/8/8/4K3 w - - 0 1';

const ANNOTATED =
  '{ Opening thoughts } 1. e4 e5 (1... c5 { Sicilian } 2. Nf3 $1 d6) 2. Nf3 Nc6 3. Bb5 $2 { Ruy Lopez } *';
const RICH =
  '{ analysis } 1. e4 { [%cal Ge2e4] } e5 (1... c5 { Sicilian } 2. Nf3 $1 d6) 2. Nf3 $2 { knight out } *';

interface Snap {
  san: string;
  fen: string;
  comments: string[];
  glyphs: number[];
  shapes: string[];
  children: Snap[];
}

const snap = (n: TreeNode): Snap => ({
  san: n.san ?? '',
  fen: n.fen,
  comments: (n.comments ?? []).map(c => c.text),
  glyphs: (n.glyphs ?? []).map(g => g.id),
  shapes: (n.shapes ?? []).map(s => `${s.brush}:${s.orig}:${s.dest ?? ''}`),
  children: n.children.map(snap),
});

const makeApp = (pgn?: string): { app: App; errors: string[] } => {
  const errors: string[] = [];
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const app = new AppCtor(el, { onJump: () => {}, onError: msg => errors.push(msg) }, pgn);
  return { app, errors };
};

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
/** Flush a dialog resolution plus the async work it kicks off. */
const flush = async (): Promise<void> => {
  await tick();
  await tick();
};

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
/** libraryView debounces search input by 200ms before it queries. */
const SEARCH_SETTLE_MS = 260;

const click = (el: Element): void => {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
};

const overlay = (): HTMLElement => {
  const el = doc.querySelector<HTMLElement>('.cm-overlay');
  assert.ok(el, 'dialog must be open');
  return el!;
};

const noOverlay = (): void => assert.equal(doc.querySelector('.cm-overlay'), null);

const dlgBtn = (root: HTMLElement, text: string): HTMLElement => {
  const btn = [...root.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === text);
  assert.ok(btn, `button "${text}" in dialog`);
  return btn!;
};

// --- fake backend ----------------------------------------------------------

const norm = (name: string): string =>
  name.split(/\s+/).filter(Boolean).join(' ').toLowerCase();

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

/**
 * In-memory stand-in for the Rust commands, reached through the real
 * createLibraryApi wrapper so every assertion checks the wire format too.
 * db_tag_create mimics the backend's normalize-collision behavior (returns
 * the existing row); db_position_query mirrors the SQL semantics (exact
 * folder, match-all tags, literal case-insensitive search, whitelisted
 * sort with id tiebreak, limit/offset + total); db_folder_list ships the
 * same position/subfolder counts the sidebar renders; db_folder_delete
 * enforces the default-folder guard and the moveTo '' top-level sentinel.
 */
class FakeBackend {
  calls: Call[] = [];
  folders: Folder[] = [
    { id: 'default:games', name: 'Games', parentId: null, sortOrder: 0, createdAt: 1 },
    { id: 'default:positions', name: 'Positions', parentId: null, sortOrder: 3, createdAt: 1 },
    { id: 'default:puzzles', name: 'Puzzles', parentId: null, sortOrder: 4, createdAt: 1 },
  ];
  tags: Tag[] = [];
  positions: Position[] = [];
  links: { positionId: string; tagId: string }[] = [];
  private seq = 0;

  private queryResult(args: Record<string, unknown>): Record<string, unknown> {
    const input = (args.input ?? {}) as {
      folderId?: string | null;
      unfiled?: boolean;
      tagIds?: string[];
      stm?: string | null;
      search?: string | null;
      sort?: string;
      direction?: string;
      limit?: number;
      offset?: number;
    };
    const folderId = input.folderId ?? null;
    const tagIds = input.tagIds ?? [];
    const search = (input.search ?? '').trim().toLowerCase();
    let list = this.positions.filter(
      p =>
        (input.unfiled ? p.folderId == null : folderId == null || p.folderId === folderId) &&
        tagIds.every(id => this.links.some(l => l.positionId === p.id && l.tagId === id)) &&
        (search === '' ||
          (p.name ?? '').toLowerCase().includes(search) ||
          (p.description ?? '').toLowerCase().includes(search)),
    );
    const sign = input.direction === 'asc' ? 1 : -1;
    const num = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
    const cmpId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    list = [...list].sort((a, b) => {
      let primary: number;
      switch (input.sort ?? 'created') {
        case 'name': {
          if (a.name == null || b.name == null) {
            primary = a.name == null ? (b.name == null ? 0 : 1) : -1; // NULLs last
          } else {
            primary =
              a.name.toLowerCase() < b.name.toLowerCase()
                ? -1
                : a.name.toLowerCase() > b.name.toLowerCase()
                  ? 1
                  : 0;
            primary *= sign;
          }
          break;
        }
        case 'modified':
          primary = num(a.modifiedAt, b.modifiedAt) * sign;
          break;
        default:
          primary = num(a.createdAt, b.createdAt) * sign;
      }
      return primary !== 0 ? primary : cmpId(a.id, b.id) * sign;
    });
    const total = list.length;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
    const offset = Math.max(input.offset ?? 0, 0);
    return {
      items: list.slice(offset, offset + limit).map(p => ({
        position: { ...p },
        tagIds: this.links.filter(l => l.positionId === p.id).map(l => l.tagId),
      })),
      total,
      limit,
      offset,
    };
  }

  /** The folder plus every descendant — targets inside it would cycle. */
  private subtree(id: string): Set<string> {
    const out = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const folder of this.folders) {
        if (folder.parentId && out.has(folder.parentId) && !out.has(folder.id)) {
          out.add(folder.id);
          grew = true;
        }
      }
    }
    return out;
  }

  invoke = (async (cmd: string, args: Record<string, unknown> = {}) => {
    this.calls.push({ cmd, args });
    switch (cmd) {
      case 'db_folder_list':
        return this.folders.map(f => ({
          ...f,
          positionCount: this.positions.filter(p => p.folderId === f.id).length,
          subfolderCount: this.folders.filter(c => c.parentId === f.id).length,
        }));
      case 'db_folder_rename': {
        const folder = this.folders.find(f => f.id === args.id);
        if (!folder) throw new Error(`folder not found: ${args.id}`);
        folder.name = String(args.name);
        return { ...folder };
      }
      case 'db_folder_delete': {
        const id = String(args.id);
        const moveTo = (args.moveTo as string | null) ?? null;
        if (id.startsWith('default:')) throw new Error('default folders cannot be deleted');
        if (!this.folders.some(f => f.id === id)) throw new Error(`folder not found: ${id}`);
        if (moveTo == null) {
          const busy =
            this.positions.some(p => p.folderId === id) ||
            this.folders.some(f => f.parentId === id);
          if (busy) throw new Error('folder is not empty');
        } else if (moveTo !== '') {
          if (!this.folders.some(f => f.id === moveTo)) throw new Error('move target not found');
          if (this.subtree(id).has(moveTo)) throw new Error('target inside subfolder');
        }
        const target = moveTo === '' ? null : moveTo;
        for (const folder of this.folders) if (folder.parentId === id) folder.parentId = target;
        for (const position of this.positions) if (position.folderId === id) position.folderId = target;
        this.folders = this.folders.filter(f => f.id !== id);
        return null;
      }
      case 'db_tag_list':
        return this.tags.map(t => ({ ...t }));
      case 'db_tag_list_with_counts':
        return this.tags.map(t => ({
          ...t,
          positionCount: this.links.filter(l => l.tagId === t.id).length,
        }));
      case 'db_tag_rename': {
        const tag = this.tags.find(t => t.id === args.id);
        if (!tag) throw new Error(`tag not found: ${args.id}`);
        const name = String(args.name);
        if (this.tags.some(t => t.id !== tag.id && t.nameNorm === norm(name))) {
          throw new Error('a tag with this name already exists');
        }
        tag.name = name;
        tag.nameNorm = norm(name);
        return { ...tag };
      }
      case 'db_tag_delete': {
        this.tags = this.tags.filter(t => t.id !== args.id);
        this.links = this.links.filter(l => l.tagId !== args.id);
        return null;
      }
      case 'db_position_query':
        return this.queryResult(args);
      case 'db_position_list': {
        const folderId = args.folderId as string | null;
        const tagId = args.tagId as string | null;
        return this.positions.filter(
          p =>
            (folderId == null || p.folderId === folderId) &&
            (tagId == null ||
              this.links.some(l => l.positionId === p.id && l.tagId === tagId)),
        );
      }
      case 'db_tag_list_for': {
        const positionId = args.positionId as string;
        const ids = this.links.filter(l => l.positionId === positionId).map(l => l.tagId);
        return this.tags.filter(t => ids.includes(t.id)).map(t => ({ ...t }));
      }
      case 'db_position_create': {
        const position: Position = {
          id: `pos${++this.seq}`,
          name: (args.name as string | null) ?? null,
          fen: args.fen as string,
          description: (args.description as string | null) ?? null,
          difficulty: (args.difficulty as number | null) ?? null,
          folderId: (args.folderId as string | null) ?? null,
          treePgn: (args.treePgn as string | null) ?? null,
          createdAt: 1_700_000_000_000 + this.seq,
          modifiedAt: 1_700_000_000_000 + this.seq,
        };
        this.positions.unshift(position);
        return { ...position };
      }
      case 'db_position_update': {
        const input = args.input as Partial<Position> & { id: string };
        const position = this.positions.find(p => p.id === input.id);
        if (!position) throw new Error(`position not found: ${input.id}`);
        if ('name' in input) position.name = input.name ?? null;
        if ('description' in input) position.description = input.description ?? null;
        if ('folderId' in input) position.folderId = input.folderId ?? null;
        if ('treePgn' in input) position.treePgn = input.treePgn ?? null;
        if ('fen' in input) position.fen = input.fen ?? position.fen;
        return { ...position };
      }
      case 'db_position_move': {
        const position = this.positions.find(p => p.id === args.id);
        if (!position) throw new Error(`position not found: ${args.id}`);
        position.folderId = (args.folderId as string | null) ?? null;
        return { ...position };
      }
      case 'db_position_delete': {
        this.positions = this.positions.filter(p => p.id !== args.id);
        this.links = this.links.filter(l => l.positionId !== args.id);
        return null;
      }
      case 'db_tag_create': {
        const name = String(args.name);
        const existing = this.tags.find(t => t.nameNorm === norm(name));
        if (existing) return { ...existing };
        const tag: Tag = {
          id: `tag${++this.seq}`,
          name,
          nameNorm: norm(name),
          createdAt: 1,
          modifiedAt: 1,
        };
        this.tags.push(tag);
        return { ...tag };
      }
      case 'db_tag_attach': {
        const link = { positionId: String(args.positionId), tagId: String(args.tagId) };
        if (
          !this.links.some(l => l.positionId === link.positionId && l.tagId === link.tagId)
        ) {
          this.links.push(link);
        }
        return null;
      }
      case 'db_tag_detach': {
        this.links = this.links.filter(
          l => !(l.positionId === args.positionId && l.tagId === args.tagId),
        );
        return null;
      }
      case 'db_folder_create': {
        const folder: Folder = {
          id: `folder${++this.seq}`,
          name: String(args.name),
          parentId: (args.parentId as string | null) ?? null,
          sortOrder: args.sortOrder == null ? 10 : Number(args.sortOrder),
          createdAt: 1,
        };
        this.folders.push(folder);
        return { ...folder };
      }
      default:
        throw new Error(`unexpected command: ${cmd}`);
    }
  }) as Invoke;

  api(): LibraryApi {
    return createLibraryApi(this.invoke);
  }

  called(cmd: string): Record<string, unknown>[] {
    return this.calls.filter(c => c.cmd === cmd).map(c => c.args);
  }
}

const seedTag = (backend: FakeBackend, name: string): Tag => {
  const tag: Tag = {
    id: `tag-${name}`,
    name,
    nameNorm: norm(name),
    createdAt: 1,
    modifiedAt: 1,
  };
  backend.tags.push(tag);
  return tag;
};

const seedPosition = (
  backend: FakeBackend,
  id: string,
  over: Partial<Position> = {},
): Position => {
  const position: Position = {
    id,
    name: id,
    fen: FEN_ENDGAME,
    description: null,
    difficulty: null,
    folderId: null,
    treePgn: null,
    createdAt: 1_700_000_000_000,
    modifiedAt: 1_700_000_000_000,
    ...over,
  };
  backend.positions.push(position);
  return position;
};

// --- view harness ----------------------------------------------------------

interface Harness {
  backend: FakeBackend;
  opened: Position[];
  shell: HTMLElement;
  foldersEl: HTMLElement;
  listEl: HTMLElement;
  searchEl: HTMLInputElement;
  tagFilterEl: HTMLSelectElement;
  sortEl: HTMLSelectElement;
  tagListEl: HTMLElement;
  activeFiltersEl: HTMLElement;
  bulkEl: HTMLElement;
  bulkCountEl: HTMLElement;
  bulkMoveEl: HTMLSelectElement;
  statusEl: HTMLElement;
  moreBtn: HTMLButtonElement;
  noticeEl: HTMLElement;
  refresh: () => Promise<void>;
  rowIds: () => (string | undefined)[];
  /** args.input of the most recent db_position_query call. */
  queryLast: () => Record<string, unknown>;
}

const setupView = (onOpen?: (position: Position) => void): Harness => {
  const current = doc.querySelector<HTMLElement>('.library');
  assert.ok(current, 'library shell missing');
  shell = pristineShell.cloneNode(true) as HTMLElement;
  current!.replaceWith(shell);

  const backend = new FakeBackend();
  const opened: Position[] = [];
  const view = initLibraryView(shell, {
    api: backend.api(),
    onOpen: onOpen ?? (p => opened.push(p)),
  });
  const queries = (): Record<string, unknown>[] => backend.called('db_position_query');
  return {
    backend,
    opened,
    shell,
    foldersEl: shell.querySelector<HTMLElement>('.library__folders')!,
    listEl: shell.querySelector<HTMLElement>('.library__list')!,
    searchEl: shell.querySelector<HTMLInputElement>('.library__search')!,
    tagFilterEl: shell.querySelector<HTMLSelectElement>('.library__tag-filter')!,
    sortEl: shell.querySelector<HTMLSelectElement>('.library__sort')!,
    tagListEl: shell.querySelector<HTMLElement>('.library__tag-list')!,
    activeFiltersEl: shell.querySelector<HTMLElement>('.library__active-filters')!,
    bulkEl: shell.querySelector<HTMLElement>('.library__bulk')!,
    bulkCountEl: shell.querySelector<HTMLElement>('.library__bulk-count')!,
    bulkMoveEl: shell.querySelector<HTMLSelectElement>('.library__bulk-move')!,
    statusEl: shell.querySelector<HTMLElement>('.library__status')!,
    moreBtn: shell.querySelector<HTMLButtonElement>('.library__more')!,
    noticeEl: shell.querySelector<HTMLElement>('.library__notice')!,
    refresh: () => view.refresh(),
    rowIds: () =>
      [...shell.querySelectorAll<HTMLElement>('.library__item')].map(li => li.dataset.id),
    queryLast: () => {
      const all = queries();
      assert.ok(all.length > 0, 'at least one db_position_query call');
      return all[all.length - 1].input as Record<string, unknown>;
    },
  };
};

/** Type into the search box and wait out the view's debounce. */
const typeSearch = async (h: Harness, value: string): Promise<void> => {
  h.searchEl.value = value;
  h.searchEl.dispatchEvent(new win.Event('input', { bubbles: true }));
  await wait(SEARCH_SETTLE_MS);
  await flush();
};

const rowButton = (h: Harness, id: string, text: string): HTMLElement => {
  const row = h.listEl.querySelector<HTMLElement>(`.library__item[data-id="${id}"]`);
  assert.ok(row, `row ${id}`);
  return dlgBtn(row!, text);
};

const folderButton = (h: Harness, name: string): HTMLElement => {
  const btn = findFolderButton(h, name);
  assert.ok(btn, `folder "${name}" (have: ${
    [...h.foldersEl.querySelectorAll('button')].map(b => b.textContent).join(', ')
  })`);
  return btn!;
};

const findFolderButton = (h: Harness, name: string): HTMLElement | undefined =>
  [...h.foldersEl.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === name);

const findButton = (root: HTMLElement, text: string): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>('button')].find(b => b.textContent === text);

beforeEach(() => {
  for (const leftover of [...doc.querySelectorAll('.cm-overlay')]) leftover.remove();
  assert.equal(doc.querySelector('.cm-overlay'), null, 'no dialog starts open');
});

// ===========================================================================
// Save Position (Phase 2)

test('save captures the fen, folder, tags, and the full game with a path header', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(ANNOTATED);
  app.next(); // 1. e4
  app.next(); // 1... e5
  const fenAtSave = app.node.fen;

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  const form = overlay();
  form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'Ruy line';
  form.querySelector<HTMLTextAreaElement>('[data-field="description"]')!.value =
    'After 1... e5';
  form.querySelector<HTMLSelectElement>('[data-field="folder"]')!.value = 'default:puzzles';
  form.querySelector<HTMLInputElement>('[data-field="tags"]')!.value = 'fork, Endgame, fork';
  assert.equal(
    form.querySelector<HTMLInputElement>('[data-field="tree"]')!.checked,
    true,
    'tree included by default',
  );
  click(dlgBtn(form, 'Save'));
  const position = await pending;
  noOverlay();
  assert.ok(position);

  const created = backend.called('db_position_create');
  assert.equal(created.length, 1);
  assert.equal(created[0].fen, fenAtSave, 'the board position on screen is what gets stored');
  assert.equal(created[0].name, 'Ruy line');
  assert.equal(created[0].description, 'After 1... e5');
  assert.equal(created[0].folderId, 'default:puzzles');

  // The stored PGN is the *whole game*, tagged with the saved node's SAN path.
  const treePgn = created[0].treePgn as string;
  assert.ok(treePgn, 'tree stored');
  const parsed = parsePgnToTree(treePgn);
  assert.equal(parsed.initialFen, app.initialFen, 'history keeps the game start position');
  assert.deepEqual(
    parsed.root.children.map(snap),
    app.tree.root.children.map(snap),
    'the whole game round-trips (history + analysis below the saved node)',
  );
  assert.ok(treePgn.includes('Opening thoughts'), 'root comment history is preserved');
  assert.ok(treePgn.includes('[KMPath "e4 e5"]'), `path header in: ${treePgn}`);

  // Reopening replays the path and lands exactly on the saved node.
  const reopened = makeApp('1. d4 d5 *');
  assert.equal(openSavedPosition(reopened.app, position), true);
  assert.equal(reopened.app.node.fen, fenAtSave, 'lands on the saved position');
  assert.deepEqual(
    reopened.app.nodeList.slice(1).map(n => n.san),
    ['e4', 'e5'],
    'SAN path replayed from the root',
  );
  // The Knightmare headers were consumed, so they never leak into the
  // session or its exports.
  assert.ok(
    !reopened.app.headers.some(([key]) => key === 'KMPath' || key === 'KMRootGlyphs'),
    'headers stripped from the session',
  );
  assert.ok(!reopened.app.exportPgn().includes('KMPath'), 'exports stay clean');

  // Tags: case-insensitive dedupe in input order, then create + attach.
  assert.deepEqual(
    backend.called('db_tag_create').map(a => a.name),
    ['fork', 'Endgame'],
  );
  const attaches = backend.called('db_tag_attach');
  assert.equal(attaches.length, 2);
  for (const a of attaches) assert.equal(a.positionId, position.id);

  // The record is immediately retrievable through the normal read path.
  const listed = await backend.api().listPositions({ limit: 500 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, position.id);
});

test('saving without the solution tree stores a bare position that reopens cold', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(ANNOTATED);
  app.next();
  const fenAtSave = app.node.fen;

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  const form = overlay();
  form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'Bare';
  form.querySelector<HTMLInputElement>('[data-field="tree"]')!.checked = false;
  click(dlgBtn(form, 'Save'));
  const position = await pending;
  noOverlay();
  assert.ok(position);
  assert.equal(backend.called('db_position_create')[0].treePgn, null);

  // Reopening a bare position shows exactly that FEN with no moves.
  const reopened = makeApp('1. d4 d5 *');
  assert.equal(openSavedPosition(reopened.app, position), true);
  assert.equal(reopened.app.initialFen, fenAtSave);
  assert.equal(reopened.app.node.fen, fenAtSave);
  assert.equal(reopened.app.tree.root.children.length, 0);
});

test('a position with no analysis below it stores no tree even when checked', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(fenOnlyPgn(FEN_ENDGAME));

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  const form = overlay();
  assert.equal(
    form.querySelector<HTMLInputElement>('[data-field="tree"]')!.checked,
    true,
    'checkbox still on',
  );
  click(dlgBtn(form, 'Save'));
  const position = await pending;
  assert.ok(position);
  assert.equal(backend.called('db_position_create')[0].treePgn, null, 'nothing to store');
});

test('cancelling the save dialog writes nothing', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(ANNOTATED);

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  click(dlgBtn(overlay(), 'Cancel'));
  const position = await pending;
  noOverlay();
  assert.equal(position, null);
  assert.equal(backend.called('db_position_create').length, 0);
  assert.equal(backend.called('db_tag_create').length, 0);
});

test('nested variations, comments, NAGs, and shapes survive save → reopen', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(RICH);

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  const form = overlay();
  form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'Annotated';
  click(dlgBtn(form, 'Save'));
  const position = await pending;
  assert.ok(position);

  const treePgn = position.treePgn!;
  assert.ok(
    treePgn.includes('(1... c5 { Sicilian } 2. Nf3 $1'),
    `variations: ${treePgn}`,
  );
  assert.ok(treePgn.includes('$2'), 'NAGs survive');
  assert.ok(treePgn.includes('{ knight out }'), 'comments survive');

  const reopened = makeApp();
  assert.equal(openSavedPosition(reopened.app, position), true);
  assert.deepEqual(
    snap(reopened.app.tree.root),
    snap(app.tree.root),
    'full annotation fidelity after reopen',
  );
  // Shapes (%cal directives) ride along as board annotations.
  const e4 = reopened.app.tree.root.children[0];
  assert.equal(e4.shapes?.length, 1, 'shape restored on the annotated move');
  assert.equal(e4.shapes![0].orig, 'e2');
  assert.equal(e4.shapes![0].dest, 'e4');
});

// ===========================================================================
// Position Library (Phase 3)

test('library browse: folders render with counts, Other is virtual, and clicks filter server-side', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p-puzzles', { name: 'In puzzles', folderId: 'default:puzzles', createdAt: 200 });
  seedPosition(h.backend, 'p-old', { name: 'In hidden default', folderId: 'default:positions', createdAt: 150 });
  seedPosition(h.backend, 'p-other', { name: 'Unfiled', folderId: null, createdAt: 100 });

  await h.refresh();
  assert.deepEqual(h.rowIds(), ['p-puzzles', 'p-old', 'p-other'], 'All positions lists everything');
  const folderNames = [...h.foldersEl.querySelectorAll('button')].map(b => b.textContent);
  assert.deepEqual(folderNames, ['All positions', 'Puzzles', 'Other']);
  const puzzlesCount = folderButton(h, 'Puzzles').closest('li')!.querySelector('.library__folder-count');
  assert.equal(puzzlesCount?.textContent, '1', 'position count badge');

  click(folderButton(h, 'Puzzles'));
  await flush();
  let input = h.queryLast();
  assert.equal(input.folderId, 'default:puzzles', 'folder goes to the server');
  assert.equal(input.unfiled, false);
  assert.deepEqual(input.tagIds, []);
  assert.deepEqual(h.rowIds(), ['p-puzzles'], 'folder filter applied');

  click(folderButton(h, 'Other'));
  await flush();
  input = h.queryLast();
  assert.equal(input.folderId, null, 'Other asks for unfiled rows');
  assert.equal(input.unfiled, true);
  assert.deepEqual(h.rowIds(), ['p-other'], 'Other queries only unfiled rows; hidden defaults stay out');

  click(folderButton(h, 'All positions'));
  await flush();
  assert.deepEqual(h.rowIds(), ['p-puzzles', 'p-old', 'p-other']);
  assert.ok(
    folderButton(h, 'Puzzles').classList.contains('active') === false,
    'active state follows selection',
  );

  const empty = setupView();
  await empty.refresh();
  assert.ok(empty.listEl.querySelector('.library__empty'), 'empty state rendered');
});

test('library search queries the server by name and description', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p1', { name: 'Fork basics' });
  seedPosition(h.backend, 'p2', { name: 'Alpha', description: 'Lucena endgame study' });
  seedPosition(h.backend, 'p3', { name: 'Beta', description: 'unrelated' });
  await h.refresh();
  assert.equal(h.rowIds().length, 3);

  await typeSearch(h, 'lucena');
  assert.deepEqual(h.rowIds(), ['p2'], 'matches description');
  await typeSearch(h, 'FORK');
  assert.deepEqual(h.rowIds(), ['p1'], 'matches name, case-insensitive');
  await typeSearch(h, 'zzz');
  assert.deepEqual(h.rowIds(), []);
  assert.ok(h.listEl.querySelector('.library__empty'), 'no-match state shown');
  assert.ok(
    h.listEl.querySelector('.library__empty')!.textContent!.startsWith('No positions match.'),
    'no-match copy (E2E contract)',
  );

  // Filters are active, so the empty state offers a reset.
  const clear = h.listEl.querySelector<HTMLElement>('.library__clear-filters');
  assert.ok(clear, 'clear filters button shown');
  click(clear!);
  await flush();
  assert.equal(h.rowIds().length, 3, 'clearing the query restores the list');
  assert.equal(h.searchEl.value, '', 'search box reset');

  // Every search went to the server (debounced), never a client filter.
  const searches = h.backend
    .called('db_position_query')
    .map(a => (a.input as { search?: string | null }).search);
  assert.ok(searches.includes('lucena'), `searches: ${JSON.stringify(searches)}`);
  assert.ok(searches.includes('FORK'));
  assert.ok(searches.includes('zzz'));
  assert.equal(h.backend.called('db_position_list').length, 0, 'browse never uses db_position_list');
});

test('library tag filter: add-dropdown, active chips, and row chips drive an AND query', async () => {
  const h = setupView();
  const fork = seedTag(h.backend, 'Fork');
  const end = seedTag(h.backend, 'Endgame');
  seedPosition(h.backend, 'p1', { name: 'One', createdAt: 200 });
  seedPosition(h.backend, 'p2', { name: 'Two', createdAt: 100 });
  h.backend.links.push({ positionId: 'p1', tagId: fork.id }, { positionId: 'p2', tagId: end.id });

  await h.refresh();
  const options = [...h.tagFilterEl.querySelectorAll('option')].map(o => o.textContent);
  assert.deepEqual(options, ['Add tag…', 'Fork (1)', 'Endgame (1)'], 'dropdown offers unselected tags with counts');
  assert.equal(h.tagFilterEl.querySelector('option')!.disabled, true, 'the prompt option is not choosable');
  assert.ok(
    h.listEl.querySelector('.library__tag-chip'),
    'rows show their tag chips',
  );

  // Selecting a tag in the dropdown ADDS it to the filter set (server AND).
  h.tagFilterEl.value = fork.id;
  h.tagFilterEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(h.queryLast().tagIds, [fork.id], 'tag ids go to the server');
  assert.deepEqual(h.rowIds(), ['p1'], 'tag filter applied server-side');
  assert.ok(
    h.listEl.querySelector('.library__tag-chip')!.classList.contains('active'),
    'the row chip tracks the active filter',
  );
  const chip = h.activeFiltersEl.querySelector<HTMLElement>('.library__tag-chip');
  assert.ok(chip, 'active filter chip rendered');
  assert.equal(chip!.textContent, 'Fork ×');
  const remaining = [...h.tagFilterEl.querySelectorAll('option')].map(o => o.textContent);
  assert.deepEqual(remaining, ['Add tag…', 'Endgame (1)'], 'active tags leave the dropdown');

  // A second tag narrows further: match-all (AND) semantics.
  h.tagFilterEl.value = end.id;
  h.tagFilterEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(h.queryLast().tagIds, [fork.id, end.id], 'both tags sent');
  assert.deepEqual(h.rowIds(), [], 'AND over disjoint tags matches nothing');
  assert.ok(h.listEl.querySelector('.library__empty'), 'no-match state');

  // Removing a filter via its active chip.
  click(h.activeFiltersEl.querySelector<HTMLElement>('.library__tag-chip')!);
  await flush();
  assert.deepEqual(h.queryLast().tagIds, [end.id], 'Fork filter dropped');
  assert.deepEqual(h.rowIds(), ['p2']);

  // A row's own chip toggles its tag in the same set.
  click(h.listEl.querySelector<HTMLElement>('.library__tag-chip')!);
  await flush();
  assert.deepEqual(h.queryLast().tagIds, [], 'chip cleared the last filter');
  assert.deepEqual(h.rowIds(), ['p1', 'p2']);
  assert.equal(h.activeFiltersEl.hidden, true, 'active filter row hides when empty');
});

test('library edit updates metadata and reconciles tags', async () => {
  const h = setupView();
  const keep = seedTag(h.backend, 'keep');
  const drop = seedTag(h.backend, 'drop');
  seedPosition(h.backend, 'p1', {
    name: 'Old name',
    description: 'old description',
    folderId: 'default:puzzles',
  });
  h.backend.links.push({ positionId: 'p1', tagId: keep.id }, { positionId: 'p1', tagId: drop.id });

  await h.refresh();
  click(rowButton(h, 'p1', 'Edit'));
  await flush();
  const form = overlay();
  assert.equal(form.querySelector<HTMLInputElement>('[data-field="name"]')!.value, 'Old name');
  assert.equal(
    form.querySelector<HTMLTextAreaElement>('[data-field="description"]')!.value,
    'old description',
  );
  assert.equal(
    form.querySelector<HTMLSelectElement>('[data-field="folder"]')!.value,
    'default:puzzles',
  );
  assert.equal(
    form.querySelector<HTMLInputElement>('[data-field="tags"]')!.value,
    'keep, drop',
    'current tags prefilled',
  );
  assert.equal(
    form.querySelector('[data-field="tree"]'),
    null,
    'edit mode never offers to touch the solution tree',
  );

  form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'New name';
  form.querySelector<HTMLSelectElement>('[data-field="folder"]')!.value = 'default:puzzles';
  form.querySelector<HTMLInputElement>('[data-field="tags"]')!.value = 'keep, added';
  click(dlgBtn(form, 'Save'));
  await flush();
  noOverlay();

  const updates = h.backend.called('db_position_update');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].input, {
    id: 'p1',
    name: 'New name',
    description: 'old description',
    folderId: 'default:puzzles',
  });
  const detaches = h.backend.called('db_tag_detach');
  assert.equal(detaches.length, 1);
  assert.equal(detaches[0].tagId, drop.id, 'only the removed tag is detached');
  assert.deepEqual(
    h.backend.called('db_tag_create').map(a => a.name),
    ['added'],
    'existing tag "keep" is not recreated',
  );
  const attaches = h.backend.called('db_tag_attach');
  assert.equal(attaches.length, 1);
  const addedTag = h.backend.tags.find(t => t.name === 'added');
  assert.ok(addedTag, 'new tag row created');
  assert.equal(attaches[0].tagId, addedTag!.id);

  // refresh() re-read the row with the new values
  const listed = await h.backend.api().listPositions({ limit: 500 });
  assert.equal(listed[0].name, 'New name');
  assert.equal(listed[0].folderId, 'default:puzzles');
});

test('library delete asks for confirmation and only deletes on confirm', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p1', { name: 'Doomed' });
  await h.refresh();

  click(rowButton(h, 'p1', 'Delete'));
  await flush();
  assert.ok(overlay().querySelector('p')!.textContent!.includes('Doomed'));
  click(dlgBtn(overlay(), 'Cancel'));
  await flush();
  noOverlay();
  assert.equal(h.backend.called('db_position_delete').length, 0, 'cancel keeps the record');
  assert.deepEqual(h.rowIds(), ['p1']);

  click(rowButton(h, 'p1', 'Delete'));
  await flush();
  click(dlgBtn(overlay(), 'Delete'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_position_delete'), [{ id: 'p1' }]);
  assert.deepEqual(h.rowIds(), [], 'row gone after refresh');
});

test('library new-folder creates under the currently selected folder', async () => {
  const h = setupView();
  await h.refresh();

  click(folderButton(h, 'Puzzles'));
  await flush();
  click(h.shell.querySelector<HTMLElement>('.library__new-folder')!);
  await flush();
  const dialog = overlay();
  dialog.querySelector<HTMLInputElement>('input')!.value = '  Tactics  ';
  click(dlgBtn(dialog, 'Create'));
  await flush();
  noOverlay();

  const creates = h.backend.called('db_folder_create');
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0], {
    name: 'Tactics',
    parentId: 'default:puzzles',
    sortOrder: null,
  });
  assert.ok(
    [...h.foldersEl.querySelectorAll('button')].some(b => b.textContent === 'Tactics'),
    'sidebar shows the new folder',
  );

  // cancel path: reopen and cancel — nothing written
  click(h.shell.querySelector<HTMLElement>('.library__new-folder')!);
  await flush();
  click(dlgBtn(overlay(), 'Cancel'));
  await flush();
  assert.equal(h.backend.called('db_folder_create').length, 1);
});

// ===========================================================================
// Analysis integration (Phase 4)

test('opening a saved position restores it without touching other sessions', async () => {
  const { app: sessionA, errors: errorsA } = makeApp('1. d4 d5 2. c4 *');
  const { app: sessionB, errors: errorsB } = makeApp();
  const before = sessionA.exportPgn();
  const pathBefore = sessionA.path;

  // Build the record exactly as the save flow would have stored it.
  const { app: source } = makeApp(RICH);
  const treePgn = renderFullPgn(source.tree.root, source.initialFen, source.variant);

  // The same wiring main.ts uses: switch to analysis, then load via the
  // shared helper (redraw/engine restart follow from setPgn in the app).
  const opened: Position[] = [];
  const h = setupView(position => {
    opened.push(position);
    openSavedPosition(sessionB, position);
  });
  const saved = seedPosition(h.backend, 'p1', {
    name: 'Restore me',
    fen: source.initialFen,
    treePgn,
  });
  await h.refresh();

  click(rowButton(h, 'p1', 'Open'));
  await flush();

  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, saved.id);
  assert.equal(sessionB.exportPgn(), treePgn, 'solution tree fully restored on the target session');
  assert.deepEqual(snap(sessionB.tree.root), snap(source.tree.root), 'annotations intact');

  // The unrelated session is untouched.
  assert.equal(sessionA.exportPgn(), before, 'session A game unchanged');
  assert.equal(sessionA.path, pathBefore, 'session A path unchanged');
  assert.deepEqual(errorsA, []);
  assert.deepEqual(errorsB, []);
});

test('opening a bare saved position (no tree) loads the FEN itself', async () => {
  const { app } = makeApp();
  let loaded: boolean | null = null;
  const h = setupView(position => {
    loaded = openSavedPosition(app, position);
  });
  seedPosition(h.backend, 'p-bare', { fen: FEN_KINGS, treePgn: null });
  await h.refresh();

  click(rowButton(h, 'p-bare', 'Open'));
  await flush();

  assert.equal(loaded, true);
  assert.equal(app.initialFen, FEN_KINGS);
  assert.equal(app.node.fen, FEN_KINGS);
  assert.equal(app.tree.root.children.length, 0);
  assert.deepEqual(h.opened, [], 'the custom callback replaced the default');
});

// ===========================================================================
// Milestone 3: full-tree persistence (history + root glyphs), server-side
// browse (sort/pagination/combined filters), folder & tag management, bulk move

test('save at depth keeps history and root assessment; reopen restores both', async () => {
  const backend = new FakeBackend();
  const { app } = makeApp(RICH);
  app.next(); // 1. e4
  app.next(); // 1... e5
  app.next(); // 2. Nf3
  // An assessment on the ROOT node: chessops cannot serialize a NAG there,
  // so it must ride in the KMRootGlyphs header.
  app.setGlyphs('', [nagToGlyph(1)]);
  const fenAtSave = app.node.fen;

  const pending = saveCurrentPosition(app, backend.api());
  await tick();
  const form = overlay();
  form.querySelector<HTMLInputElement>('[data-field="name"]')!.value = 'Deep';
  click(dlgBtn(form, 'Save'));
  const position = await pending;
  noOverlay();
  assert.ok(position);

  const treePgn = position.treePgn!;
  assert.ok(treePgn.includes('[KMRootGlyphs "1"]'), `root glyphs header in: ${treePgn}`);
  assert.ok(treePgn.includes('[KMPath "e4 e5 Nf3"]'), `path header in: ${treePgn}`);
  assert.equal(position.fen, fenAtSave, 'stored FEN is the saved node');

  const reopened = makeApp('1. d4 *');
  assert.equal(openSavedPosition(reopened.app, position), true);
  assert.equal(reopened.app.node.fen, fenAtSave, 'reopened on the saved node');
  assert.deepEqual(
    reopened.app.nodeList.slice(1).map(n => n.san),
    ['e4', 'e5', 'Nf3'],
    'history replayed above the saved node',
  );
  assert.deepEqual(
    (reopened.app.tree.root.glyphs ?? []).map(g => g.id),
    [1],
    'root assessment restored',
  );
  assert.ok(
    !reopened.app.headers.some(([key]) => key === 'KMPath' || key === 'KMRootGlyphs'),
    'headers stripped',
  );
  assert.ok(!reopened.app.exportPgn().includes('KMPath'), 'export clean');
  assert.ok(
    snap(reopened.app.tree.root).comments.some(c => c.includes('analysis')),
    'root comment preserved as history',
  );

  // Saving the reopened session again must not stack duplicate headers.
  const again = positionTreePgn(reopened.app);
  assert.ok(again);
  assert.equal(again!.split('[KMPath').length - 1, 1, 'exactly one KMPath header');
  assert.equal(again!.split('[KMRootGlyphs').length - 1, 1, 'exactly one KMRootGlyphs header');
});

test('a stale KMPath falls back to the saved node FEN', async () => {
  const { app } = makeApp(RICH);
  app.next();
  app.next();
  const fenAtSave = app.node.fen;
  const treePgn = renderFullPgn(app.tree.root, app.initialFen, app.variant, [
    ['KMPath', 'bogus line zzz'],
  ]);
  const reopened = makeApp();
  assert.equal(openSavedPosition(reopened.app, { fen: fenAtSave, treePgn }), true);
  assert.equal(reopened.app.node.fen, fenAtSave, 'FEN search found the saved node');
  assert.ok(
    !reopened.app.headers.some(([key]) => key === 'KMPath'),
    'stale header stripped anyway',
  );
  assert.deepEqual(reopened.errors, []);
});

test('server pagination: status line, load more, no duplicates', async () => {
  const h = setupView();
  for (let i = 0; i < 55; i++) {
    seedPosition(h.backend, `bulk-${String(i).padStart(2, '0')}`, { name: `Bulk ${i}` });
  }
  await h.refresh();
  assert.equal(h.rowIds().length, 50, 'first page limited to 50');
  assert.equal(h.statusEl.textContent, 'Showing 50 of 55');
  assert.equal(h.moreBtn.hidden, false, 'more rows available');

  click(h.moreBtn);
  await flush();
  const ids = h.rowIds();
  assert.equal(ids.length, 55, 'second page appended');
  assert.equal(new Set(ids).size, 55, 'no duplicates across pages');
  assert.equal(h.statusEl.textContent, 'Showing 55 of 55');
  assert.equal(h.moreBtn.hidden, true, 'everything loaded');

  // Each page is a separate offset into the same total.
  const inputs = h.backend.called('db_position_query').map(a => a.input as { offset?: number });
  assert.deepEqual(
    inputs.map(i => i.offset),
    [0, 0, 50],
    'auto-refresh + first page start at 0, load more asks for offset 50',
  );
});

test('large libraries: search and paging stay server-side', async () => {
  const h = setupView();
  for (let i = 0; i < 600; i++) {
    seedPosition(h.backend, `big-${i}`, {
      name: i % 5 === 0 ? `Needle ${i}` : `Bulk ${i}`,
    });
  }
  await h.refresh();
  assert.equal(h.rowIds().length, 50, '600 rows still render one page');
  assert.equal(h.statusEl.textContent, 'Showing 50 of 600');

  await typeSearch(h, 'Needle');
  assert.equal(h.queryLast().search, 'Needle', 'search went to SQLite');
  assert.equal(h.statusEl.textContent, 'Showing 50 of 120', 'total is the match count');
  assert.equal(h.rowIds().length, 50, 'page sliced server-side');
  assert.ok(h.rowIds().every(id => id !== undefined), 'rows rendered');
});

test('folder rename and delete flows, with defaults protected', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p1', { folderId: 'folder-old' });
  h.backend.folders.push(
    { id: 'folder-old', name: 'Old', parentId: null, sortOrder: 9, createdAt: 1 },
    { id: 'folder-child', name: 'Child', parentId: 'folder-old', sortOrder: 10, createdAt: 1 },
  );
  await h.refresh();

  // Seeded defaults expose no destructive actions at all.
  const puzzlesLi = folderButton(h, 'Puzzles').closest('li')!;
  assert.equal(puzzlesLi.querySelector('.library__folder-actions'), null, 'defaults are protected');

  // Rename: prefilled prompt, wire format, sidebar update.
  const oldLi = folderButton(h, 'Old').closest('li')!;
  click(findButton(oldLi, 'Rename')!);
  await flush();
  const dialog = overlay();
  assert.equal(dialog.querySelector('input')!.value, 'Old', 'prefilled with current name');
  dialog.querySelector<HTMLInputElement>('input')!.value = 'Archive';
  click(dlgBtn(dialog, 'Rename'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_folder_rename'), [{ id: 'folder-old', name: 'Archive' }]);
  assert.ok(findFolderButton(h, 'Archive'), 'sidebar updated');

  // Non-empty delete → destination dialog; top level is the '' sentinel.
  const archiveLi = folderButton(h, 'Archive').closest('li')!;
  click(findButton(archiveLi, 'Delete')!);
  await flush();
  const dest = overlay();
  assert.ok(
    dest.querySelector('p')!.textContent!.includes('1 position'),
    'counts stated in the dialog',
  );
  const select = dest.querySelector('select')!;
  assert.deepEqual(
    [...select.options].map(o => o.value),
    ['', 'default:puzzles'],
    'top level + visible folders outside the deleted subtree (Child banned)',
  );
  select.value = '';
  click(dlgBtn(dest, 'Delete folder'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_folder_delete'), [{ id: 'folder-old', moveTo: '' }]);
  // The backend refiled everything instead of dropping it.
  assert.equal(h.backend.folders.find(f => f.id === 'folder-child')!.parentId, null);
  assert.equal(h.backend.positions.find(p => p.id === 'p1')!.folderId, null);
  assert.ok(!findFolderButton(h, 'Archive'), 'folder gone from sidebar');
  assert.ok(findFolderButton(h, 'Child'), 'subfolder promoted to top level');
});

test('empty folder deletes after a plain confirmation', async () => {
  const h = setupView();
  h.backend.folders.push({ id: 'folder-x', name: 'Empty', parentId: null, sortOrder: 9, createdAt: 1 });
  await h.refresh();

  const li = folderButton(h, 'Empty').closest('li')!;
  click(findButton(li, 'Delete')!);
  await flush();
  assert.ok(overlay().querySelector('p')!.textContent!.includes('Delete folder "Empty"?'));
  click(dlgBtn(overlay(), 'Cancel'));
  await flush();
  assert.equal(h.backend.called('db_folder_delete').length, 0, 'cancel keeps the folder');

  click(findButton(folderButton(h, 'Empty').closest('li')!, 'Delete')!);
  await flush();
  click(dlgBtn(overlay(), 'Delete'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_folder_delete'), [{ id: 'folder-x', moveTo: null }]);
  assert.ok(!findFolderButton(h, 'Empty'), 'folder gone from sidebar');
});

test('tag browser: counts, rename, delete', async () => {
  const h = setupView();
  const fork = seedTag(h.backend, 'Fork');
  seedTag(h.backend, 'Rare');
  seedPosition(h.backend, 'p1');
  seedPosition(h.backend, 'p2');
  h.backend.links.push({ positionId: 'p1', tagId: fork.id });
  await h.refresh();

  const forkBtn = findButton(h.tagListEl, 'Fork')!;
  assert.ok(forkBtn, 'tag listed in the sidebar');
  assert.equal(forkBtn.closest('li')!.querySelector('.library__tag-count')!.textContent, '1');
  assert.equal(
    findButton(h.tagListEl, 'Rare')!.closest('li')!.querySelector('.library__tag-count')!.textContent,
    '0',
  );

  // Rename with a prefilled prompt.
  click(findButton(forkBtn.closest('li')!, 'Rename')!);
  await flush();
  const dialog = overlay();
  assert.equal(dialog.querySelector('input')!.value, 'Fork');
  dialog.querySelector<HTMLInputElement>('input')!.value = 'Forks';
  click(dlgBtn(dialog, 'Rename'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_tag_rename'), [{ id: fork.id, name: 'Forks' }]);
  assert.ok(findButton(h.tagListEl, 'Forks'), 'sidebar updated');

  // Delete asks first, then removes the tag and its links only.
  const forksLi = findButton(h.tagListEl, 'Forks')!.closest('li')!;
  click(findButton(forksLi, 'Delete')!);
  await flush();
  assert.ok(
    overlay().querySelector('p')!.textContent!.includes('Delete tag "Forks"?'),
    'confirmation names the tag',
  );
  click(dlgBtn(overlay(), 'Cancel'));
  await flush();
  assert.equal(h.backend.called('db_tag_delete').length, 0);

  click(findButton(findButton(h.tagListEl, 'Forks')!.closest('li')!, 'Delete')!);
  await flush();
  click(dlgBtn(overlay(), 'Delete'));
  await flush();
  noOverlay();
  assert.deepEqual(h.backend.called('db_tag_delete'), [{ id: fork.id }]);
  assert.equal(h.backend.links.length, 0, 'links removed with the tag');
  assert.equal(h.backend.positions.length, 2, 'positions kept');
  assert.ok(!findButton(h.tagListEl, 'Forks'), 'tag gone from sidebar');
});

test('bulk move: select rows and move them into a folder', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p1');
  seedPosition(h.backend, 'p2');
  seedPosition(h.backend, 'p3');
  await h.refresh();

  assert.equal(h.bulkEl.hidden, true, 'bar hidden with nothing selected');
  const checkOf = (id: string): HTMLInputElement =>
    h.listEl.querySelector<HTMLInputElement>(`.library__item[data-id="${id}"] .library__item-check`)!;
  for (const id of ['p1', 'p2']) {
    const box = checkOf(id);
    assert.ok(box, `checkbox on ${id}`);
    box.checked = true;
    box.dispatchEvent(new win.Event('change', { bubbles: true }));
  }
  assert.equal(h.bulkEl.hidden, false, 'bar appears with a selection');
  assert.equal(h.bulkCountEl.textContent, '2 selected');

  h.bulkMoveEl.value = 'default:puzzles';
  h.bulkMoveEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  const moves = h.backend.called('db_position_move');
  assert.deepEqual(
    moves.map(a => a.id),
    ['p1', 'p2'],
    'selected rows moved',
  );
  for (const m of moves) assert.equal(m.folderId, 'default:puzzles');
  assert.equal(h.bulkEl.hidden, true, 'selection cleared after the move');
  assert.ok(h.noticeEl.textContent!.includes('Moved 2 positions'), 'notice shown');
  assert.equal(
    h.backend.positions.filter(p => p.folderId === 'default:puzzles').length,
    2,
    'records refiled',
  );

  // Clear deselects without touching the backend.
  const box = checkOf('p3');
  box.checked = true;
  box.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(h.bulkEl.hidden, false);
  click(h.shell.querySelector<HTMLElement>('.library__bulk-clear')!);
  assert.equal(h.bulkEl.hidden, true, 'clear hides the bar');
  assert.equal(h.backend.called('db_position_move').length, 2, 'no move from Clear');
});

test('sort control drives a whitelisted server sort', async () => {
  const h = setupView();
  seedPosition(h.backend, 'p-b', { name: 'Bravo', createdAt: 300, modifiedAt: 30 });
  seedPosition(h.backend, 'p-a', { name: 'alpha', createdAt: 200, modifiedAt: 10 });
  seedPosition(h.backend, 'p-n', { name: null, createdAt: 100, modifiedAt: 20 });

  await h.refresh();
  assert.deepEqual(h.rowIds(), ['p-b', 'p-a', 'p-n'], 'default: newest first');

  h.sortEl.value = 'name:asc';
  h.sortEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(
    { sort: h.queryLast().sort, direction: h.queryLast().direction },
    { sort: 'name', direction: 'asc' },
  );
  assert.deepEqual(h.rowIds(), ['p-a', 'p-b', 'p-n'], 'NOCASE order with the unnamed row last');

  h.sortEl.value = 'created:asc';
  h.sortEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();
  assert.equal(h.queryLast().sort, 'created');
  assert.equal(h.queryLast().direction, 'asc');
  assert.deepEqual(h.rowIds(), ['p-n', 'p-a', 'p-b'], 'oldest first');
});

test('folder, search, and tags combine into a single query', async () => {
  const h = setupView();
  const tactic = seedTag(h.backend, 'Tactic');
  seedPosition(h.backend, 'p1', { name: 'fork here', folderId: 'default:puzzles' });
  seedPosition(h.backend, 'p2', { name: 'fork there', folderId: null });
  seedPosition(h.backend, 'p3', { name: 'fork elsewhere', folderId: 'default:puzzles' });
  h.backend.links.push({ positionId: 'p1', tagId: tactic.id });
  await h.refresh();

  click(folderButton(h, 'Puzzles'));
  await flush();
  await typeSearch(h, 'fork');
  h.tagFilterEl.value = tactic.id;
  h.tagFilterEl.dispatchEvent(new win.Event('change', { bubbles: true }));
  await flush();

  const input = h.queryLast();
  assert.equal(input.folderId, 'default:puzzles', 'folder filter carried');
  assert.equal(input.search, 'fork', 'search carried');
  assert.deepEqual(input.tagIds, [tactic.id], 'tag filter carried');
  assert.deepEqual(h.rowIds(), ['p1'], 'all three filters applied together');
});
