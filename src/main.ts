import '@lichess-org/chessground/assets/chessground.base.css';
import '@lichess-org/chessground/assets/chessground.brown.css';
import '@lichess-org/chessground/assets/chessground.cburnett.css';
import './app.css';

import { invoke, hasTauriRuntime, setEngineLaunchGate } from './bridge';
import { IS_DEV } from './channel';
import { checkForUpdatesOnStartup } from './updater';

import { App, type PromotionRequest } from './app';
import {
  combineArrowLayers,
  explorerArrows,
  loadArrowLayers,
  saveArrowLayers,
  type ArrowLayerState,
} from './boardArrows';
import { createArrowLayerSelector } from './arrowLayerSelector';
import { engineArrows } from './engineArrows';
import { EngineClient, requiredMultiPV, type ClientState, type EngineSettings } from './engineClient';
import {
  MistakeNavigator,
  type GraphPositionState,
  type Judgement,
} from './gameAnalysis';
import { EvalPanel, setEvalDecimals } from './evalPanel';
import {
  initGameAnalysisView,
  type GameAnalysisView,
  type GraphSelection,
} from './gameAnalysisView';
import type { AnalysisPolicy } from './analysis/analysisPolicy';
import type { AnalysisDataset } from './analysis/analysisDatasetRepository';
import { createAnalysisPipeline } from './analysis/analysisPipeline';
import { onAnalysisEvent } from './analysis/analysisEvents';
import { DerivedGameAnalysisService, type DerivedAnalysis } from './analysis/derivedGameAnalysis';
import {
  BUILTIN_PROFILE_PREFIX,
  EngineProfileResolver,
  TauriEngineIdentityClient,
  builtinEngineProfile,
  isBuiltinEngineProfileId,
} from './analysis/engineProfileResolver';
import {
  engineProfileRepository,
  type EngineProfile,
} from './analysis/engineProfileRepository';
import {
  chooseProfileCandidate,
  executablePathsMatch,
  profileMatchesEngine,
} from './analysis/engineProfileSelection';
import {
  positionEvaluationRepository,
} from './analysis/positionEvaluationRepository';
import { mainlineFromTree } from './analysis/gameAnalysisSource';
import { positionKeyFromFen } from './analysis/positionIdentity';
import { occurrenceAnalysisRepository } from './analysis/occurrencePersistence';
import {
  analysesForRevision,
  buildOccurrenceSaveInput,
  commonRevisionPrefix,
  displayProfileIdAfterSave,
  revisionExtends,
  revisionFromMainline,
  revisionKeyOf,
  sameRevision,
  toEvaluationCheckpoint,
  WorkingAnalysisOverlay,
  workingCheckpointsFromSelected,
  workingProfileIdForEngine,
  type WorkingCheckpointInput,
} from './analysis/workingAnalysis';
import { studyTheory } from './analysis/studyTheory';
import { openTheorySettings } from './analysis/theorySettingsDialog';
import {
  liveCheckpoint,
  UnifiedEvaluationHistory,
} from './analysis/evaluationHistory';
import { SessionAnalysisStore, isSessionGameId } from './analysis/sessionAnalysisStore';
import {
  sessionGameId,
  UnsavedSessionRegistry,
} from './analysis/unsavedSession';
import { AnalysisPagesController } from './analysisPages';
import { renderAnalysisMenu } from './analysisMenu';
import { confirmDialog } from './dialogs';
import { initEditorPage, type EditorPageController } from './editor/editorPage';
import { LayoutManager, type LayoutComponent, type LayoutContainer } from './layout/layoutManager';
import type { ComponentType, LayoutItem } from './layout/layoutModel';
import { LayoutEditor } from './layout/layoutEditor';
import { initExplorerView, type ExplorerView } from './explorerView';
import { initStudiesView, type StudiesView } from './studiesView';
import { initStudyEditor, studyTreePgn, type StudyEditor } from './studyEditor';
import { NEW_STUDY, chooseStudyDialog, studyFormDialog } from './studyForm';
import {
  library,
  loadAllPlayers,
  openSavedPosition,
  type ExplorerMove,
  type Position,
} from './libraryDb';
import { initGamesView } from './gamesView';
import { initLibraryView } from './libraryView';
import { renderMoveList } from './movelist';
import { bindBoardWheel } from './analysisBoardWheel';
import { headersWithPlayerNames, renderGamePlayers, type PgnHeaders } from './gameHeader';
import { initNav, type NavController } from './nav';
import { initPlayersView } from './playersView';
import { initStatisticsView } from './statisticsView';
import { listenSyncTasks } from './onlineDb';
import { saveCurrentPosition, saveFenPosition } from './positionSave';
import { STUDY_HIDDEN_FOLDERS, scopedFolders } from './positionForm';
import { chooseSaveTarget, gameFormDialog, withPgnHeaders } from './saveTree';
import { OpeningBook } from './openings';
import { participantNameLabel } from './gameDisplay';
import type { GameParticipant } from './libraryDb';
import type { GameSaveValues } from './saveTree';
import { pgnLoadDialog, textExportDialog, textImportDialog } from './transferDialogs';
import {
  ENGINE_REGISTRY,
  LS_KEYS,
  CONFIGURED_ENGINE_PREFIX,
  DEFAULT_GAME_ANALYSIS_TIME_MS,
  GAME_ANALYSIS_TIME_OPTIONS_MS,
  loadAnalysisProfileId,
  loadAnalysisPanelOpen,
  loadEngineSettings,
  saveAnalysisPanelOpen,
  saveAnalysisProfileId,
  saveEngineSetting,
  setConfiguredEngines,
  hashCapMb,
  hashSliderValues,
  loadExpandedLines,
  saveExpandedLines,
  threadsMax,
  PRELIMINARY_LIMITS,
  type EngineDef,
  type SystemLimits,
} from './settings';
import {
  engineConfigRepository,
  type EngineConfig,
} from './engineConfigRepository';
import type { EngineOptionSchema } from './engineConfiguration/types';
import {
  clampHashOptionValue,
  isMemoryHashOptionName,
  resolveQuickSettings,
} from './engineConfiguration/quickSettings';
import { playMoveSound, setSoundPreferences } from './sound';
import { mainlineNodeList } from './tree/ops';
import { gameCommentFromTree } from './tree/pgnImport';
import type { TreeNode } from './tree/types';
import {
  DEFAULT_PREFERENCES,
  applyPreferences,
  boardOptions,
  loadPreferences,
  savePreference,
  savePreferences,
  type AppPreferences,
} from './prefs';
import { initSettingsView, type SettingsView } from './settingsView';
import { showPromotionPicker } from './promotion';

const boardEl = document.querySelector<HTMLElement>('.analyse__board')!;
const boardFrameEl = document.querySelector<HTMLElement>('.analyse__board-frame')!;
const movesEl = document.querySelector<HTMLElement>('.analyse__moves')!;
const openingEl = document.querySelector<HTMLElement>('.analyse__opening')!;
/** Local opening dataset (Lichess chess-openings, shipped in assets). */
const openingBook = new OpeningBook(async file => {
  const response = await fetch(`./assets/openings/${file}.tsv`);
  if (!response.ok) throw new Error(`opening data ${file}: ${response.status}`);
  return response.text();
});
const errorEl = document.querySelector<HTMLElement>('.error')!;
let appMessageTimer: ReturnType<typeof setTimeout> | undefined;
/** A short-lived shell message that never steals focus from the current view. */
const showAppMessage = (text: string, kind: 'ok' | 'error' = 'error'): void => {
  clearTimeout(appMessageTimer);
  errorEl.dataset.kind = kind;
  errorEl.textContent = text;
  appMessageTimer = setTimeout(() => {
    if (errorEl.textContent === text) {
      errorEl.textContent = '';
      delete errorEl.dataset.kind;
    }
  }, 5_000);
};
const cevalEl = document.querySelector<HTMLElement>('.analyse__ceval')!;
const gaugeEl = document.querySelector<HTMLElement>('.eval-gauge')!;
const analysisEl = document.querySelector<HTMLElement>('.analyse')!;
const gameAnalysisEl = document.querySelector<HTMLDetailsElement>('.game-analysis')!;
const explorerEl = document.querySelector<HTMLElement>('.analyse__explorer')!;
const explorerFiltersEl = document.querySelector<HTMLElement>('.analysis-filter')!;
const libraryEl = document.querySelector<HTMLElement>('.library')!;
const gamesEl = document.querySelector<HTMLElement>('.games')!;
const playersEl = document.querySelector<HTMLElement>('.players')!;
const statisticsEl = document.querySelector<HTMLElement>('.statistics')!;
const studiesEl = document.querySelector<HTMLElement>('.studies')!;
const studyBarEl = document.querySelector<HTMLElement>('.study-bar')!;
const saveBtn = document.querySelector<HTMLButtonElement>('.save-position')!;
const newGameBtn = document.querySelector<HTMLButtonElement>('.analyse__new-game')!;
const closeAppBtn = document.querySelector<HTMLButtonElement>('.close-app-link')!;
const settingsEl = document.querySelector<HTMLElement>('.settings')!;

// Release-channel branding. The native window title comes from the Tauri
// configuration; this keeps the document title and the visible badge aligned
// with the build that produced the bundle.
if (IS_DEV) {
  document.title = 'Knightmare Dev';
  const badge = document.querySelector<HTMLElement>('[data-channel-badge]');
  if (badge) badge.hidden = false;
}

// Preferences are loaded and painted before the board exists, so the very
// first frame already uses the chosen theme, pieces and notation.
let preferences: AppPreferences = loadPreferences(localStorage);
setSoundPreferences({
  enabled: preferences.soundEnabled,
  masterVolume: preferences.soundVolume,
  volumes: preferences.soundVolumes,
  custom: preferences.soundCustom,
});
applyPreferences(preferences);

// A browser cannot enter full-screen without a user gesture, so a stored
// "on" is only honoured by the desktop shell (where the window API can do it
// on launch). The browser checkbox starts from the real document state.
if (!hasTauriRuntime() && preferences.fullscreen) {
  preferences = { ...preferences, fullscreen: Boolean(document.fullscreenElement) };
  savePreference(localStorage, 'fullscreen', preferences.fullscreen);
}

// The Game Analysis panel keeps the shape it had when the app was closed:
// expanded stays expanded, collapsed stays collapsed. Restored before the
// first paint, and every later toggle is remembered — unless the user turned
// that memory off under Settings → Other.
gameAnalysisEl.open = preferences.rememberPanelOpen && loadAnalysisPanelOpen(localStorage);
gameAnalysisEl.addEventListener('toggle', () => {
  if (preferences.rememberPanelOpen) saveAnalysisPanelOpen(localStorage, gameAnalysisEl.open);
});

let app: App;
let editorPage: EditorPageController | undefined;
let pagesController: AnalysisPagesController | undefined;
let layoutManager: LayoutManager | undefined;
let layoutEditor: LayoutEditor | undefined;
let navController: NavController | undefined;
let settingsView: SettingsView | undefined;
let gameAnalysisView: GameAnalysisView | undefined;
// Declared before redraw: the App constructor fires onJump before the
// explorer is initialized, and redraw must keep working without it.
let explorerView: ExplorerView | undefined;
let studyEditor: StudyEditor | undefined;
let studiesView: StudiesView | undefined;
let preStudy: {
  pgn: string;
  path: string;
  orientation: Color;
  gameId?: string;
} | null = null;

// Sound on forward single-ply steps (board moves and arrow keys alike),
// following lila's SAN-driven rule; collapse redraws and jumps within an
// existing line do not re-trigger it.
let lastPath: string | undefined;

// FEN last handed to the engine by redraw(), so non-navigational redraws
// (collapse, comments, glyphs) don't restart a finished search — lila-style
// auto-analysis only belongs on actual position changes, and settings
// changes / enable still force through analyseCurrent(true).
let lastAnalysedFen: string | undefined;

let analysisRoot: TreeNode | undefined;

let currentGameId: string | undefined;
let liveEnabled = false;
let profiles: EngineProfile[] = [];
let selectedProfile: EngineProfile | undefined;
/** Engine selected for game analysis. It follows the board engine while Live
 *  is on and is independent of it otherwise. */
let analysisEngineId = '';
/** Time per half-move used by game analysis, restored from preferences. */
const storedGameAnalysisTime = (): number => {
  const raw = Number(localStorage.getItem(LS_KEYS.gameAnalysisTime));
  return GAME_ANALYSIS_TIME_OPTIONS_MS.includes(raw) ? raw : DEFAULT_GAME_ANALYSIS_TIME_MS;
};
let currentPolicy: AnalysisPolicy = {
  name: 'custom',
  requestedTimeMs: storedGameAnalysisTime(),
};
let currentHistory = new UnifiedEvaluationHistory();
const mistakeNavigator = new MistakeNavigator();
let pipelineRunning = false;
const workingAnalysis = new WorkingAnalysisOverlay();
const analysisPolicies = new Map<string, AnalysisPolicy>();
let activeAnalysisRevision: ReturnType<typeof revisionFromMainline> | undefined;
let activeAnalysisMainline: ReturnType<typeof mainlineFromTree> | undefined;
const sessionAnalysis = new SessionAnalysisStore();
const unsavedSessions = new UnsavedSessionRegistry();
let currentUnsavedSessionId: string | undefined;
let lastLiveKey: string | undefined;
let lastEngineState: ClientState | undefined;
const derivedAnalysis = new DerivedGameAnalysisService();
/** Profile of the stored analysis being displayed. Undefined means the current
 *  working/session engine, so Live and saved-analysis views never mix. */
let displayAnalysisProfile: EngineProfile | undefined;
/** `undefined` chooses the newest stored analysis on load; `null` explicitly
 *  selects working results; a string selects that stored analysis. */
let selectedAnalysisId: string | null | undefined;
let loadedRevisionKey: string | undefined;
let loadedRevision: ReturnType<typeof revisionFromMainline> | undefined;
let savedHistorySeq = 0;

// ---------------------------------------------------------------- engine
// Local Stockfish, owned by the Rust side; the client just marshals gens,
// white-POV scores, and state for the panel. Settings live in localStorage
// under lila's ceval.* keys (schema, validation, and migration in
// src/settings.ts).

let panel: EvalPanel;

// Board arrows are re-derived from (client state, explorer response, current
// position) on every state push and redraw — stale-by-default, so navigating
// away can never leave another position's arrows on the board. Each layer has
// its own toggle; all three may be visible together.
const arrowLayers: ArrowLayerState = loadArrowLayers(localStorage);
let explorerArrowFen = '';
let explorerArrowMoves: readonly ExplorerMove[] = [];

const theoryArrowsFor = (
  fen: string,
  theoryKey: string | undefined,
): ReturnType<typeof studyTheory.arrows> => {
  if (!theoryKey) return [];
  // Player side is the colour at the bottom of the board. When the option is
  // on, arrows only make sense while that player is the one to move.
  if (studyTheory.isPlayerSideOnly) {
    const sideToMove = fen.trim().split(/\s+/)[1];
    const playerSide = app?.orientation === 'black' ? 'b' : 'w';
    if (sideToMove !== playerSide) return [];
  }
  return studyTheory.arrows(theoryKey);
};

const syncArrows = (): void => {
  if (!app) return;
  const fen = app.node.fen;
  let theoryKey: string | undefined;
  try {
    theoryKey = positionKeyFromFen(fen);
  } catch {
    theoryKey = undefined;
  }
  app.setEngineArrows(
    combineArrowLayers(
      arrowLayers,
      engineArrows(engine.getState(), fen),
      explorerArrowFen === fen ? explorerArrows(explorerArrowMoves, fen) : [],
      arrowLayers.theory ? theoryArrowsFor(fen, theoryKey) : [],
    ),
  );
};

/** Theory is indexed, not parsed per navigation; rebuild when library data
 *  changes and repaint the current position when the index becomes ready. */
const refreshTheory = (): void => {
  void studyTheory.refresh().then(() => syncArrows());
};

const stored = loadEngineSettings(localStorage);

const engine = new EngineClient(
  state => {
    handleLiveEngineState(state);
    panel.update(state, app?.orientation ?? 'white');
    syncArrows();
  },
  undefined,
  stored.settings,
);

// Opt-in developer diagnostics: run `__knightmareEngineDebug(true)` in the
// devtools console to mirror the Rust engine trace (spawn/exit/handshake/UCI)
// here. Off by default, so normal use logs nothing.
(
  window as unknown as {
    __knightmareEngineDebug?: (enabled: boolean) => void;
  }
).__knightmareEngineDebug = enabled => engine.setDebug(enabled);

