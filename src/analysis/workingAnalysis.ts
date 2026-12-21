// In-memory working overlay for occurrence-based analysis.
//
// Nothing here writes to SQLite. Results from the existing Live pipeline and
// the existing button-triggered pipeline are recorded by game revision, engine
// profile and main-line ply. Only accepted, completed results are eligible for
// explicit persistence; provisional Live snapshots stay visible but are never
// saved. The overlay is keyed by the exact main-line revision so an edited game
// can never mix evaluations from another move order.

import type { AnalysisPolicy } from './analysisPolicy';
import type { AnalysisDataset } from './analysisDatasetRepository';
import type { GameMainline } from './gameAnalysisSource';
import type { GameInput } from '../libraryDb';
import type {
  GameAnalysisSaveInput,
  NewGameAnalysisInput,
  OccurrenceCheckpointInput,
  OccurrenceEvaluationCheckpoint,
  SelectedGameAnalysis,
} from './occurrencePersistence';
import type {
  CheckpointAcceptance,
  EvaluationCheckpoint,
} from './positionEvaluationRepository';

export interface GameRevisionIdentity {
  startFen: string;
  moves: string[];
}

export interface WorkingCheckpoint {
  gameId: string;
  revisionKey: string;
  engineProfileId: string;
  ply: number;
  fen: string;
  positionKey: string;
  cp: number | null;
  mate: number | null;
  depth: number;
  selDepth: number | null;
  nodes: number | null;
  timeMs: number | null;
  multipv: number;
  bestmove: string | null;
  pv: string[];
  searchCompleted: boolean;
  createdAt: number;
}

export type WorkingCheckpointInput = Partial<WorkingCheckpoint> &
  Pick<
    WorkingCheckpoint,
    'gameId' | 'revisionKey' | 'engineProfileId' | 'ply' | 'fen' | 'positionKey' | 'depth'
  > & { searchCompleted: boolean };

type EntrySource = 'persisted' | 'working';

interface AcceptedEntry extends WorkingCheckpoint {
  source: EntrySource;
}

/** Exact revision identity: starting FEN plus ordered main-line UCI moves. */
export const revisionFromMainline = (mainline: GameMainline): GameRevisionIdentity => ({
  startFen: (mainline.positions[0]?.fen ?? '').trim(),
  moves: mainline.moves.map(move => move.uci ?? ''),
});

export const revisionKeyOf = (revision: GameRevisionIdentity): string =>
  `${revision.startFen.trim()}\n${revision.moves.join(' ')}`;

/** Leading positions shared by two revisions. -1 means even the starting
 *  position differs; otherwise positions 0..n have the same complete move
 *  sequence. */
export const commonRevisionPrefix = (
  base: GameRevisionIdentity,
  next: GameRevisionIdentity,
): number => {
  if (base.startFen.trim() !== next.startFen.trim()) return -1;
  let moves = 0;
  while (
    moves < base.moves.length &&
    moves < next.moves.length &&
    base.moves[moves] === next.moves[moves]
  ) {
    moves += 1;
  }
  return moves;
};

export const sameRevision = (
  left: GameRevisionIdentity,
  right: GameRevisionIdentity,
): boolean =>
  left.startFen.trim() === right.startFen.trim() &&
  left.moves.length === right.moves.length &&
  left.moves.every((move, index) => move === right.moves[index]);

/** True when `next` keeps the exact base move order and only appends moves.
 *  An analysis stored for the base revision still describes every position
 *  before the new tail, so it remains valid except for those new plies. */
export const revisionExtends = (
  base: GameRevisionIdentity,
  next: GameRevisionIdentity,
): boolean =>
  next.moves.length > base.moves.length &&
  base.startFen.trim() === next.startFen.trim() &&
  base.moves.every((move, index) => move === next.moves[index]);

const keyOf = (checkpoint: Pick<
  WorkingCheckpoint,
  'revisionKey' | 'engineProfileId' | 'ply'
>): string => `${checkpoint.revisionKey}\u0000${checkpoint.engineProfileId}\u0000${checkpoint.ply}`;

