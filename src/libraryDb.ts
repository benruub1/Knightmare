// Typed frontend access layer for the local library database (SQLite behind
// Tauri commands). Responsibilities:
//
// - Thin typed wrappers for every `db_*` command (camelCase args).
// - Chess-aware validation before writes: every FEN goes through chessops
//   (full legality — kings, checks, setups) in addition to the backend's
//   structural check, so invalid positions never reach the database.
// - PGN import orchestration: parsePgnGames() splits a multi-game file with
//   per-game error isolation; each parsed game is re-rendered through
//   renderFullPgn() (full fidelity: unknown headers, variations, comments,
//   NAGs, %cal/%csl shapes) and the batch is handed to the backend, which
//   discovers/reuses players, detects duplicates by content hash, and
//   commits per-game savepoints inside one transaction (importPgnFile).
// - openSavedPosition(): load a stored position into an analysis session —
//   bare FEN when no tree is stored, the stored PGN otherwise, then jump to
//   the saved node via its KMPath header (FEN search if that path no longer
//   exists) and re-apply root assessment glyphs from KMRootGlyphs.

import { invoke } from './bridge';
import { Chess, IllegalSetup } from 'chessops/chess';
import { parseFen } from 'chessops/fen';

import type { App } from './app';
import { gameCommentFromTree, parsePgnGames } from './tree/pgnImport';
import { renderFullPgn } from './tree/pgnExport';
import { nagsToGlyphs } from './tree/glyphs';
import type { TreeNode, TreePath } from './tree/types';
import {
  KM_PATH_HEADER,
  KM_ROOT_GLYPHS_HEADER,
  decodeKmPath,
  decodeKmRootGlyphs,
  stripKmHeaders,
} from './positionTreeFormat';

// ------------------------------------------------------------------- types

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: number;
}

/** Folder plus the sidebar badges (db_folder_list). */
export interface FolderWithCounts extends Folder {
  positionCount: number;
  subfolderCount: number;
}

/** Explicit game-retention policy when a player is removed. */
export type PlayerDeleteMode = 'keep_games' | 'remove_games';

export interface Player {
  id: string;
  name: string;
  nameNorm: string;
  notes: string | null;
  /** The player appeared in a game and is pruned when the last link goes. */
  hasBeenInGame: boolean;
  createdAt: number;
  modifiedAt: number;
}

/** One side of one game: the PGN name plus optional linked player. */
export interface GameParticipant {
  id: string;
  gameId: string;
  color: 'white' | 'black';
  originalName: string;
  playerId: string | null;
  playerName: string | null;
  /** Platform the game was imported from, if any. */
  platform: string | null;
  /** Username of the linked player's account on that platform. */
  accountName: string | null;
  createdAt: number;
  modifiedAt: number;
}

/** One normalized name shared by several player rows. */
export interface DuplicatePlayerName {
  nameNorm: string;
  players: Player[];
}

export interface PlayerMergeResult {
  player: Player;
  participants: number;
  accounts: number;
}

/**
 * Explicit folder capabilities. They are independent and never inferred
 * from whether a folder currently has subfolders: a mixed folder contains
 * both games and subfolders, a game folder only games, an organizational
 * folder only subfolders.
 */
export interface FolderCapabilities {
  canContainGames: boolean;
  canContainSubfolders: boolean;
  visible: boolean;
}

export interface Provider {
  id: string;
  name: string;
  classification: 'otb' | 'online';
  isSystem: boolean;
  capabilities?: FolderCapabilities;
  gameCount: number;
  createdAt: number;
  modifiedAt: number;
}

export interface FolderDeleteReport {
  gamesMoved: number;
  gamesDeleted: number;
  foldersDeleted: number;
  childrenPromoted: number;
}

export interface SystemCollection {
  id: string;
  name: string;
  classification: 'otb' | 'online';
  createdAt: number;
  modifiedAt: number;
}

export interface GameCollection {
  id: string;
  name: string;
  description: string | null;
  folderId: string | null;
  parentId: string | null;
  classification: string | null;
  provider: string | null;
  providerId: string | null;
  capabilities?: FolderCapabilities;
  gameCount: number;
  createdAt: number;
  modifiedAt: number;
}

export interface TimeControlStage {
  moves: number | null;
  baseSeconds: number;
  incrementSeconds: number;
}

export interface Game {
  id: string;
  collectionId: string | null;
  whiteId: string | null;
  blackId: string | null;
  whiteName: string | null;
  blackName: string | null;
  /** Optional ratings. `null` means "not recorded", never zero. */
  whiteElo: number | null;
  blackElo: number | null;
  result: string;
  date: string | null;
  event: string | null;
  site: string | null;
  round: string | null;
  eco: string | null;
  opening: string | null;
  /** Half-moves played when the opening was identified, if any. */
  openingPly: number | null;
  /** Mainline half-moves played; null = not extracted / no countable movetext. */
  plyCount: number | null;
  /** Derived `(plyCount + 1) / 2` — move-pairs played from the start. */
  moveCount: number | null;
  /** Shared-extractor version that last processed this row (0 = legacy). */
  metadataExtractedVersion: number;
  /** First extraction problem for this row, if any. */
  metadataExtractionError: string | null;
  /** Trimmed original TimeControl header value. */
  timeControlRaw: string | null;
  /** Structured stages (empty for `-`/`?`/missing/malformed). */
  timeControl: TimeControlStage[];
  /** First stage base seconds. */
  timeControlBaseSeconds: number | null;
  /** First stage increment seconds. */
  timeControlIncrementSeconds: number | null;
  /** Canonical category; null only on rows not yet processed (legacy). */
  timeControlCategory: string | null;
  /** Optional game-level comment (not a move annotation). */
  comments: string | null;
  pgn: string;
  contentHash: string | null;
  importedAt: number | null;
  source: string | null;
  /** Provenance of an imported game; null for games added by hand. */
  sourcePlatform?: string | null;
  externalGameId?: string | null;
  importedViaAccountId?: string | null;
  createdAt: number;
  modifiedAt: number;
  providerId: string;
  classification: 'otb' | 'online';
  /** Board orientation recorded for a manual save; null for imports. */
  orientation?: 'white' | 'black' | null;
  collectionIds: string[];
}

export interface GameInput {
  whiteId?: string | null;
  blackId?: string | null;
  whiteName?: string | null;
  blackName?: string | null;
  whiteElo?: number | null;
  blackElo?: number | null;
  result?: string | null;
  date?: string | null;
  event?: string | null;
  site?: string | null;
  round?: string | null;
  comments?: string | null;
  pgn: string;
}

/** Classification and memberships chosen at save/import time. */
export interface GameWriteOptions {
  providerId?: string | null;
  classification?: 'otb' | 'online';
  provider?: 'lichess' | 'chesscom' | null;
  collectionIds?: string[];
}

/**
 * One row of the game library browser (db_game_query): metadata only —
 * never the PGN text — so a page stays small no matter how long the
 * movetext is. The full game loads through getGame when a row is opened.
 */
export interface GameQueryRow {
  id: string;
  collectionId: string | null;
  collectionName: string | null;
  folderName: string | null;
  whiteId: string | null;
  blackId: string | null;
  whiteName: string | null;
  blackName: string | null;
  /** Current canonical name of the linked player, when assigned. */
  whitePlayerName: string | null;
  blackPlayerName: string | null;
  /** Username of that player's account on this game's platform, if any. */
  whiteAccountName: string | null;
  blackAccountName: string | null;
  result: string;
  date: string | null;
  event: string | null;
  eco: string | null;
  opening: string | null;
  source: string | null;
  /** Provenance of an imported game; null for games added by hand. */
  sourcePlatform?: string | null;
  externalGameId?: string | null;
  classification: 'otb' | 'online';
  provider: string | null;
  timeControlRaw?: string | null;
  timeControlBaseSeconds?: number | null;
  timeControlIncrementSeconds?: number | null;
  timeControlCategory?: string | null;
  plyCount?: number | null;
  moveCount?: number | null;
  whiteElo?: number | null;
  blackElo?: number | null;
  sourceKind?: string | null;
  sourceLabel?: string | null;
  /** Folder directory, e.g. `Online/Chess.com/Team` or `OTB`. */
  folderPath?: string | null;
}