const stmOf = (fen: string): 'w' | 'b' => (fen.split(' ')[1] === 'b' ? 'b' : 'w');
const analysisPipeline = createAnalysisPipeline(engine, sessionAnalysis);

/** Placeholder identity while no engine is configured. Nothing can be spawned
 *  from it; it only keeps session bookkeeping (graph identity, saved history)
 *  well-formed before the user adds an engine. */
const NO_ENGINE_DEF: EngineDef = { id: '', label: 'No engine', engineType: 'custom' };

const builtinSessionProfile = (): EngineProfile => {
  const settings = engine.getState().settings;
  const def =
    ENGINE_REGISTRY.find(item => item.id === settings.engineId) ??
    ENGINE_REGISTRY[0] ??
    NO_ENGINE_DEF;
  return builtinEngineProfile(def, settings);
};

/** The engine that game analysis is currently using: a validated registered
 * profile when one matches the normal engine selection, otherwise the
 * registry-backed engine itself. */
const sessionProfile = (): EngineProfile => {
  const def = ENGINE_REGISTRY.find(item => item.id === analysisEngineId);
  if (selectedProfile && (!def || profileMatchesEngine(selectedProfile, def))) {
    return selectedProfile;
  }
  if (def) return builtinEngineProfile(def, engine.getState().settings);
  return builtinSessionProfile();
};

/** Engine profile whose data the graph and performance panel display. A
 *  selected stored analysis owns the display, so Live results from a different
 *  installed engine can never be mixed into that graph. */
const displayProfile = (): EngineProfile => displayAnalysisProfile ?? sessionProfile();

/** Profiles referenced by stored analyses, kept even when their engine is no
 *  longer installed: a saved analysis must stay displayable and named. */
const storedProfiles = new Map<string, EngineProfile>();

const profileForAnalysis = (engineProfileId: string): EngineProfile => {
  const known =
    profiles.find(item => item.id === engineProfileId) ??
    storedProfiles.get(engineProfileId) ??
    (selectedProfile?.id === engineProfileId ? selectedProfile : undefined);
  if (known) return known;
  if (isBuiltinEngineProfileId(engineProfileId)) {
    const engineId = engineProfileId.slice(BUILTIN_PROFILE_PREFIX.length);
    const def = ENGINE_REGISTRY.find(item => item.id === engineId);
    if (def) return builtinEngineProfile(def, engine.getState().settings);
  }
  return {
    id: engineProfileId,
    engineId: engineProfileId,
    engineName: engineProfileId,
    engineVersion: null,
    engineType: 'custom',
    executableRef: '',
    backend: null,
    networkIdentity: null,
    networkPath: null,
    options: {},
    fingerprint: engineProfileId,
    metadata: null,
    availabilityStatus: 'unknown',
    availabilityDetail: null,
    createdAt: 0,
    updatedAt: 0,
  };
};

/** Give the built-in engine a real database profile. Without this its analysis
 *  would only exist in RAM (built-in ids are deliberately not DB ids), so
 *  reopening a game could never restore its evaluations. The fingerprint is
 *  computed by the backend from engine identity plus evaluation-affecting
 *  options; resource tuning such as threads/hash updates the same profile so
 *  changing it preserves the analysis. */
const ensurePersistentProfile = async (): Promise<EngineProfile | undefined> => {
  const settings = engine.getState().settings;
  const def = ENGINE_REGISTRY.find(item => item.id === settings.engineId) ?? ENGINE_REGISTRY[0];
  if (!def) return undefined;
  const builtin = builtinSessionProfile();
  const expectedPath = def.executablePath ?? builtin.executableRef ?? '';
  try {
    const runtime = await new TauriEngineIdentityClient()
      .get(expectedPath)
      .catch(() => undefined);
    // Never register one engine's id with another process's executable. A
    // racing or stale board selection must not poison the stored profiles with
    // an identity that can only fail executable resolution later.
    if (!runtime?.pathMatches) {
      console.warn(
        'Running engine does not match the selected engine; skipping persistent profile registration',
        { expectedPath, running: runtime?.path },
      );
      return undefined;
    }
    // Capture the live effective options (defaults + confirmed active) so a
    // persisted profile fingerprints the settings the evaluations were
    // actually produced under — not just threads/hash. Slider threads/hash
    // still win for those two resource options.
    let options: Record<string, string> = { ...builtin.options };
    try {
      const snapshot = await engineConfigRepository.options(expectedPath || runtime.path);
      if (snapshot.pathMatches) {
        const effective: Record<string, string> = {};
        for (const option of snapshot.options) {
          if (option.type !== 'button') {
            effective[option.name.toLowerCase()] = String(
              (option as { default: unknown }).default ?? '',
            );
          }
        }
        for (const [name, value] of Object.entries(snapshot.active ?? {})) {
          effective[name.toLowerCase()] = value;
        }
        options = { ...effective, ...builtin.options };
      }
    } catch {
      // No live snapshot: register from the slider-derived options only.
    }
    return await engineProfileRepository.register({
      engineId: def.id,
      engineName: def.label,
      engineVersion: runtime.name ?? builtin.engineVersion,
      engineType: def.engineType,
      executableRef: runtime.path,
      options,
      metadata: { builtin: true },
    });
  } catch (error) {
    console.warn('Analysis evaluations for this engine will be session-only', error);
    return undefined;
  }
};

/** Refresh the in-memory profile record after runtime configuration changed.
 *  Resource tuning updates the same profile id, so displayed/owned analysis
 *  stays attached to it instead of being reset. */
const adoptUpdatedProfile = (profile: EngineProfile): void => {
  const index = profiles.findIndex(item => item.id === profile.id);
  if (index >= 0) profiles[index] = profile;
  else profiles.push(profile);
  const analysisDef = ENGINE_REGISTRY.find(item => item.id === analysisEngineId);
  if (selectedProfile?.id === profile.id) {
    selectedProfile = profile;
  } else if (
    analysisDef &&
    profileMatchesEngine(profile, analysisDef) &&
    (!selectedProfile || !profileMatchesEngine(selectedProfile, analysisDef))
  ) {
    selectedProfile = profile;
    saveAnalysisProfileId(localStorage, profile.id);
  }
  if (displayAnalysisProfile?.id === profile.id) displayAnalysisProfile = profile;
};

const refreshPersistedProfile = (): void => {
  void ensurePersistentProfile().then(profile => {
    if (profile) adoptUpdatedProfile(profile);
  });
};

const unsavedContentKey = (): string =>
  JSON.stringify({
    initialFen: app.initialFen,
    headers: app.headers,
    pgn: app.exportPgn(),
  });

const resolveUnsavedSessionId = (): string => {
  const contentKey = unsavedContentKey();
  currentUnsavedSessionId = unsavedSessions.identify(contentKey);
  return currentUnsavedSessionId;
};

const currentUnsavedGameId = (profile = sessionProfile()): string =>
  sessionGameId(
    currentUnsavedSessionId ?? resolveUnsavedSessionId(),
    profile.id,
  );

/** Stable M5 identity for the board currently under analysis. Built-in
 *  registry engines use the session store: there is no database profile to
 *  attach their checkpoints to, and the engine still need not be registered
 *  twice. Registered profiles keep the normal persistent game identity. */
const analysisTargetId = (profile = sessionProfile()): string => {
  if (currentGameId && !isBuiltinEngineProfileId(profile.id)) return currentGameId;
  if (!currentGameId) return currentUnsavedGameId(profile);
  return sessionGameId(currentGameId, profile.id);
};

/** Keep the edited tree bound to its session id, so returning to the same
 *  unsaved game (or reopening the exported PGN) restores its history. */
const rememberUnsavedContent = (): void => {
  if (currentGameId || !currentUnsavedSessionId) return;
  unsavedSessions.bind(unsavedContentKey(), currentUnsavedSessionId);
};

const policyForTime = (movetimeMs: number): AnalysisPolicy => ({
  name: 'custom',
  requestedTimeMs: movetimeMs,
});

const unifiedAnalysis = (): { derived: DerivedAnalysis; states: GraphPositionState[] } => {
  const mainline = mainlineFromTree(app.tree.root);
  const profile = displayProfile();
  const visible = currentHistory.visibleMap(profile.id);
  const headerName = (key: string): string | undefined =>
    app.headers.find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1]?.trim() ||
    undefined;
  const names: Partial<Record<'white' | 'black', string>> = {};
  const whiteName = headerName('White');
  const blackName = headerName('Black');
  if (whiteName) names.white = whiteName;
  if (blackName) names.black = blackName;
  const derived = derivedAnalysis.calculate(
    mainline,
    profile,
    currentPolicy,
    visible,
    {
      includeProvisional: true,
      ...(whiteName || blackName ? { names } : {}),
    },
  );
  const states = mainline.positions.map(position => ({
    ply: position.ply,
    state: currentHistory.state(position.positionKey, currentPolicy, profile.id),
  }));
  return { derived, states };
};

const graphSelection = (): GraphSelection => ({
  mainline: app.tree.pathIsMainline(app.path),
  ply: app.tree.lastMainlineNode(app.path).ply,
});

const renderUnified = (): void => {
  if (!app) return;
  const { derived, states } = unifiedAnalysis();
  gameAnalysisView?.render(derived.result, app.node.ply, states, graphSelection());
};

const hasMoveTree = (): boolean => !!app && app.tree.root.children.length > 0;

const refreshAnalyzeAvailability = (): void => {
  const reason = !app
    ? 'Open a game to analyse.'
    : !hasMoveTree()
      ? 'Play or import a game before running full-game analysis.'
      : ENGINE_REGISTRY.length === 0
        ? 'No engine is available for game analysis.'
        : undefined;
  gameAnalysisView?.setAnalyzeAvailability(!reason, reason);
};

const applyWorkingDisplay = (revisionKey: string): void => {
  currentHistory.clearPersisted();
  const profile = sessionProfile();
  currentHistory.mergePersisted(
    workingAnalysis.displayCheckpoints(revisionKey, profile.id),
  );
};

const loadSavedHistory = async (): Promise<void> => {
  const request = ++savedHistorySeq;
  if (!app) return;
  if (!currentGameId) {
    selectedAnalysisId = undefined;
    displayAnalysisProfile = undefined;
    return;
  }
  const gameId = currentGameId;
  const root = app.tree.root;
  const mainline = mainlineFromTree(root);
  const revision = revisionFromMainline(mainline);
  const revisionKey = revisionKeyOf(revision);
  loadedRevision = revision;
  loadedRevisionKey = revisionKey;
  const stale = (): boolean =>
    request !== savedHistorySeq ||
    currentGameId !== gameId ||
    app.tree.root !== root ||
    revisionKeyOf(revisionFromMainline(mainlineFromTree(root))) !== revisionKey;
  try {
    const bundle = await occurrenceAnalysisRepository.loadGame(gameId);
    if (stale()) return;
    const occurrenceAnalyses = bundle.analyses.filter(
      analysis => analysis.identityModel === 'occurrence',
    );

    if (occurrenceAnalyses.length === 0) {
      // Legacy position-keyed fallback for games saved before occurrence
      // persistence existed. It is only consulted when the game has no
      // occurrence analyses at all, so the identity models cannot be mixed.
      selectedAnalysisId = null;
      displayAnalysisProfile = undefined;
      const profile = sessionProfile();
      const keys = [...new Set(mainline.positions.map(position => position.positionKey))];
      currentHistory.clearPersisted();
      if (keys.length === 0) {
        renderUnified();
        return;
      }
      const checkpoints = await positionEvaluationRepository.bestForGameBatch(
        gameId,
        profile.id,
        keys,
      );
      if (stale()) return;
      currentHistory.mergePersisted(checkpoints);
      currentHistory.mergePersisted(
        workingAnalysis.displayCheckpoints(revisionKey, profile.id),
      );
      renderUnified();
      return;
    }

    // The occurrence model owns this game. Offer only analyses belonging to
    // this exact revision, including analyses from other installed engines.
    const storedRevision = bundle.revisions.find(item =>
      sameRevision({ startFen: item.startFen, moves: item.moves }, revision),
    );
    const choices = analysesForRevision(occurrenceAnalyses, storedRevision?.id);

    // `null` is an explicit request for working results.
    if (selectedAnalysisId === null) {
      displayAnalysisProfile = undefined;
      applyWorkingDisplay(revisionKey);
      renderUnified();
      return;
    }

    // One maintained dataset per engine profile: load the newest one for
    // every profile so switching the displayed profile never loses another
    // engine's results. Missing plies stay missing per profile.
    const latestByProfile = new Map<string, AnalysisDataset>();
    for (const analysis of choices) {
      if (!latestByProfile.has(analysis.engineProfileId)) {
        latestByProfile.set(analysis.engineProfileId, analysis);
      }
    }
    // A stored analysis must stay named when its engine is not installed.
    await Promise.all(
      [...latestByProfile.keys()]
        .filter(id => !profiles.some(profile => profile.id === id) && !storedProfiles.has(id))
        .map(async id => {
          try {
            storedProfiles.set(id, await engineProfileRepository.get(id));
          } catch {
            // The analysis still loads; only the metadata is unavailable.
          }
        }),
    );
    if (stale()) return;

    const wanted =
      (typeof selectedAnalysisId === 'string'
        ? choices.find(analysis => analysis.id === selectedAnalysisId)
        : undefined) ??
      [...latestByProfile.values()].find(
        analysis => profileForAnalysis(analysis.engineProfileId).engineId === analysisEngineId,
      );

    currentHistory.clearPersisted();
    for (const analysis of latestByProfile.values()) {
      // One unreadable dataset must not hide every other engine's graph.
      try {
        const loaded = await occurrenceAnalysisRepository.loadSelected(analysis.id);
        if (stale()) return;
        if (
          !loaded.revision ||
          !sameRevision(
            { startFen: loaded.revision.startFen, moves: loaded.revision.moves },
            revision,
          )
        ) {
          continue;
        }
        const working = workingCheckpointsFromSelected(loaded, gameId);
        currentHistory.mergePersisted(working.map(toEvaluationCheckpoint));
        workingAnalysis.replacePersisted(revisionKey, analysis.engineProfileId, working);
      } catch (error) {
        console.warn('Could not load stored analysis', analysis.id, error);
      }
    }
    // The working overlay also holds the baselines loaded above. Merge the
    // display values only for the profile that owns the selected engine's
    // visible analysis; never fall back to a profile of another engine.
    const session = sessionProfile();
    const workingProfileId = wanted
      ? wanted.engineProfileId
      : workingProfileIdForEngine(
          workingAnalysis,
          revisionKey,
          analysisEngineId,
          id => profileForAnalysis(id).engineId,
          session.id,
        );
    if (workingProfileId) {
      currentHistory.mergePersisted(
        workingAnalysis.displayCheckpoints(revisionKey, workingProfileId),
      );
    }
    selectedAnalysisId = wanted?.id ?? null;
    displayAnalysisProfile = wanted
      ? profileForAnalysis(wanted.engineProfileId)
      : workingProfileId
        ? workingProfileId === session.id
          ? session
          : profileForAnalysis(workingProfileId)
        : undefined;
    renderUnified();
  } catch (error) {
    console.error('Could not load saved analysis history', error);
  }
};

const resetAnalysisSession = (): void => {
  if (!app) return;
  lastAnalysedFen = undefined;
  lastLiveKey = undefined;
  lastEngineState = engine.getState();
  loadedRevision = revisionFromMainline(mainlineFromTree(app.tree.root));
  loadedRevisionKey = revisionKeyOf(loadedRevision);
  if (currentGameId && !isBuiltinEngineProfileId(sessionProfile().id)) {
    currentHistory = new UnifiedEvaluationHistory();
  } else {
    currentHistory = sessionAnalysis.historyFor(analysisTargetId());
  }
  renderUnified();
  refreshAnalyzeAvailability();
  void loadSavedHistory();
};

/** Profile that owns the engine process producing this output. Live results
 *  are attributed to it at the moment they arrive, never to a later selection. */
const liveProfileFor = (state: ClientState): EngineProfile => {
  const engineId = state.settings.engineId;
  const def = ENGINE_REGISTRY.find(item => item.id === engineId);
  const matchesRunningEngine = (profile: EngineProfile | undefined): profile is EngineProfile =>
    !!profile && (def ? profileMatchesEngine(profile, def) : profile.engineId === engineId);
  if (matchesRunningEngine(selectedProfile)) return selectedProfile;
  const known = profiles.find(matchesRunningEngine);
  return known ?? (def ? builtinEngineProfile(def, state.settings) : sessionProfile());
};