/** One checkpoint row as persistence receives it. */
const occurrenceInput = (entry: WorkingCheckpoint): OccurrenceCheckpointInput => ({
  ply: entry.ply,
  fen: entry.fen,
  positionKey: entry.positionKey,
  cp: entry.cp,
  mate: entry.mate,
  depth: entry.depth,
  selDepth: entry.selDepth,
  nodes: entry.nodes,
  timeMs: entry.timeMs,
  multipv: entry.multipv,
  bestmove: entry.bestmove,
  pv: entry.pv,
  searchCompleted: entry.searchCompleted,
});

const normalize = (input: WorkingCheckpointInput): WorkingCheckpoint => ({
  gameId: input.gameId,
  revisionKey: input.revisionKey,
  engineProfileId: input.engineProfileId,
  ply: input.ply,
  fen: input.fen,
  positionKey: input.positionKey,
  cp: input.cp ?? null,
  mate: input.mate ?? null,
  depth: input.depth,
  selDepth: input.selDepth ?? null,
  nodes: input.nodes ?? null,
  timeMs: input.timeMs ?? null,
  multipv: input.multipv ?? 1,
  bestmove: input.bestmove ?? null,
  pv: input.pv ?? [],
  searchCompleted: input.searchCompleted,
  createdAt: input.createdAt ?? Date.now(),
});

/**
 * A completed candidate replaces the current accepted result only when it is
 * strictly deeper. Equal-depth completed results keep the first accepted value:
 * neither nodes nor elapsed time alone prove a better result, so there is no
 * silent equal-depth overwrite. A completed result may replace an interrupted
 * one because interrupted snapshots live outside the accepted map.
 */
const completedIsBetter = (candidate: WorkingCheckpoint, current: WorkingCheckpoint): boolean =>
  candidate.depth > current.depth;

export class WorkingAnalysisOverlay {
  /** Best accepted completed result per revision/engine/ply. */
  private readonly accepted = new Map<string, AcceptedEntry>();
  /** Last persisted value per revision/engine/ply, used to detect real changes. */
  private readonly persisted = new Map<string, WorkingCheckpoint>();
  /** Latest in-progress Live snapshot, kept separate from accepted results. */
  private readonly provisional = new Map<string, WorkingCheckpoint>();
  private readonly dirty = new Set<string>();

  /** Merge accepted completed results loaded from persistence. Never marks them dirty. */
  mergePersisted(checkpoints: Iterable<WorkingCheckpointInput>): void {
    for (const raw of checkpoints) {
      const checkpoint = normalize(raw);
      const key = keyOf(checkpoint);
      if (!checkpoint.searchCompleted) {
        // Interrupted Live snapshots are stored for display only. Keep them in
        // the baseline so a later explicit save carries them forward, but
        // never as accepted completed results.
        const currentPersisted = this.persisted.get(key);
        if (!currentPersisted || checkpoint.depth > currentPersisted.depth) {
          this.persisted.set(key, checkpoint);
        }
        continue;
      }

      const currentPersisted = this.persisted.get(key);
      if (!currentPersisted || completedIsBetter(checkpoint, currentPersisted)) {
        this.persisted.set(key, checkpoint);
      }

      const current = this.accepted.get(key);
      if (!current || completedIsBetter(checkpoint, current)) {
        this.accepted.set(key, { ...checkpoint, source: 'persisted' });
        // A persisted result at least as deep as the working value resolves
        // any pending change. A deeper working value remains dirty.
        this.dirty.delete(key);
      } else if (checkpoint.depth >= current.depth) {
        // Equal-depth completed results never overwrite, but the persisted
        // row now represents the same result, so it is no longer a change.
        this.dirty.delete(key);
      }
    }
  }

  /** Record a completed or in-progress Live result. */
  recordLive(input: WorkingCheckpointInput): boolean {
    if (!input.searchCompleted) {
      const checkpoint = normalize(input);
      const key = keyOf(checkpoint);
      const current = this.provisional.get(key);
      if (current && checkpoint.depth < current.depth) return false;
      this.provisional.set(key, checkpoint);
      return true;
    }
    return this.recordCompleted(input);
  }

