// Study-backed opening theory. The index is keyed by normalized chess position
// (not move order), so two studies reaching the same position contribute their
// continuations to one shared arrow set. The index is built once from the
// library and invalidated when studies change, not on every board navigation.

import { Chess } from 'chessops/chess';
import { parseFen } from 'chessops/fen';
import { parseUci } from 'chessops/util';
import type { DrawShape } from '@lichess-org/chessground/draw';
import type { Key } from '@lichess-org/chessground/types';

import { library, type Folder, type Study, type StudyWithPositions } from '../libraryDb';
import { LS_KEYS, type KeyValueStore } from '../settings';
import parsePgnToTree from '../tree/pgnImport';
import type { TreeNode } from '../tree/types';
import { positionKeyFromFen, type PositionKey } from './positionIdentity';

export interface TheorySelection {
  /** Folder/category enablement. Missing ids default to enabled. */
  folders: Record<string, boolean>;
  /** Individual study enablement, preserved when a folder is toggled. */
  studies: Record<string, boolean>;
  /** Restrict arrows to positions where the board's bottom player is to move. */
  playerSideOnly?: boolean;
}

export interface TheoryContinuation {
  uci: string;
  /** Number of enabled studies supporting this continuation. */
  support: number;
}

export interface TheorySource {
  listFolders(): Promise<Folder[]>;
  queryStudies(query?: { folderId?: string | null }): Promise<Study[]>;
  getStudy(id: string): Promise<StudyWithPositions>;
}

const defaultSelection = (): TheorySelection => ({ folders: {}, studies: {} });

export const loadTheorySelection = (store: KeyValueStore): TheorySelection => {
  const raw = store.getItem(LS_KEYS.theorySelection);
  if (!raw) return defaultSelection();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultSelection();
    const value = parsed as Partial<TheorySelection>;
    return {
      folders: value.folders && typeof value.folders === 'object' ? value.folders : {},
      studies: value.studies && typeof value.studies === 'object' ? value.studies : {},
      ...(value.playerSideOnly === true ? { playerSideOnly: true } : {}),
    };
  } catch {
    return defaultSelection();
  }
};

export const saveTheorySelection = (store: KeyValueStore, selection: TheorySelection): void => {
  store.setItem(LS_KEYS.theorySelection, JSON.stringify(selection));
};

/** Is `uci` a legal move in the exact position `fen` describes? */
export const legalStudyMove = (fen: string, uci: string): boolean => {
  const position = parseFen(fen).chain(setup => Chess.fromSetup(setup));
  if (position.isErr) return false;
  const move = parseUci(uci);
  return move !== undefined && position.value.isLegal(move);
};

/** All studies, including those inside folders, deduplicated by id. */
export const allStudies = async (source: TheorySource): Promise<Study[]> => {
  const folders = await source.listFolders().catch(() => [] as Folder[]);
  const groups: Array<string | null> = [null, ...folders.map(folder => folder.id)];
  const seen = new Set<string>();
  const studies: Study[] = [];
  for (const folderId of groups) {
    const batch = await source.queryStudies({ folderId }).catch(() => [] as Study[]);
    for (const study of batch) {
      if (seen.has(study.id)) continue;
      seen.add(study.id);
      studies.push(study);
    }
  }
  return studies;
};

const walkTree = (
  node: TreeNode,
  studyId: string,
  byKey: Map<PositionKey, Map<string, Set<string>>>,
): void => {
  let key: PositionKey;
  try {
    key = positionKeyFromFen(node.fen);
  } catch {
    return;
  }
  for (const child of node.children ?? []) {
    if (!child.uci || !legalStudyMove(node.fen, child.uci)) continue;
    let moves = byKey.get(key);
    if (!moves) {
      moves = new Map();
      byKey.set(key, moves);
    }
    let supporters = moves.get(child.uci);
    if (!supporters) {
      supporters = new Set();
      moves.set(child.uci, supporters);
    }
    supporters.add(studyId); // de-duplicate positions/chapters within a study
    walkTree(child, studyId, byKey);
  }
};