/**
 * Record a Live result against every main-line occurrence with this position.
 * A position reached only through a sideline has no main-line ply and stays in
 * the graph alone, so it can never be persisted with the game analysis.
 */
const recordWorkingLive = (state: ClientState, completed: boolean): void => {
  if (!app || !state.fen || !state.eval) return;
  const profile = liveProfileFor(state);
  const pv = state.eval.pvs[0];
  if (!pv) return;
  const cp = 'cp' in pv.score ? pv.score.cp : null;
  const mate = 'mate' in pv.score ? pv.score.mate : null;
  if (cp === null && mate === null) return;

  let positionKey: string;
  try {
    positionKey = positionKeyFromFen(state.fen);
  } catch {
    return;
  }
  const mainline = mainlineFromTree(app.tree.root);
  const revision = revisionFromMainline(mainline);
  const revisionKey = revisionKeyOf(revision);
  const gameId = currentGameId ?? analysisTargetId(profile);
  for (const occurrence of mainline.positions) {
    if (occurrence.positionKey !== positionKey) continue;
    const input: WorkingCheckpointInput = {
      gameId,
      revisionKey,
      engineProfileId: profile.id,
      ply: occurrence.ply,
      fen: state.fen,
      positionKey,
      cp,
      mate,
      depth: state.eval.depth,
      nodes: state.eval.nodes,
      timeMs: state.eval.millis,
      pv: pv.moves,
      searchCompleted: completed,
    };
    workingAnalysis.recordLive(input);
  }
};

/** Record one accepted completed position from the button analysis pipeline. */
const recordWorkingEvaluation = (event: {
  gameId: string;
  engineProfileId: string;
  ply: number;
  positionKey: string;
  evaluation: {
    cp: number | null;
    mate: number | null;
    depth: number;
    selDepth: number | null;
    nodes: number | null;
    timeMs: number | null;
    multipv: number;
    pv: string[];
    searchCompleted: boolean;
    acceptance: string;
    isAccepted: boolean;
  };
}): void => {
  const evaluation = event.evaluation;
  if (
    !evaluation.searchCompleted ||
    !evaluation.isAccepted ||
    evaluation.acceptance === 'rejected'
  ) {
    return;
  }
  const position = activeAnalysisMainline?.positions.find(item => item.ply === event.ply);
  if (!position || !activeAnalysisRevision) return;
  workingAnalysis.recordCompleted({
    gameId: event.gameId,
    revisionKey: revisionKeyOf(activeAnalysisRevision),
    engineProfileId: event.engineProfileId,
    ply: event.ply,
    fen: position.fen,
    positionKey: event.positionKey,
    cp: evaluation.cp,
    mate: evaluation.mate,
    depth: evaluation.depth,
    selDepth: evaluation.selDepth,
    nodes: evaluation.nodes,
    timeMs: evaluation.timeMs,
    multipv: evaluation.multipv,
    pv: evaluation.pv,
    searchCompleted: true,
  });
};

const recordLiveCompletion = (state: ClientState): void => {
  if (!app || !state.fen || !state.eval) return;
  const pv = state.eval.pvs[0];
  if (!pv) return;
  let positionKey: string;
  try {
    positionKey = positionKeyFromFen(state.fen);
  } catch {
    return;
  }
  const cp = 'cp' in pv.score ? pv.score.cp : null;
  const mate = 'mate' in pv.score ? pv.score.mate : null;
  if (cp === null && mate === null) return;
  const profile = liveProfileFor(state);
  const checkpoint = liveCheckpoint({
    gameId: analysisTargetId(profile),
    engineProfileId: profile.id,
    positionKey,
    fen: state.fen,
    cp,
    mate,
    depth: state.eval.depth,
    nodes: state.eval.nodes,
    timeMs: state.eval.millis,
    pv: pv.moves,
  });
  currentHistory.recordLive(checkpoint);
  recordWorkingLive(state, true);
  renderUnified();
};

const recordLiveProvisional = (state: ClientState): boolean => {
  if (!app || !state.fen || !state.eval) return false;
  const pv = state.eval.pvs[0];
  if (!pv) return false;
  let positionKey: string;
  try {
    positionKey = positionKeyFromFen(state.fen);
  } catch {
    return false;
  }
  const cp = 'cp' in pv.score ? pv.score.cp : null;
  const mate = 'mate' in pv.score ? pv.score.mate : null;
  if (cp === null && mate === null) return false;
  const profile = liveProfileFor(state);
  currentHistory.recordProvisional(
    liveCheckpoint({
      gameId: analysisTargetId(profile),
      engineProfileId: profile.id,
      positionKey,
      fen: state.fen,
      cp,
      mate,
      depth: state.eval.depth,
      nodes: state.eval.nodes,
      timeMs: state.eval.millis,
      pv: pv.moves,
      searchCompleted: false,
    }),
  );
  recordWorkingLive(state, false);
  return true;
};

function handleLiveEngineState(state: ClientState): void {
  const previous = lastEngineState;
  lastEngineState = state;
  if (!app || !liveEnabled) return;

  let currentKey: string | undefined;
  if (state.fen) {
    try {
      currentKey = positionKeyFromFen(state.fen);
    } catch {
      currentKey = undefined;
    }
  }

  const completed =
    previous?.status === 'computing' &&
    !!previous.eval &&
    !!previous.fen &&
    state.status === 'ready' &&
    !!state.bestmove &&
    state.fen === previous.fen;

  if (completed && previous) recordLiveCompletion(previous);

  const profileId = liveProfileFor(state).id;
  if (currentKey && lastLiveKey && currentKey !== lastLiveKey) {
    currentHistory.setRunning(lastLiveKey, false, profileId);
  }
  if (currentKey) {
    const running = state.status === 'computing' || state.status === 'starting';
    currentHistory.setRunning(currentKey, running, profileId);
    if (running) {
      lastLiveKey = currentKey;
      if (recordLiveProvisional(state)) renderUnified();
    } else if (lastLiveKey === currentKey) {
      lastLiveKey = undefined;
      renderUnified();
    }
  } else if (lastLiveKey) {
    currentHistory.setRunning(lastLiveKey, false, profileId);
    lastLiveKey = undefined;
    renderUnified();
  }
}

/** Adopt the engine's current evaluation when Live is switched on, so an
 *  already-running search feeds the graph immediately instead of waiting for
 *  the next position or a forced restart. */
const adoptLiveState = (state: ClientState): void => {
  if (!app || !state.fen || !state.eval || state.fen !== app.node.fen) return;
  let positionKey: string;
  try {
    positionKey = positionKeyFromFen(state.fen);
  } catch {
    return;
  }
  const profile = liveProfileFor(state);
  if (state.status === 'computing' || state.status === 'starting') {
    currentHistory.setRunning(positionKey, true, profile.id);
    lastLiveKey = positionKey;
    if (recordLiveProvisional(state)) renderUnified();
  } else {
    currentHistory.setRunning(positionKey, false, profile.id);
    lastLiveKey = undefined;
    recordLiveCompletion(state);
  }
};

const finishGameAnalysis = async (errorText?: string): Promise<void> => {
  pipelineRunning = false;
  activeAnalysisRevision = undefined;
  activeAnalysisMainline = undefined;
  activeAnalysisProfileId = undefined;
  activeAnalysisGameId = undefined;
  gameAnalysisView?.setRunning(false);
  if (errorText) errorEl.textContent = errorText;
  // Keep the just-completed working results visible. Reloading the saved
  // history here would discard unsaved Live/button improvements; only an
  // explicit save turns them into a persisted analysis.
  renderUnified();
  // Full-game analysis temporarily leases the engine process. Resume normal
  // engine tracing whenever the engine was on; Live only decides whether the
  // fresh evaluations are copied into the shared graph. Never toggle the
  // engine switch as a side effect.
  if (engine.getState().enabled) analyseCurrent(true);
};

const cancelGameAnalysis = (): void => {
  analysisPipeline.cancel();
};

/** Set while an analysis run is being prepared (engine sync) so a second
 *  click cannot start a competing run. */
let analysisStarting = false;
/** Identities captured when the current analysis run started. Callbacks are
 *  matched against these, never against a later live selection. */
let activeAnalysisProfileId: string | undefined;
let activeAnalysisGameId: string | undefined;

const startGameAnalysis = async (movetimeMs: number): Promise<void> => {
  currentPolicy = policyForTime(movetimeMs);
  localStorage.setItem(LS_KEYS.gameAnalysisTime, String(movetimeMs));
  if (!app || pipelineRunning || analysisStarting) return;
  if (!hasMoveTree()) {
    errorEl.textContent = 'Play or import a game before running full-game analysis.';
    renderUnified();
    return;
  }
  analysisStarting = true;
  try {
    // The shared UCI process must be the engine selected for this analysis
    // before the profile identity is captured; otherwise resolution races
    // against a still-pending engine switch. The selection is captured now
    // and never re-read from the live settings during the run.
    const wantedEngine = analysisEngineId;
    const wantedDef = ENGINE_REGISTRY.find(item => item.id === wantedEngine);
    if (
      wantedEngine &&
      (engine.getState().settings.engineId !== wantedEngine ||
        (wantedDef !== undefined && selectedEnginePathDiffers(wantedDef)))
    ) {
      await selectEngine(wantedEngine);
      if (analysisEngineId !== wantedEngine) return;
      if (engine.getState().settings.engineId !== wantedEngine) {
        errorEl.textContent = 'Could not switch to the selected analysis engine.';
        return;
      }
      if (wantedDef !== undefined && selectedEnginePathDiffers(wantedDef)) return;
    }
    if (!app || pipelineRunning) return;
    const profile = sessionProfile();
    await runGameAnalysis(profile);
  } finally {
    analysisStarting = false;
  }
};

const runGameAnalysis = async (profile: EngineProfile): Promise<void> => {
  const policy = currentPolicy;
  const mainline = mainlineFromTree(app.tree.root);
  const revision = revisionFromMainline(mainline);
  const revisionKey = revisionKeyOf(revision);
  const gameId = analysisTargetId(profile);
  activeAnalysisRevision = revision;
  activeAnalysisMainline = mainline;
  activeAnalysisProfileId = profile.id;
  activeAnalysisGameId = gameId;
  analysisPolicies.set(profile.id, policy);
  if (isSessionGameId(gameId)) {
    currentHistory = sessionAnalysis.historyFor(gameId);
  }
  // Starting a run switches the display to working results for this engine;
  // it must not keep showing a different stored analysis while evaluating.
  selectedAnalysisId = null;
  displayAnalysisProfile = undefined;
  applyWorkingDisplay(revisionKey);
  pipelineRunning = true;
  currentHistory.clearRunning();
  lastLiveKey = undefined;
  errorEl.textContent = '';
  gameAnalysisView?.setRunning(true);
  gameAnalysisView?.setProgress(0, 0);
  renderUnified();

  void analysisPipeline
    .start({
      gameId,
      engineProfileId: profile.id,
      policy,
      mainline,
      reuse: positionKey =>
        workingAnalysis.acceptedAtPosition(revisionKey, profile.id, positionKey),
    })
    .then(
      async result => {
        if (result.status === 'completed') {
          gameAnalysisView?.setProgress(result.completedPositions, result.totalPositions);
        }
        await finishGameAnalysis(result.status === 'failed' ? result.error : undefined);
      },
      async error => {
        await finishGameAnalysis(error instanceof Error ? error.message : String(error));
      },
    );
};

const analyseCurrent = (force = false): void => {
  if (!app || pipelineRunning) return;
  engine.analyse(app.node.fen, stmOf(app.node.fen), force);
};

const clearLiveFeedback = (keepRunningMarkers = false): void => {
  if (!keepRunningMarkers) currentHistory.clearRunning();
  lastLiveKey = undefined;
  renderUnified();
};

// Live only controls whether engine output is copied into the shared graph.
// The engine switch (EvalPanel) owns the engine lifecycle independently.
const setLiveEnabled = (enabled: boolean): void => {
  if (liveEnabled === enabled) {
    gameAnalysisView?.setLiveEnabled(enabled);
    return;
  }
  liveEnabled = enabled;
  gameAnalysisView?.setLiveEnabled(enabled);
  if (enabled) {
    // Live analysis runs on the board engine, so the analysis engine adopts it.
    const boardDef = ENGINE_REGISTRY.find(
      item => item.id === engine.getState().settings.engineId,
    );
    if (boardDef) adoptAnalysisEngine(boardDef);
    // Live feeds the working analysis. If a stored analysis from another
    // engine is on display, switch to working data so the live graph is
    // actually visible; the stored analysis remains untouched.
    if (displayAnalysisProfile) {
      const revisionKey = revisionKeyOf(
        revisionFromMainline(mainlineFromTree(app.tree.root)),
      );
      selectedAnalysisId = null;
      displayAnalysisProfile = undefined;
      currentHistory.clearPersisted();
      applyWorkingDisplay(revisionKey);
      renderUnified();
    }
    if (!pipelineRunning) {
      const state = engine.getState();
      if (state.enabled && state.fen === app.node.fen && state.eval) {
        adoptLiveState(state);
      } else if (state.enabled) {
        analyseCurrent(true);
      }
    }
  } else {
    clearLiveFeedback(pipelineRunning);
  }
};

panel = new EvalPanel(cevalEl, gaugeEl, {
  onToggle(enabled) {
    // No configured engine: the switch is disabled in the panel, but never
    // let a stray activation spawn the backend's fallback executable.
    if (enabled && !engine.getState().settings.engineId) return;
    localStorage.setItem(LS_KEYS.enabled, String(enabled));
    if (enabled) {
      engine.enable();
      if (!pipelineRunning) analyseCurrent(true);
    } else {
      engine.disable();
      if (liveEnabled) clearLiveFeedback(pipelineRunning);
    }
  },
  onSetting(key, value) {
    if (key === 'engineId') {
      void selectEngine(String(value));
      return;
    }
    if (engine.getState().settings[key] === value) return; // no-op re-submit
    saveEngineSetting(localStorage, key, value);
    engine.setSettings({ [key]: value } as Partial<EngineSettings>);
    // Threads/hash are runtime tuning for the same engine/profile: persist
    // the new values on that profile without forking or resetting analysis.
    if (key === 'threads' || key === 'hashMb') {
      void ensurePersistentProfile().then(profile => {
        if (!profile) return;
        adoptUpdatedProfile(profile);
        saveAnalysisProfileId(localStorage, profile.id);
      });
    }
    // Keep the extensive configuration in agreement: slider-backed quick
    // settings persist under the engine's actual option names, and the
    // lines/arrows preference translates to MultiPV when supported.
    // Search time remains a Knightmare-only preference (go movetime).
    if (key === 'threads') {
      persistQuickSetting(quickOptionNames.threads, String(value));
    } else if (key === 'hashMb') {
      rememberHashOptionName(quickOptionNames.hash);
      persistQuickSetting(quickOptionNames.hash, String(value));
    } else if (
      (key === 'multipleLines' || key === 'multipleArrows') &&
      quickOptionNames.multiPv
    ) {
      persistQuickSetting(
        quickOptionNames.multiPv,
        String(requiredMultiPV(engine.getState().settings)),
      );
    }
    if (!pipelineRunning) analyseCurrent(true);
  },
  onQuickSetting(optionName, value) {
    persistQuickSetting(optionName, value);
  },
  onSettingsOpened() {
    void refreshQuickSettings();
  },
  onPvClick(ucis) {
    // A PV belongs to the FEN it was computed for. Never replay it onto a
    // position the user navigated to afterwards.
    if (engine.getState().fen !== app.node.fen) return;
    // Like lila: play the clicked PV line onto the main board and into the
    // move tree; the jump at the end re-analyses the new position.
    app.playUciList(ucis);
  },
  onLinesWrap(lines) {
    // Wrap-toggle state: the panel owns the live set; persist it so an
    // expanded line stays expanded across engine re-renders and restarts.
    saveExpandedLines(localStorage, lines);
  },
  onRetry() {
    engine.retry();
  },
});

// PV lines start collapsed to one ellipsised row; restore which lines the
// user previously expanded (ceval.expanded-lines).
panel.setExpandedLines(loadExpandedLines(localStorage));
// Evaluated-move count is a general engine-info preference (Settings → Engines).
panel.setShowEvaluatedNodes(preferences.showEvalNodes);

/**
 * Show the tags of the game currently loaded in the analysis tree. Called from
 * redraw and from every PGN/FEN load path so the header can never be skipped
 * (redraw is a no-op during App construction, for example).
 */