  /** Record an accepted completed result from Live or button analysis. */
  recordCompleted(input: WorkingCheckpointInput): boolean {
    const checkpoint = normalize(input);
    if (!checkpoint.searchCompleted) return false;
    const key = keyOf(checkpoint);
    const current = this.accepted.get(key);
    if (current && !completedIsBetter(checkpoint, current)) return false;

    this.accepted.set(key, { ...checkpoint, source: 'working' });
    const persisted = this.persisted.get(key);
    if (!persisted || checkpoint.depth > persisted.depth) this.dirty.add(key);
    else this.dirty.delete(key);

    // A deeper in-progress snapshot may still lead the graph, but once the
    // accepted result reaches it there is nothing provisional left to show.
    const provisional = this.provisional.get(key);
    if (provisional && checkpoint.depth >= provisional.depth) this.provisional.delete(key);
    return true;
  }

  acceptedFor(
    revisionKey: string,
    engineProfileId: string,
    ply: number,
  ): WorkingCheckpoint | undefined {
    return this.accepted.get(keyOf({ revisionKey, engineProfileId, ply }));
  }

  /**
   * Best value for display: a deeper in-progress snapshot may lead an accepted
   * result, matching the graph's existing provisional behaviour. This is not
   * the value that persistence uses.
   */
  bestForDisplay(
    revisionKey: string,
    engineProfileId: string,
    ply: number,
  ): WorkingCheckpoint | undefined {
    const key = keyOf({ revisionKey, engineProfileId, ply });
    const accepted = this.accepted.get(key);
    const provisional = this.provisional.get(key);
    if (provisional && (!accepted || provisional.depth > accepted.depth)) return provisional;
    return accepted?.searchCompleted ? accepted : undefined;
  }

  /** Engine profiles that have accepted results not yet represented in storage. */
  pendingEngines(revisionKey: string): string[] {
    const engines = new Set<string>();
    for (const key of this.dirty) {
      const entry = this.accepted.get(key);
      if (entry && entry.revisionKey === revisionKey) engines.add(entry.engineProfileId);
    }
    return [...engines].sort();
  }

  hasPending(revisionKey: string): boolean {
    return this.pendingEngines(revisionKey).length > 0;
  }

  /**
   * Every accepted completed result for one engine/revision, sorted by ply.
   * A new analysis is self-contained instead of containing only the changed
   * plies, so loading it does not hide the unchanged positions.
   */
  checkpointInputs(revisionKey: string, engineProfileId: string): OccurrenceCheckpointInput[] {
    return [...this.accepted.values()]
      .filter(
        entry => entry.revisionKey === revisionKey && entry.engineProfileId === engineProfileId,
      )
      .sort((left, right) => left.ply - right.ply)
      .map(entry => occurrenceInput(entry));
  }

  /** After a successful save, treat the accepted values of the saved engines as
   *  persisted. When `engineProfileIds` is supplied, only those engines are
   *  marked so results that were not part of the payload (for example an
   *  unresolved built-in profile) stay pending instead of being silently lost. */
  markRevisionPersisted(
    revisionKey: string,
    engineProfileIds?: Iterable<string>,
  ): void {
    const scoped = engineProfileIds ? new Set(engineProfileIds) : undefined;
    for (const [key, entry] of [...this.accepted]) {
      if (entry.revisionKey !== revisionKey) continue;
      if (scoped && !scoped.has(entry.engineProfileId)) continue;
      this.persisted.set(key, entry);
      this.accepted.set(key, { ...entry, source: 'persisted' });
      this.dirty.delete(key);
    }
    // Live snapshots were just stored as interrupted rows too. Keep them for
    // display, but the baseline now matches so they are not saved again.
    for (const [key, entry] of [...this.provisional]) {
      if (entry.revisionKey !== revisionKey) continue;
      if (scoped && !scoped.has(entry.engineProfileId)) continue;
      const current = this.persisted.get(key);
      if (!current || entry.depth > current.depth) this.persisted.set(key, entry);
    }
  }

  /** Engine profiles with something an explicit save should keep: accepted
   *  results not yet stored, or Live snapshots the baseline does not have. */
  saveEngines(revisionKey: string): string[] {
    const engines = new Set<string>(this.pendingEngines(revisionKey));
    for (const [key, entry] of this.provisional) {
      if (entry.revisionKey !== revisionKey) continue;
      const persisted = this.persisted.get(key);
      if (!persisted || entry.depth > persisted.depth) engines.add(entry.engineProfileId);
    }
    return [...engines].sort();
  }