export class StudyTheoryService {
  private byKey = new Map<PositionKey, Map<string, Set<string>>>();
  private selection: TheorySelection;
  private built = false;
  private refreshing?: Promise<void>;

  private readonly store: KeyValueStore;

  constructor(
    private readonly source: TheorySource = library,
    store?: KeyValueStore,
  ) {
    this.store =
      store ??
      (typeof localStorage === 'undefined'
        ? { getItem: () => null, setItem: () => undefined }
        : localStorage);
    this.selection = loadTheorySelection(this.store);
  }

  getSelection(): TheorySelection {
    return {
      folders: { ...this.selection.folders },
      studies: { ...this.selection.studies },
      ...(this.selection.playerSideOnly ? { playerSideOnly: true } : {}),
    };
  }

  get isPlayerSideOnly(): boolean {
    return this.selection.playerSideOnly === true;
  }

  setPlayerSideOnly(enabled: boolean): void {
    this.selection = { ...this.selection, playerSideOnly: enabled };
    saveTheorySelection(this.store, this.selection);
  }

  isFolderEnabled(id: string): boolean {
    return this.selection.folders[id] !== false;
  }

  isStudyEnabled(id: string): boolean {
    return this.selection.studies[id] !== false;
  }

  setFolderEnabled(id: string, enabled: boolean): void {
    this.selection = {
      ...this.selection,
      folders: { ...this.selection.folders, [id]: enabled },
    };
    saveTheorySelection(this.store, this.selection);
    this.built = false;
  }

  setStudyEnabled(id: string, enabled: boolean): void {
    this.selection = {
      ...this.selection,
      studies: { ...this.selection.studies, [id]: enabled },
    };
    saveTheorySelection(this.store, this.selection);
    this.built = false;
  }

  /** Forget parsed PGNs after a study/position was created, changed or removed. */
  invalidate(): void {
    this.built = false;
  }

  get isBuilt(): boolean {
    return this.built;
  }

  /** Build (or rebuild) the position → continuation index. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.build().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async build(): Promise<void> {
    const folders = await this.source.listFolders().catch(() => [] as Folder[]);
    const enabledFolder = (id: string | null): boolean => {
      if (id === null || id === undefined) return true;
      const folder = folders.find(item => item.id === id);
      if (!folder) return true;
      return this.isFolderEnabled(id) && enabledFolder(folder.parentId);
    };

    const studies = (await allStudies(this.source)).filter(
      study => enabledFolder(study.folderId) && this.isStudyEnabled(study.id),
    );

    const byKey = new Map<PositionKey, Map<string, Set<string>>>();
    for (const study of studies) {
      const detailed = await this.source.getStudy(study.id).catch(() => undefined);
      if (!detailed) continue;
      for (const position of detailed.positions) {
        let parsed;
        try {
          const pgn =
            position.treePgn ??
            `[FEN "${position.fen.replace(/"/g, '\\"')}"]\n[SetUp "1"]\n\n*`;
          parsed = parsePgnToTree(pgn);
        } catch {
          continue;
        }
        walkTree(parsed.root, study.id, byKey);
      }
    }
    this.byKey = byKey;
    this.built = true;
  }

  /** Single arrow per unique continuation, strongest support first. */
  continuations(key: PositionKey): TheoryContinuation[] {
    if (!this.built) return [];
    const moves = this.byKey.get(key);
    if (!moves) return [];
    return [...moves.entries()]
      .map(([uci, supporters]) => ({ uci, support: supporters.size }))
      .sort((a, b) => b.support - a.support || a.uci.localeCompare(b.uci));
  }

  /**
   * Pale-yellow theory arrows, visually distinct from engine blue/green
   * arrows (brush registered in app.ts at opacity 0.55: softer than stock
   * yellow, clearly visible underneath the layers above).
   */
  arrows(key: PositionKey): DrawShape[] {
    const shapes: DrawShape[] = [];
    for (const { uci } of this.continuations(key)) {
      if (uci.length < 4) continue;
      shapes.push({
        orig: uci.slice(0, 2) as Key,
        dest: uci.slice(2, 4) as Key,
        brush: 'paleYellow',
      });
    }
    return shapes;
  }
}

export const studyTheory = new StudyTheoryService();