/** Participants of the game currently open, so the board strips can show the
 *  online account label or the recorded PGN participant name. */
let currentParticipants: GameParticipant[] = [];

/** Headers with the participants' display labels substituted in, using the
 *  same helper as the library: `username (player name)` for linked online
 *  participants, the recorded PGN name for non-online ones. The original PGN
 *  names stay untouched in the tree and the database. */
const displayHeaders = (): PgnHeaders => {
  const label = (color: 'white' | 'black'): string | undefined => {
    const participant = currentParticipants.find(item => item.color === color);
    if (!participant) return undefined;
    const text = participantNameLabel({
      original: participant.originalName,
      player: participant.playerName,
      account: participant.accountName,
      online: Boolean(participant.platform),
    });
    return text && text !== 'Unknown' ? text : undefined;
  };
  return headersWithPlayerNames(app.headers, { white: label('white'), black: label('black') });
};

const refreshCurrentParticipants = async (): Promise<void> => {
  const gameId = currentGameId;
  if (!gameId) {
    currentParticipants = [];
    syncGameHeader();
    return;
  }
  try {
    currentParticipants = await library.gameParticipants(gameId);
  } catch {
    currentParticipants = [];
  }
  syncGameHeader();
};

function syncGameHeader(): void {
  if (!app) return;
  // While the layout editor is open the board uses its stable template; live
  // redraws and component activation must not overwrite the sample players.
  if (layoutManager?.isEditing) return;
  // app.headers belongs to the active tree: a library game is opened as its
  // own single-game PGN, and a multi-game file only loads its first game.
  const changed = renderGamePlayers(boardFrameEl, displayHeaders(), app.orientation);
  // Player bars are part of the board frame, so a game load/unload changes the
  // Content Area's natural height. Re-apply just the board, not the page.
  if (changed) layoutManager?.refreshItem('analysisBoard');
}

/** Loading a new game also brings the board column back to the top. */
function syncGameHeaderOnLoad(): void {
  syncGameHeader();
  const column = boardFrameEl.closest('.analyse__board-col');
  if (column) column.scrollTop = 0;
}

/** Opening (or the study name, which must never overlap with it) shown in the
 *  move-tree header. Recomputed from the tree on every redraw, so editing or
 *  undoing a move recalculates it. */
const syncOpening = (): void => {
  if (!app) return;
  // Always the identified opening, in studies too: the study name lives in
  // the study bar on the first header row, so the second row can stay
  // devoted to ECO + opening.
  const match = openingBook.identify(
    app.initialFen,
    app.nodeList.flatMap(node => (node.uci ? [node.uci] : [])),
  );
  const text = match ? `${match.eco} · ${match.name}` : '';
  openingEl.textContent = text;
  openingEl.title = text;
  openingEl.hidden = text === '';
};

const redraw = (): void => {
  // during the App constructor, onJump can fire before the assignment below
  if (!app) return;
  if (analysisRoot !== app.tree.root) {
    analysisRoot = app.tree.root;
    mistakeNavigator.reset();
    if (pipelineRunning) cancelGameAnalysis();
    // A different tree is a different game/revision. Drop working results
    // (saved occurrence data is untouched) before loading this tree's saved
    // history through the occurrence repository.
    selectedAnalysisId = undefined;
    displayAnalysisProfile = undefined;
    workingAnalysis.clear();
    resetAnalysisSession();
  } else if (loadedRevisionKey !== undefined) {
    // Editing the main line creates a new occurrence revision. Appending a
    // move keeps every earlier position valid; changing a move keeps only the
    // shared prefix, because every position after it has a new complete move
    // sequence. Nothing is invalidated by ply number alone.
    const revision = revisionFromMainline(mainlineFromTree(app.tree.root));
    const revisionKey = revisionKeyOf(revision);
    if (revisionKey !== loadedRevisionKey) {
      if (loadedRevision && revisionExtends(loadedRevision, revision)) {
        workingAnalysis.extendRevision(loadedRevisionKey, revisionKey);
      } else {
        const shared = loadedRevision
          ? commonRevisionPrefix(loadedRevision, revision)
          : -1;
        workingAnalysis.carryPrefixRevision(loadedRevisionKey, revisionKey, shared);
      }
      loadedRevision = revision;
      loadedRevisionKey = revisionKey;
      if (currentGameId) {
        // The stored histories belong to the old revision: reload the ones of
        // the new one. The carried prefix stays visible through the overlay.
        selectedAnalysisId = undefined;
        displayAnalysisProfile = undefined;
        void loadSavedHistory();
      }
    }
  }
  const unified = unifiedAnalysis();
  syncGameHeader();
  syncOpening();
  renderMoveList(movesEl, app, unified.derived.result);
  if (
    lastPath !== undefined &&
    app.path.length > lastPath.length &&
    app.path.startsWith(lastPath) &&
    app.path.length === lastPath.length + app.node.id.length
  ) {
    playMoveSound({
      san: app.node.san!,
      uci: app.node.uci,
      fenBefore: app.tree.parentNode(app.path).fen,
    });
  }
  lastPath = app.path;
  // Auto-restart analysis on position change whenever the engine itself is
  // on; Live only decides whether the resulting evaluations are copied into
  // the shared graph. The client skips duplicate fens while a search is
  // already running; comparing the fen here keeps non-navigational redraws
  // (collapse, comments, glyphs) from kicking off a fresh search of a
  // position that was already evaluated.
  if (
    !pipelineRunning &&
    engine.getState().enabled &&
    app.node.fen !== lastAnalysedFen
  ) {
    lastAnalysedFen = app.node.fen;
    analyseCurrent();
  }
  // Re-derive engine arrows for the (possibly new) position immediately —
  // before the next info arrives the board is correctly arrow-free.
  syncArrows();
  refreshAnalyzeAvailability();
  // The explorer is anchored at the analysis position. Non-navigational
  // redraws pass the same FEN and are ignored, so the explorer's own line
  // survives comment/glyph edits while a real board move re-anchors it.
  void explorerView?.onAnalysisMoved(app.node.fen);
  studyEditor?.sync();
  gameAnalysisView?.render(
    unified.derived.result,
    app.node.ply,
    unified.states,
    graphSelection(),
  );
  rememberUnsavedContent();
};

/** Ask for the promotion piece instead of silently making a queen. */
const handlePromotion = (request: PromotionRequest): (() => void) => {
  const picker = showPromotionPicker({
    board: boardEl,
    dest: request.to,
    color: request.color,
    orientation: app.orientation,
    onChoose: role => request.choose(role),
    onCancel: () => request.cancel(),
  });
  return picker.dismiss;
};

app = new App(boardEl, {
  onJump: redraw,
  onError: msg => {
    errorEl.textContent = msg;
  },
  onPromotion: handlePromotion,
});

// Wheel over the board steps the active move tree (mainline and variations),
// using the same jump path as the arrow keys so all side effects stay in sync.
bindBoardWheel(boardEl, {
  next: () => app.next(),
  prev: () => app.prev(),
});
syncGameHeaderOnLoad();

const jumpToMainlinePly = (ply: number): void => {
  let path = '';
  for (const node of mainlineNodeList(app.tree.root)) {
    if (node.ply === ply) {
      app.jump(path);
      return;
    }
    if (node.children[0]) path += node.children[0].id;
  }
};

/** Mistake navigation always follows the analysed mainline. From a sideline,
 *  graphSelection().ply is the last mainline move before the deviation. */
const navigateToMistake = (judgement: Judgement, color: Color): void => {
  const targetPly = mistakeNavigator.next(
    unifiedAnalysis().derived.result.moves,
    judgement,
    color,
    graphSelection().ply,
  );
  if (targetPly === undefined) return;
  let path = '';
  for (const node of mainlineNodeList(app.tree.root)) {
    if (node.ply === targetPly) {
      app.jump(path);
      return;
    }
    if (node.children[0]) path += node.children[0].id;
  }
};

gameAnalysisView = initGameAnalysisView(gameAnalysisEl, {
  initialTimeMs: currentPolicy.requestedTimeMs ?? undefined,
  onJumpPly: jumpToMainlinePly,
  onAnalyze: startGameAnalysis,
  onCancel: cancelGameAnalysis,
  onEngineChange: engineId => {
    const def = ENGINE_REGISTRY.find(item => item.id === engineId);
    if (def) selectAnalysisEngine(def);
  },
  onTimeChange: movetimeMs => {
    currentPolicy = policyForTime(movetimeMs);
    // Remember the chosen time per half-move across restarts.
    localStorage.setItem(LS_KEYS.gameAnalysisTime, String(movetimeMs));
    renderUnified();
  },
  onLiveChange: enabled => setLiveEnabled(enabled),
  onNavigateMistake: (judgement, color) => navigateToMistake(judgement, color),
});
renderUnified();

// --------------------------------------------------------- analysis pages
// Pages own their layouts; the layout manager re-parents the live components
// (board, move tree, engine, editor panels) instead of recreating them, so
// navigation never loses engine output, tree edits, or editor history.
const pagesRoot = analysisEl.querySelector<HTMLElement>('.analyse__pages')!;
const componentStore = analysisEl.querySelector<HTMLElement>('.analyse__component-store')!;
const layoutColumns = {
  left: analysisEl.querySelector<HTMLElement>('[data-layout-column="left"]')!,
  middle: analysisEl.querySelector<HTMLElement>('[data-layout-column="middle"]')!,
  right: analysisEl.querySelector<HTMLElement>('[data-layout-column="right"]')!,
};

editorPage = initEditorPage({
  boardEl: analysisEl.querySelector<HTMLElement>('.editor-board__board')!,
  positionInfoEl: analysisEl.querySelector<HTMLElement>('[data-component="positionInfo"]')!,
  optionsEl: analysisEl.querySelector<HTMLElement>('[data-component="editorOptions"]')!,
  whitePiecesEl: analysisEl.querySelector<HTMLElement>('[data-component="whitePieces"]')!,
  blackPiecesEl: analysisEl.querySelector<HTMLElement>('[data-component="blackPieces"]')!,
  fenIOEl: analysisEl.querySelector<HTMLElement>('[data-component="fenIO"]')!,
  getAnalysisPages: () =>
    pagesController?.pages.filter(page => page.kind === 'analysis') ?? [],
  onAnalyze: (fen, pageId) => void analyzeEditorFen(fen, pageId),
  onSavePosition: fen => saveEditorPosition(fen),
  onOrientationChange: orientation => layoutManager?.setOrientation(orientation),
  onError: message => {
    errorEl.textContent = message;
  },
});

/**
 * Keep square boards square and inside their component. The manager calls
 * this whenever a component receives a new size, so resizing the layout
 * really resizes the board, pieces and coordinates together.
 */
const fitBoard = (element: HTMLElement, item: LayoutItem): void => {
  const frame = element.querySelector<HTMLElement>(
    '.analyse__board-frame, .editor-board__frame',
  );
  if (!frame) return;
  // The Content Area is the square board box. The board must follow it, not
  // an oversized parent panel, so the Content Area and the board stay equal.
  const content = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
  const contentRect = content?.getBoundingClientRect();
  const outerRect = element.getBoundingClientRect();
  const rect =
    contentRect && contentRect.width > 0
      ? contentRect
      : outerRect;
  if (rect.width <= 0) return;
  // The player strips are part of the frame now, so the square board must fit
  // inside the Content Area minus their measured heights.
  let strips = 0;
  for (const selector of ['.analyse__player-strip--top', '.analyse__player-strip--bottom']) {
    const strip = frame.querySelector<HTMLElement>(selector);
    if (!strip || strip.hidden) continue;
    strips += strip.getBoundingClientRect().height || strip.offsetHeight;
  }
  if (contentRect && contentRect.width > 0) {
    const availableHeight =
      contentRect.height > 0 ? Math.max(80, contentRect.height - strips) : contentRect.width;
    const square = Math.max(80, Math.min(contentRect.width, availableHeight));
    frame.style.width = `${Math.round(square)}px`;
    return;
  }
  // The header is outside the container, so only padding and the strips need
  // to be reserved from the fallback container rectangle.
  const padding = (item.outer?.padding ?? 0) * 2;
  const reserved = padding + strips;
  // Until the board is explicitly resized, let CSS pick a board size that fits
  // both the column width and the viewport height.
  if (item.height === null && item.width >= 100) {
    frame.style.width = '';
    return;
  }
  const widthLimit = rect.width - 24;
  const innerHeight = item.inner?.height ?? item.height;
  const heightLimit =
    innerHeight !== null && rect.height > 0
      ? rect.height - reserved
      : Number.POSITIVE_INFINITY;
  const size = Math.max(120, Math.min(widthLimit, heightLimit));
  frame.style.width = `${Math.round(size)}px`;
};

/**
 * Fit the seven-piece picker inside its Content Area without distorting the
 * square cells. When the Content Area is short, the grid narrows to preserve
 * the row's aspect ratio and the extra horizontal Content Area stays visible
 * around it. When width is the limit, the Content Area height follows it.
 */
const resetPieceSelectorFit = (element: HTMLElement): void => {
  const panel = element.querySelector<HTMLElement>('.editor-pieces');
  const grid = element.querySelector<HTMLElement>('.editor-pieces__grid');
  if (grid) grid.style.width = '';
  if (panel) {
    panel.style.width = '';
    panel.style.alignSelf = '';
  }
};

const fitPieceSelector = (element: HTMLElement, _item: LayoutItem): void => {
  const content = element.querySelector<HTMLElement>(':scope > .layout-item__inner');
  const panel = element.querySelector<HTMLElement>('.editor-pieces');
  const grid = element.querySelector<HTMLElement>('.editor-pieces__grid');
  if (!content || !panel || !grid) return;
  resetPieceSelectorFit(element);
  const contentRect = content.getBoundingClientRect();
  if (contentRect.width <= 0 || contentRect.height <= 0) return;
  const panelStyle = window.getComputedStyle(panel);
  const gridStyle = window.getComputedStyle(grid);
  const px = (value: string): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const insetX =
    px(panelStyle.paddingLeft) +
    px(panelStyle.paddingRight) +
    px(panelStyle.borderLeftWidth) +
    px(panelStyle.borderRightWidth);
  const insetY =
    px(panelStyle.paddingTop) +
    px(panelStyle.paddingBottom) +
    px(panelStyle.borderTopWidth) +
    px(panelStyle.borderBottomWidth);
  const availableWidth = Math.max(0, contentRect.width - insetX);
  const availableHeight = Math.max(0, contentRect.height - insetY);
  if (availableWidth <= 0 || availableHeight <= 0) return;
  const gap = px(gridStyle.columnGap) || px(gridStyle.gap);
  // A full-width row of seven square cells is (width - 6 gaps) / 7 tall.
  const naturalHeight = Math.max(0, (availableWidth - gap * 6) / 7);
  if (availableHeight + 0.5 >= naturalHeight) return;
  const fittedWidth = Math.max(0, availableHeight * 7 + gap * 6);
  grid.style.width = `${Math.floor(fittedWidth)}px`;
  panel.style.width = `${Math.ceil(fittedWidth + insetX)}px`;
  panel.style.alignSelf = 'flex-start';
};

const layoutComponents = new Map<ComponentType, LayoutComponent>();
const addLayoutComponent = (
  type: ComponentType,
  extra: Partial<LayoutComponent> = {},
): void => {
  const element = analysisEl.querySelector<HTMLElement>(`[data-component="${type}"]`);
  if (!element) throw new Error(`Missing layout component: ${type}`);
  layoutComponents.set(type, { element, ...extra });
};

// Stable layout-editor depiction: sample players and a finished result, so
// the board's Content Area always includes both player bars.
const TEMPLATE_BOARD_HEADERS: PgnHeaders = [
  ['White', 'Player 1'],
  ['Black', 'Player 2'],
  ['WhiteElo', '1500'],
  ['BlackElo', '1500'],
  ['Result', '1-0'],
];