  /** Everything an explicit save must keep for one engine: the values the
   *  graph shows (completed or still running) plus the persisted baseline
   *  underneath them, so an earlier save is never narrowed by a new one. */
  saveInputs(revisionKey: string, engineProfileId: string): OccurrenceCheckpointInput[] {
    const plies = new Set<number>();
    const collect = (entries: Iterable<{ revisionKey: string; engineProfileId: string; ply: number }>): void => {
      for (const entry of entries) {
        if (entry.revisionKey === revisionKey && entry.engineProfileId === engineProfileId) {
          plies.add(entry.ply);
        }
      }
    };
    collect(this.accepted.values());
    collect(this.provisional.values());
    collect(this.persisted.values());
    return [...plies]
      .sort((left, right) => left - right)
      .flatMap(ply => {
        const key = keyOf({ revisionKey, engineProfileId, ply });
        const best = this.bestForDisplay(revisionKey, engineProfileId, ply) ?? this.persisted.get(key);
        return best ? [occurrenceInput(best)] : [];
      });
  }

  /**
   * Replace the persisted baseline for one revision/engine with exactly the
   * selected stored analysis. Working entries are kept: they remain separate
   * from persisted data and become pending again only when they are deeper than
   * the new baseline. This is what makes switching between stored analyses safe.
   */
  replacePersisted(
    revisionKey: string,
    engineProfileId: string,
    checkpoints: Iterable<WorkingCheckpointInput>,
  ): void {
    const belongs = (value: WorkingCheckpoint): boolean =>
      value.revisionKey === revisionKey && value.engineProfileId === engineProfileId;
    for (const [key, value] of this.persisted) {
      if (belongs(value)) this.persisted.delete(key);
    }
    for (const [key, value] of this.accepted) {
      if (belongs(value) && value.source === 'persisted') this.accepted.delete(key);
    }
    this.mergePersisted(checkpoints);
    this.rebuildDirty();
  }

  /**
   * Copy every result from a revision into the revision that only appends
   * moves to it. Every prefix position is unchanged, so its evaluation stays
   * valid under the extended identity instead of becoming unknown. The copies
   * stay working results: the extended revision has no stored baseline yet, so
   * an explicit save persists the prefix together with the new tail.
   */
  extendRevision(fromKey: string, toKey: string): void {
    this.carryPrefixRevision(fromKey, toKey, Number.POSITIVE_INFINITY);
  }

  /**
   * Copy the still-valid prefix of one revision into a revision that shares
   * it after a move change. Only positions up to `keepUpTo` keep their
   * complete move sequence; everything after the first changed move stays
   * behind under the old identity and can never be read as the new line's
   * evaluation. The copies stay working results so an explicit save persists
   * them under the new revision.
   */
  carryPrefixRevision(fromKey: string, toKey: string, keepUpTo: number): void {
    if (fromKey === toKey) return;
    const copy = <T extends WorkingCheckpoint>(
      map: Map<string, T>,
      convert: (value: T) => T,
    ): void => {
      for (const value of [...map.values()]) {
        if (value.revisionKey !== fromKey || value.ply > keepUpTo) continue;
        const next = convert(value);
        const nextKey = keyOf(next);
        const existing = map.get(nextKey);
        if (!existing || next.depth > existing.depth) map.set(nextKey, next);
      }
    };
    copy(this.accepted, value => ({
      ...value,
      revisionKey: toKey,
      source: 'working' as const,
    }));
    copy(this.provisional, value => ({ ...value, revisionKey: toKey }));
    // Interrupted snapshots live only in the baseline (they are never
    // accepted). Carry them as the new revision's provisional value so an
    // engine whose stored analysis is all interrupted keeps it displayed and
    // saveable instead of losing the whole analysis.
    for (const value of [...this.persisted.values()]) {
      if (value.revisionKey !== fromKey || value.ply > keepUpTo) continue;
      const next = { ...value, revisionKey: toKey };
      const nextKey = keyOf(next);
      const existing = this.provisional.get(nextKey);
      if (!existing || next.depth > existing.depth) this.provisional.set(nextKey, next);
    }
    this.rebuildDirty();
  }

