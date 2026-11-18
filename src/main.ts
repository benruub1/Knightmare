import '@lichess-org/chessground/assets/chessground.base.css';
import '@lichess-org/chessground/assets/chessground.brown.css';
import '@lichess-org/chessground/assets/chessground.cburnett.css';
import './app.css';

import { invoke, hasTauriRuntime } from './bridge';

import { App, type PromotionRequest } from './app';
import {
  combineArrowLayers,
  explorerArrows,
  openingTheoryArrows,
  DEFAULT_ARROW_LAYERS,
  type ArrowLayer,
  type ArrowLayerState,
} from './boardArrows';
import { engineArrows } from './engineArrows';
import { EngineClient, type ClientState, type EngineSettings } from './engineClient';
import {
  MistakeNavigator,
  type GraphPositionState,
  type Judgement,
} from './gameAnalysis';
import { EvalPanel } from './evalPanel';
import {
  initGameAnalysisView,
  type GameAnalysisView,
  type GraphSelection,
} from './gameAnalysisView';
import type { AnalysisPolicy } from './analysis/analysisPolicy';
import { createAnalysisPipeline } from './analysis/analysisPipeline';
import { onAnalysisEvent } from './analysis/analysisEvents';
import { DerivedGameAnalysisService, type DerivedAnalysis } from './analysis/derivedGameAnalysis';
import {
  EngineProfileResolver,
  TauriEngineIdentityClient,
  builtinEngineProfile,
  isBuiltinEngineProfileId,
} from './analysis/engineProfileResolver';
import {
  engineProfileRepository,
  type EngineProfile,
} from './analysis/engineProfileRepository';
import { analysisDatasetRepository } from './analysis/analysisDatasetRepository';
import {
  positionEvaluationRepository,
  type EvaluationCheckpoint,
} from './analysis/positionEvaluationRepository';
import { mainlineFromTree } from './analysis/gameAnalysisSource';
import { positionKeyFromFen } from './analysis/positionIdentity';
import {
  liveCheckpoint,
  UnifiedEvaluationHistory,
} from './analysis/evaluationHistory';
import { SessionAnalysisStore, isSessionGameId } from './analysis/sessionAnalysisStore';
import { transferSessionAnalysis } from './analysis/sessionTransfer';
import {
  sessionGameId,
  UnsavedSessionRegistry,
} from './analysis/unsavedSession';
import { initExplorerView, type ExplorerView } from './explorerView';
import { initStudiesView, type StudiesView } from './studiesView';
import { initStudyEditor, studyTreePgn, type StudyEditor } from './studyEditor';
import { NEW_STUDY, chooseStudyDialog, studyFormDialog } from './studyForm';
import { library, openSavedPosition, type ExplorerMove, type Position } from './libraryDb';
import { initGamesView } from './gamesView';
import { initLibraryView } from './libraryView';
import { renderMoveList } from './movelist';
import { initNav } from './nav';
import { initPlayersView } from './playersView';
import { openOnlineAccountsDialog } from './onlineAccountsView';
import { listenSyncTasks } from './onlineDb';
import { saveCurrentPosition } from './positionSave';
import { STUDY_HIDDEN_FOLDERS, scopedFolders } from './positionForm';
import { chooseSaveTarget, gameFormDialog } from './saveTree';
import { textExportDialog, textImportDialog } from './transferDialogs';
import {
  ENGINE_REGISTRY,
  LS_KEYS,
  DEFAULT_GAME_ANALYSIS_TIME_MS,
  loadAnalysisProfileId,
  loadAnalysisPanelOpen,
  loadEngineSettings,
  saveAnalysisPanelOpen,
  saveAnalysisProfileId,
  saveEngineSetting,
  hashCapMb,
  hashSliderValues,
  loadExpandedLines,
  saveExpandedLines,
  threadsMax,
  type SystemLimits,
} from './settings';
import { playMoveSound, setSoundPreferences } from './sound';
import { mainlineNodeList } from './tree/ops';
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
const movesEl = document.querySelector<HTMLElement>('.analyse__moves')!;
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
const studiesEl = document.querySelector<HTMLElement>('.studies')!;
const studyBarEl = document.querySelector<HTMLElement>('.study-bar')!;
const saveBtn = document.querySelector<HTMLButtonElement>('.save-position')!;
const libraryTabsEl = document.querySelector<HTMLElement>('.library-tabs')!;
const pgnFileEl = document.querySelector<HTMLInputElement>('.nav-pgn-file')!;
const settingsEl = document.querySelector<HTMLElement>('.settings')!;