addLayoutComponent('library', { contentRoot: '.analysis-filter' });
addLayoutComponent('moveTree', { contentRoot: '.analyse__moves-panel' });
addLayoutComponent('analysisBoard', {
  contentRoot: '.analyse__board-frame',
  onActivate: () => {
    app.cg.redrawAll();
    syncGameHeader();
  },
  onResize: fitBoard,
  setTemplate: active => {
    if (active) {
      renderGamePlayers(
        boardFrameEl,
        TEMPLATE_BOARD_HEADERS,
        app?.orientation ?? 'white',
      );
    } else {
      syncGameHeader();
    }
  },
});
addLayoutComponent('gameAnalysis', {
  contentRoot: '.game-analysis',
  onActivate: () => renderUnified(),
});
addLayoutComponent('engine', {
  contentRoot: '.analyse__engine',
  setTemplate: active => panel.setTemplate(active),
});
addLayoutComponent('explorer', { contentRoot: '.analyse__explorer' });
let arrowSelector: ReturnType<typeof createArrowLayerSelector> | undefined;
addLayoutComponent('arrowLayers', {
  contentRoot: '.arrow-layer-selector',
  // The layout editor always depicts Theory as on: the settings affordance
  // widens the bubble, so the component is measured at its true size.
  setTemplate: active => arrowSelector?.setTemplate(active),
});

// The selector is a self-contained component; it is mounted before the
// layout manager starts so its host element is already populated when the
// component is moved into a column.
const arrowSelectorRoot = analysisEl.querySelector<HTMLElement>('[data-arrow-selector]');
if (arrowSelectorRoot) {
  arrowSelector = createArrowLayerSelector(arrowSelectorRoot, {
    initial: arrowLayers,
    onChange: layers => {
      Object.assign(arrowLayers, layers);
      saveArrowLayers(localStorage, arrowLayers);
      syncArrows();
    },
    onSettings: () => {
      void openTheorySettings(studyTheory, library, refreshTheory);
    },
  });
}

addLayoutComponent('editorBoard', {
  contentRoot: '.editor-board__frame',
  onActivate: () => editorPage?.activate(),
  applySettings: settings => editorPage?.applySettings(settings),
  onResize: fitBoard,
});
for (const type of [
  'positionInfo',
  'editorOptions',
  'whitePieces',
  'blackPieces',
  'fenIO',
] as const) {
  addLayoutComponent(type, {
    contentRoot: '.editor-panel',
    autoHeight: type === 'whitePieces' || type === 'blackPieces',
    onActivate: () => editorPage?.refresh(),
    ...(type === 'whitePieces' || type === 'blackPieces'
      ? { onResize: fitPieceSelector, resetSize: resetPieceSelectorFit }
      : {}),
  });
}

layoutManager = new LayoutManager({
  root: pagesRoot,
  columns: layoutColumns,
  store: componentStore,
  components: layoutComponents,
  onChange: layout => {
    if (layoutEditor?.isOpen) layoutEditor.handleLayoutChange(layout);
    else pagesController?.updateLayout(layout);
  },
  onSettings: type => layoutEditor?.openComponentSettings(type),
  onRemove: type => layoutEditor?.remove(type),
});

pagesController = new AnalysisPagesController({
  store: localStorage,
  layout: layoutManager,
  onActivate: page => {
    analysisEl.classList.toggle('analyse--editor', page.kind === 'editor');
    if (page.kind === 'editor') {
      editorPage?.activate();
      if (editorPage) layoutManager?.setOrientation(editorPage.orientation);
    } else {
      editorPage?.deactivate();
      app.cg.redrawAll();
      syncGameHeader();
    }
  },
});

pagesController.start();

// The Analysis top-nav item opens a hover menu in the order configured in
// Settings. Its anchor always lands on the permanent analysis page; the menu
// marks that page with a star instead of forcing it to the top.
const analysisMenu = document.querySelector<HTMLElement>('[data-analysis-menu]');
const refreshAnalysisMenu = (): void => {
  if (!analysisMenu || !pagesController) return;
  renderAnalysisMenu(analysisMenu, {
    pages: pagesController.pages,
    defaultPageId: pagesController.defaultPageId,
    currentPageId: pagesController.currentPageId,
  });
};
refreshAnalysisMenu();
pagesController.subscribe(() => {
  refreshAnalysisMenu();
  settingsView?.updateTemplates();
});

// ---------------------------------------------------------- layout editor
// The editor lives inside Options → Analysis. Navigation is locked, and the
// live analysis components are re-parented into its workspace; nothing is
// written back until Save changes.
const editorRoot = document.querySelector<HTMLElement>('.layout-editor')!;
const analysisContainer: LayoutContainer = {
  root: pagesRoot,
  columns: layoutColumns,
  mode: 'grid',
};

const hideAllViews = (): void => {
  analysisEl.hidden = true;
  libraryEl.hidden = true;
  gamesEl.hidden = true;
  playersEl.hidden = true;
  statisticsEl.hidden = true;
  studiesEl.hidden = true;
  settingsEl.hidden = true;
};

const openLayoutEditor = (pageId: string): void => {
  if (!pagesController || !layoutEditor) return;
  if (layoutEditor.isOpen) return;
  if (!pagesController.pageById(pageId)) return;
  navController?.setLocked(true);
  if (!layoutEditor.open(pageId)) {
    navController?.setLocked(false);
    return;
  }
  hideAllViews();
  editorRoot.hidden = false;
  document.body.dataset.view = 'settings';
  document.title = 'Layout editor • Knightmare';
};

layoutEditor = new LayoutEditor({
  root: editorRoot,
  layout: layoutManager,
  pages: pagesController,
  analysisContainer,
  store: localStorage,
  onClose: () => {
    editorRoot.hidden = true;
    navController?.setLocked(false);
    void showView('settings').then(() => {
      settingsView?.openTemplates();
      settingsView?.updateTemplates();
      refreshAnalysisMenu();
    });
  },
});


const profileResolver = new EngineProfileResolver(
  engineProfileRepository,
  new TauriEngineIdentityClient(),
);
let profileLoading = false;
let engineSelectionSeq = 0;
/** Last executable path successfully selected in the backend. `undefined`
 *  means no selection has completed yet; `null` is the static fallback. */
let selectedEnginePath: string | null | undefined;
let selectPathQueue: Promise<void> = Promise.resolve();

/** Serialize backend path selections so rapid engine switches cannot land out
 *  of order: an older select must not overwrite the newer chosen executable. */
const selectBackendPath = (path: string | null): Promise<void> => {
  const run = selectPathQueue.then(() => engineConfigRepository.selectPath(path));
  selectPathQueue = run.catch(() => undefined);
  return run;
};

const selectedEnginePathDiffers = (def: EngineDef): boolean => {
  if (selectedEnginePath === undefined) return false;
  const wanted = def.executablePath ?? null;
  if (selectedEnginePath === null || wanted === null) return selectedEnginePath !== wanted;
  return !executablePathsMatch(selectedEnginePath, wanted);
};

/** Best stored profile for one engine, preferring the last explicit choice. */
const profileCandidateFor = (def: EngineDef): EngineProfile | undefined =>
  chooseProfileCandidate(profiles, def, loadAnalysisProfileId(localStorage));

/** Change the engine the analysis below runs with, without touching the board
 *  engine process or its settings. */
const adoptAnalysisEngine = (def: EngineDef): void => {
  const previousEngineId = analysisEngineId;
  const previousId = sessionProfile().id;
  analysisEngineId = def.id;
  selectedProfile = profileCandidateFor(def);
  if (selectedProfile) saveAnalysisProfileId(localStorage, selectedProfile.id);
  gameAnalysisView?.setEngineId(def.id);
  if (previousEngineId !== def.id || previousId !== sessionProfile().id) {
    // Another engine profile owns its own graph: reload its stored analysis
    // instead of showing the previous engine's values.
    selectedAnalysisId = undefined;
    displayAnalysisProfile = undefined;
    resetAnalysisSession();
  }
  refreshAnalyzeAvailability();
};

/** Game-analysis engine selector. While Live is on it is the board engine too;
 *  otherwise it only changes the analysis identity. */
const selectAnalysisEngine = (def: EngineDef): void => {
  if (pipelineRunning) {
    errorEl.textContent = 'Cancel the running analysis before switching engines.';
    gameAnalysisView?.setEngineId(analysisEngineId);
    return;
  }
  if (liveEnabled) {
    void selectEngine(def.id);
    return;
  }
  adoptAnalysisEngine(def);
};

/** Change the board engine (the spawned UCI process). While Live is on, the
 *  analysis engine follows it; otherwise the analysis selection is untouched. */