  /** Engine profile ids with any data (accepted, provisional or baseline)
   *  recorded for one revision. */
  profileIds(revisionKey: string): string[] {
    const ids = new Set<string>();
    for (const map of [this.accepted, this.provisional, this.persisted]) {
      for (const entry of map.values()) {
        if (entry.revisionKey === revisionKey) ids.add(entry.engineProfileId);
      }
    }
    return [...ids];
  }

  /**
   * Move every result for one revision/engine to another engine identity. Used
   * when a built-in engine receives its stable database profile at explicit
   * save time, so its results are persisted under that identity rather than
   * silently dropped. Colliding values keep the deeper result.
   */
  remapEngineProfile(revisionKey: string, fromId: string, toId: string): void {
    if (fromId === toId) return;
    const remap = <T extends WorkingCheckpoint>(map: Map<string, T>): void => {
      for (const [key, value] of [...map]) {
        if (value.revisionKey !== revisionKey || value.engineProfileId !== fromId) continue;
        map.delete(key);
        const next = { ...value, engineProfileId: toId } as T;
        const nextKey = keyOf(next);
        const existing = map.get(nextKey);
        if (!existing || next.depth > existing.depth) map.set(nextKey, next);
      }
    };
    remap(this.accepted);
    remap(this.persisted);
    remap(this.provisional);
    this.rebuildDirty();
  }

  private rebuildDirty(): void {
    this.dirty.clear();
    for (const [key, entry] of this.accepted) {
      if (entry.source !== 'working') continue;
      const persisted = this.persisted.get(key);
      if (!persisted || entry.depth > persisted.depth) this.dirty.add(key);
    }
  }

  /** Display values (including a deeper in-progress snapshot) for one engine. */
  displayCheckpoints(
    revisionKey: string,
    engineProfileId: string,
  ): EvaluationCheckpoint[] {
    const plies = new Set<number>();
    for (const entry of this.accepted.values()) {
      if (entry.revisionKey === revisionKey && entry.engineProfileId === engineProfileId) {
        plies.add(entry.ply);
      }
    }
    for (const entry of this.provisional.values()) {
      if (entry.revisionKey === revisionKey && entry.engineProfileId === engineProfileId) {
        plies.add(entry.ply);
      }
    }
    return [...plies]
      .sort((left, right) => left - right)
      .flatMap(ply => {
        const checkpoint = this.bestForDisplay(revisionKey, engineProfileId, ply);
        return checkpoint ? [toEvaluationCheckpoint(checkpoint)] : [];
      });
  }

  /** Best accepted value for a repeated pre-move position, used as a reuse
   *  source without reading legacy position-keyed tables. */
  acceptedAtPosition(
    revisionKey: string,
    engineProfileId: string,
    positionKey: string,
  ): EvaluationCheckpoint | undefined {
    let best: WorkingCheckpoint | undefined;
    for (const entry of this.accepted.values()) {
      if (
        entry.revisionKey !== revisionKey ||
        entry.engineProfileId !== engineProfileId ||
        entry.positionKey !== positionKey ||
        !entry.searchCompleted
      ) {
        continue;
      }
      if (!best || entry.depth > best.depth) best = entry;
    }
    return best ? toEvaluationCheckpoint(best) : undefined;
  }

  hasData(): boolean {
    return this.accepted.size > 0 || this.provisional.size > 0;
  }

  /** Engine profile ids with any working/baseline data for one revision that
   *  belong to the given engine. Another engine's profiles are never offered as
   *  a fallback for a selected engine with no results. */
  profileIdsForEngine(
    revisionKey: string,
    engineId: string,
    engineIdForProfile: (profileId: string) => string,
  ): string[] {
    return this.profileIds(revisionKey)
      .filter(id => engineIdForProfile(id) === engineId)
      .sort();
  }

  /** Discard working results for a revision without touching stored analysis. */
  clearRevision(revisionKey: string): void {
    const belongs = (value: WorkingCheckpoint): boolean => value.revisionKey === revisionKey;
    for (const map of [this.accepted, this.persisted, this.provisional]) {
      for (const [key, value] of map) {
        if (belongs(value)) map.delete(key);
      }
    }
    for (const key of this.dirty) {
      if (!this.accepted.has(key)) this.dirty.delete(key);
    }
  }

