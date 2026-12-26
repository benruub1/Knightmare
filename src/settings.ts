// Engine settings: definitions, validation, and localStorage persistence.
//
// Single source of truth for what the sliders offer and how stored values are
// normalized — invalid or legacy data can never reach the engine unvalidated.
// Persistence uses lila's `ceval.*` keys; the old `ceval.multipv` ("Lines")
// key migrates to `ceval.lines` when no new-format value exists yet.

import type { EngineSettings } from './engineClient';

// ---------------------------------------------------------------- engines

export interface EngineDef {
  /** Stable internal id — survives label changes; what settings store. */
  id: string;
  label: string;
  /** Engine family used by game analysis to reuse compatible profiles. */
  engineType: 'stockfish' | 'lc0' | 'custom';
  /** Configured engines only: the executable this selection must spawn. */
  executablePath?: string;
  /** Configured engines only: detected version, or null when unknown. */
  detectedVersion?: string | null;
}

/** User-managed engines are stored in the database; their ids are namespaced
 *  so they can never collide with the built-in registry. */
export const CONFIGURED_ENGINE_PREFIX = 'configured:';

export const isConfiguredEngineId = (id: string): boolean =>
  id.startsWith(CONFIGURED_ENGINE_PREFIX);

/** Central registry. The app ships no engine of its own: git cannot contain a
 *  real UCI binary, so a phantom built-in would only produce spawn errors.
 *  Configured engines are spliced in after the database list loads. */
const registry: EngineDef[] = [];

export const ENGINE_REGISTRY: readonly EngineDef[] = registry;

/** No engine is selected until one is configured. */
export const NO_ENGINE_ID = '';

export const isEngineId = (id: string): boolean =>
  isConfiguredEngineId(id) || registry.some(e => e.id === id);

export interface ConfiguredEngineDef {
  id: string;
  label: string;
  executablePath: string;
  detectedVersion?: string | null;
}

/** Replace every configured entry while leaving built-ins untouched. */
export function setConfiguredEngines(engines: readonly ConfiguredEngineDef[]): void {
  const builtins = registry.filter(engine => !isConfiguredEngineId(engine.id));
  registry.splice(
    0,
    registry.length,
    ...builtins,
    ...engines.map(engine => ({
      id: `${CONFIGURED_ENGINE_PREFIX}${engine.id}`,
      label: engine.label,
      engineType: 'custom' as const,
      executablePath: engine.executablePath,
      detectedVersion: engine.detectedVersion ?? null,
    })),
  );
}

// ------------------------------------------------------------- search time

/** Finite slider positions, in seconds. */
export const SEARCH_SECONDS = [2, 4, 6, 8, 10, 12, 15, 20, 30, 60, 120, 300] as const;

/** All slider slots in milliseconds: the finite values (×1000) plus a
 *  trailing Infinite. Matches the `movetimeMs` unit used everywhere else. */
export const MOVE_TIME_SLOTS: readonly number[] = [
  ...SEARCH_SECONDS.map(s => s * 1000),
  Number.POSITIVE_INFINITY,
];

export const MIN_CUSTOM_SECONDS = 1;
export const MAX_CUSTOM_SECONDS = 3600;

/** Game-analysis time-per-move choices reuse the engine slider's finite
 *  values, capped at 30 seconds. */
export const GAME_ANALYSIS_TIME_OPTIONS_MS: readonly number[] = SEARCH_SECONDS
  .filter(seconds => seconds <= 30)
  .map(seconds => seconds * 1000);

export const DEFAULT_GAME_ANALYSIS_TIME_MS = 8000;

/** Human label for an effective search time: "8 s", "300 s", "Infinite". */
export const movetimeLabel = (ms: number): string =>
  Number.isFinite(ms) ? `${ms / 1000} s` : 'Infinite';

/** Slider position (index into MOVE_TIME_SLOTS) for an effective search
 *  time. Custom finite values map to the nearest slot (ties → lower slot);
 *  the slot is only a handle position — labels always show the true value. */
export function slotIndexFor(ms: number): number {
  if (!Number.isFinite(ms)) return MOVE_TIME_SLOTS.length - 1;
  const seconds = ms / 1000;
  let best = 0;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < SEARCH_SECONDS.length; i++) {
    const diff = Math.abs(seconds - SEARCH_SECONDS[i]!);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

/** Validate a typed search time. Returns whole seconds in
 *  [MIN_CUSTOM_SECONDS, MAX_CUSTOM_SECONDS], or null when the input must be
 *  rejected (empty, negative, fractional, out of range, not a number).
 *  Infinity is never inferred from a number — only the slider selects it. */
export function parseCustomSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < MIN_CUSTOM_SECONDS || n > MAX_CUSTOM_SECONDS) return null;
  return n;
}