/** One imported PGN filename and how many games use it. */
export interface GameSourceSummary {
  source: string;
  gameCount: number;
}

/** Server-side filter carried by a library-tree node. */
export interface LibraryTreeFilter {
  sourceKind?: string | null;
  classification?: 'otb' | 'online' | null;
  classificationList?: ('otb' | 'online')[];
  provider?: string | null;
  providerList?: string[];
  providerIds?: string[] | null;
  custom?: boolean | null;
  sourceLabel?: string | null;
  onlineAccountId?: string | null;
  onlineAccountIds?: string[] | null;
  onlineAccountKey?: string | null;
  onlineAccountKeys?: string[] | null;
  collectionId?: string | null;
  collectionIds?: string[] | null;
}

/** Editing metadata for context menus; ids are stable across renames. */
export interface LibraryTreeNodeMenu {
  /** 'system-collection' | 'provider' | 'collection'. */
  kind: string;
  id: string;
  classification: 'otb' | 'online' | null;
  system: boolean;
  /** 'otb' | 'lichess' | 'chesscom' for fixed providers. */
  platform: string | null;
}

/** One node of the virtual library hierarchy returned by db_library_tree. */
export interface LibraryTreeNode {
  key: string;
  label: string;
  nodeType: string;
  parentKey: string | null;
  gameCount: number;
  /** Games stored directly in this node (collections: excluding descendants). */
  directGameCount?: number;
  filter: LibraryTreeFilter;
  connected: boolean | null;
  /** Explicit capabilities; the backend always sends them (optional only
   *  so older test fixtures stay valid). */
  capabilities?: FolderCapabilities;
  menu?: LibraryTreeNodeMenu;
  children: LibraryTreeNode[];
}

/** The complete library hierarchy; the backend is its only source of truth. */
export interface LibraryTree {
  roots: LibraryTreeNode[];
}