  clear(): void {
    this.accepted.clear();
    this.persisted.clear();
    this.provisional.clear();
    this.dirty.clear();
  }
}

/** Preferred profile with working data for the selected engine. A profile of
 *  another engine is never returned: switching to an unanalysed engine must
 *  leave its graph empty instead of showing the previous engine's results. */
export const workingProfileIdForEngine = (
  overlay: WorkingAnalysisOverlay,
  revisionKey: string,
  engineId: string,
  engineIdForProfile: (profileId: string) => string,
  preferredProfileId?: string,
): string | undefined => {
  const ids = overlay.profileIdsForEngine(revisionKey, engineId, engineIdForProfile);
  if (preferredProfileId && ids.includes(preferredProfileId)) return preferredProfileId;
  return ids[0];
};

/** Display override to keep after an explicit save. The profile that owned the
 *  displayed analysis stays on screen instead of falling back to whatever
 *  session profile happens to be selected. Returns undefined when the owner is
 *  the session profile itself, so no override is needed. */
export const displayProfileIdAfterSave = (
  displayedProfileId: string,
  sessionProfileId: string,
  remappedProfileIds: ReadonlyMap<string, string> = new Map(),
): string | undefined => {
  const owner = remappedProfileIds.get(displayedProfileId) ?? displayedProfileId;
  return owner === sessionProfileId ? undefined : owner;
};

/** Convert a working value to the existing graph checkpoint model. */
export const toEvaluationCheckpoint = (checkpoint: WorkingCheckpoint): EvaluationCheckpoint => {
  const accepted = checkpoint.searchCompleted;
  const acceptance: CheckpointAcceptance = accepted ? 'accepted' : 'below-target';
  return {
    id: `working:${checkpoint.revisionKey}:${checkpoint.engineProfileId}:${checkpoint.ply}:${
      accepted ? 'completed' : 'live'
    }`,
    analysisId: `working:${checkpoint.revisionKey}:${checkpoint.engineProfileId}`,
    evaluationId: `working:${checkpoint.revisionKey}:${checkpoint.engineProfileId}:${checkpoint.ply}`,
    gameId: checkpoint.gameId,
    engineProfileId: checkpoint.engineProfileId,
    positionKey: checkpoint.positionKey,
    cp: checkpoint.cp,
    mate: checkpoint.mate,
    perspective: 'white',
    depth: checkpoint.depth,
    selDepth: checkpoint.selDepth,
    nodes: checkpoint.nodes,
    timeMs: checkpoint.timeMs,
    multipv: checkpoint.multipv,
    pv: checkpoint.pv,
    searchCompleted: checkpoint.searchCompleted,
    acceptance,
    acceptanceReason: accepted ? 'accepted working analysis' : 'live analysis in progress',
    isLatest: true,
    isAccepted: accepted,
    createdAt: checkpoint.createdAt,
  };
};

const occurrenceToWorking = (
  checkpoint: OccurrenceEvaluationCheckpoint,
  revisionKey: string,
): WorkingCheckpoint => ({
  gameId: checkpoint.gameId,
  revisionKey,
  engineProfileId: checkpoint.engineProfileId,
  ply: checkpoint.ply,
  fen: checkpoint.fen,
  positionKey: checkpoint.positionKey,
  cp: checkpoint.cp,
  mate: checkpoint.mate,
  depth: checkpoint.depth,
  selDepth: checkpoint.selDepth,
  nodes: checkpoint.nodes,
  timeMs: checkpoint.timeMs,
  multipv: checkpoint.multipv,
  bestmove: checkpoint.bestmove,
  pv: checkpoint.pv,
  searchCompleted: checkpoint.searchCompleted,
  createdAt: checkpoint.createdAt,
});

/**
 * Convert one selected persisted occurrence analysis into working checkpoints.
 * Only rows that belong to the selected analysis are considered, so two stored
 * analyses can never be merged into one display.
 */