// ---------------------------------------------------------------- sliders

/** Power-of-two Hash intervals (MB), 16..2048. The machine's RAM-derived
 *  safe cap (hashCapMb) may offer only a prefix of these. */
export const HASH_VALUES = [16, 32, 64, 128, 256, 512, 1024, 2048] as const;

/** Hardware facts the sliders are bounded by. `logicalCpus` is what
 *  Stockfish's Threads option wants (hyperthreads included), not physical
 *  cores. */
export interface SystemLimits {
  logicalCpus: number;
  totalRamMb: number;
  /** Largest GPU's memory in MB, when a driver probe reported one. Absent
   *  means unknown, in which case GPU-backed options keep the engine's own
   *  maximum. */
  gpuMemoryMb?: number | null;
}

/** Placeholder limits until the backend's system_info arrives — permissive
 *  so previously stored values are never lost before the real numbers land.
 *  The RAM value is deliberately huge: the classic Hash cap is still 2048 MB
 *  (hashCapMb clamps it), while Lc0's RamLimitMb must not be prematurely
 *  clamped on a machine with more than 16 GB before system_info resolves. */
export const PRELIMINARY_LIMITS: SystemLimits = {
  logicalCpus: (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4,
  totalRamMb: 100_000_000,
  gpuMemoryMb: null,
};

/** Threads slider max: the machine's logical processors (min 1). */
export const threadsMax = (limits: SystemLimits): number =>
  Math.max(1, Math.floor(limits.logicalCpus));

/** Safe Hash cap: a quarter of system RAM, floored to a power of two and
 *  bounded to [16, 2048] MB — most of RAM is better left to the OS. */
export const hashCapMb = (limits: SystemLimits): number => {
  const quarter = Math.min(2048, Math.floor(limits.totalRamMb / 4));
  let cap = 16;
  while (cap * 2 <= quarter) cap *= 2;
  return cap;
};

/** Memory-limit options (Lc0's RamLimitMb) that stand in for a hash-size
 *  setting but are bounded by total system RAM, not the safe Hash cap. */
export const isMemoryHashOptionName = (name: string): boolean => {
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return key === 'ramlimitmb' || key === 'ramlimit';
};

/** Hash slider options from 16 MB up to `capMb` in power-of-two steps,
 *  ending exactly at the cap when it is not a power of two. Lc0's RamLimitMb
 *  can therefore reach up to total system RAM instead of stopping at the
 *  Stockfish-oriented 2048 MB constant. */
export const hashSliderValues = (capMb: number): readonly number[] => {
  const max = Math.max(1, Math.floor(capMb));
  const values: number[] = [];
  for (let value = 16; value <= max; value *= 2) values.push(value);
  if (values.length === 0 || values[values.length - 1]! < max) values.push(max);
  return values;
};

/** Slider position for a Hash value: exact match, else the nearest offered
 *  step at or below it. */
export const hashSliderIndex = (hashMb: number, values: readonly number[]): number => {
  const exact = values.indexOf(hashMb);
  if (exact !== -1) return exact;
  let best = 0;
  for (let i = 0; i < values.length; i++) if (values[i]! <= hashMb) best = i;
  return best;
};

// -------------------------------------------------------------- persistence

export const LS_KEYS = {
  enabled: 'ceval.enabled',
  lines: 'ceval.lines',
  arrows: 'ceval.arrows',
  searchMs: 'ceval.search-ms',
  threads: 'ceval.threads',
  hash: 'ceval.hash-size',
  /** Actual option name behind the Hash slider (e.g. Lc0's RamLimitMb), so
   *  the stored value is validated against the right range on reload. */
  hashOption: 'ceval.hash-option',
  engine: 'ceval.engine',
  /** Expanded PV line indices (0-based, comma-separated) — lila's wrap
   *  toggle state, kept across re-renders and app restarts. */
  expandedLines: 'ceval.expanded-lines',
  /** Append the evaluated root-move count to the engine info bar. */
  showEvalNodes: 'ceval.show-evaluated-nodes',
  /** Two decimals in engine evaluations ('+0.10'). */
  twoDecimalEval: 'ceval.two-decimal-eval',
  /** Pre-split "Lines" key; migrated to `lines` when that one is absent. */
  legacyMultipv: 'ceval.multipv',
  /** Explicitly registered analysis profile selected for M5/M6. */
  analysisProfile: 'analysis.engine-profile',
  /** Whether the game-analysis evaluation graph is visible. */
  analysisGraph: 'analysis.graph-visible',
  /** Whether the Game Analysis panel is expanded. Remembered so the app
   *  starts in the shape it was left in. */
  analysisPanelOpen: 'analysis.panel-open',
  /** Whether that panel's state is remembered at all (Other settings). */
  rememberPanel: 'analysis.remember-panel-open',
  /** Whether the layout editor's component library was left collapsed. */
  layoutLibraryCollapsed: 'layout-editor.library-collapsed',
  /** Enabled/disabled folders and studies for theory arrows. */
  theorySelection: 'analysis.theory-selection',
  /** Engine/explorer/theory arrow layer toggles (JSON booleans). */
  arrowLayers: 'analysis.arrow-layers',
  /** Whether the Library game list follows the analysis board position. */
  analysisPositionFilter: 'analysis.position-filter',
  /** Board appearance (Settings → Board). Theme ids are lila's theme names. */
  boardTheme: 'board.theme',
  pieceSet: 'board.piece-set',
  coordinates: 'board.coordinates',
  evalBar: 'board.eval-bar',
  /** Gameplay behaviour (Settings → Gameplay). */
  pieceAnimation: 'gameplay.piece-animation',
  showDests: 'gameplay.show-dests',
  showLastMove: 'gameplay.last-move',
  showCheck: 'gameplay.check',
  clickSingleLegalMove: 'gameplay.click-single-legal-move',
  clickSquareFirst: 'gameplay.click-square-first',
  /** Sound preferences (Settings → Sound). */
  soundEnabled: 'sound.enabled',
  soundVolume: 'sound.volume',
  /** Per-event volumes and custom audio data URLs, stored as JSON maps. */
  soundVolumes: 'sound.volumes',
  soundCustom: 'sound.custom',
  /** Game-analysis time per half-move, in milliseconds. */
  gameAnalysisTime: 'analysis.game-analysis-time',
  /** Display preferences (Settings → Display). */
  fullscreen: 'display.fullscreen',
  reduceMotion: 'display.reduce-motion',
} as const;

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const clampInt = (raw: string | null, min: number, max: number, fallback: number): number => {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  return i >= min && i <= max ? i : fallback;
};

/** Parse stored settings into a validated EngineSettings. Every field falls
 *  back to its default on missing/garbage data; legacy `ceval.multipv`
 *  provides the Lines value when the new key has never been written.
 *  `limits` bounds Threads (logical CPUs) and Hash (RAM-based cap); pass the
 *  detected system_info once it resolves, PRELIMINARY_LIMITS before that. */
export function loadEngineSettings(
  store: KeyValueStore,
  limits: SystemLimits = PRELIMINARY_LIMITS,
): {
  enabled: boolean;
  settings: EngineSettings;
} {
  const enabled = store.getItem(LS_KEYS.enabled) !== 'false';

  const storedLines = store.getItem(LS_KEYS.lines);
  const legacyMultipv = store.getItem(LS_KEYS.legacyMultipv);
  const lines =
    storedLines !== null
      ? clampInt(storedLines, 0, 5, 1)
      : legacyMultipv !== null
        ? clampInt(legacyMultipv, 0, 5, 1)
        : 1;

  const arrows = clampInt(store.getItem(LS_KEYS.arrows), 0, 5, 1);

  let movetimeMs = 8000;
  const storedMs = store.getItem(LS_KEYS.searchMs);
  if (storedMs !== null) {
    const n = Number(storedMs);
    if (Number.isFinite(n) && n > 0) {
      movetimeMs = Number.isFinite(n) && storedMs.trim() === 'Infinity'
        ? Number.POSITIVE_INFINITY
        : Math.max(1000, Math.round(n / 1000) * 1000);
    } else if (storedMs.trim() === 'Infinity') {
      movetimeMs = Number.POSITIVE_INFINITY;
    }
  }

  // Threads: clamp a stored value down to the machine's logical CPUs rather
  // than discarding it — a 16-thread preference becomes the local max on a
  // 4-CPU box instead of silently reverting to 2.
  const tMax = threadsMax(limits);
  const rawThreads = store.getItem(LS_KEYS.threads);
  let threads = 2;
  if (rawThreads !== null) {
    const n = Number(rawThreads);
    if (Number.isFinite(n)) {
      threads = Math.min(Math.max(1, Math.round(n)), tMax);
    }
  }

  // Hash: power of two in [16, 2048], further capped by system RAM. When the
  // slider is backed by a memory-limit option (Lc0's RamLimitMb), 0 and values
  // above 2048 are valid; the real system/engine cap is applied once the
  // engine schema and system_info resolve.
  const cap = hashCapMb(limits);
  const rawHashOption = store.getItem(LS_KEYS.hashOption);
  const memoryHash = rawHashOption !== null && isMemoryHashOptionName(rawHashOption);
  const rawHash = store.getItem(LS_KEYS.hash);
  let hashMb = 16;
  if (rawHash !== null) {
    const n = Number(rawHash);
    if (memoryHash) {
      if (Number.isInteger(n) && n >= 0 && n <= 100_000_000) hashMb = n;
    } else if (Number.isInteger(n) && n >= 16 && n <= 2048 && (n & (n - 1)) === 0) {
      hashMb = Math.min(n, cap);
    }
  }

  const rawEngine = store.getItem(LS_KEYS.engine);
  const engineId =
    rawEngine !== null && rawEngine !== '' && isEngineId(rawEngine) ? rawEngine : NO_ENGINE_ID;

  return {
    enabled,
    settings: { movetimeMs, multipleLines: lines, multipleArrows: arrows, threads, hashMb, engineId },
  };
}

/** Persist one settings field under its lila-style key. */
export function saveEngineSetting(
  store: KeyValueStore,
  key: keyof EngineSettings,
  value: number | string,
): void {
  const lsKey =
    key === 'multipleLines'
      ? LS_KEYS.lines
      : key === 'multipleArrows'
        ? LS_KEYS.arrows
        : key === 'movetimeMs'
          ? LS_KEYS.searchMs
          : key === 'threads'
            ? LS_KEYS.threads
            : key === 'hashMb'
              ? LS_KEYS.hash
              : LS_KEYS.engine;
  store.setItem(lsKey, String(value));
}

/** Max PV line slots (matches the Lines slider's range). */
const MAX_PV_SLOTS = 5;

/** Load the set of expanded (wrapped) PV line indices. Lines are collapsed
 *  to a single ellipsised row by default; an index in this set renders its
 *  line expanded. Garbage is ignored; indices outside [0, MAX_PV_SLOTS). */
export function loadExpandedLines(store: KeyValueStore): Set<number> {
  const raw = store.getItem(LS_KEYS.expandedLines);
  const set = new Set<number>();
  if (raw === null) return set;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue; // Number('') is 0 — never treat it as index 0
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= 0 && n < MAX_PV_SLOTS) set.add(n);
  }
  return set;
}

