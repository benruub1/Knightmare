// Save Position: capture the current analysis position into the library.
//
// What gets stored:
// - `fen` — the board position currently on screen (app.node.fen).
// - `treePgn` (optional) — the *whole game* session PGN (full annotation
//   fidelity: variations, comments, NAGs, %cal/%csl shapes) plus two
//   Knightmare-only headers (see positionTreeFormat.ts): the SAN path to
//   the saved node, and the root assessment glyphs. Keeping the full game
//   means the moves before the saved position reopen as history, and
//   reopening lands exactly on the saved node via the KMPath header. A
//   session with nothing to store (saved at the root, no annotations)
//   stores null (bare position).
//
// Tags go through the same rules as the backend: names are deduped here
// by their normalized form, and db_tag_create resolves an existing row
// on a normalized collision, so attaching never duplicates.
import type { App } from './app';
import type { LibraryApi, Position, Tag } from './libraryDb';
import { renderFullPgn } from './tree/pgnExport';
import { glyphsToNags } from './tree/glyphs';
import {
  KM_PATH_HEADER,
  KM_ROOT_GLYPHS_HEADER,
  encodeKmPath,
  encodeKmRootGlyphs,
  isKmHeader,
} from './positionTreeFormat';
import {
  POSITION_HIDDEN_FOLDERS,
  positionFormDialog,
  scopedFolders,
  type PositionFormValues,
} from './positionForm';

/** Anything worth serializing at/under the current node? */
const hasSolutionContent = (app: App): boolean =>
  app.node.children.length > 0 ||
  (app.node.comments?.length ?? 0) > 0 ||
  (app.node.shapes?.length ?? 0) > 0 ||
  (app.node.glyphs?.length ?? 0) > 0;

/**
 * The SAN chain from the game root to the current node (nodeList[0] is the
 * root). Empty when saved at the root, or if a node unexpectedly lacks a
 * SAN (such a chain could not be replayed reliably — store nothing).
 */
export function positionNodePath(app: App): string[] {
  const sans = app.nodeList.slice(1).map(node => node.san);
  return sans.every(san => san !== undefined && san !== '') ? (sans as string[]) : [];
}

/**
 * The stored tree for the current session as PGN: the full game (history
 * and root comments/shapes included, FEN/SetUp derived from the session's
 * start position) plus the KMPath/KMRootGlyphs headers. Null when there is
 * nothing to store: bare session at the root with no annotations and no
 * root assessment.
 */
export function positionTreePgn(app: App): string | null {
  const path = positionNodePath(app);
  const rootGlyphs = glyphsToNags(app.tree.root.glyphs);
  if (app.path === '' && !hasSolutionContent(app) && rootGlyphs.length === 0) return null;
  // Strip any leftovers defensively; the loaded session should already be
  // clean (openSavedPosition removes them), and we rebuild both below.
  const headers: Array<[string, string]> = app.headers.filter(header => !isKmHeader(header));
  if (path.length > 0) headers.push([KM_PATH_HEADER, encodeKmPath(path)]);
  if (rootGlyphs.length > 0) headers.push([KM_ROOT_GLYPHS_HEADER, encodeKmRootGlyphs(rootGlyphs)]);
  return renderFullPgn(app.tree.root, app.initialFen, app.variant, headers);
}

/** Same normalized form as the backend's normalize_name (tags.rs). */
const normTag = (name: string): string =>
  name.split(/\s+/).filter(Boolean).join(' ').toLowerCase();

/**
 * Reconcile a position's tags toward `desiredNames`: names are created
 * (deduped server-side), new ones attached, and links to removed tags
 * detached. `before` is the current link set (from listTagsFor).
 */
export async function syncPositionTags(
  api: Pick<LibraryApi, 'createTag' | 'attachTag' | 'detachTag'>,
  positionId: string,
  before: Tag[],
  desiredNames: string[],
): Promise<void> {
  const desired = new Map<string, string>(); // norm -> display name
  for (const name of desiredNames) {
    const norm = normTag(name);
    if (norm && !desired.has(norm)) desired.set(norm, name);
  }
  for (const tag of before) {
    if (!desired.has(tag.nameNorm)) {
      await api.detachTag({ tagId: tag.id, positionId });
    }
  }
  const beforeNorms = new Set(before.map(tag => tag.nameNorm));
  for (const [norm, name] of desired) {
    if (beforeNorms.has(norm)) continue;
    // db_tag_create resolves a normalized collision to the existing row.
    const tag = await api.createTag(name);
    await api.attachTag({ tagId: tag.id, positionId });
  }
}

export interface SavePositionOptions {
  onError?: (msg: string) => void;
  /** Test seam: skips the dialog when provided (values are used as-is). */
  formValues?: PositionFormValues;
  /** Store only the FEN (the Save-to-library flow treats trees as games/studies). */
  fenOnly?: boolean;
}

/**
 * Save an explicit FEN (the Board editor's Save Position action). It uses the
 * same metadata dialog, folder scoping, and tag reconciliation as the
 * analysis Save flow, but never stores a move tree.
 */
export async function saveFenPosition(
  fen: string,
  api: LibraryApi,
  opts: SavePositionOptions = {},
): Promise<Position | null> {
  try {
    let values = opts.formValues ?? null;
    if (!values) {
      const [folders, allTags] = await Promise.all([api.listFolders(), api.listTags()]);
      values = await positionFormDialog({
        title: 'Save position',
        saveLabel: 'Save',
        folders: scopedFolders(folders, POSITION_HIDDEN_FOLDERS),
        allTags,
        initial: { folderId: null },
        showTree: false,
        initialIncludeTree: false,
      });
      if (!values) return null;
    }
    const position = await api.createPosition({
      fen,
      name: values.name || null,
      description: values.description || null,
      folderId: values.folderId,
      treePgn: null,
    });
    try {
      await syncPositionTags(api, position.id, [], values.tagNames);
    } catch (e) {
      opts.onError?.(`Position saved, but tags failed: ${String(e)}`);
    }
    return position;
  } catch (e) {
    opts.onError?.(String(e));
    return null;
  }
}

/**
 * Run the Save Position flow for the given session: gather folders/tags,
 * show the metadata dialog, insert the position, and attach its tags.
 * Resolves to the created record, or null on cancel or error (errors go
 * to onError so the analysis view can display them).
 */
export async function saveCurrentPosition(
  app: App,
  api: LibraryApi,
  opts: SavePositionOptions = {},
): Promise<Position | null> {
  try {
    let values = opts.formValues ?? null;
    if (!values) {
      const [folders, allTags] = await Promise.all([api.listFolders(), api.listTags()]);
      values = await positionFormDialog({
        title: opts.fenOnly ? 'Save FEN only' : 'Save position',
        saveLabel: 'Save',
        folders: scopedFolders(folders, POSITION_HIDDEN_FOLDERS),
        allTags,
        initial: { folderId: null },
        showTree: !opts.fenOnly,
        initialIncludeTree: !opts.fenOnly,
      });
      if (!values) return null; // cancelled
    }
    const treePgn = !opts.fenOnly && values.includeTree ? positionTreePgn(app) : null;
    const position = await api.createPosition({
      fen: app.node.fen,
      name: values.name || null,
      description: values.description || null,
      folderId: values.folderId,
      treePgn,
    });
    try {
      await syncPositionTags(api, position.id, [], values.tagNames);
    } catch (e) {
      opts.onError?.(`Position saved, but tags failed: ${String(e)}`);
    }
    return position;
  } catch (e) {
    opts.onError?.(String(e));
    return null;
  }
}