// Preferences are loaded and painted before the board exists, so the very
// first frame already uses the chosen theme, pieces and notation.
let preferences: AppPreferences = loadPreferences(localStorage);
setSoundPreferences(preferences.soundEnabled, preferences.soundVolume);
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
let currentPolicy: AnalysisPolicy = {
  name: 'custom',
  requestedTimeMs: DEFAULT_GAME_ANALYSIS_TIME_MS,
};
let currentHistory = new UnifiedEvaluationHistory();
const mistakeNavigator = new MistakeNavigator();
let pipelineRunning = false;
const liveDatasets = new Map<string, Promise<string>>();
const sessionAnalysis = new SessionAnalysisStore();
const unsavedSessions = new UnsavedSessionRegistry();
let currentUnsavedSessionId: string | undefined;
let lastLiveKey: string | undefined;
let lastEngineState: ClientState | undefined;
const liveFens = new Map<string, string>();
const pendingLiveByGame = new Map<string, EvaluationCheckpoint[]>();
const derivedAnalysis = new DerivedGameAnalysisService();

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
const arrowLayers: ArrowLayerState = { ...DEFAULT_ARROW_LAYERS };
let explorerArrowFen = '';
let explorerArrowMoves: readonly ExplorerMove[] = [];

const syncArrows = (): void => {
  if (!app) return;
  const fen = app.node.fen;
  app.setEngineArrows(
    combineArrowLayers(
      arrowLayers,
      engineArrows(engine.getState(), fen),
      explorerArrowFen === fen ? explorerArrows(explorerArrowMoves) : [],
      openingTheoryArrows(),
    ),
  );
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

const stmOf = (fen: string): 'w' | 'b' => (fen.split(' ')[1] === 'b' ? 'b' : 'w');
const analysisPipeline = createAnalysisPipeline(engine, sessionAnalysis);

const builtinSessionProfile = (): EngineProfile => {
  const settings = engine.getState().settings;
  const def = ENGINE_REGISTRY.find(item => item.id === settings.engineId) ?? ENGINE_REGISTRY[0]!;
  return builtinEngineProfile(def, settings);
};

/** The engine that game analysis is currently using: a validated registered
 * profile when one matches the normal engine selection, otherwise the
 * registry-backed engine itself. */
const sessionProfile = (): EngineProfile => selectedProfile ?? builtinSessionProfile();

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
  const profile = sessionProfile();
  const derived = derivedAnalysis.calculate(
    mainline,
    profile,
    currentPolicy,
    currentHistory.visibleMap(),
    { includeProvisional: true },
  );
  const states = mainline.positions.map(position => ({
    ply: position.ply,
    state: currentHistory.state(position.positionKey, currentPolicy),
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

const loadSavedHistory = async (): Promise<void> => {
  const gameId = currentGameId;
  const profile = selectedProfile;
  if (!app || !gameId || !profile) return;
  const root = app.tree.root;
  const keys = [...new Set(mainlineFromTree(root).positions.map(position => position.positionKey))];
  if (keys.length === 0) return;
  try {
    const checkpoints = await positionEvaluationRepository.bestForGameBatch(
      gameId,
      profile.id,
      keys,
    );
    if (currentGameId !== gameId || selectedProfile?.id !== profile.id || app.tree.root !== root) {
      return;
    }
    currentHistory.mergePersisted(checkpoints);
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
  if (currentGameId && !isBuiltinEngineProfileId(sessionProfile().id)) {
    currentHistory = new UnifiedEvaluationHistory();
  } else {
    currentHistory = sessionAnalysis.historyFor(analysisTargetId());
  }
  renderUnified();
  refreshAnalyzeAvailability();
  void loadSavedHistory();
};

const persistLiveCheckpoint = async (
  checkpoint: EvaluationCheckpoint,
  gameId = currentGameId,
  profile = selectedProfile,
): Promise<void> => {
  if (!gameId || !profile) return;
  const fen = liveFens.get(checkpoint.positionKey);
  if (!fen) return;
  const key = `${gameId}|${profile.id}`;
  try {
    let dataset = liveDatasets.get(key);
    if (!dataset) {
      dataset = analysisDatasetRepository
        .create({
          gameId,
          engineProfileId: profile.id,
          policy: { name: 'custom' },
          label: 'Live analysis',
        })
        .then(created => created.id)
        .catch(error => {
          liveDatasets.delete(key);
          throw error;
        });
      liveDatasets.set(key, dataset);
    }
    const saved = await positionEvaluationRepository.saveCheckpoint({
      analysisId: await dataset,
      positionKey: checkpoint.positionKey,
      fen,
      cp: checkpoint.cp,
      mate: checkpoint.mate,
      depth: checkpoint.depth,
      selDepth: checkpoint.selDepth,
      nodes: checkpoint.nodes,
      timeMs: checkpoint.timeMs,
      multipv: checkpoint.multipv,
      pv: checkpoint.pv,
      searchCompleted: checkpoint.searchCompleted,
    });
    if (currentGameId === gameId && selectedProfile?.id === profile.id) {
      currentHistory.mergePersisted([saved]);
      renderUnified();
    }
  } catch (error) {
    console.error('Could not persist live evaluation', error);
  }
};

/** Persist the current RAM session into the existing M4 tables. Errors
 *  propagate so saveGameFromTree leaves the session intact. */
const promoteSessionAnalysis = async (
  targetGameId: string,
  profile: EngineProfile,
): Promise<number> => {
  const fenByKey = new Map<string, string>();
  for (const position of mainlineFromTree(app.tree.root).positions) {
    fenByKey.set(position.positionKey, position.fen);
  }
  for (const [key, fen] of liveFens) {
    if (!fenByKey.has(key)) fenByKey.set(key, fen);
  }
  return transferSessionAnalysis(sessionAnalysis, {
    sourceGameId: analysisTargetId(),
    targetGameId,
    profile,
    fenByKey,
    datasets: analysisDatasetRepository,
    evaluations: positionEvaluationRepository,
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
  const checkpoint = liveCheckpoint({
    gameId: analysisTargetId(),
    engineProfileId: sessionProfile().id,
    positionKey,
    fen: state.fen,
    cp,
    mate,
    depth: state.eval.depth,
    nodes: state.eval.nodes,
    timeMs: state.eval.millis,
    pv: pv.moves,
  });
  liveFens.set(positionKey, state.fen);
  currentHistory.recordLive(checkpoint);
  if (currentGameId && selectedProfile) void persistLiveCheckpoint(checkpoint);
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
  liveFens.set(positionKey, state.fen);
  currentHistory.recordProvisional(
    liveCheckpoint({
      gameId: analysisTargetId(),
      engineProfileId: sessionProfile().id,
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

  if (currentKey && lastLiveKey && currentKey !== lastLiveKey) {
    currentHistory.setRunning(lastLiveKey, false);
  }
  if (currentKey) {
    const running = state.status === 'computing' || state.status === 'starting';
    currentHistory.setRunning(currentKey, running);
    if (running) {
      lastLiveKey = currentKey;
      if (recordLiveProvisional(state)) renderUnified();
    } else if (lastLiveKey === currentKey) {
      lastLiveKey = undefined;
      renderUnified();
    }
  } else if (lastLiveKey) {
    currentHistory.setRunning(lastLiveKey, false);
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
  if (state.status === 'computing' || state.status === 'starting') {
    currentHistory.setRunning(positionKey, true);
    lastLiveKey = positionKey;
    if (recordLiveProvisional(state)) renderUnified();
  } else {
    currentHistory.setRunning(positionKey, false);
    lastLiveKey = undefined;
    recordLiveCompletion(state);
  }
};

const finishGameAnalysis = async (errorText?: string): Promise<void> => {
  pipelineRunning = false;
  gameAnalysisView?.setRunning(false);
  if (errorText) errorEl.textContent = errorText;
  await loadSavedHistory();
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

const startGameAnalysis = (movetimeMs: number): void => {
  currentPolicy = policyForTime(movetimeMs);
  if (!app || pipelineRunning) return;
  if (!hasMoveTree()) {
    errorEl.textContent = 'Play or import a game before running full-game analysis.';
    renderUnified();
    return;
  }
  const profile = sessionProfile();
  const policy = currentPolicy;
  const mainline = mainlineFromTree(app.tree.root);
  const gameId = analysisTargetId(profile);
  if (isSessionGameId(gameId)) {
    currentHistory = sessionAnalysis.historyFor(gameId);
  }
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
    if (!pipelineRunning) analyseCurrent(true);
  },
  onPvClick(ucis) {
    // Like lila: play the clicked PV line onto the main board and into the
    // move tree; the jump at the end re-analyses the new position.
    app.playUciList(ucis);
  },
  onLinesWrap(lines) {
    // Wrap-toggle state: the panel owns the live set; persist it so an
    // expanded line stays expanded across engine re-renders and restarts.
    saveExpandedLines(localStorage, lines);
  },
});

// PV lines start collapsed to one ellipsised row; restore which lines the
// user previously expanded (ceval.expanded-lines).
panel.setExpandedLines(loadExpandedLines(localStorage));

const redraw = (): void => {
  // during the App constructor, onJump can fire before the assignment below
  if (!app) return;
  if (analysisRoot !== app.tree.root) {
    analysisRoot = app.tree.root;
    mistakeNavigator.reset();
    if (pipelineRunning) cancelGameAnalysis();
    resetAnalysisSession();
  }
  const unified = unifiedAnalysis();
  renderMoveList(movesEl, app, unified.derived.result);
  if (
    lastPath !== undefined &&
    app.path.length > lastPath.length &&
    app.path.startsWith(lastPath) &&
    app.path.length === lastPath.length + app.node.id.length
  ) {
    playMoveSound(app.node.san!);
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
  onJumpPly: jumpToMainlinePly,
  onAnalyze: startGameAnalysis,
  onCancel: cancelGameAnalysis,
  onTimeChange: movetimeMs => {
    currentPolicy = policyForTime(movetimeMs);
    renderUnified();
  },
  onLiveChange: enabled => setLiveEnabled(enabled),
  onNavigateMistake: (judgement, color) => navigateToMistake(judgement, color),
});
renderUnified();

const profileResolver = new EngineProfileResolver(
  engineProfileRepository,
  new TauriEngineIdentityClient(),
);
let profileLoading = false;
let engineSelectionSeq = 0;

const selectEngine = async (engineId: string): Promise<void> => {
  const def = ENGINE_REGISTRY.find(item => item.id === engineId);
  if (!def) {
    gameAnalysisView?.setEngineId(engine.getState().settings.engineId);
    return;
  }
  if (pipelineRunning) {
    errorEl.textContent = 'Cancel the running analysis before switching engines.';
    gameAnalysisView?.setEngineId(engine.getState().settings.engineId);
    panel.update(engine.getState(), app?.orientation ?? 'white');
    return;
  }
  const request = ++engineSelectionSeq;
  const previousId = sessionProfile().id;
  const initialSettings = engine.getState().settings;
  let settingsChanged = false;
  errorEl.textContent = '';

  if (initialSettings.engineId !== def.id) {
    saveEngineSetting(localStorage, 'engineId', def.id);
    engine.setSettings({ engineId: def.id });
    settingsChanged = true;
  }
  gameAnalysisView?.setEngineId(def.id);

  const candidates = profiles.filter(item => item.engineId === def.id);
  const fallbacks =
    def.engineType === 'custom'
      ? []
      : profiles.filter(
          item => item.engineId !== def.id && item.engineType === def.engineType,
        );
  const storedId = loadAnalysisProfileId(localStorage);
  const candidate =
    candidates.find(item => item.id === storedId) ??
    fallbacks.find(item => item.id === storedId) ??
    candidates[0] ??
    fallbacks[0];

  if (candidate) {
    try {
      const resolved = await profileResolver.resolve(candidate.id);
      if (request !== engineSelectionSeq) return;
      selectedProfile = resolved.profile;
      saveAnalysisProfileId(localStorage, resolved.profile.id);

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
      selectedProfile = undefined;
      console.warn('Falling back to the registry engine for game analysis', error);
    }
  } else {
    selectedProfile = undefined;
  }

  const profileChanged = previousId !== sessionProfile().id;
  if (profileChanged) resetAnalysisSession();

  const pending = currentGameId ? pendingLiveByGame.get(currentGameId) : undefined;
  if (currentGameId && selectedProfile && pending) {
    pendingLiveByGame.delete(currentGameId);
    for (const checkpoint of pending) {
      void persistLiveCheckpoint(checkpoint, currentGameId, selectedProfile);
    }
  }
  if (!pipelineRunning && (profileChanged || settingsChanged)) {
    analyseCurrent(true);
  }
  refreshAnalyzeAvailability();
};

const loadProfiles = async (): Promise<void> => {
  if (profileLoading) return;
  profileLoading = true;
  try {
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
    refreshAnalyzeAvailability();
    resetAnalysisSession();
    return;
  }
  gameAnalysisView?.setEngineId(selectedId);
  await selectEngine(selectedId);
};

void onAnalysisEvent(event => {
  if (event.gameId !== analysisTargetId()) return;
  if (event.engineProfileId !== sessionProfile().id) return;
  switch (event.kind) {
    case 'analysis-started':
      gameAnalysisView?.setRunning(true);
      gameAnalysisView?.setProgress(0, event.totalPositions);
      break;
    case 'position-started':
      liveFens.set(event.positionKey, event.fen);
      currentHistory.setRunning(event.positionKey, true);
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
      currentHistory.setRunning(event.positionKey, false);
      renderUnified();
      break;
    }
    case 'position-completed':
      currentHistory.setRunning(event.positionKey, false);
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

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-arrow-layer]')) {
  const layer = button.dataset.arrowLayer as ArrowLayer | undefined;
  if (!layer || !(layer in arrowLayers)) continue;
  button.setAttribute('aria-pressed', String(arrowLayers[layer]));
  button.addEventListener('click', () => {
    arrowLayers[layer] = !arrowLayers[layer];
    button.setAttribute('aria-pressed', String(arrowLayers[layer]));
    syncArrows();
  });
}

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

document.querySelector('.nav-pgn-import')!.addEventListener('click', () => {
  closeNavMenus();
  pgnFileEl.value = '';
  pgnFileEl.click();
});

pgnFileEl.addEventListener('change', () => {
  void (async () => {
    const file = pgnFileEl.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (!(await leaveForLoad())) return;
      currentGameId = undefined;
      if (app.setPgn(text)) redraw();
    } catch (e) {
      errorEl.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      pgnFileEl.value = '';
    }
  })();
});

document.querySelector('.nav-pgn-export')!.addEventListener('click', () => {
  closeNavMenus();
  void textExportDialog('Export PGN', app.exportPgn(), 'knightmare.pgn');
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
    if (setFen(fen)) redraw();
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

const openStudy = async (studyId: string): Promise<void> => {
  const hadStudy = !!studyEditor?.currentStudy();
  if (!(await leaveStudy(false))) return;
  errorEl.textContent = '';
  await showView('analysis', true);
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
const showView = async (view: string, keepStudy = false): Promise<void> => {
  const inLibrary = view === 'library';
  const inGames = view === 'games';
  const inPlayers = view === 'players';
  const inStudies = view === 'study';
  const inSettings = view === 'settings';
  const inAnalysis = !inLibrary && !inGames && !inPlayers && !inStudies && !inSettings;
  document.body.dataset.view = inAnalysis ? 'analysis' : inSettings ? 'settings' : 'library';
  if (!inAnalysis && !keepStudy && studyEditor?.currentStudy()) {
    if (!(await leaveStudy(true))) return;
  }
  const inLibraryGroup = inLibrary || inGames || inStudies;
  analysisEl.hidden = !inAnalysis;
  libraryEl.hidden = !inLibrary;
  gamesEl.hidden = !inGames;
  playersEl.hidden = !inPlayers;
  studiesEl.hidden = !inStudies;
  settingsEl.hidden = !inSettings;
  libraryTabsEl.hidden = !inLibraryGroup;
  document.title = inSettings
    ? 'Settings • Knightmare'
    : inStudies
      ? 'Studies • Knightmare'
      : inPlayers
        ? 'Players • Knightmare'
        : inGames
          ? 'Games • Knightmare'
          : inLibrary
            ? 'Library • Knightmare'
            : 'Knightmare';
  if (inLibrary) void libraryView.refresh();
  if (inGames) void gamesView.refresh();
  if (inPlayers) void playersView.refresh();
  if (inStudies) void studiesView?.refresh();
  // Returning to the board refreshes the aggregate so games imported or
  // edited while another view was open are visible without a navigation.
  if (inAnalysis) void explorerView?.refresh();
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
    if (app.setPgn(game.pgn)) redraw();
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

const gamesView = initGamesView(gamesEl, { onOpen: gameId => void openImportedGame(gameId) });

const playersView = initPlayersView(playersEl, {
  onOpenGame: gameId => void openImportedGame(gameId),
  accounts: {
    // The standalone manager needs the player list for its "add account"
    // form; the embedded panel is scoped to the open player.
    listPlayers: async () => {
      const result = await library.queryPlayers({ limit: 500, offset: 0 });
      return result.items.map(player => ({ id: player.id, name: player.name }));
    },
    onChange: () => {
      void playersView.refresh();
      void gamesView.refresh();
    },
  },
  onOpenAccountManager: () => {
    openOnlineAccountsDialog({
      listPlayers: async () => {
        const result = await library.queryPlayers({ limit: 500, offset: 0 });
        return result.items.map(player => ({ id: player.id, name: player.name }));
      },
      onChange: () => {
        void playersView.refresh();
        void gamesView.refresh();
      },
    });
  },
});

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
  api: library,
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
  setSoundPreferences(preferences.soundEnabled, preferences.soundVolume);
  app.setBoardOptions(boardOptions(preferences));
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
  },
  preferences,
);

app.setBoardOptions(boardOptions(preferences));
if (hasTauriRuntime() && preferences.fullscreen) void setFullscreen(true);

initNav(document, { onSelect: view => void showView(view) });

const flashSaveLabel = (): void => {
  saveBtn.textContent = 'Saved';
  window.setTimeout(() => {
    saveBtn.textContent = studyEditor?.currentStudy() ? 'Save study' : 'Save';
  }, 1500);
};

/** Upsert standard PGN headers without disturbing the movetext. */
const withPgnHeaders = (pgn: string, patch: Record<string, string>): string => {
  const splitAt = pgn.indexOf('\n\n');
  const head = splitAt >= 0 ? pgn.slice(0, splitAt) : '';
  const body = splitAt >= 0 ? pgn.slice(splitAt + 2) : pgn;
  const lines = head ? head.split('\n') : [];
  for (const [key, value] of Object.entries(patch)) {
    const line = `[${key} "${value.replace(/"/g, '\\"')}"]`;
    const at = lines.findIndex(item => item.startsWith(`[${key} `));
    if (at >= 0) lines[at] = line;
    else lines.push(line);
  }
  return `${lines.join('\n')}\n\n${body}`;
};

const saveGameFromTree = async (): Promise<void> => {
  if (pipelineRunning) {
    errorEl.textContent = 'Cancel the running analysis before saving this game.';
    return;
  }
  const header = (name: string): string => app.headers.find(([key]) => key === name)?.[1] ?? '';
  const tree = await library.libraryTree();
  const values = await gameFormDialog(
    {
      whiteName: header('White') || '?',
      blackName: header('Black') || '?',
      result: header('Result') || '*',
      date: header('Date') || '',
      event: header('Event') || '',
      providerId: null,
    },
    tree,
  );
  if (!values) return;
  const pgn = withPgnHeaders(app.exportPgn(), {
    White: values.whiteName || '?',
    Black: values.blackName || '?',
    Result: values.result,
    Date: values.date,
    Event: values.event,
  });
  const live = currentHistory.liveCheckpoints();
  const profile = selectedProfile;
  const wasUnsaved = !currentGameId;
  const created = await library.createGame(
    {
      whiteName: values.whiteName || null,
      blackName: values.blackName || null,
      result: values.result,
      date: values.date || null,
      event: values.event || null,
      pgn,
    },
    null,
    {
      providerId: values.providerId,
      collectionIds: values.collectionIds,
    },
  );
  try {
    if (profile && wasUnsaved) {
      await promoteSessionAnalysis(created.id, profile);
    }
  } catch (error) {
    // Keep the RAM session authoritative. Removing the just-created empty
    // game makes a retry clean; if cleanup fails, duplicate checkpoints are
    // still avoided by the per-position accepted-depth check.
    try {
      await library.deleteGame(created.id);
    } catch (cleanupError) {
      console.error('Could not clean up failed save target', cleanupError);
    }
    throw error;
  }
  currentGameId = created.id;
  if (profile) {
    resetAnalysisSession();
    if (!wasUnsaved) {
      for (const checkpoint of live) {
        void persistLiveCheckpoint(checkpoint, created.id, profile);
      }
    }
  } else {
    if (live.length > 0) pendingLiveByGame.set(created.id, live);
    refreshAnalyzeAvailability();
  }
  redraw();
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
  // While the library, games, or players view is up the board is hidden —
  // arrow keys belong to their inputs (covered below) or must not silently
  // navigate/restart analysis of an invisible session.
  if (!libraryEl.hidden || !gamesEl.hidden || !playersEl.hidden || !studiesEl.hidden) return;
  // Never hijack keys while the user is typing in a form control — arrow
  // keys must move the caret/slider, not the board. (Sliders also use
  // arrows natively.)
  const target = e.target;
  if (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement
  )
    return;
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
      break;
  }
});

// Kill Stockfish on window teardown; the Rust ExitRequested hook is the
// belt-and-braces path if this async invoke never lands.
window.addEventListener('beforeunload', event => {
  if (studyEditor?.isDirty()) {
    event.preventDefault();
    event.returnValue = '';
  }
  engine.quit();
});

void explorerView?.refresh();
redraw();

// Live analysis is an explicit opt-in and starts OFF on every launch. The
// engine listener is attached before profiles load so no live events are lost.
void engine.init().then(async () => {
  await loadProfiles();
  panel.update(engine.getState(), app.orientation);
  syncArrows();
});

// Once the backend reports real hardware, rebind the threads/hash sliders to
// it and clamp anything the permissive preliminary limits let through (e.g. a
// 16-thread preference from another machine). A clamp that changes the search
// settings re-runs analysis so the engine picks up the corrected options.
const reconcileLimits = async (): Promise<void> => {
  let limits: SystemLimits;
  try {
    const info = await invoke<{ logical_cpus: number; total_ram_mb: number }>('system_info');
    limits = { logicalCpus: info.logical_cpus, totalRamMb: info.total_ram_mb };
  } catch {
    return; // keep the preliminary limits
  }
  panel.applyLimits(limits);
  const s = engine.getState().settings;
  const patch: Partial<EngineSettings> = {};
  if (s.threads > threadsMax(limits)) patch.threads = threadsMax(limits);
  const cap = hashCapMb(limits);
  if (!hashSliderValues(cap).includes(s.hashMb)) {
    // clamp down to the largest offered step at or below the stored value
    patch.hashMb = hashSliderValues(cap).filter(v => v <= s.hashMb).pop() ?? 16;
  }
  if (Object.keys(patch).length > 0) {
    for (const [key, value] of Object.entries(patch)) {
      saveEngineSetting(localStorage, key as keyof EngineSettings, value as number);
    }
    engine.setSettings(patch);
    if (!pipelineRunning) analyseCurrent(true);
  }
};

void reconcileLimits();