/** Persist the expanded-line set (sorted, comma-joined). */
export function saveExpandedLines(store: KeyValueStore, lines: Set<number>): void {
  const inRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n < MAX_PV_SLOTS;
  const sorted = [...lines].filter(inRange).sort((a, b) => a - b);
  store.setItem(LS_KEYS.expandedLines, sorted.join(','));
}

export function loadAnalysisProfileId(store: KeyValueStore): string | null {
  const raw = store.getItem(LS_KEYS.analysisProfile)?.trim();
  return raw ? raw : null;
}

export function saveAnalysisProfileId(store: KeyValueStore, profileId: string): void {
  store.setItem(LS_KEYS.analysisProfile, profileId);
}

export function loadAnalysisGraphVisible(store: KeyValueStore, fallback = true): boolean {
  const raw = store.getItem(LS_KEYS.analysisGraph);
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return fallback;
}

export function saveAnalysisGraphVisible(store: KeyValueStore, visible: boolean): void {
  store.setItem(LS_KEYS.analysisGraph, String(visible));
}

/** Whether the Game Analysis panel was expanded when the app last closed.
 *  Restored on the next start, so a panel the user left open comes back open
 *  and one they folded away stays folded. Defaults to collapsed. */
export function loadAnalysisPanelOpen(store: KeyValueStore, fallback = false): boolean {
  const raw = store.getItem(LS_KEYS.analysisPanelOpen);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

/** Remember the Game Analysis panel's expanded state for the next start. */
export function saveAnalysisPanelOpen(store: KeyValueStore, open: boolean): void {
  store.setItem(LS_KEYS.analysisPanelOpen, String(open));
}

/** Whether the layout editor's component library was collapsed last time. */
export function loadLayoutLibraryCollapsed(store: KeyValueStore, fallback = false): boolean {
  const raw = store.getItem(LS_KEYS.layoutLibraryCollapsed);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

/** Persist the remaining library visibility control's state. */
export function saveLayoutLibraryCollapsed(store: KeyValueStore, collapsed: boolean): void {
  store.setItem(LS_KEYS.layoutLibraryCollapsed, String(collapsed));
}