export const workingCheckpointsFromSelected = (
  selected: SelectedGameAnalysis,
  fallbackGameId: string,
): WorkingCheckpoint[] => {
  if (!selected.revision) return [];
  const revisionKey = revisionKeyOf({
    startFen: selected.revision.startFen,
    moves: selected.revision.moves,
  });
  return selected.checkpoints
    // Acceptance only records whether the search reached its policy target;
    // it is not a validity gate. Every stored evaluation of this analysis is
    // restored, keeping interrupted Live snapshots displayable, while
    // rejected rows stay hidden.
    .filter(
      checkpoint =>
        checkpoint.isLatest &&
        checkpoint.acceptance !== 'rejected' &&
        checkpoint.analysisId === selected.analysis.id,
    )
    .map(checkpoint => occurrenceToWorking(checkpoint, revisionKey))
    .map(checkpoint => ({
      ...checkpoint,
      gameId: checkpoint.gameId || fallbackGameId,
    }));
};

/**
 * Initialize the overlay and the graph history from one selected persisted
 * analysis. The caller must already have checked the engine identity and
 * revision compatibility; only that analysis's rows are merged here.
 */
export const mergeSelectedOccurrenceAnalysis = (
  overlay: WorkingAnalysisOverlay,
  selected: SelectedGameAnalysis,
  fallbackGameId: string,
): EvaluationCheckpoint[] => {
  const working = workingCheckpointsFromSelected(selected, fallbackGameId);
  overlay.mergePersisted(working);
  return working.map(toEvaluationCheckpoint);
};

/**
 * Stored occurrence analyses that belong to one exact game revision, newest
 * first. Analyses from other revisions and legacy position-keyed datasets are
 * never offered, because selecting them would show another move order or a
 * different identity model.
 */
export const analysesForRevision = (
  analyses: readonly AnalysisDataset[],
  revisionId: string | undefined,
): AnalysisDataset[] => {
  if (!revisionId) return [];
  return analyses
    .filter(
      analysis =>
        analysis.identityModel === 'occurrence' && analysis.gameRevisionId === revisionId,
    )
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        right.createdAt - left.createdAt ||
        left.id.localeCompare(right.id),
    );
};

export interface OccurrenceSaveBuildOptions {
  game: GameInput;
  gameId?: string | null;
  /** Board orientation at save time (`white`/`black`). */
  orientation?: 'white' | 'black' | null;
  providerId?: string | null;
  classification?: 'otb' | 'online' | null;
  provider?: 'lichess' | 'chesscom' | null;
  collectionIds?: string[] | null;
  mainline: GameMainline;
  overlay: WorkingAnalysisOverlay;
  defaultPolicy: AnalysisPolicy;
  policies?: ReadonlyMap<string, AnalysisPolicy>;
  label?: string | null;
}

/**
 * Build the explicit-save payload from the current revision. Temporary
 * sidelines are absent because the revision is derived from the main line
 * only, and only accepted completed results are eligible. With no pending
 * engine results this still saves the game but creates no analysis rows.
 */
export const buildOccurrenceSaveInput = (
  options: OccurrenceSaveBuildOptions,
): GameAnalysisSaveInput => {
  const revision = revisionFromMainline(options.mainline);
  const revisionKey = revisionKeyOf(revision);
  const mainlinePlies = new Set(options.mainline.positions.map(position => position.ply));
  const analyses: NewGameAnalysisInput[] = options.overlay
    .saveEngines(revisionKey)
    .map(engineProfileId => ({
      engineProfileId,
      label: options.label ?? 'Analysis',
      policy: options.policies?.get(engineProfileId) ?? options.defaultPolicy,
      checkpoints: options.overlay
        .saveInputs(revisionKey, engineProfileId)
        .filter(checkpoint => mainlinePlies.has(checkpoint.ply)),
    }))
    .filter(analysis => analysis.checkpoints.length > 0);

  return {
    gameId: options.gameId ?? null,
    game: options.game,
    orientation: options.orientation ?? null,
    providerId: options.providerId ?? null,
    classification: options.classification ?? null,
    provider: options.provider ?? null,
    collectionIds: options.collectionIds ?? null,
    revision: {
      startFen: revision.startFen,
      moves: revision.moves,
    },
    analyses,
  };
};