const selectEngine = async (engineId: string): Promise<void> => {
  const def = ENGINE_REGISTRY.find(item => item.id === engineId);
  if (!def) {
    gameAnalysisView?.setEngineId(analysisEngineId || engine.getState().settings.engineId);
    return;
  }
  if (pipelineRunning) {
    errorEl.textContent = 'Cancel the running analysis before switching engines.';
    gameAnalysisView?.setEngineId(analysisEngineId || engine.getState().settings.engineId);
    panel.update(engine.getState(), app?.orientation ?? 'white');
    return;
  }
  const request = ++engineSelectionSeq;
  const initialSettings = engine.getState().settings;
  const previousAnalysisEngineId = analysisEngineId;
  const previousAnalysisProfileId = sessionProfile().id;
  let settingsChanged = false;
  errorEl.textContent = '';

  // The configured executable is selected in the backend before any search
  // can start. Static engines clear the override so the environment/bundled
  // fallback remains authoritative.
  try {
    await selectBackendPath(def.executablePath ?? null);
  } catch (error) {
    errorEl.textContent = `Could not select ${def.label}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    gameAnalysisView?.setEngineId(analysisEngineId || initialSettings.engineId);
    panel.update(engine.getState(), app?.orientation ?? 'white');
    return;
  }
  if (request !== engineSelectionSeq) return;
  selectedEnginePath = def.executablePath ?? null;

  if (initialSettings.engineId !== def.id) {
    saveEngineSetting(localStorage, 'engineId', def.id);
    engine.setSettings({ engineId: def.id });
    settingsChanged = true;
  }

  // A path edit (or a stale stored selection) must not leave the previous
  // executable's profile selected for this engine: that profile can only fail
  // executable resolution against the process now running.
  if (
    selectedProfile &&
    selectedProfile.engineId === def.id &&
    !profileMatchesEngine(selectedProfile, def) &&
    (liveEnabled || analysisEngineId === def.id)
  ) {
    selectedProfile = profileCandidateFor(def);
    if (selectedProfile) saveAnalysisProfileId(localStorage, selectedProfile.id);
  }

  // Apply this engine's saved option values to its (new) process now, so
  // active values are correct before the first search instead of only after
  // the configuration window was opened. The analysis settings are restored
  // from *this* engine's effective values (saved, else its defaults) —
  // switching engines never carries the previous engine's Threads/Hash over.
  // Best-effort: the analyse path retries via ensure-desired on the next
  // search. An explicitly resolved profile below may still override
  // threads/hash for its own identity.
  if (def.id.startsWith(CONFIGURED_ENGINE_PREFIX) && def.executablePath) {
    try {
      const engineDbId = def.id.slice(CONFIGURED_ENGINE_PREFIX.length);
      const saved = await engineConfigRepository.getOptions(engineDbId);
      if (request !== engineSelectionSeq) return;
      const configured = await engineConfigRepository.configureOptions({
        engineId: engineDbId,
        expectedPath: def.executablePath,
        values: saved,
        actions: [],
        reset: false,
      });
      if (request !== engineSelectionSeq) return;
      if (configured.applied) {
        const normalize = (name: string): string =>
          name.toLowerCase().replace(/[^a-z0-9]/g, '');
        const byAlias = (
          aliases: string[],
        ): { name: string; value: number } | undefined => {
          const wanted = new Set(aliases.map(normalize));
          for (const [name, value] of Object.entries(configured.active)) {
            if (wanted.has(normalize(name))) {
              const parsed = Number(value);
              return Number.isInteger(parsed) ? { name, value: parsed } : undefined;
            }
          }
          return undefined;
        };
        const patch: Partial<EngineSettings> = {};
        const restoredThreads = byAlias(['Threads', 'ThreadCount', 'NumThreads', 'Cores', 'CpuCores']);
        if (restoredThreads !== undefined) {
          patch.threads = Math.min(
            Math.max(1, restoredThreads.value),
            threadsMax(currentSystemLimits),
          );
        }
        const restoredHash = byAlias([
          'Hash',
          'HashSize',
          'HashMb',
          'RamLimitMb',
          'RamLimit',
        ]);
        if (restoredHash !== undefined) {
          rememberHashOptionName(restoredHash.name);
          patch.hashMb = clampHashOptionValue(
            restoredHash.name,
            restoredHash.value,
            currentSystemLimits,
          );
        }
        const restoredMultiPv = byAlias(['MultiPV']);
        if (restoredMultiPv !== undefined) {
          patch.multipleLines = Math.min(5, Math.max(1, restoredMultiPv.value));
        }
        const current = engine.getState().settings;
        const changedPatch = Object.fromEntries(
          Object.entries(patch).filter(([key, value]) => current[key as keyof EngineSettings] !== value),
        ) as Partial<EngineSettings>;
        if (Object.keys(changedPatch).length > 0) {
          for (const [key, value] of Object.entries(changedPatch)) {
            saveEngineSetting(localStorage, key as keyof EngineSettings, value as number);
          }
          engine.setSettings(changedPatch);
          settingsChanged = true;
        }
      }
      await refreshQuickSettings();
    } catch {
      // Saved values remain; the next analyse applies them.
    }
    if (request !== engineSelectionSeq) return;
  }

  const candidate = profileCandidateFor(def);
  if (candidate) {
    try {
      const resolved = await profileResolver.resolve(candidate.id);
      if (request !== engineSelectionSeq) return;
      // With Live off this is only the board engine; the analysis identity
      // stays where the game-analysis selector put it.
      if (liveEnabled) {
        selectedProfile = resolved.profile;
        saveAnalysisProfileId(localStorage, resolved.profile.id);
      }

      const settings = engine.getState().settings;
      const patch: Partial<EngineSettings> = {};
      if (settings.threads !== resolved.threads) patch.threads = resolved.threads;
      if (settings.hashMb !== resolved.hashMb) patch.hashMb = resolved.hashMb;
      if (Object.keys(patch).length > 0) {
        for (const [key, value] of Object.entries(patch)) {
          saveEngineSetting(localStorage, key as keyof EngineSettings, value as number);
        }
        engine.setSettings(patch);
        settingsChanged = true;
      }
    } catch (error) {
      if (request !== engineSelectionSeq) return;
      if (liveEnabled || selectedProfile?.engineId === def.id) selectedProfile = undefined;
      console.warn('Falling back to the registry engine for game analysis', error);
    }
  }

  // Live analysis runs on the board engine, so the analysis selection follows.
  if (liveEnabled) {
    analysisEngineId = def.id;
    gameAnalysisView?.setEngineId(def.id);
    if (
      previousAnalysisEngineId !== def.id ||
      previousAnalysisProfileId !== sessionProfile().id
    ) {
      selectedAnalysisId = undefined;
      displayAnalysisProfile = undefined;
      resetAnalysisSession();
    }
  }

  if (!pipelineRunning && settingsChanged) analyseCurrent(true);
  refreshAnalyzeAvailability();
};

const loadProfiles = async (): Promise<void> => {
  if (profileLoading) return;
  profileLoading = true;
  try {
    await ensurePersistentProfile();
    const listed = await engineProfileRepository.listSelectable();
    profiles = listed.sort(
      (a, b) =>
        a.engineName.localeCompare(b.engineName) ||
        (a.engineVersion ?? '').localeCompare(b.engineVersion ?? '') ||
        a.id.localeCompare(b.id),
    );
  } catch (error) {
    profiles = [];
    console.error('Could not load engine profiles', error);
  } finally {
    profileLoading = false;
  }

  const settings = engine.getState().settings;
  const selectedId = ENGINE_REGISTRY.some(item => item.id === settings.engineId)
    ? settings.engineId
    : ENGINE_REGISTRY[0]?.id;
  if (!selectedId) {
    selectedProfile = undefined;
    selectedAnalysisId = undefined;
    displayAnalysisProfile = undefined;
    refreshAnalyzeAvailability();
    resetAnalysisSession();
    return;
  }
  const selectedDef = ENGINE_REGISTRY.find(item => item.id === selectedId);
  if (selectedDef) selectAnalysisEngine(selectedDef);
  await selectEngine(selectedId);
};

let configuredEngines: EngineConfig[] = [];

/** Latest hardware facts from `system_info`; preliminary until it resolves.
 *  The engine configuration window reads this through its handler so spin
 *  ranges can be capped at what this machine actually has. */
let currentSystemLimits: SystemLimits = PRELIMINARY_LIMITS;

/** Actual announced names behind the quick-setting bindings, refreshed from
 *  the selected engine's schema. Defaults are the common spellings so slider
 *  persistence works even before the first refresh. */
let quickOptionNames: { threads: string; hash: string; multiPv: string | null } = {
  threads: 'Threads',
  hash: 'Hash',
  multiPv: null,
};

/** Remember which option currently backs the Hash slider so a reload validates
 *  the stored value against the right range (Lc0's RamLimitMb allows 0 and
 *  values above Stockfish's 2048 MB ceiling). */
const rememberHashOptionName = (name: string): void => {
  localStorage.setItem(LS_KEYS.hashOption, name);
};
let quickPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingQuickValues: Record<string, string> = {};

const configuredEngineLabel = (engine: EngineConfig): string =>
  engine.detectedVersion
    ? `${engine.displayName} ${engine.detectedVersion}`
    : `${engine.displayName} (version unknown)`;

/** Load the user-managed engine list and splice it into the shared registry.
 *  A persisted configured selection that no longer exists falls back to the
 *  built-in default rather than leaving analysis pointed at nothing. */
const refreshConfiguredEngines = async (): Promise<void> => {
  try {
    configuredEngines = await engineConfigRepository.list();
  } catch (error) {
    console.error('Could not load configured engines', error);
    return;
  }
  setConfiguredEngines(
    configuredEngines.map(engine => ({
      id: engine.id,
      label: configuredEngineLabel(engine),
      executablePath: engine.executablePath,
      detectedVersion: engine.detectedVersion,
    })),
  );
  panel.refreshEngines();
  gameAnalysisView?.refreshEngines();
  void settingsView?.refreshEngines();

  // A removed analysis engine must not stay selected (or labelled): fall
  // back to the board engine, or to the first remaining engine.
  if (analysisEngineId && !ENGINE_REGISTRY.some(def => def.id === analysisEngineId)) {
    const fallback =
      ENGINE_REGISTRY.find(def => def.id === engine.getState().settings.engineId) ??
      ENGINE_REGISTRY[0];
    if (fallback) adoptAnalysisEngine(fallback);
    else analysisEngineId = '';
  }

  // An edited executable path creates a new profile identity. Old profiles
  // stay in storage for their saved analyses, but they must not remain
  // selected for the newly configured executable.
  const analysisDef = ENGINE_REGISTRY.find(def => def.id === analysisEngineId);
  if (analysisDef && selectedProfile && !profileMatchesEngine(selectedProfile, analysisDef)) {
    selectedProfile = profileCandidateFor(analysisDef);
    if (selectedProfile) saveAnalysisProfileId(localStorage, selectedProfile.id);
  }

  const current = engine.getState().settings.engineId;
  if (ENGINE_REGISTRY.some(def => def.id === current)) {
    // Re-select even when the id is unchanged: an edited executable path must
    // be pushed to the backend and the analysis profile re-resolved.
    await selectEngine(current);
  } else {
    // The stored selection no longer exists (or none was ever configured).
    // Fall back to the first configured engine; when there is none, clear the
    // selection so nothing points at a phantom built-in.
    const next = ENGINE_REGISTRY[0]?.id;
    if (next) {
      await selectEngine(next);
    } else {
      if (current) {
        saveEngineSetting(localStorage, 'engineId', '');
        engine.setSettings({ engineId: '' });
      }
      if (engine.getState().enabled) engine.disable();
      gameAnalysisView?.setEngineId('');
      panel.update(engine.getState(), app?.orientation ?? 'white');
      refreshAnalyzeAvailability();
      selectedAnalysisId = undefined;
      displayAnalysisProfile = undefined;
      resetAnalysisSession();
      return;
    }
  }
  // Register/refresh the now-selected executable's profile right away so a
  // path edit has a valid identity before the next game analysis starts.
  const refreshed = await ensurePersistentProfile();
  if (refreshed) adoptUpdatedProfile(refreshed);
};

void onAnalysisEvent(event => {
  if (!activeAnalysisGameId || event.gameId !== activeAnalysisGameId) return;
  if (event.engineProfileId !== activeAnalysisProfileId) return;
  switch (event.kind) {
    case 'analysis-started':
      gameAnalysisView?.setRunning(true);
      gameAnalysisView?.setProgress(0, event.totalPositions);
      break;
    case 'position-started':
      currentHistory.setRunning(event.positionKey, true, event.engineProfileId);
      renderUnified();
      break;
    case 'evaluation-updated': {
      const evaluation = event.evaluation;
      currentHistory.mergePersisted([
        {
          id: evaluation.checkpointId,
          analysisId: event.analysisId,
          evaluationId: '',
          gameId: event.gameId,
          engineProfileId: event.engineProfileId,
          positionKey: event.positionKey,
          cp: evaluation.cp,
          mate: evaluation.mate,
          perspective: 'white',
          depth: evaluation.depth,
          selDepth: evaluation.selDepth,
          nodes: evaluation.nodes,
          timeMs: evaluation.timeMs,
          multipv: evaluation.multipv,
          pv: evaluation.pv,
          searchCompleted: evaluation.searchCompleted,
          acceptance: evaluation.acceptance,
          acceptanceReason: null,
          isLatest: true,
          isAccepted: evaluation.isAccepted,
          createdAt: Date.now(),
        },
      ]);
      recordWorkingEvaluation(event);
      currentHistory.setRunning(event.positionKey, false, event.engineProfileId);
      renderUnified();
      break;
    }
    case 'position-completed':
      currentHistory.setRunning(event.positionKey, false, event.engineProfileId);
      renderUnified();
      break;
    case 'progress-updated':
      gameAnalysisView?.setProgress(event.completed, event.total);
      break;
    case 'analysis-completed':
    case 'analysis-cancelled':
    case 'analysis-failed':
      gameAnalysisView?.setRunning(false);
      break;
  }
}).catch(error => console.error('Could not subscribe to analysis events', error));

explorerView = initExplorerView(explorerEl, {
  filterRoot: explorerFiltersEl,
  // Clicking an explorer move plays it on the analysis board; the resulting
  // jump re-anchors the explorer via redraw().
  onAnalyze: ucis => app.playUciList(ucis),
  onMovesChanged: (fen, moves) => {
    explorerArrowFen = fen;
    explorerArrowMoves = moves;
    syncArrows();
  },
  onOpenGame: gameId => void openImportedGame(gameId),
});

// Disable the browser's native file-picker path for PGN: the hidden input is
// triggered explicitly from the nav menu, then the chosen file replaces the
// analysis session exactly like an imported game would.
const closeNavMenus = (): void => {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>('.nav-menu[open]')) {
    menu.open = false;
  }
};

const leaveForLoad = async (): Promise<boolean> => {
  if (!(await leaveStudy(false))) return false;
  errorEl.textContent = '';
  return true;
};

const setFen = (fen: string): boolean => {
  const escaped = fen.replace(/"/g, '\\"');
  return app.setPgn(`[FEN "${escaped}"]\n[SetUp "1"]\n\n*`);
};

/** Board editor → Analyze: keep the editor session intact and load the FEN
 *  into the chosen Analysis page. */
async function analyzeEditorFen(fen: string, pageId: string): Promise<void> {
  if (!(await leaveStudy(false))) return;
  errorEl.textContent = '';
  await showView('analysis');
  pagesController?.select(pageId);
  currentGameId = undefined;
  if (!setFen(fen)) return;
  redraw();
  syncGameHeaderOnLoad();
}

/** Board editor → Save Position: the same Positions library used by the
 *  analysis Save action, with no move tree attached. */
async function saveEditorPosition(fen: string): Promise<void> {
  const position = await saveFenPosition(fen, library, {
    onError: message => {
      errorEl.textContent = message;
    },
  });
  if (position) showAppMessage('Position saved to the library.', 'ok');
}

document.querySelector('.nav-pgn-import')!.addEventListener('click', () => {
  closeNavMenus();
  void (async () => {
    const text = await pgnLoadDialog();
    if (!text || !(await leaveForLoad())) return;
    try {
      currentGameId = undefined;
      if (app.setPgn(text)) {
        redraw();
        syncGameHeaderOnLoad();
      }
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
    }
  })();
});

document.querySelector('.nav-pgn-export')!.addEventListener('click', () => {
  closeNavMenus();
  void textExportDialog('Export PGN', app.exportPgn(), 'knightmare.pgn', true);
});

document.querySelector('.nav-fen-import')!.addEventListener('click', () => {
  closeNavMenus();
  void (async () => {
    const fen = await textImportDialog(
      'Import FEN',
      'FEN',
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      'Load FEN',
    );
    if (!fen || !(await leaveForLoad())) return;
    currentGameId = undefined;
    if (setFen(fen)) {
      redraw();
      syncGameHeaderOnLoad();
    }
  })();
});

document.querySelector('.nav-fen-export')!.addEventListener('click', () => {
  closeNavMenus();
  void textExportDialog('Export FEN', app.node.fen, 'position.fen');
});

document.addEventListener('pointerdown', event => {
  const target = event.target as Element | null;
  if (target?.closest('.nav-menu')) return;
  closeNavMenus();
});

// View switching: the nav's data-view items swap the sibling <main>
// panels and retitle the document; showing the library, games, or players
// refreshes their data from the local database. Opening a position from
// the library routes through the shared openSavedPosition helper so the
// analysis session is restored exactly like a PGN load (engine included,
// via redraw's position-change detection) and nothing else is touched.
const rememberPreStudy = (): void => {
  preStudy = {
    pgn: app.exportPgn(),
    path: app.path,
    orientation: app.orientation,
    ...(currentGameId ? { gameId: currentGameId } : {}),
  };
  currentGameId = undefined;
};

const restorePreStudy = (): void => {
  if (!preStudy) return;
  const saved = preStudy;
  preStudy = null;
  currentGameId = saved.gameId;
  if (app.setPgn(saved.pgn)) {
    app.orientation = saved.orientation;
    app.jump(saved.path);
    redraw();
    syncGameHeaderOnLoad();
  }
};

const closeStudy = (restore: boolean): void => {
  studyEditor?.close();
  explorerView?.setStudyMode(false);
  saveBtn.textContent = 'Save';
  if (restore) restorePreStudy();
};

/** Confirm leaving the study editor, then close it (optionally restoring the
 * analysis session that was open before). */
const leaveStudy = async (restore: boolean): Promise<boolean> => {
  if (!studyEditor?.currentStudy()) return true;
  if (!(await studyEditor.confirmDiscard())) return false;
  closeStudy(restore);
  return true;
};

/** Reset the board to the starting position with an empty move tree and a
 *  fresh analysis session. Moves and annotations are only discarded after the
 *  user confirms. */
const startNewGame = async (): Promise<void> => {
  if (studyEditor?.currentStudy()) {
    if (!(await leaveStudy(false))) return;
  } else if (app?.dirty) {
    const ok = await confirmDialog(
      'The current moves and analysis have unsaved changes. Start a new game and discard them?',
      'New game',
    );
    if (!ok) return;
  }
  errorEl.textContent = '';
  currentGameId = undefined;
  currentUnsavedSessionId = undefined;
  selectedAnalysisId = undefined;
  displayAnalysisProfile = undefined;
  workingAnalysis.clear();
  if (!app?.setPgn('*')) return;
  // A new game starts from a clean analysis view: no inherited library
  // filter, no filtered-game list and no explorer line/results.
  void explorerView?.reset();
  redraw();
  syncGameHeaderOnLoad();
  saveBtn.textContent = 'Save';
};

newGameBtn.addEventListener('click', () => {
  void startNewGame();
});

const openStudy = async (studyId: string): Promise<void> => {
  const hadStudy = !!studyEditor?.currentStudy();
  if (!(await leaveStudy(false))) return;
  errorEl.textContent = '';
  await showView('analysis', true);
  const studyPage = pagesController?.pageByNameOrId('study');
  if (studyPage) pagesController?.select(studyPage.id);
  if (!hadStudy) rememberPreStudy();
  const opened = await studyEditor!.open(studyId);
  if (!opened) {
    if (!hadStudy) restorePreStudy();
    return;
  }
  explorerView?.setStudyMode(true);
  saveBtn.textContent = 'Save study';
  redraw();
};

// View switching: the nav's data-view items swap the sibling <main>
// panels and retitle the document; showing the library, games, or players
// refreshes their data from the local database. Opening a position from
// the library routes through the shared openSavedPosition helper so the
// analysis session is restored exactly like a PGN load (engine included,
// via redraw's position-change detection) and nothing else is touched.
const showView = async (view: string, keepStudy = false, pageId?: string): Promise<void> => {
  if (layoutEditor?.isOpen && view !== 'settings') return;
  const inLibrary = view === 'library';
  const inGames = view === 'games';
  const inPlayers = view === 'players';
  const inStatistics = view === 'statistics';
  const inStudies = view === 'study';
  const inSettings = view === 'settings';
  const inAnalysis =
    !inLibrary && !inGames && !inPlayers && !inStatistics && !inStudies && !inSettings;
  document.body.dataset.view = inAnalysis ? 'analysis' : inSettings ? 'settings' : 'library';
  // Programmatic navigation (e.g. opening a game from Library or Players)
  // must move the top-navigation highlight too, not only the visible panel.
  navController?.setActive(view, pageId);
  if (!inAnalysis && !keepStudy && studyEditor?.currentStudy()) {
    if (!(await leaveStudy(true))) return;
  }
  analysisEl.hidden = !inAnalysis;
  libraryEl.hidden = !inLibrary;
  gamesEl.hidden = !inGames;
  playersEl.hidden = !inPlayers;
  statisticsEl.hidden = !inStatistics;
  studiesEl.hidden = !inStudies;
  settingsEl.hidden = !inSettings;
  document.title = inSettings
    ? 'Settings • Knightmare'
    : inStudies
      ? 'Studies • Knightmare'
      : inPlayers
        ? 'Players • Knightmare'
        : inStatistics
          ? 'Statistics • Knightmare'
          : inGames
          ? 'Games • Knightmare'
          : inLibrary
            ? 'Library • Knightmare'
            : 'Knightmare';
  if (inLibrary) void libraryView.refresh();
  if (inGames) void gamesView.refresh();
  if (inPlayers) void playersView.refresh();
  if (inStatistics) {
    statisticsView.setPage(pageId === 'metrics' ? 'metrics' : 'dashboard');
    void statisticsView.refresh();
  }
  if (inStudies) void studiesView?.refresh();
  if (inSettings) settingsView?.updateTemplates();
  // Analysis always lands on the requested page, or the permanent analysis
  // page. Opening a study selects the Study page immediately after.
  if (inAnalysis && pagesController) {
    const requested = pageId ? pagesController.pageByNameOrId(pageId) : undefined;
    pagesController.select(requested?.id ?? pagesController.defaultPageId);
  }
  // Returning to the board refreshes the aggregate so games imported or
  // edited while another view was open are visible without a navigation.
  if (inAnalysis) void explorerView?.refresh();
};

const isGameCommentHeader = (key: string): boolean => {
  const lowered = key.toLowerCase();
  return lowered === 'comments' || lowered === 'comment';
};

/** Update/remove any `[comments "…"]` header already present in the session,
 *  inventing a `[Comments "…"]` header when the session carries a comment
 *  but the source PGN had none (manually added games) so exports include it. */
const syncGameCommentHeaders = (text: string): void => {
  const trimmed = text.trim();
  let seen = false;
  for (let index = app.headers.length - 1; index >= 0; index--) {
    const key = app.headers[index]![0];
    if (!isGameCommentHeader(key)) continue;
    seen = true;
    if (trimmed) app.headers[index] = [key, trimmed];
    else app.headers.splice(index, 1);
  }
  if (!seen && trimmed) app.headers.push(['Comments', trimmed]);
};

const gameCommentHeaderPatch = (text: string): Record<string, string | null> => {
  const patch: Record<string, string | null> = {};
  for (const [key] of app.headers) {
    if (isGameCommentHeader(key)) patch[key] = text.trim() || null;
  }
  // A manually added game starts without a comment header; invent one so
  // the stored (and exported) PGN carries `[Comments "…"]` like an
  // imported header-style game does.
  if (Object.keys(patch).length === 0 && text.trim()) patch.Comments = text.trim();
  return patch;
};

/**
 * Open an imported game on the analysis board. The library row is
 * metadata-only, so the full PGN is fetched here — then the session loads
 * it exactly like a PGN paste. Read-only: nothing is written back, and the
 * explicit Save position action is the only way to store a position.
 */
const openImportedGame = async (gameId: string): Promise<void> => {
  if (!(await leaveStudy(false))) return;
  errorEl.textContent = '';
  try {
    const game = await library.getGame(gameId);
    await showView('analysis');
    const previousGameId = currentGameId;
    currentGameId = gameId;
    if (app.setPgn(game.pgn)) {
      // Rows saved before comments were written into the PGN still carry a
      // stored game comment; surfaces it in the session so the save dialog
      // prefills it and the next export keeps it.
      const storedComment = game.comments?.trim();
      if (storedComment) {
        if (storedComment !== (gameCommentFromTree(app.tree.root, app.headers) ?? '')) {
          app.setGameComment(storedComment, { dirty: false });
        }
        syncGameCommentHeaders(storedComment);
      }
      // Imported games have no recorded orientation: White is the default.
      app.setOrientation(game.orientation === 'black' ? 'black' : 'white');
      redraw();
      syncGameHeaderOnLoad();
      void refreshCurrentParticipants();
    }
    else currentGameId = previousGameId;
  } catch (e) {
    errorEl.textContent = e instanceof Error ? e.message : String(e);
  }
};

const libraryView = initLibraryView(libraryEl, {
  onOpen: position => {
    void (async () => {
      if (!(await leaveStudy(false))) return;
      errorEl.textContent = '';
      await showView('analysis');
      currentGameId = undefined;
      if (openSavedPosition(app, position)) redraw();
    })();
  },
  onAddToStudy: position => void addSavedPositionToStudy(position),
});

const gamesView = initGamesView(gamesEl, {
  onOpen: gameId => void openImportedGame(gameId),
  onOpenGames: gameIds =>
    void (async () => {
      if (!(await leaveStudy(false))) return;
      if (gameIds.length === 1) {
        await openImportedGame(gameIds[0]);
      } else {
        await showView('analysis');
        currentGameId = undefined;
        // Several games share the explorer; there is no single active game, so
        // the header must not claim one from an earlier library game.
        renderGamePlayers(boardFrameEl, [], app.orientation);
      }
      await explorerView?.showGames(gameIds);
    })(),
});

const playersView = initPlayersView(playersEl, {
  // Same as opening one game from the library: load it into Analysis and
  // pin it in the explorer.
  onOpenGame: gameId =>
    void (async () => {
      await openImportedGame(gameId);
      await explorerView?.showGames([gameId]);
    })(),
  onChange: () => {
    void playersView.refresh();
    void gamesView.refresh();
  },
  accounts: {
    // The standalone manager needs the player list for its "add account"
    // form; the embedded panel is scoped to the open player.
    listPlayers: async () => {
      const result = await loadAllPlayers(library);
      return result.map(player => ({ id: player.id, name: player.name }));
    },
    onChange: () => {
      void playersView.refresh();
      void gamesView.refresh();
    },
  },
});

const statisticsView = initStatisticsView(statisticsEl);

studiesView = initStudiesView(studiesEl, { onOpen: studyId => void openStudy(studyId) });

// Tasks outlive views. There is no persistent bubble: a completed run only
// leaves a short-lived message in the shell status area, and the tree refresh
// happens once on a terminal state.
void listenSyncTasks(task => {
  if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
    if (task.status === 'completed') showAppMessage('Sync complete', 'ok');
    void gamesView.refresh();
  }
});

studyEditor = initStudyEditor(app, studyBarEl, {
  api: {
    ...library,
    updateStudyPosition: async input => {
      const updated = await library.updateStudyPosition(input);
      studyTheory.invalidate();
      refreshTheory();
      return updated;
    },
    deleteStudy: async id => {
      await library.deleteStudy(id);
      studyTheory.invalidate();
      refreshTheory();
    },
  },
  onError: msg => {
    errorEl.textContent = msg;
  },
  onExit: () => {
    closeStudy(true);
    void showView('study');
  },
});

async function addSavedPositionToStudy(position: Position): Promise<void> {
  try {
    const studies = await library.queryStudies({});
    const choice = await chooseStudyDialog(studies);
    if (!choice) return;
    if (choice === NEW_STUDY) {
      const values = await studyFormDialog({
        title: 'New study from position',
        saveLabel: 'Create',
        folders: scopedFolders(await library.listFolders(), STUDY_HIDDEN_FOLDERS),
        initial: { type: 'opening' },
      });
      if (!values) return;
      const created = await library.createStudy({
        title: values.title,
        description: values.description || null,
        studyType: values.type,
        folderId: values.folderId,
        positionName: position.name,
        fen: position.fen,
        treePgn: position.treePgn,
      });
      await studiesView?.refresh();
      studyTheory.invalidate();
      refreshTheory();
      void openStudy(created.id);
      return;
    }
    if (studyEditor?.currentStudy()?.id === choice) {
      await studyEditor.addSavedPosition(choice, position);
    } else {
      await library.addStudyPosition({
        studyId: choice,
        savedPositionId: position.id,
        name: position.name,
        description: position.description,
        fen: position.fen,
        treePgn: position.treePgn,
      });
    }
    await studiesView?.refresh();
    studyTheory.invalidate();
    refreshTheory();
  } catch (e) {
    errorEl.textContent = e instanceof Error ? e.message : String(e);
  }
}

// -------------------------------------------------------------- settings
// Settings → Board/Display/Gameplay/Sound/Other. Every change is persisted
// under its own key and repainted immediately; nothing reloads the page or
// re-creates the board.

const syncPreferences = (): void => {
  applyPreferences(preferences);
  setSoundPreferences({
    enabled: preferences.soundEnabled,
    masterVolume: preferences.soundVolume,
    volumes: preferences.soundVolumes,
    custom: preferences.soundCustom,
  });
  app.setBoardOptions(boardOptions(preferences));
  panel.setShowEvaluatedNodes(preferences.showEvalNodes);
  setEvalDecimals(preferences.twoDecimalEval ? 2 : 1);
  settingsView?.update(preferences);
};

const updatePreference = (patch: Partial<AppPreferences>): void => {
  preferences = { ...preferences, ...patch };
  for (const key of Object.keys(patch) as Array<keyof AppPreferences>) {
    savePreference(localStorage, key, preferences[key]);
  }
  syncPreferences();
};

/** Enter/leave full-screen through the desktop window API when available,
 *  falling back to the browser Fullscreen API. Reports the settled state back
 *  so the checkbox never claims something the platform refused. */
const setFullscreen = async (on: boolean): Promise<void> => {
  let settled = on;
  let handled = false;

  if (hasTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      await win.setFullscreen(on);
      settled = await win.isFullscreen();
      handled = true;
    } catch {
      // The window API is unavailable (or the capability is missing); try
      // the browser API below rather than leaving the checkbox stuck.
    }
  }

  if (!handled) {
    try {
      if (on) {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
      settled = Boolean(document.fullscreenElement);
      handled = true;
    } catch {
      settled = Boolean(document.fullscreenElement);
    }
  }

  if (!handled) {
    errorEl.textContent = 'Full-screen is not available in this window.';
  }
  updatePreference({ fullscreen: settled });
};

document.addEventListener('fullscreenchange', () => {
  const actual = Boolean(document.fullscreenElement);
  if (preferences.fullscreen !== actual) updatePreference({ fullscreen: actual });
});

/** Open the native executable picker through the backend.
 *
 * Both transports expose `engine_browse`: the Tauri IPC handler and the web
 * bridge call the same Rust command, which owns the dialog plugin. A null
 * result means the user cancelled; a rejected promise means the picker could
 * not be opened, so callers can tell the two apart. */
const pickEngineExecutable = (): Promise<string | null> => engineConfigRepository.browse();

/** Discover the option schema for a configured engine.
 *
 * The selected engine shares the live analysis process (fast, and exactly what
 * is running); any other engine is probed standalone so reading its options can
 * never disturb analysis. If the live process turns out not to be the expected
 * executable, fall back to a probe rather than attributing another engine's
 * options to this one. */
const discoverEngineOptions = async (engineDef: EngineConfig): Promise<EngineOptionSchema> => {
  const savedPromise = engineConfigRepository
    .getOptions(engineDef.id)
    .then(list => Object.fromEntries(list.map(value => [value.name, value.value])))
    .catch(() => ({} as Record<string, string>));
  const selected =
    engine.getState().settings.engineId === `${CONFIGURED_ENGINE_PREFIX}${engineDef.id}`;
  if (selected) {
    const live = await engineConfigRepository.options(engineDef.executablePath);
    if (live.pathMatches) {
      return {
        path: live.path,
        name: live.name,
        author: live.author,
        version: live.version,
        options: live.options,
        savedValues: await savedPromise,
        activeValues: live.active ?? {},
      };
    }
  }
  const probe = await engineConfigRepository.probe(engineDef.executablePath);
  return {
    path: engineDef.executablePath,
    name: probe.name,
    author: probe.author,
    version: probe.version,
    options: probe.options,
    savedValues: await savedPromise,
    activeValues: {},
  };
};

/** The configured engine record for the current selection, if any. */
const selectedConfiguredEngine = (): EngineConfig | undefined => {
  const id = engine.getState().settings.engineId;
  if (!id.startsWith(CONFIGURED_ENGINE_PREFIX)) return undefined;
  const dbId = id.slice(CONFIGURED_ENGINE_PREFIX.length);
  return configuredEngines.find(candidate => candidate.id === dbId);
};

/**
 * Refresh the analysis popover's dynamic quick settings from the selected
 * engine's schema (same capped ranges and saved/active values as the
 * extensive window). Unsupported definitions are omitted by the resolver;
 * the Threads/Hash slider rows follow alias support.
 */
const refreshQuickSettings = async (): Promise<boolean> => {
  const engineDef = selectedConfiguredEngine();
  if (!engineDef || !panel) {
    quickOptionNames = { threads: 'Threads', hash: 'Hash', multiPv: null };
    panel?.setQuickSettings([], { threads: true, hash: true });
    return false;
  }
  try {
    const schema = await discoverEngineOptions(engineDef);
    const resolved = resolveQuickSettings(schema, currentSystemLimits);
    quickOptionNames = {
      threads: resolved.threadsOptionName ?? 'Threads',
      hash: resolved.hashOptionName ?? 'Hash',
      multiPv: resolved.multiPvOptionName,
    };
    rememberHashOptionName(quickOptionNames.hash);
    panel.setQuickSettings(resolved.entries, {
      threads: resolved.threadsSupported,
      hash: resolved.hashSupported,
    });
    return true;
  } catch {
    // Keep the previous rows; the next open retries.
    return false;
  }
};

/** Debounced single-entry configure for quick settings. The backend merges
 *  by name, so sending just the changed entries is enough — unsent saved
 *  values (including unavailable options) are retained there. */
const persistQuickSetting = (optionName: string, value: string): void => {
  pendingQuickValues[optionName] = value;
  if (quickPersistTimer) clearTimeout(quickPersistTimer);
  quickPersistTimer = setTimeout(() => {
    quickPersistTimer = null;
    const values = { ...pendingQuickValues };
    pendingQuickValues = {};
    const engineDef = selectedConfiguredEngine();
    if (!engineDef) return;
    void configureEngineOptions(engineDef, values, [], false).catch(() => undefined);
  }, 250);
};

/** Keep the analysis sliders in agreement with applied Threads/Hash/MultiPV
 *  after a successful configure: those three still travel as per-search
 *  arguments alongside the persisted configuration. Only options that were
 *  part of this configure request patch a slider (matched by alias, so a
 *  `HashSize` engine syncs too); unrelated changes leave sliders alone. */
const syncAnalysisSlidersFromActive = (
  active: Record<string, string>,
  configuredValues: Record<string, string>,
): void => {
  const normalize = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const activeByKey = new Map(Object.entries(active).map(([k, v]) => [normalize(k), v]));
  const configuredNameByKey = new Map(
    Object.keys(configuredValues).map(name => [normalize(name), name]),
  );
  const configuredKeys = new Set(configuredNameByKey.keys());
  const pick = (
    aliases: string[],
  ): { key: string; name: string; value: string } | undefined => {
    for (const alias of aliases) {
      const key = normalize(alias);
      if (configuredKeys.has(key)) {
        const value = activeByKey.get(key);
        if (value !== undefined) {
          return { key, name: configuredNameByKey.get(key) ?? alias, value };
        }
      }
    }
    return undefined;
  };
  const patch: Partial<EngineSettings> = {};
  const threadsRaw = pick(['Threads', 'ThreadCount', 'NumThreads', 'Cores', 'CpuCores']);
  const threads = threadsRaw !== undefined ? Number(threadsRaw.value) : NaN;
  if (Number.isInteger(threads)) {
    patch.threads = Math.min(Math.max(1, threads), threadsMax(currentSystemLimits));
  }
  const hashRaw = pick(['Hash', 'HashSize', 'HashMb', 'RamLimitMb', 'RamLimit']);
  const hash = hashRaw !== undefined ? Number(hashRaw.value) : NaN;
  if (Number.isInteger(hash) && hashRaw) {
    rememberHashOptionName(hashRaw.name);
    patch.hashMb = clampHashOptionValue(hashRaw.name, hash, currentSystemLimits);
  }
  const multipvRaw = pick(['MultiPV']);
  const multipv = multipvRaw !== undefined ? Number(multipvRaw.value) : NaN;
  if (Number.isInteger(multipv)) patch.multipleLines = Math.min(5, Math.max(1, multipv));
  if (Object.keys(patch).length > 0) {
    for (const [key, value] of Object.entries(patch)) {
      saveEngineSetting(localStorage, key as keyof EngineSettings, value as number);
    }
    engine.setSettings(patch);
    if (!pipelineRunning) analyseCurrent(true);
  }
  void refreshQuickSettings();
};

const configureEngineOptions = async (
  engineDef: EngineConfig,
  values: Record<string, string>,
  actions: string[],
  reset: boolean,
) => {
  const result = await engineConfigRepository.configureOptions({
    engineId: engineDef.id,
    expectedPath: engineDef.executablePath,
    values: Object.entries(values).map(([name, value]) => ({ name, value })),
    actions,
    reset,
  });
  if (result.applied) {
    syncAnalysisSlidersFromActive(result.active, values);
    // Resource tuning updates the same profile without clearing analysis;
    // evaluation-affecting options retain their own profile identity.
    refreshPersistedProfile();
  }
  return result;
};

settingsView = initSettingsView(
  settingsEl,
  {
    onChange: updatePreference,
    onFullscreen: on => void setFullscreen(on),
    onReset: () => {
      if (preferences.fullscreen) void setFullscreen(false);
      preferences = { ...DEFAULT_PREFERENCES };
      savePreferences(localStorage, preferences);
      syncPreferences();
    },
    templates: {
      getPages: () => pagesController?.pages ?? [],
      getDefaultPageId: () => pagesController?.defaultPageId ?? '',
      getCurrentPageId: () => pagesController?.currentPageId ?? '',
      create: kind => {
        void pagesController?.createTemplate(kind);
      },
      rename: id => pagesController?.renameTemplate(id) ?? Promise.resolve(),
      remove: id => pagesController?.deleteTemplate(id) ?? Promise.resolve(),
      move: (id, toIndex) => {
        pagesController?.reorderTemplate(id, toIndex);
      },
      editLayout: id => openLayoutEditor(id),
    },
    engines: {
      list: () => engineConfigRepository.list(),
      create: input => engineConfigRepository.create(input),
      update: input => engineConfigRepository.update(input),
      remove: id => engineConfigRepository.remove(id),
      test: path => engineConfigRepository.probe(path),
      options: engineDef => discoverEngineOptions(engineDef),
      configure: (engineDef, values, actions, reset) =>
        configureEngineOptions(engineDef, values, actions, reset),
      systemLimits: () => currentSystemLimits,
      browse: pickEngineExecutable,
      select: engineId => selectEngine(engineId),
      selectedEngineId: () => engine.getState().settings.engineId,
      onChanged: refreshConfiguredEngines,
    },
  },
  preferences,
);

app.setBoardOptions(boardOptions(preferences));
if (hasTauriRuntime() && preferences.fullscreen) void setFullscreen(true);

navController = initNav(document, {
  onSelect: (view, pageId) => void showView(view, false, pageId),
});

const flashSaveLabel = (): void => {
  saveBtn.textContent = 'Saved';
  window.setTimeout(() => {
    saveBtn.textContent = studyEditor?.currentStudy() ? 'Save study' : 'Save';
  }, 1500);
};


/** Give a built-in engine result a stable database identity at explicit save
 *  time. Normal startup already registers the selected built-in, so this is a
 *  safety net rather than a second registration per run. */
const registerBuiltinWorkingProfile = async (
  builtinId: string,
): Promise<EngineProfile | undefined> => {
  if (!isBuiltinEngineProfileId(builtinId)) return undefined;
  const engineId = builtinId.slice(BUILTIN_PROFILE_PREFIX.length);
  const def = ENGINE_REGISTRY.find(item => item.id === engineId);
  if (!def) return undefined;
  // A registered profile for this engine's current executable already owns
  // the identity; profiles left behind by an edited path do not.
  const existing = profiles.find(item => profileMatchesEngine(item, def));
  if (existing) return existing;
  const settings = engine.getState().settings;
  let registered: EngineProfile | undefined;
  if (settings.engineId === def.id) {
    // The engine in the process can be registered from its live identity.
    registered = await ensurePersistentProfile();
  } else {
    // Another engine is running now: register from the configured metadata
    // so a multi-profile save still has a real owner for every analysis.
    try {
      registered = await engineProfileRepository.register({
        engineId: def.id,
        engineName: def.label,
        engineVersion: def.detectedVersion ?? null,
        engineType: def.engineType,
        executableRef: def.executablePath ?? '',
        options: { threads: String(settings.threads), hash: String(settings.hashMb) },
        metadata: { builtin: true },
      });
    } catch (error) {
      console.warn('Could not register the analysis engine profile', def.id, error);
      return undefined;
    }
  }
  if (registered && !profiles.some(item => item.id === registered.id)) profiles.push(registered);
  return registered;
};

/** Remap pending built-in results to their registered identity before saving.
 *  Returns the built-in ids that could not be resolved (never silently
 *  persisted under an unknown profile) and the identity remap for display
 *  ownership updates after the save succeeds. */
const persistBuiltinWorkingProfiles = async (
  revisionKey: string,
): Promise<{ unresolved: string[]; remapped: Map<string, string> }> => {
  const unresolved: string[] = [];
  const remapped = new Map<string, string>();
  // Every engine an explicit save would keep must be remapped, including one
  // with only an interrupted Live snapshot: persisting a builtin id is
  // rejected by the backend ("engine profile not found").
  for (const builtinId of workingAnalysis
    .saveEngines(revisionKey)
    .filter(isBuiltinEngineProfileId)) {
    const profile = await registerBuiltinWorkingProfile(builtinId);
    if (!profile) {
      unresolved.push(builtinId);
      continue;
    }
    workingAnalysis.remapEngineProfile(revisionKey, builtinId, profile.id);
    remapped.set(builtinId, profile.id);
    const policy = analysisPolicies.get(builtinId);
    if (policy) analysisPolicies.set(profile.id, policy);
  }
  return { unresolved, remapped };
};

/** Reflect the saved metadata on the analysis board without reloading the
 *  game. An absent player removes its header, exactly like a fresh save. */
const applySavedGameHeaders = (values: GameSaveValues): void => {
  const set = (name: string, value: string | number | null): void => {
    const text = value === null || value === '' ? '' : String(value);
    const at = app.headers.findIndex(([key]) => key === name);
    if (!text) {
      if (at >= 0) app.headers.splice(at, 1);
      return;
    }
    if (at >= 0) app.headers[at] = [name, text];
    else app.headers.push([name, text]);
  };
  set('White', values.whiteName);
  set('Black', values.blackName);
  set('Result', values.result);
  set('Date', values.date);
  set('Event', values.event);
  set('WhiteElo', values.whiteElo);
  set('BlackElo', values.blackElo);
  syncGameCommentHeaders(values.comments);
};

const saveGameFromTree = async (): Promise<void> => {
  if (pipelineRunning) {
    errorEl.textContent = 'Cancel the running analysis before saving this game.';
    return;
  }
  const header = (name: string): string => app.headers.find(([key]) => key === name)?.[1] ?? '';
  const rating = (name: string): number | null => {
    const value = Number.parseInt(header(name), 10);
    return Number.isFinite(value) && value >= 1 && value <= 4000 ? value : null;
  };
  const tree = await library.libraryTree();
  const [knownPlayers, knownEvents] = await Promise.all([
    loadAllPlayers(library),
    library.listGameEvents(),
  ]);
  const values = await gameFormDialog(
    {
      // An unknown side starts empty; the dialog records it as Unknown.
      whiteName: header('White'),
      blackName: header('Black'),
      whiteElo: rating('WhiteElo'),
      blackElo: rating('BlackElo'),
      result: header('Result') || '*',
      date: header('Date') || '',
      event: header('Event') || '',
      comments: gameCommentFromTree(app.tree.root, app.headers) ?? '',
      providerId: null,
    },
    tree,
    knownPlayers.map(player => ({ id: player.id, name: player.name })),
    knownEvents,
  );
  if (!values) return;
  const mainline = mainlineFromTree(app.tree.root);
  // The opening is identified from the played moves and stored with the game
  // (ECO/Opening columns plus the half-move it was reached at).
  const opening = openingBook.identify(
    app.initialFen,
    mainline.moves.map(move => move.uci ?? ''),
  );
  // The dialog's Comments field is the game-level PGN comment: mirror it on
  // the root before exporting (so `{ … }` is emitted), and keep the [comments]
  // header in sync with the same value — inventing one when the loaded PGN
  // had none, so manually saved games export it too.
  app.setGameComment(values.comments);
  const pgn = withPgnHeaders(app.exportPgn(), {
    White: values.whiteName,
    Black: values.blackName,
    Result: values.result,
    Date: values.date,
    Event: values.event,
    ...(values.whiteElo ? { WhiteElo: String(values.whiteElo) } : {}),
    ...(values.blackElo ? { BlackElo: String(values.blackElo) } : {}),
    ...(opening ? { ECO: opening.eco, Opening: opening.name } : {}),
    OpeningPly: opening ? String(opening.ply) : null,
    ...gameCommentHeaderPatch(values.comments),
  });
  const revisionKey = revisionKeyOf(revisionFromMainline(mainline));
  const displayedProfile = displayProfile();
  const persistedBuiltins = await persistBuiltinWorkingProfiles(revisionKey);
  const input = buildOccurrenceSaveInput({
    gameId: currentGameId ?? null,
    game: {
      whiteName: values.whiteName,
      blackName: values.blackName,
      whiteElo: values.whiteElo,
      blackElo: values.blackElo,
      result: values.result,
      date: values.date || null,
      event: values.event || null,
      comments: values.comments || null,
      pgn,
    },
    providerId: values.providerId,
    collectionIds: values.collectionIds,
    // The board side the user played on is remembered with the game, so
    // reopening it restores the same view.
    orientation: app.orientation,
    mainline,
    overlay: workingAnalysis,
    defaultPolicy: currentPolicy,
    policies: analysisPolicies,
    label: 'Analysis',
  });
  if (persistedBuiltins.unresolved.length > 0) {
    input.analyses = (input.analyses ?? []).filter(
      analysis => !isBuiltinEngineProfileId(analysis.engineProfileId),
    );
    showAppMessage(
      'Some built-in engine results could not be registered and were not saved.',
      'error',
    );
  }
  const saved = await occurrenceAnalysisRepository.save(input);
  currentGameId = saved.game.id;
  // The tree and its analyses are now stored: the saved state is the new
  // baseline, so closing or starting a new game no longer warns.
  app.dirty = false;
  // Only engines actually included in the saved payload become persisted;
  // an unresolved built-in (filtered out above) must stay pending for retry.
  const savedProfileIds = new Set(
    (input.analyses ?? []).map(analysis => analysis.engineProfileId),
  );
  workingAnalysis.markRevisionPersisted(revisionKey, savedProfileIds);
  // Saving is not a reason to hide the analysis: keep the profile that owned
  // the displayed analysis on screen instead of falling back to the session
  // profile, which may be a different profile for the same engine (or no
  // analysis at all). A built-in identity follows its registered remap.
  const ownerProfileId = displayProfileIdAfterSave(
    displayedProfile.id,
    sessionProfile().id,
    persistedBuiltins.remapped,
  );
  const effectiveOwnerId =
    persistedBuiltins.remapped.get(displayedProfile.id) ?? displayedProfile.id;
  currentHistory.mergePersisted(
    workingAnalysis.displayCheckpoints(revisionKey, effectiveOwnerId),
  );
  displayAnalysisProfile =
    ownerProfileId === undefined
      ? undefined
      : ownerProfileId === displayedProfile.id
        ? displayedProfile
        : profiles.find(profile => profile.id === ownerProfileId) ??
          profileForAnalysis(ownerProfileId);
  selectedAnalysisId = undefined;
  applySavedGameHeaders(values);
  redraw();
  void refreshCurrentParticipants();
  flashSaveLabel();
  void gamesView.refresh();
};

const saveStudyFromTree = async (): Promise<void> => {
  const treePgn = studyTreePgn(app);
  if (!treePgn) {
    errorEl.textContent = 'Add a move or annotation before saving a study.';
    return;
  }
  const values = await studyFormDialog({
    title: 'New study from analysis',
    saveLabel: 'Create study',
    folders: scopedFolders(await library.listFolders(), STUDY_HIDDEN_FOLDERS),
    initial: { type: 'opening' },
  });
  if (!values) return;
  const created = await library.createStudy({
    title: values.title,
    description: values.description || null,
    studyType: values.type,
    folderId: values.folderId,
    positionName: values.title,
    fen: app.initialFen,
    treePgn,
  });
  await studiesView?.refresh();
  studyTheory.invalidate();
  refreshTheory();
  void openStudy(created.id);
};

saveBtn.addEventListener('click', () => {
  void (async () => {
    try {
      if (studyEditor?.currentStudy()) {
        if (await studyEditor.save()) flashSaveLabel();
        return;
      }
      const target = await chooseSaveTarget({ hasTree: app.tree.root.children.length > 0 });
      if (!target) return;
      errorEl.textContent = '';
      if (target === 'game') {
        await saveGameFromTree();
      } else if (target === 'study') {
        await saveStudyFromTree();
      } else {
        const position = await saveCurrentPosition(app, library, {
          onError: msg => {
            errorEl.textContent = msg;
          },
          fenOnly: true,
        });
        if (position) flashSaveLabel();
      }
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
    }
  })();
});

window.addEventListener('keydown', e => {
  // While the library, games, players, studies, or settings view is up the
  // board is hidden — arrow keys belong to their inputs (covered below) or
  // must not silently navigate/restart analysis of an invisible session.
  if (
    !libraryEl.hidden ||
    !gamesEl.hidden ||
    !playersEl.hidden ||
    !statisticsEl.hidden ||
    !studiesEl.hidden ||
    !settingsEl.hidden
  )
    return;
  // Never hijack keys while the user is typing in a form control — arrow
  // keys must move the caret/slider, not the board. (Sliders also use
  // arrows natively.) Ctrl+Z/Ctrl+Y keep their native text behaviour because
  // the editor shortcut hook is skipped for typing targets too.
  const target = e.target;
  const typing =
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable);
  // The Board editor owns the board shortcuts (pieces, undo/redo, flip,
  // Escape) and suppresses analysis navigation while it is the active page.
  if (pagesController?.isEditorPage) {
    if (!typing && editorPage?.handleKeydown(e)) {
      e.preventDefault();
    }
    return;
  }
  if (typing) return;
  // Ctrl+N is the keyboard form of the New game button, including its
  // unsaved-changes confirmation.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    void startNewGame();
    return;
  }
  // Ctrl/Cmd+S opens the same save window as the Save button (game, study or
  // position chooser depending on the session).
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveBtn.click();
    return;
  }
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
    case 'f':
      app.flip();
      panel.update(engine.getState(), app.orientation);
      syncGameHeader();
      // Player-side theory depends on which colour is at the bottom.
      syncArrows();
      break;
  }
});

// Closing the application always asks first; unsaved moves, annotations or
// study edits turn the prompt into an explicit warning. The native close
// request is always prevented while the dialog is open; confirming then
// destroys the window directly. Calling close() here would emit a second
// close-request event and depend on the OS path a second time.
const hasUnsavedChanges = (): boolean =>
  Boolean(app?.dirty || studyEditor?.isDirty() || layoutEditor?.isDirty);
let closePromptOpen = false;

const closeKnightmare = async (): Promise<void> => {
  if (closePromptOpen) return;
  closePromptOpen = true;
  try {
    const confirmed = await confirmDialog(
      hasUnsavedChanges()
        ? 'You have unsaved changes. Are you sure you want to close Knightmare?'
        : 'Are you sure you want to close Knightmare?',
      'Close',
    );
    if (!confirmed) return;
    if (hasTauriRuntime()) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().destroy();
    } else {
      window.close();
    }
  } finally {
    closePromptOpen = false;
  }
};

closeAppBtn.addEventListener('click', () => {
  void closeKnightmare();
});

// The window's own X button (and Alt+F4) must follow the same rule.
if (hasTauriRuntime()) {
  void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
    void getCurrentWindow().onCloseRequested(async event => {
      event.preventDefault();
      await closeKnightmare();
    });
  });
}

// Kill Stockfish on window teardown; the Rust ExitRequested hook is the
// belt-and-braces path if this async invoke never lands.
window.addEventListener('beforeunload', event => {
  if (hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = '';
  }
  engine.quit();
});

// Once the backend reports real hardware, rebind the threads/hash sliders to
// it and clamp anything the permissive preliminary limits let through (e.g. a
// 16-thread preference from another machine). A clamp that changes the search
// settings re-runs analysis so the engine picks up the corrected options.
const reconcileLimits = async (): Promise<void> => {
  let limits: SystemLimits;
  try {
    const info = await invoke<{
      logical_cpus: number;
      total_ram_mb: number;
      gpu_memory_mb: number | null;
    }>('system_info');
    limits = {
      logicalCpus: info.logical_cpus,
      totalRamMb: info.total_ram_mb,
      gpuMemoryMb: info.gpu_memory_mb ?? null,
    };
  } catch {
    return; // keep the preliminary limits
  }
  currentSystemLimits = limits;
  panel.applyLimits(limits);
  const quickResolved = await refreshQuickSettings();
  const s = engine.getState().settings;
  const patch: Partial<EngineSettings> = {};
  if (s.threads > threadsMax(limits)) patch.threads = threadsMax(limits);
  // A configured engine whose list has not loaded yet will restore its own
  // saved hash value (and clamp it against its real option) in selectEngine.
  const waitingForConfiguredEngine =
    s.engineId.startsWith(CONFIGURED_ENGINE_PREFIX) && !selectedConfiguredEngine();
  if (!waitingForConfiguredEngine && quickResolved) {
    if (isMemoryHashOptionName(quickOptionNames.hash)) {
      const clamped = clampHashOptionValue(quickOptionNames.hash, s.hashMb, limits);
      if (clamped !== s.hashMb) patch.hashMb = clamped;
    } else {
      const cap = hashCapMb(limits);
      if (!hashSliderValues(cap).includes(s.hashMb)) {
        // clamp down to the largest offered step at or below the stored value
        patch.hashMb = hashSliderValues(cap).filter(v => v <= s.hashMb).pop() ?? 16;
      }
    }
  }
  if (Object.keys(patch).length > 0) {
    for (const [key, value] of Object.entries(patch)) {
      saveEngineSetting(localStorage, key as keyof EngineSettings, value as number);
    }
    engine.setSettings(patch);
    if (!pipelineRunning) analyseCurrent(true);
  }
};

const startApp = async (): Promise<void> => {
  // Draw first: the board and every handler are live before anything waits
  // on the network, so the window is usable while startup finishes behind
  // it. (Until now the update check ran before the first redraw, leaving a
  // fully painted but inert window for up to its 5 s timeout.)
  void explorerView?.refresh();
  redraw();

  // Opening data is local and optional: identification stays empty until it
  // has loaded, and a missing file never blocks the app.
  void openingBook
    .load()
    .then(() => syncOpening())
    .catch(error => console.warn('Opening data unavailable', error));

  // The updater decision still precedes the engine launch programme below:
  // an accepted update restarts the app, and starting the engine first
  // could leave a duplicate process behind. The bridge gate holds every
  // engine-launching command (including a user toggling Live during the
  // check) until the decision settles; the check itself is invisible unless
  // an update needs a decision.
  const updateDecision = checkForUpdatesOnStartup();
  setEngineLaunchGate(updateDecision);
  try {
    await updateDecision;
  } finally {
    setEngineLaunchGate(null);
  }

  // Live analysis is an explicit opt-in and starts OFF on every launch. The
  // engine listener is attached before profiles load so no live events are lost.
  void engine.init().then(async () => {
    await refreshConfiguredEngines();
    await loadProfiles();
    refreshTheory();
    panel.update(engine.getState(), app.orientation);
    syncArrows();
  });

  void reconcileLimits();
};

void startApp();