/** A page of game rows plus the total match count ("showing X of Y"). */
export interface GameQueryResult {
  items: GameQueryRow[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * Server-side game library search/filter/sort request (db_game_query).
 * All filters are AND-combined and evaluated in SQLite — the frontend
 * never holds more than one page.
 *
 * - `search`: substring over denormalized white/black names and linked
 *   players' normalized names (case/whitespace tolerant).
 * - `playerId` + `color`: which side the player sat on (white|black|
 *   either); color requires playerId.
 * - `opponentPlayerId`: with player+color, the other side; alone, any
 *   game that player played in.
 * - `result`: perspective keywords win|loss|draw|unknown (require
 *   playerId) or absolute 1-0|0-1|1/2-1/2|*.
 * - `dateFrom`/`dateTo`: inclusive "YYYY-MM-DD" (partial YYYY / YYYY-MM
 *   accepted); incomplete PGN dates match when their possible range
 *   intersects the request. `includeUndated` (default true) keeps games
 *   with no usable date passing date bounds; false hides them entirely.
 * - `opening`/`eco`: case-insensitive substring filters over the lifted
 *   PGN headers.
 * - Location: `collectionId` exact, `unfiled` (no collection),
 *   `folderId` (whole subtree), `topLevel` (collections with no folder),
 *   `source` (exact imported PGN filename).
 * - `sort`: date|white|black|result (default date), `direction` asc|desc
 *   (default desc); NULL keys sort last, id breaks ties.
 */
export interface ColumnFilter {
  column: string;
  value: string;
}

/** One advanced filter condition (field/operator/value, see db_filter_schema). */
export interface AdvancedCondition {
  field: string;
  operator: string;
  value?: unknown;
}

/** AND-group of advanced conditions (group-shaped for future OR support). */
export interface AdvancedFilterGroup {
  logic?: 'and' | 'or';
  conditions: AdvancedCondition[];
}

/** One filterable field as defined by the backend (`db_filter_schema`). */
export interface FilterFieldDef {
  id: string;
  label: string;
  dataType: 'text' | 'number' | 'date' | 'select' | 'entity';
  operators: string[];
  options: string[];
  autocomplete: string | null;
}

export interface GameQuery {
  search?: string | null;
  playerId?: string | null;
  color?: 'white' | 'black' | 'either' | null;
  opponentPlayerId?: string | null;
  result?: string | null;
  opening?: string | null;
  eco?: string | null;
  /** Keep only games whose mainline reaches this position. */
  positionFen?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  includeUndated?: boolean;
  collectionId?: string | null;
  collectionIds?: string[] | null;
  gameIds?: string[] | null;
  classification?: 'otb' | 'online' | null;
  classifications?: ('otb' | 'online')[] | null;
  providers?: string[] | null;
  providerIds?: string[] | null;
  custom?: boolean | null;
  unfiled?: boolean;
  folderId?: string | null;
  topLevel?: boolean;
  source?: string | null;
  sourceKind?: string | null;
  sourceLabel?: string | null;
  provider?: string | null;
  onlineAccountId?: string | null;
  onlineAccountIds?: string[] | null;
  onlineAccountKey?: string | null;
  onlineAccountKeys?: string[] | null;
  plyMin?: number | null;
  plyMax?: number | null;
  timeCategory?: string | null;
  columnFilters?: ColumnFilter[] | null;
  advanced?: AdvancedFilterGroup | null;
  matchNone?: boolean | null;
  sort?: 'date' | 'white' | 'black' | 'result' | 'ply';
  direction?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

/**
 * Scope filters for the opening explorer (db_explorer_query). Uses the same
 * filter semantics as the game library, but only filters that make sense to
 * apply interactively; the explorer replays every matching game on read.
 */
export interface ExplorerQuery {
  /** Current analysis position; the backend canonicalizes it. */
  fen: string;
  collectionId?: string | null;
  collectionIds?: string[] | null;
  gameIds?: string[] | null;
  classification?: 'otb' | 'online' | null;
  classifications?: ('otb' | 'online')[] | null;
  providers?: string[] | null;
  providerIds?: string[] | null;
  custom?: boolean | null;
  unfiled?: boolean;
  folderId?: string | null;
  topLevel?: boolean;
  source?: string | null;
  sourceKind?: string | null;
  sourceLabel?: string | null;
  provider?: string | null;
  onlineAccountId?: string | null;
  onlineAccountIds?: string[] | null;
  onlineAccountKey?: string | null;
  onlineAccountKeys?: string[] | null;
  playerId?: string | null;
  /** Substring player-name search (either side) when no player id is picked. */
  search?: string | null;
  color?: 'white' | 'black' | 'either' | null;
  opponentPlayerId?: string | null;
  result?: string | null;
  opening?: string | null;
  eco?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  includeUndated?: boolean;
  /** Explicit empty folder selection: match no games instead of all. */
  matchNone?: boolean | null;
}

/**
 * One aggregated continuation. Counts are distinct games (a game
 * contributes at most once per position, via its first mainline
 * occurrence). `unknown` counts unfinished (`*`) results and is never
 * folded into draws. `percentage` is `games / totalGames * 100`.
 */
export interface ExplorerMove {
  uci: string;
  san: string;
  /** Full FEN after this move, for requesting the next level. */
  fenAfter: string;
  games: number;
  whiteWins: number;
  draws: number;
  blackWins: number;
  unknown: number;
  percentage: number;
}

/**
 * One explorer query: the canonical `position` key used for matching,
 * distinct games that reached it, excluded malformed/variant games, and
 * continuations sorted by frequency. Games that ended at the position add
 * to `totalGames` but have no move.
 */
export interface ExplorerResponse {
  position: string;
  totalGames: number;
  skippedGames: number;
  moves: ExplorerMove[];
}

/**
 * Per-player aggregates computed from the game records on every read
 * (db_player_statistics / db_player_query) — never maintained counters.
 * `unknownGames` counts `*` results, which are deliberately not folded
 * into draws or losses. Date bounds only consider dates with a known
 * 4-digit year, ordered lexicographically in PGN format (a partial date
 * like "2024" sorts before "2024.01.01" and is reported as-is).
 */
export interface PlayerStatistics {
  totalGames: number;
  whiteGames: number;
  blackGames: number;
  wins: number;
  losses: number;
  draws: number;
  unknownGames: number;
  firstGameDate: string | null;
  lastGameDate: string | null;
}

/** A player plus their live aggregates, for search results. */
export interface PlayerWithStats extends Player, PlayerStatistics {}

/**
 * Scope for the statistics bulk loader (`db_statistics_player_games`): one
 * player's games, optionally one colour, with engine-profile selection
 * controls. `engineProfileId` pins selection to one profile; excluded
 * profiles are removed from the candidate pool with no fallback.
 */
export interface PlayerEvaluationGamesInput {
  playerId: string;
  color?: 'white' | 'black' | null;
  engineProfileId?: string | null;
  excludedEngineProfileIds?: string[] | null;
  /** Restrict to one folder (collection) and its descendants (legacy
   *  single-folder scope; the hierarchy fields below mirror the library). */
  collectionId?: string | null;
  /** Hierarchy picker location filters (same OR-group semantics as db_game_query). */
  classifications?: ('otb' | 'online')[] | null;
  providers?: string[] | null;
  providerIds?: string[] | null;
  collectionIds?: string[] | null;
  custom?: boolean | null;
  onlineAccountIds?: string[] | null;
  onlineAccountKeys?: string[] | null;
  /** Nothing selected in the folder picker: matches no games. */
  matchNone?: boolean | null;
  /** Inclusive library-format date bounds (`YYYY`, `YYYY.MM`, `YYYY.MM.DD`). */
  dateFrom?: string | null;
  dateTo?: string | null;
  /** Keep undated games under an active range; defaults to exclusion. */
  includeUndated?: boolean | null;
}

/** One qualifying checkpoint (latest + accepted + completed search). */
export interface StatisticsCheckpoint {
  ply: number;
  positionKey: string;
  fen: string;
  cp: number | null;
  mate: number | null;
  depth: number;
}

/**
 * One game in statistics scope: the replayed mainline (`startFen`/`moves`,
 * null/empty when the stored PGN cannot be replayed), the single selected
 * occurrence analysis with provenance, and its qualifying checkpoints.
 * Legacy analyses are reported (`hasLegacyAnalysis`) but never selected.
 */
/** One engine profile with an eligible candidate in the loaded scope. */
export interface AvailableEngineProfile {
  engineProfileId: string;
  engineName: string;
  engineVersion: string | null;
}

/** Statistics bulk-load result with scope-level coverage facts. */
export interface PlayerEvaluationGamesResult {
  games: PlayerGameEvaluation[];
  totalGamesBeforeDateFilter: number;
  availableEngineProfiles: AvailableEngineProfile[];
}

export interface PlayerGameEvaluation {
  gameId: string;
  color: 'white' | 'black';
  result: string;
  date: string | null;
  whiteElo: number | null;
  blackElo: number | null;
  startFen: string | null;
  moves: string[];
  revisionId: string | null;
  selectedAnalysisId: string | null;
  engineProfileId: string | null;
  engineName: string | null;
  engineVersion: string | null;
  evaluatedPlies: number;
  averageDepth: number;
  candidateCount: number;
  hasLegacyAnalysis: boolean;
  hasOccurrenceAnalysis: boolean;
  checkpoints: StatisticsCheckpoint[];
}

/** A page of player search results plus the total match count. */
export interface PlayerQueryResult {
  items: PlayerWithStats[];
  total: number;
  limit: number;
  offset: number;
}

/** Server-side player search (db_player_query): name_norm substring. */
export interface PlayerQuery {
  search?: string | null;
  limit?: number;
  offset?: number;
}

export interface ImportFailure {
  index: number;
  error: string;
}

/**
 * Structured outcome of one PGN import. `errors` merges parser failures
 * (frontend) and backend failures into a single list indexed by position
 * in the source file.
 */
export interface ImportReport {
  totalGamesDetected: number;
  importedGames: number;
  duplicateGames: number;
  failedGames: number;
  playersCreated: number;
  playersReused: number;
  importedIds: string[];
  errors: ImportFailure[];
}

export interface Position {
  id: string;
  name: string | null;
  fen: string;
  description: string | null;
  difficulty: number | null;
  folderId: string | null;
  treePgn: string | null;
  createdAt: number;
  modifiedAt: number;
}

/**
 * Arguments for db_position_query. `tagIds` is match-all (AND); `sort`
 * accepts name|created|modified (default created), `direction` asc|desc
 * (default desc); pagination via limit/offset with `total` in the reply.
 */
export interface PositionQuery {
  folderId?: string | null;
  unfiled?: boolean;
  tagIds?: string[];
  stm?: 'w' | 'b' | null;
  search?: string | null;
  sort?: 'name' | 'created' | 'modified';
  direction?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

/** One db_position_query row: the position plus its attached tag ids. */
export interface PositionQueryRow {
  position: Position;
  tagIds: string[];
}

export interface PositionQueryResult {
  items: PositionQueryRow[];
  total: number;
  limit: number;
  offset: number;
}

export type StudyType = 'opening' | 'endgame' | 'general';

export interface Study {
  id: string;
  title: string;
  description: string | null;
  type: StudyType;
  folderId: string | null;
  positionCount: number;
  createdAt: number;
  modifiedAt: number;
}

/** One independent starting position in a study, with its own move tree. */
export interface StudyPosition {
  id: string;
  studyId: string;
  savedPositionId: string | null;
  name: string | null;
  description: string | null;
  fen: string;
  treePgn: string | null;
  sortOrder: number;
  createdAt: number;
  modifiedAt: number;
}

export interface StudyWithPositions extends Study {
  positions: StudyPosition[];
}

export interface StudyQuery {
  folderId?: string | null;
  unfiled?: boolean;
  topLevel?: boolean;
  kind?: StudyType | null;
  search?: string | null;
}

export interface StudyCreateInput {
  title: string;
  description?: string | null;
  studyType?: StudyType | null;
  folderId?: string | null;
  positionName?: string | null;
  fen?: string | null;
  treePgn?: string | null;
}

export interface StudyUpdateInput {
  id: string;
  title?: string;
  description?: string | null;
  studyType?: StudyType;
  folderId?: string | null;
}

export interface StudyPositionCreateInput {
  studyId: string;
  savedPositionId?: string | null;
  name?: string | null;
  description?: string | null;
  fen?: string | null;
  treePgn?: string | null;
}

export interface StudyPositionUpdateInput {
  id: string;
  name?: string | null;
  description?: string | null;
  fen?: string;
  treePgn?: string | null;
}

export interface Tag {
  id: string;
  name: string;
  nameNorm: string;
  createdAt: number;
  modifiedAt: number;
}

/** Tag plus how many positions use it (db_tag_list_with_counts). */
export interface TagWithCount extends Tag {
  positionCount: number;
}

export interface DbInfo {
  path: string;
  schemaVersion: number;
  error: string | null;
}

export type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

// ------------------------------------------------------------ fen validation

const ILLEGAL_SETUP_MESSAGES: Record<string, string> = {
  [IllegalSetup.Empty]: 'empty board',
  [IllegalSetup.OppositeCheck]: 'king in check',
  [IllegalSetup.PawnsOnBackrank]: 'pawns on back rank',
  [IllegalSetup.Kings]: 'king(s) missing',
  [IllegalSetup.Variant]: 'invalid Variant header',
};

/** Full chess-legality FEN validation (chessops). Throws on invalid input. */
export function validateFen(fen: string): void {
  const setup = parseFen(fen);
  if (setup.isErr) throw new Error(`invalid FEN: ${setup.error.message}`);
  const position = Chess.fromSetup(setup.unwrap());
  if (position.isErr) {
    const code = position.error.message;
    throw new Error(`illegal position: ${ILLEGAL_SETUP_MESSAGES[code] ?? code}`);
  }
}

// --------------------------------------------------------------- PGN helpers

/** Setup-tag-only PGN for a bare position (no moves, no solution tree). */
export function fenOnlyPgn(fen: string): string {
  return `[SetUp "1"]\n[FEN "${fen}"]\n\n*`;
}

/**
 * Split a (possibly multi-game) PGN into insert-ready GameInputs. Each game
 * is re-rendered via renderFullPgn so everything chessops preserves —
 * unknown headers, comments, NAGs, variations, shapes — round-trips into
 * the stored pgn text. Games that fail to parse are reported per index.
 */
function splitPgnGames(pgn: string): {
  games: GameInput[];
  failed: ImportFailure[];
  okIndices: number[];
} {
  const games: GameInput[] = [];
  const failed: ImportFailure[] = [];
  const okIndices: number[] = [];
  for (const result of parsePgnGames(pgn)) {
    if (!result.ok) {
      failed.push({ index: result.index, error: result.error });
      continue;
    }
    const headers = new Map(result.game.headers);
    games.push({
      whiteName: headers.get('White') ?? null,
      blackName: headers.get('Black') ?? null,
      // Ratings are deliberately not pre-parsed here: the backend shared
      // extractor (`game_metadata::parse_elo`, strict whole-value parsing)
      // is the single authority on every ingestion path.
      result: headers.get('Result') ?? null,
      date: headers.get('Date') ?? null,
      event: headers.get('Event') ?? null,
      site: headers.get('Site') ?? null,
      round: headers.get('Round') ?? null,
      comments: gameCommentFromTree(result.game.root, result.game.headers),
      pgn: renderFullPgn(result.game.root, result.game.initialFen, result.game.variant, result.game.headers),
    });
    okIndices.push(result.index);
  }
  return { games, failed, okIndices };
}

export function gamesFromPgn(pgn: string): { games: GameInput[]; failed: ImportFailure[] } {
  const { games, failed } = splitPgnGames(pgn);
  return { games, failed };
}

/**
 * Full import pipeline: parse a (possibly multi-game) PGN, hand the valid
 * games to the backend in one batch (player discovery, content-hash dedup,
 * per-game savepoints), and merge parse failures with backend failures into
 * one ImportReport. Failure indices always refer to positions in the source
 * file. `skipDuplicates` (default true) drops games whose content hash
 * already exists; `source` is recorded on every imported row.
 */
export async function importPgnFile(
  pgn: string,
  options: {
    collectionId?: string | null;
    source?: string | null;
    skipDuplicates?: boolean;
    providerId?: string | null;
    api?: Pick<LibraryApi, 'importGames'>;
  } = {},
): Promise<ImportReport> {
  const {
    collectionId = null,
    source = null,
    skipDuplicates = true,
    providerId = null,
    api = library,
  } = options;
  const { games, failed, okIndices } = splitPgnGames(pgn);
  const base: ImportReport = {
    totalGamesDetected: failed.length + games.length,
    importedGames: 0,
    duplicateGames: 0,
    failedGames: failed.length,
    playersCreated: 0,
    playersReused: 0,
    importedIds: [],
    errors: [...failed],
  };
  if (!games.length) return base;
  const report = await api.importGames(collectionId, games, {
    source,
    skipDuplicates,
    providerId,
  });
  const backendErrors = report.errors.map(failure => ({
    index: okIndices[failure.index] ?? failure.index,
    error: failure.error,
  }));
  return {
    totalGamesDetected: base.totalGamesDetected,
    importedGames: report.importedGames,
    duplicateGames: report.duplicateGames,
    failedGames: failed.length + report.failedGames,
    playersCreated: report.playersCreated,
    playersReused: report.playersReused,
    importedIds: report.importedIds,
    errors: [...failed, ...backendErrors].sort((a, b) => a.index - b.index),
  };
}

// ------------------------------------------------------------ position load

/** Replay a SAN chain from the root; null when any move is not a child. */
function jumpToSanPath(app: App, sans: string[]): boolean {
  let path: TreePath = '';
  let node: TreeNode = app.tree.root;
  for (const san of sans) {
    const child = node.children.find(candidate => candidate.san === san);
    if (!child) return false;
    path += child.id;
    node = child;
  }
  app.jump(path);
  return true;
}

/** First preorder node whose FEN matches — the fallback when KMPath is stale. */
function fenPath(root: TreeNode, fen: string): TreePath {
  const walk = (node: TreeNode, path: TreePath): TreePath | null => {
    if (node.fen === fen) return path;
    for (const child of node.children) {
      const hit = walk(child, path + child.id);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(root, '') ?? '';
}

/**
 * Load a saved position into an analysis session. A position without a
 * stored tree loads as the bare start position; with one, the stored PGN
 * (variations/comments/glyphs/shapes intact) becomes the session game.
 * Milestone-3 rows additionally carry KMPath/KMRootGlyphs headers: the
 * session then jumps to the saved node (preorder FEN search when that path
 * no longer exists; rows without a header open at the root, which is what
 * pre-Milestone-3 records meant) and the root assessment is re-applied.
 * The Knightmare headers are stripped as they are consumed, so exports and
 * re-saves never show them. Only the given App is touched — other sessions
 * and the stored record are left alone. Returns whether the PGN parsed (on
 * failure the session keeps its previous game).
 */
export function openSavedPosition(
  app: App,
  position: { fen: string; treePgn?: string | null },
): boolean {
  const tree = position.treePgn?.trim();
  if (!tree) return app.setPgn(fenOnlyPgn(position.fen));
  if (!app.setPgn(tree)) return false;
  const pathHeader = app.headers.find(([key]) => key === KM_PATH_HEADER)?.[1];
  const glyphHeader = app.headers.find(([key]) => key === KM_ROOT_GLYPHS_HEADER)?.[1];
  if (pathHeader !== undefined || glyphHeader !== undefined) {
    app.headers = stripKmHeaders(app.headers);
  }
  if (pathHeader) {
    const sans = decodeKmPath(pathHeader);
    if (sans.length === 0 || !jumpToSanPath(app, sans)) app.jump(fenPath(app.tree.root, position.fen));
  }
  if (glyphHeader) app.setGlyphs('', nagsToGlyphs(decodeKmRootGlyphs(glyphHeader)));
  return true;
}

// ----------------------------------------------------------------- commands

export interface MetadataBackfillFieldReport {
  field: string;
  populated: number;
  changed: number;
  preserved: number;
  undeterminable: number;
}

export interface MetadataBackfillExample {
  gameId: string;
  field: string;
  existing: string | null;
  proposed: string | null;
}

export interface MetadataBackfillDryRunReport {
  totalGames: number;
  eligibleGames: number;
  alreadyCurrentGames: number;
  extractableGames: number;
  gamesWithNoncriticalErrors: number;
  gamesWithCriticalFailures: number;
  unsupportedVariantGames: number;
  fieldReports: MetadataBackfillFieldReport[];
  protectedUserValues: number;
  recordsWithDisagreements: number;
  recordsWouldReceiveNull: number;
  recordsWithExtractionErrors: number;
  examples: MetadataBackfillExample[];
}

export interface MetadataBackfillRunReport {
  backupPath: string;
  schemaVersion: number;
  totalGames: number;
  eligibleGames: number;
  processed: number;
  updated: number;
  unchanged: number;
  skipped: number;
  unsupportedVariantGames: number;
  failed: number;
  errors: Array<{ gameId: string; error: string }>;
}

export interface LibraryApi {
  info(): Promise<DbInfo>;

  createFolder(name: string, parentId?: string | null, sortOrder?: number): Promise<Folder>;
  listFolders(): Promise<FolderWithCounts[]>;
  renameFolder(id: string, name: string): Promise<Folder>;
  setFolderParent(id: string, parentId: string | null): Promise<Folder>;
  deleteFolder(id: string, moveTo?: string | null): Promise<void>;

  createPlayer(name: string, notes?: string | null): Promise<Player>;
  getPlayer(id: string): Promise<Player>;
  listPlayers(limit?: number, offset?: number): Promise<Player[]>;
  searchPlayers(query: string, limit?: number, offset?: number): Promise<Player[]>;
  /** Player search with per-row aggregates (totals, W/D/L, first/last game). */
  queryPlayers(input?: PlayerQuery): Promise<PlayerQueryResult>;
  /** Live aggregates for one player's profile. */
  getPlayerStatistics(id: string): Promise<PlayerStatistics>;
  /** Statistics data foundation: scoped games with their selected analysis. */
  getPlayerEvaluationGames(input: PlayerEvaluationGamesInput): Promise<PlayerEvaluationGamesResult>;
  updatePlayer(
    id: string,
    patch: { name?: string; notes?: string | null },
  ): Promise<Player>;
  /** Remove a player; `keep_games` keeps all games, `remove_games` deletes the player's own games. */
  deletePlayer(id: string, mode?: PlayerDeleteMode): Promise<void>;
  /** Merge one player into another; everything moves, the source is removed. */
  mergePlayers(sourceId: string, targetId: string): Promise<PlayerMergeResult>;
  /** Normalized names still shared by several players (legacy conflicts). */
  playerDuplicates(): Promise<DuplicatePlayerName[]>;
  /** Retry the deferred unique-name constraint; true when it is applied. */
  finalizePlayerNames(): Promise<boolean>;

  /** The two sides of a game with their player links. */
  gameParticipants(gameId: string): Promise<GameParticipant[]>;
  /** Assign, reassign or clear the player of one side. */
  setGameParticipant(
    gameId: string,
    color: 'white' | 'black',
    playerId: string | null,
  ): Promise<GameParticipant>;
  /** Explicitly rename the original PGN name of one side. */
  renameGameParticipant(
    gameId: string,
    color: 'white' | 'black',
    name: string,
  ): Promise<GameParticipant>;
  /** Participants without a player, newest games first. */
  unassignedParticipants(limit?: number, offset?: number): Promise<GameParticipant[]>;

  listSystemCollections(): Promise<SystemCollection[]>;
  renameSystemCollection(id: string, name: string): Promise<SystemCollection>;
  listProviders(): Promise<Provider[]>;
  createProvider(name: string, classification: 'otb' | 'online'): Promise<Provider>;
  renameProvider(id: string, name: string): Promise<Provider>;
  /** Only empty, user-created providers can be deleted; games are never moved. */
  deleteProvider(id: string): Promise<void>;
  /** Move all games to another provider of the same classification. */
  moveProviderGames(sourceId: string, destinationId: string): Promise<number>;
  /** Unified folder deletion using the tree node's stable id and kind. */
  deleteGameFolder(
    folderId: string,
    folderKind: string,
    mode: 'move' | 'delete_games' | 'promote_children',
    destinationId?: string,
  ): Promise<FolderDeleteReport>;
  /** Delete a destination folder, optionally moving or deleting its games. */
  deleteDestinationFolder(
    providerId: string,
    mode: 'move' | 'delete_games',
    destinationId?: string,
  ): Promise<FolderDeleteReport>;
  /** Delete an organizational folder and its subtree. */
  deleteContainerFolder(
    collectionId: string,
    mode: 'move' | 'delete_games' | 'promote_children',
    destinationId?: string,
  ): Promise<FolderDeleteReport>;

  /** Create an organizational folder without creating a source/provider. */
  createGameFolder(
    name: string,
    parentId?: string | null,
    classification?: string | null,
    providerId?: string | null,
    capabilities?: { canContainGames?: boolean; canContainSubfolders?: boolean },
  ): Promise<GameCollection>;
  createCollection(
    name: string,
    folderId?: string | null,
    description?: string | null,
    parentId?: string | null,
    classification?: string | null,
    provider?: string | null,
    providerId?: string | null,
  ): Promise<GameCollection>;
  listCollections(folderId?: string | null): Promise<GameCollection[]>;
  getCollection(id: string): Promise<GameCollection>;
  updateCollection(
    id: string,
    patch: { name?: string; description?: string | null },
  ): Promise<GameCollection>;
  /** Rename and/or change a folder's type in one operation, moving any
   *  contents the new type can no longer hold to the chosen destinations. */
  editCollection(
    id: string,
    edit: {
      name?: string;
      canContainGames?: boolean;
      canContainSubfolders?: boolean;
      gamesDestinationId?: string;
      subfoldersDestinationId?: string;
    },
  ): Promise<GameCollection>;
  moveCollection(id: string, folderId?: string | null): Promise<GameCollection>;
  setCollectionParent(id: string, parentId: string | null): Promise<GameCollection>;
  addGamesToCollection(collectionId: string, gameIds: string[]): Promise<void>;
  removeGamesFromCollection(collectionId: string, gameIds: string[]): Promise<void>;
  deleteCollection(id: string): Promise<void>;

  createGame(
    input: GameInput,
    collectionId?: string | null,
    options?: GameWriteOptions,
  ): Promise<Game>;
  getGame(id: string): Promise<Game>;
  listGames(collectionId?: string | null, limit?: number, offset?: number): Promise<Game[]>;
  /** Server-side game library search: combined filters, sort, pagination. */
  queryGames(input?: GameQuery): Promise<GameQueryResult>;
  /** Export the games matching a filter as a multi-game PGN document. */
  exportGames(input?: GameQuery): Promise<string>;
  /** Distinct imported PGN filenames offered as location filters. */
  listGameSources(): Promise<string[]>;
  /** Imported PGN files with game counts, shown as games-page collections. */
  listGameSourceCounts(): Promise<GameSourceSummary[]>;
  /**
   * Distinct event names already in the library (save-game suggestions).
   * Events that only occur on games imported from Lichess/Chess.com are
   * excluded; manual/PGN games filed under Online still contribute.
   */
  listGameEvents(): Promise<string[]>;
  /** The virtual library hierarchy (sources, providers, accounts, collections). */
  libraryTree(): Promise<LibraryTree>;
  /** Read-only opening explorer at one position, scoped by library filters. */
  queryExplorer(input: ExplorerQuery): Promise<ExplorerResponse>;
  updateGame(
    input: Partial<GameInput> & {
      id: string;
      classification?: 'otb' | 'online';
      provider?: string | null;
      providerId?: string | null;
      collectionIds?: string[];
    },
  ): Promise<Game>;
  deleteGame(id: string): Promise<void>;
  deleteGames(ids: string[]): Promise<number>;
  /** Move several games to one provider plus optional folder destination. */
  setGamesDestination(
    ids: string[],
    providerId: string,
    collectionIds: string[],
  ): Promise<number>;
  /** All ids matching a game query, ignoring pagination. */
  queryGameIds(input?: GameQuery): Promise<string[]>;
  /** Allowlisted advanced-filter fields/operators (single backend source). */
  filterSchema(): Promise<FilterFieldDef[]>;
  /** Distinct displayed values for one column (filter-row suggestions). */
  columnValues(input: {
    column: string;
    search?: string | null;
    query?: GameQuery;
  }): Promise<string[]>;
  /** Stage 7 Phase B dry run: proposed metadata backfill changes, no writes. */
  metadataBackfillDryRun(): Promise<MetadataBackfillDryRunReport>;
  /** Stage 7 Phase C production backfill (explicit only; backs up first). */
  metadataBackfillRun(): Promise<MetadataBackfillRunReport>;
  importGames(
    collectionId: string | null,
    games: GameInput[],
    options?: {
      source?: string | null;
      skipDuplicates?: boolean;
      providerId?: string | null;
    },
  ): Promise<ImportReport>;

  createPosition(input: {
    fen: string;
    name?: string | null;
    description?: string | null;
    difficulty?: number | null;
    folderId?: string | null;
    treePgn?: string | null;
  }): Promise<Position>;
  getPosition(id: string): Promise<Position>;
  listPositions(filter?: {
    folderId?: string | null;
    tagId?: string | null;
    stm?: 'w' | 'b' | null;
    limit?: number;
    offset?: number;
  }): Promise<Position[]>;
  /** Server-side search/filter/sort/pagination (replaces listPositions for browse). */
  queryPositions(input?: PositionQuery): Promise<PositionQueryResult>;
  updatePosition(
    input: Partial<{
      name: string | null;
      fen: string;
      description: string | null;
      difficulty: number | null;
      folderId: string | null;
      treePgn: string | null;
    }> & { id: string },
  ): Promise<Position>;
  movePosition(id: string, folderId?: string | null): Promise<Position>;
  deletePosition(id: string): Promise<void>;

  createStudy(input: StudyCreateInput): Promise<StudyWithPositions>;
  queryStudies(input?: StudyQuery): Promise<Study[]>;
  getStudy(id: string): Promise<StudyWithPositions>;
  updateStudy(input: StudyUpdateInput): Promise<Study>;
  moveStudy(id: string, folderId?: string | null): Promise<Study>;
  deleteStudy(id: string): Promise<void>;
  addStudyPosition(input: StudyPositionCreateInput): Promise<StudyPosition>;
  updateStudyPosition(input: StudyPositionUpdateInput): Promise<StudyPosition>;
  removeStudyPosition(id: string): Promise<void>;
  reorderStudyPosition(studyId: string, positionId: string, toIndex: number): Promise<void>;

  createTag(name: string): Promise<Tag>;
  listTags(query?: string | null): Promise<Tag[]>;
  /** Every tag with its position count (tag browser). */
  listTagsWithCounts(): Promise<TagWithCount[]>;
  renameTag(id: string, name: string): Promise<Tag>;
  deleteTag(id: string): Promise<void>;
  attachTag(target: { tagId: string; positionId?: string | null; studyId?: string | null }): Promise<void>;
  detachTag(target: { tagId: string; positionId?: string | null; studyId?: string | null }): Promise<void>;
  listTagsFor(target: { positionId?: string | null; studyId?: string | null }): Promise<Tag[]>;
}

/** Every player matching `search`, paged until the backend total is reached.
 *  The backend searches before paginating, so this is complete for any library
 *  size; the offset counts fetched rows so no page is skipped or repeated. */
export async function loadAllPlayers(
  api: Pick<LibraryApi, 'queryPlayers'>,
  search?: string | null,
  pageSize = 500,
): Promise<PlayerWithStats[]> {
  const items: PlayerWithStats[] = [];
  const seen = new Set<string>();
  let offset = 0;
  for (;;) {
    const page = await api.queryPlayers({ search: search ?? null, limit: pageSize, offset });
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) return items;
  }
}

export function createLibraryApi(inv: Invoke): LibraryApi {
  return {
    info: () => inv<DbInfo>('db_info'),

    createFolder: (name, parentId = null, sortOrder) =>
      inv<Folder>('db_folder_create', { name, parentId, sortOrder: sortOrder ?? null }),
    listFolders: () => inv<FolderWithCounts[]>('db_folder_list'),
    renameFolder: (id, name) => inv<Folder>('db_folder_rename', { id, name }),
    setFolderParent: (id, parentId) => inv<Folder>('db_folder_set_parent', { id, parentId }),
    deleteFolder: (id, moveTo = null) => inv<void>('db_folder_delete', { id, moveTo }),

    createPlayer: (name, notes = null) => inv<Player>('db_player_create', { name, notes }),
    getPlayer: id => inv<Player>('db_player_get', { id }),
    listPlayers: (limit, offset) =>
      inv<Player[]>('db_player_list', { limit: limit ?? null, offset: offset ?? null }),
    searchPlayers: (query, limit, offset) =>
      inv<Player[]>('db_player_search', { query, limit: limit ?? null, offset: offset ?? null }),
    queryPlayers: (input = {}) =>
      inv<PlayerQueryResult>('db_player_query', {
        input: {
          search: input.search ?? null,
          limit: input.limit ?? 50,
          offset: input.offset ?? 0,
        },
      }),
    getPlayerStatistics: id => inv<PlayerStatistics>('db_player_statistics', { id }),
    getPlayerEvaluationGames: input =>
      inv<PlayerEvaluationGamesResult>('db_statistics_player_games', {
        input: {
          playerId: input.playerId,
          color: input.color ?? null,
          engineProfileId: input.engineProfileId ?? null,
          excludedEngineProfileIds: input.excludedEngineProfileIds ?? null,
          collectionId: input.collectionId ?? null,
          classifications: input.classifications ?? null,
          providers: input.providers ?? null,
          providerIds: input.providerIds ?? null,
          collectionIds: input.collectionIds ?? null,
          custom: input.custom ?? null,
          onlineAccountIds: input.onlineAccountIds ?? null,
          onlineAccountKeys: input.onlineAccountKeys ?? null,
          matchNone: input.matchNone ?? null,
          dateFrom: input.dateFrom ?? null,
          dateTo: input.dateTo ?? null,
          includeUndated: input.includeUndated ?? null,
        },
      }),
    updatePlayer: (id, patch) => {
      // Patch semantics: an omitted field is unchanged; `notes: null`
      // clears. Tauri drops undefined keys, but we omit explicitly so the
      // backend's double-option deserializer sees the right shape.
      const args: Record<string, unknown> = { id };
      if (patch.name !== undefined) args.name = patch.name;
      if (patch.notes !== undefined) args.notes = patch.notes;
      return inv<Player>('db_player_update', args);
    },
    deletePlayer: (id, mode = 'keep_games') =>
      inv<void>('db_player_delete', { id, mode }),
    mergePlayers: (sourceId, targetId) =>
      inv<PlayerMergeResult>('db_player_merge', { sourceId, targetId }),
    playerDuplicates: () => inv<DuplicatePlayerName[]>('db_player_duplicates'),
    finalizePlayerNames: () => inv<boolean>('db_player_finalize_names'),

    gameParticipants: gameId =>
      inv<GameParticipant[]>('db_game_participants', { gameId }),
    setGameParticipant: (gameId, color, playerId) =>
      inv<GameParticipant>('db_game_participant_set', {
        gameId,
        color,
        playerId,
      }),
    renameGameParticipant: (gameId, color, name) =>
      inv<GameParticipant>('db_game_participant_name', { gameId, color, name }),
    unassignedParticipants: (limit, offset) =>
      inv<GameParticipant[]>('db_game_participants_unassigned', {
        limit: limit ?? null,
        offset: offset ?? null,
      }),

    createGameFolder: (
      name,
      parentId = null,
      classification = null,
      providerId = null,
      capabilities,
    ) =>
      inv<GameCollection>('db_game_folder_create', {
        name,
        parentId,
        classification,
        providerId,
        canContainGames: capabilities?.canContainGames ?? null,
        canContainSubfolders: capabilities?.canContainSubfolders ?? null,
      }),
    createCollection: (
      name,
      folderId = null,
      description = null,
      parentId = null,
      classification = null,
      provider = null,
      providerId = null,
    ) =>
      inv<GameCollection>('db_collection_create', {
        name,
        folderId,
        description,
        parentId,
        classification,
        provider,
        providerId,
      }),
    listCollections: (folderId = null) =>
      inv<GameCollection[]>('db_collection_list', { folderId }),
    getCollection: id => inv<GameCollection>('db_collection_get', { id }),
    updateCollection: (id, patch) => {
      const args: Record<string, unknown> = { id };
      if (patch.name !== undefined) args.name = patch.name;
      if (patch.description !== undefined) args.description = patch.description;
      return inv<GameCollection>('db_collection_update', args);
    },
    editCollection: (id, edit) =>
      inv<GameCollection>('db_collection_edit', {
        id,
        edit: {
          name: edit.name ?? null,
          canContainGames: edit.canContainGames ?? null,
          canContainSubfolders: edit.canContainSubfolders ?? null,
          gamesDestinationId: edit.gamesDestinationId ?? null,
          subfoldersDestinationId: edit.subfoldersDestinationId ?? null,
        },
      }),
    moveCollection: (id, folderId = null) =>
      inv<GameCollection>('db_collection_move', { id, folderId }),
    setCollectionParent: (id, parentId) =>
      inv<GameCollection>('db_collection_set_parent', { id, parentId }),
    addGamesToCollection: (collectionId, gameIds) =>
      inv<void>('db_collection_add_games', { collectionId, gameIds }),
    removeGamesFromCollection: (collectionId, gameIds) =>
      inv<void>('db_collection_remove_games', { collectionId, gameIds }),
    deleteCollection: id => inv<void>('db_collection_delete', { id }),
    listSystemCollections: () => inv<SystemCollection[]>('db_system_collection_list'),
    renameSystemCollection: (id, name) =>
      inv<SystemCollection>('db_system_collection_rename', { id, name }),
    listProviders: () => inv<Provider[]>('db_provider_list'),
    createProvider: (name, classification) =>
      inv<Provider>('db_provider_create', { name, classification }),
    renameProvider: (id, name) => inv<Provider>('db_provider_rename', { id, name }),
    deleteProvider: id => inv<void>('db_provider_delete', { id }),
    moveProviderGames: (sourceId, destinationId) =>
      inv<number>('db_provider_move_games', { sourceId, destinationId }),
    deleteGameFolder: (folderId, folderKind, mode, destinationId) =>
      inv<FolderDeleteReport>('db_game_folder_delete', {
        folderId,
        folderKind,
        mode,
        destinationId: destinationId ?? null,
      }),
    deleteDestinationFolder: (providerId, mode, destinationId) =>
      inv<FolderDeleteReport>('db_folder_delete_destination', {
        providerId,
        mode,
        destinationId: destinationId ?? null,
      }),
    deleteContainerFolder: (collectionId, mode, destinationId) =>
      inv<FolderDeleteReport>('db_folder_delete_container', {
        collectionId,
        mode,
        destinationId: destinationId ?? null,
      }),

    createGame: (input, collectionId = null, options = {}) =>
      inv<Game>('db_game_create', {
        input,
        collectionId,
        providerId: options.providerId ?? null,
        classification: options.classification ?? null,
        provider: options.provider ?? null,
        collectionIds: options.collectionIds ?? [],
      }),
    getGame: id => inv<Game>('db_game_get', { id }),
    listGames: (collectionId = null, limit, offset) =>
      inv<Game[]>('db_game_list', {
        collectionId,
        limit: limit ?? null,
        offset: offset ?? null,
      }),
    queryGames: (input = {}) =>
      inv<GameQueryResult>('db_game_query', {
        input: {
          search: input.search ?? null,
          playerId: input.playerId ?? null,
          color: input.color ?? null,
          opponentPlayerId: input.opponentPlayerId ?? null,
          result: input.result ?? null,
          positionFen: input.positionFen ?? null,
          dateFrom: input.dateFrom ?? null,
          dateTo: input.dateTo ?? null,
          includeUndated: input.includeUndated ?? true,
          collectionId: input.collectionId ?? null,
          collectionIds: input.collectionIds ?? null,
          gameIds: input.gameIds ?? null,
          classification: input.classification ?? null,
          classifications: input.classifications ?? null,
          providers: input.providers ?? null,
          providerIds: input.providerIds ?? null,
          custom: input.custom ?? null,
          unfiled: input.unfiled ?? null,
          folderId: input.folderId ?? null,
          topLevel: input.topLevel ?? null,
          source: input.source ?? null,
          sourceKind: input.sourceKind ?? null,
          sourceLabel: input.sourceLabel ?? null,
          provider: input.provider ?? null,
          onlineAccountId: input.onlineAccountId ?? null,
          onlineAccountIds: input.onlineAccountIds ?? null,
          onlineAccountKey: input.onlineAccountKey ?? null,
          onlineAccountKeys: input.onlineAccountKeys ?? null,
          plyMin: input.plyMin ?? null,
          plyMax: input.plyMax ?? null,
          timeCategory: input.timeCategory ?? null,
          columnFilters: input.columnFilters ?? [],
          advanced: input.advanced ?? null,
          matchNone: input.matchNone ?? null,
          sort: input.sort ?? 'date',
          direction: input.direction ?? 'desc',
          limit: input.limit ?? 50,
          offset: input.offset ?? 0,
        },
      }),
    exportGames: (input = {}) =>
      inv<string>('db_game_export', {
        input: {
          search: input.search ?? null,
          playerId: input.playerId ?? null,
          color: input.color ?? null,
          opponentPlayerId: input.opponentPlayerId ?? null,
          result: input.result ?? null,
          dateFrom: input.dateFrom ?? null,
          dateTo: input.dateTo ?? null,
          includeUndated: input.includeUndated ?? true,
          collectionId: input.collectionId ?? null,
          collectionIds: input.collectionIds ?? null,
          gameIds: input.gameIds ?? null,
          classification: input.classification ?? null,
          classifications: input.classifications ?? null,
          providers: input.providers ?? null,
          providerIds: input.providerIds ?? null,
          custom: input.custom ?? null,
          unfiled: input.unfiled ?? null,
          folderId: input.folderId ?? null,
          topLevel: input.topLevel ?? null,
          source: input.source ?? null,
          sourceKind: input.sourceKind ?? null,
          sourceLabel: input.sourceLabel ?? null,
          provider: input.provider ?? null,
          onlineAccountId: input.onlineAccountId ?? null,
          onlineAccountIds: input.onlineAccountIds ?? null,
          onlineAccountKey: input.onlineAccountKey ?? null,
          onlineAccountKeys: input.onlineAccountKeys ?? null,
          plyMin: input.plyMin ?? null,
          plyMax: input.plyMax ?? null,
          timeCategory: input.timeCategory ?? null,
          columnFilters: input.columnFilters ?? [],
          advanced: input.advanced ?? null,
          matchNone: input.matchNone ?? null,
          sort: input.sort ?? 'date',
          direction: input.direction ?? 'desc',
          limit: 500,
          offset: 0,
        },
      }),
    listGameSources: () => inv<string[]>('db_game_sources'),
    listGameSourceCounts: () => inv<GameSourceSummary[]>('db_game_source_counts'),
    libraryTree: () => inv<LibraryTree>('db_library_tree'),
    listGameEvents: () => inv<string[]>('db_game_events'),
    queryExplorer: input =>
      inv<ExplorerResponse>('db_explorer_query', {
        input: {
          fen: input.fen,
          gameIds: input.gameIds ?? null,
          collectionId: input.collectionId ?? null,
          collectionIds: input.collectionIds ?? null,
          unfiled: input.unfiled ?? null,
          folderId: input.folderId ?? null,
          topLevel: input.topLevel ?? null,
          source: input.source ?? null,
          sourceKind: input.sourceKind ?? null,
          sourceLabel: input.sourceLabel ?? null,
          classification: input.classification ?? null,
          classifications: input.classifications ?? null,
          provider: input.provider ?? null,
          providers: input.providers ?? null,
          providerIds: input.providerIds ?? null,
          custom: input.custom ?? null,
          onlineAccountId: input.onlineAccountId ?? null,
          onlineAccountIds: input.onlineAccountIds ?? null,
          onlineAccountKey: input.onlineAccountKey ?? null,
          onlineAccountKeys: input.onlineAccountKeys ?? null,
          playerId: input.playerId ?? null,
          search: input.search ?? null,
          color: input.color ?? null,
          opponentPlayerId: input.opponentPlayerId ?? null,
          result: input.result ?? null,
          opening: input.opening ?? null,
          eco: input.eco ?? null,
          dateFrom: input.dateFrom ?? null,
          dateTo: input.dateTo ?? null,
          includeUndated: input.includeUndated ?? true,
          matchNone: input.matchNone ?? null,
        },
      }),
    updateGame: input =>
      inv<Game>('db_game_update', {
        input: {
          ...input,
          providerId: input.providerId ?? null,
          classification: input.classification ?? null,
          provider: input.provider ?? null,
          collectionIds: input.collectionIds ?? null,
        },
      }),
    deleteGame: id => inv<void>('db_game_delete', { id }),
    deleteGames: ids => inv<number>('db_game_delete_many', { ids }),
    setGamesDestination: (ids, providerId, collectionIds) =>
      inv<number>('db_game_set_destination', { ids, providerId, collectionIds }),
    queryGameIds: (input = {}) =>
      inv<string[]>('db_game_query_ids', {
        input: {
          search: input.search ?? null,
          playerId: input.playerId ?? null,
          color: input.color ?? null,
          opponentPlayerId: input.opponentPlayerId ?? null,
          result: input.result ?? null,
          opening: input.opening ?? null,
          eco: input.eco ?? null,
          dateFrom: input.dateFrom ?? null,
          dateTo: input.dateTo ?? null,
          includeUndated: input.includeUndated ?? true,
          collectionId: input.collectionId ?? null,
          collectionIds: input.collectionIds ?? null,
          gameIds: input.gameIds ?? null,
          classification: input.classification ?? null,
          classifications: input.classifications ?? null,
          providers: input.providers ?? null,
          providerIds: input.providerIds ?? null,
          custom: input.custom ?? null,
          unfiled: input.unfiled ?? null,
          folderId: input.folderId ?? null,
          topLevel: input.topLevel ?? null,
          source: input.source ?? null,
          sourceKind: input.sourceKind ?? null,
          sourceLabel: input.sourceLabel ?? null,
          provider: input.provider ?? null,
          onlineAccountId: input.onlineAccountId ?? null,
          onlineAccountIds: input.onlineAccountIds ?? null,
          onlineAccountKey: input.onlineAccountKey ?? null,
          onlineAccountKeys: input.onlineAccountKeys ?? null,
          plyMin: input.plyMin ?? null,
          plyMax: input.plyMax ?? null,
          timeCategory: input.timeCategory ?? null,
          columnFilters: input.columnFilters ?? [],
          advanced: input.advanced ?? null,
          matchNone: input.matchNone ?? null,
          sort: input.sort ?? 'date',
          direction: input.direction ?? 'desc',
          limit: input.limit ?? null,
          offset: input.offset ?? null,
        },
      }),
    columnValues: input => inv<string[]>('db_game_column_values', { input }),
    filterSchema: () => inv<FilterFieldDef[]>('db_filter_schema'),
    metadataBackfillDryRun: () => inv<MetadataBackfillDryRunReport>('db_metadata_backfill_dry_run'),
    metadataBackfillRun: () => inv<MetadataBackfillRunReport>('db_metadata_backfill_run'),
    importGames: (collectionId, games, options = {}) =>
      inv<ImportReport>('db_game_import', {
        collectionId,
        games,
        source: options.source ?? null,
        skipDuplicates: options.skipDuplicates ?? true,
        providerId: options.providerId ?? null,
      }),

    createPosition: input =>
      inv<Position>('db_position_create', {
        fen: input.fen,
        name: input.name ?? null,
        description: input.description ?? null,
        difficulty: input.difficulty ?? null,
        folderId: input.folderId ?? null,
        treePgn: input.treePgn ?? null,
      }),
    getPosition: id => inv<Position>('db_position_get', { id }),
    listPositions: (filter = {}) =>
      inv<Position[]>('db_position_list', {
        folderId: filter.folderId ?? null,
        tagId: filter.tagId ?? null,
        stm: filter.stm ?? null,
        limit: filter.limit ?? null,
        offset: filter.offset ?? null,
      }),
    queryPositions: (input = {}) =>
      inv<PositionQueryResult>('db_position_query', {
        input: {
          folderId: input.folderId ?? null,
          unfiled: input.unfiled ?? false,
          tagIds: input.tagIds ?? [],
          stm: input.stm ?? null,
          search: input.search ?? null,
          sort: input.sort ?? 'created',
          direction: input.direction ?? 'desc',
          limit: input.limit ?? 50,
          offset: input.offset ?? 0,
        },
      }),
    updatePosition: input => inv<Position>('db_position_update', { input }),
    movePosition: (id, folderId = null) =>
      inv<Position>('db_position_move', { id, folderId }),
    deletePosition: id => inv<void>('db_position_delete', { id }),

    createStudy: input => inv<StudyWithPositions>('db_study_create', { input }),
    queryStudies: (input = {}) =>
      inv<Study[]>('db_study_query', {
        input: {
          folderId: input.folderId ?? null,
          unfiled: input.unfiled ?? false,
          topLevel: input.topLevel ?? false,
          kind: input.kind ?? null,
          search: input.search ?? null,
        },
      }),
    getStudy: id => inv<StudyWithPositions>('db_study_get', { id }),
    updateStudy: input => inv<Study>('db_study_update', { input }),
    moveStudy: (id, folderId = null) => inv<Study>('db_study_move', { id, folderId }),
    deleteStudy: id => inv<void>('db_study_delete', { id }),
    addStudyPosition: input => inv<StudyPosition>('db_study_position_add', { input }),
    updateStudyPosition: input => inv<StudyPosition>('db_study_position_update', { input }),
    removeStudyPosition: id => inv<void>('db_study_position_remove', { id }),
    reorderStudyPosition: (studyId, positionId, toIndex) =>
      inv<void>('db_study_position_reorder', { studyId, positionId, toIndex }),

    createTag: name => inv<Tag>('db_tag_create', { name }),
    listTags: (query = null) => inv<Tag[]>('db_tag_list', { query }),
    listTagsWithCounts: () => inv<TagWithCount[]>('db_tag_list_with_counts'),
    renameTag: (id, name) => inv<Tag>('db_tag_rename', { id, name }),
    deleteTag: id => inv<void>('db_tag_delete', { id }),
    attachTag: ({ tagId, positionId = null, studyId = null }) =>
      inv<void>('db_tag_attach', { tagId, positionId, studyId }),
    detachTag: ({ tagId, positionId = null, studyId = null }) =>
      inv<void>('db_tag_detach', { tagId, positionId, studyId }),
    listTagsFor: ({ positionId = null, studyId = null }) =>
      inv<Tag[]>('db_tag_list_for', { positionId, studyId }),
  };
}

/** Production instance wired to the real Tauri invoke. */
export const library: LibraryApi = createLibraryApi(invoke);
