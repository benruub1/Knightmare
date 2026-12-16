import { scoreText } from './evalPanel';
import {
  graphData,
  type GameAnalysisResult,
  type GamePhase,
  type GraphEvaluationState,
  type GraphPositionState,
  type Judgement,
  type MoveAnalysis,
  type PlayerAnalysis,
} from './gameAnalysis';
import {
  DEFAULT_GAME_ANALYSIS_TIME_MS,
  ENGINE_REGISTRY,
  GAME_ANALYSIS_TIME_OPTIONS_MS,
  movetimeLabel,
} from './settings';

const SVG_NS = 'http://www.w3.org/2000/svg';
const GRAPH_W = 400;
const GRAPH_H = 150;
const PAD_X = 8;
const PAD_Y = 10;
const Y_RANGE = 1.05;

interface PlotPoint {
  ply: number;
  x: number;
  y: number;
  winningChances: number;
  depth?: number;
  move?: MoveAnalysis;
}

export interface GraphSelection {
  /** True when the selected node is on the analysed mainline. */
  mainline: boolean;
  /** Mainline ply to mark. For variations this is the branch point. */
  ply: number;
}

export interface GameAnalysisViewOptions {
  onJumpPly: (ply: number) => void;
  onAnalyze?: (movetimeMs: number) => void;
  onCancel?: () => void;
  onEngineChange?: (engineId: string) => void;
  onTimeChange?: (movetimeMs: number) => void;
  onLiveChange?: (enabled: boolean) => void;
  /** Pick the displayed stored analysis; an empty id means Live/working. */
  onAnalysisChange?: (analysisId: string) => void;
  onNavigateMistake?: (judgement: Judgement, color: Color) => void;
  /** Last used time per move, restored from preferences. */
  initialTimeMs?: number;
}

export interface SavedAnalysisOption {
  id: string;
  label: string;
}

export interface GameAnalysisView {
  render: (
    result: GameAnalysisResult,
    currentPly: number,
    states?: readonly GraphPositionState[],
    selection?: GraphSelection,
  ) => void;
  setRunning: (running: boolean) => void;
  setProgress: (done: number, total: number) => void;
  setGraphVisible: (visible: boolean) => void;
  setAnalyzeAvailability: (available: boolean, reason?: string) => void;
  setEngineId: (engineId: string) => void;
  /** Rebuild the engine select after configured engines change. */
  refreshEngines: () => void;
  setLiveEnabled: (enabled: boolean) => void;
  /** Fill the displayed-analysis selector (stored analyses plus working). */
  setAnalysisOptions: (options: readonly SavedAnalysisOption[], selectedId: string) => void;
}

const svgEl = <K extends keyof SVGElementTagNameMap>(name: K): SVGElementTagNameMap[K] =>
  document.createElementNS(SVG_NS, name);

const sourceLabel = (result: GameAnalysisResult): string => {
  if (result.positions.length === 0) return 'No evals';
  if (result.source === 'pgn') return 'PGN evals';
  if (result.source === 'engine') return 'Local analysis';
  if (result.source === 'mixed') return 'Mixed evals';
  return 'No evals';
};

const statusLabel = (result: GameAnalysisResult): string => {
  if (result.status === 'empty') return 'No evaluation data';
  if (result.status === 'running') return 'Analysing…';
  if (result.status === 'cancelled') return 'Cancelled';
  if (result.status === 'failed') return 'Failed';
  if (result.status === 'partial') return 'Partial evaluation data';
  return 'Complete evaluation data';
};

const moveLabel = (ply: number, move: MoveAnalysis | undefined): string => {
  const number = Math.ceil(ply / 2);
  const prefix = ply % 2 === 1 ? `${number}.` : `${number}...`;
  return `${prefix} ${move?.san ?? ''}`.trim();
};

const classificationLabel = (move: MoveAnalysis | undefined): string =>
  move?.classification?.judgement ?? '';

const accuracyText = (accuracy: number | undefined): string =>
  accuracy === undefined ? '—' : accuracy.toFixed(1);

const acplText = (acpl: number | undefined): string => (acpl === undefined ? '—' : String(acpl));

const phaseNames: readonly GamePhase[] = ['opening', 'middlegame', 'endgame'];

const judgements: readonly Judgement[] = ['inaccuracy', 'mistake', 'blunder'];

const judgementSymbol: Record<Judgement, string> = {
  inaccuracy: '?!',
  mistake: '?',
  blunder: '??',
};

const judgementName: Record<Judgement, string> = {
  inaccuracy: 'inaccuracy',
  mistake: 'mistake',
  blunder: 'blunder',
};

interface ActiveMistake {
  color: Color;
  judgement: Judgement;
}

const playerSummary = (
  color: Color,
  player: PlayerAnalysis,
  playerName: string,
  activeMistake: ActiveMistake | undefined,
  onNavigateMistake: ((judgement: Judgement, color: Color) => void) | undefined,
): HTMLElement => {
  const row = document.createElement('div');
  row.className = `game-analysis__player game-analysis__player--${color}`;

  const name = document.createElement('span');
  name.className = 'game-analysis__player-name';
  name.textContent = playerName;

  const accuracy = document.createElement('strong');
  accuracy.className = 'game-analysis__accuracy';
  accuracy.textContent = accuracyText(player.accuracy);
  accuracy.title = 'Accuracy';

  const acpl = document.createElement('span');
  acpl.className = 'game-analysis__acpl';
  acpl.textContent = `ACPL ${acplText(player.acpl)}`;

  const counts = document.createElement('span');
  counts.className = 'game-analysis__counts';
  for (const judgement of judgements) {
    const count = player.counts[judgement];
    const active =
      count > 0 &&
      activeMistake?.color === color &&
      activeMistake.judgement === judgement;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `game-analysis__count game-analysis__count--${judgement}`;
    button.dataset.judgement = judgement;
    button.dataset.color = color;
    button.textContent = `${judgementSymbol[judgement]} ${count}`;
    button.disabled = count === 0;
    button.classList.toggle('game-analysis__count--active', active);
    const label = judgementName[judgement];
    const hint = count === 0
      ? `No ${playerName} ${label}s in this game`
      : `Jump to next ${playerName} ${label}`;
    button.title = hint;
    button.setAttribute('aria-label', hint);
    button.setAttribute('aria-pressed', String(active));
    button.addEventListener('click', () => {
      if (button.disabled) return;
      onNavigateMistake?.(judgement, color);
    });
    counts.append(button);
  }

  row.append(name, accuracy, acpl, counts);
  return row;
};

const renderSummary = (
  container: HTMLElement,
  result: GameAnalysisResult,
  activeMistake: ActiveMistake | undefined,
  onNavigateMistake: ((judgement: Judgement, color: Color) => void) | undefined,
): void => {
  container.replaceChildren();
  const whiteName = result.names?.white?.trim() || 'White';
  const blackName = result.names?.black?.trim() || 'Black';
  const players = document.createElement('div');
  players.className = 'game-analysis__players';
  players.append(
    playerSummary('white', result.players.white, whiteName, activeMistake, onNavigateMistake),
    playerSummary('black', result.players.black, blackName, activeMistake, onNavigateMistake),
  );
  container.append(players);

  const hasPhases = phaseNames.some(
    phase =>
      result.players.white.phases[phase] !== undefined ||
      result.players.black.phases[phase] !== undefined,
  );
  if (hasPhases) {
    const phases = document.createElement('div');
    phases.className = 'game-analysis__phases';
    const heading = document.createElement('div');
    heading.className = 'game-analysis__phase game-analysis__phase--head';
    const label = document.createElement('span');
    label.textContent = 'Phase accuracy';
    const pair = document.createElement('span');
    pair.textContent = `${whiteName} / ${blackName}`;
    heading.append(label, pair);
    phases.append(heading);
    for (const phase of phaseNames) {
      const row = document.createElement('div');
      row.className = 'game-analysis__phase';
      const label = document.createElement('span');
      label.textContent = phase === 'middlegame' ? 'Middlegame' : phase === 'opening' ? 'Opening' : 'Endgame';
      const value = document.createElement('span');
      value.textContent = `${accuracyText(result.players.white.phases[phase])} / ${accuracyText(result.players.black.phases[phase])}`;
      row.append(label, value);
      phases.append(row);
    }
    container.append(phases);
  }
};

export const initGameAnalysisView = (
  container: HTMLElement,
  options: GameAnalysisViewOptions,
): GameAnalysisView => {
  const badge = container.querySelector<HTMLElement>('.game-analysis__badge')!;
  const graphEl = container.querySelector<HTMLElement>('.game-analysis__graph')!;
  const emptyEl = container.querySelector<HTMLElement>('.game-analysis__empty')!;
  const summaryEl = container.querySelector<HTMLElement>('.game-analysis__summary')!;
  const analyzeBtn = container.querySelector<HTMLButtonElement>('.game-analysis__analyze')!;
  const liveBtn = container.querySelector<HTMLButtonElement>('.game-analysis__live')!;
  const cancelBtn = container.querySelector<HTMLButtonElement>('.game-analysis__cancel')!;
  const engineEl = container.querySelector<HTMLSelectElement>('.game-analysis__profile')!;
  const engineLabelEl = container.querySelector<HTMLElement>('.game-analysis__engine');
  const analysisEl = container.querySelector<HTMLSelectElement>('.game-analysis__analysis');
  const timeEl = container.querySelector<HTMLSelectElement>('.game-analysis__movetime')!;
  const progressEl = container.querySelector<HTMLElement>('.game-analysis__progress')!;
  const tooltipEl = container.querySelector<HTMLElement>('.game-analysis__tooltip')!;
  const settingsEl = container.querySelector<HTMLDetailsElement>('.game-analysis__settings');
  // A <details> menu stays open until its summary is clicked again; analysis
  // settings should also dismiss when the user works anywhere else.
  container.ownerDocument.addEventListener('click', event => {
    if (!settingsEl?.open) return;
    const target = event.target;
    if (target instanceof Node && settingsEl.contains(target)) return;
    settingsEl.open = false;
  });
  let result: GameAnalysisResult | undefined;
  let currentPly = 0;
  let points: PlotPoint[] = [];
  let states = new Map<number, GraphEvaluationState>();
  let graphVisible = true;
  let analyzeBlocked = false;
  let analyzeBlockReason: string | undefined;
  let liveEnabled = false;
  let selection: GraphSelection | undefined;
  let activeMistake: ActiveMistake | undefined;
  let hoveredMarker: Element | undefined;
  let seq = 0;

  /** Name of the engine profile or stored analysis the display below belongs
   *  to. Always names the profile, never just the engine type. */
  const renderAnalysisLabel = (text: string): void => {
    if (!engineLabelEl) return;
    engineLabelEl.textContent = text ? `Analysis: ${text}` : '';
    engineLabelEl.title = engineLabelEl.textContent;
  };

  const renderEngineLabel = (engineId: string): void => {
    renderAnalysisLabel(ENGINE_REGISTRY.find(def => def.id === engineId)?.label ?? '');
  };

  const renderEngineOptions = (): void => {
    const current = engineEl.value;
    engineEl.replaceChildren();
    if (ENGINE_REGISTRY.length === 0) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'No engine configured';
      placeholder.disabled = true;
      engineEl.append(placeholder);
      engineEl.value = '';
      engineEl.disabled = true;
      return;
    }
    for (const def of ENGINE_REGISTRY) {
      const option = document.createElement('option');
      option.value = def.id;
      option.textContent = def.label;
      engineEl.append(option);
    }
    const wanted = ENGINE_REGISTRY.some(def => def.id === current)
      ? current
      : (ENGINE_REGISTRY[0]?.id ?? '');
    if (wanted) engineEl.value = wanted;
    engineEl.disabled = false;
  };
  renderEngineOptions();
  engineEl.addEventListener('change', () => {
    options.onEngineChange?.(engineEl.value);
  });
  analysisEl?.addEventListener('change', () => {
    options.onAnalysisChange?.(analysisEl.value);
  });

  if (timeEl.options.length === 0) {
    for (const ms of GAME_ANALYSIS_TIME_OPTIONS_MS) {
      const option = document.createElement('option');
      option.value = String(ms);
      option.textContent = movetimeLabel(ms);
      timeEl.append(option);
    }
  }
  const initialTime = GAME_ANALYSIS_TIME_OPTIONS_MS.includes(options.initialTimeMs ?? -1)
    ? options.initialTimeMs
    : DEFAULT_GAME_ANALYSIS_TIME_MS;
  timeEl.value = String(initialTime);

  const renderLive = (): void => {
    if (!liveBtn) return;
    liveBtn.classList.toggle('game-analysis__live--on', liveEnabled);
    liveBtn.setAttribute('aria-pressed', String(liveEnabled));
    liveBtn.title = liveEnabled ? 'Live engine analysis on' : 'Live engine analysis off';
  };
  renderLive();

  liveBtn?.addEventListener('click', () => {
    liveEnabled = !liveEnabled;
    renderLive();
    options.onLiveChange?.(liveEnabled);
  });

  analyzeBtn.addEventListener('click', () => {
    options.onAnalyze?.(Number(timeEl.value));
  });
  cancelBtn.addEventListener('click', () => options.onCancel?.());
  timeEl.addEventListener('change', () => {
    options.onTimeChange?.(Number(timeEl.value));
  });

  const positionTooltip = (index: number, clientX: number, clientY: number): void => {
    const plot = tooltipEl.parentElement!;
    const rect = plot.getBoundingClientRect();
    const left = Math.max(4, Math.min(rect.width - 156, clientX - rect.left + 10));
    const top = Math.max(4, Math.min(rect.height - 42, clientY - rect.top - 42));
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
    tooltipEl.dataset.index = String(index);
  };

  const tooltipMoveLabel = (ply: number, move: MoveAnalysis | undefined): string => {
    const classification = classificationLabel(move);
    return `${moveLabel(ply, move)}${classification ? ` (${classification})` : ''}`;
  };

  const showTooltip = (point: PlotPoint, clientX: number, clientY: number): void => {
    const evalText = point.move?.after ? scoreText(point.move.after.score) : '';
    tooltipEl.replaceChildren();
    const label = document.createElement('strong');
    label.textContent = tooltipMoveLabel(point.ply, point.move);
    tooltipEl.append(label);
    const depthText = point.depth !== undefined ? `depth ${point.depth}` : '';
    const meta = document.createElement('span');
    meta.textContent = [evalText, depthText].filter(Boolean).join(' · ');
    if (meta.textContent) tooltipEl.append(meta);
    tooltipEl.hidden = false;
    positionTooltip(point.ply, clientX, clientY);
  };

  const showPendingTooltip = (ply: number, clientX: number, clientY: number): void => {
    tooltipEl.replaceChildren();
    const label = document.createElement('strong');
    label.textContent = tooltipMoveLabel(ply, result?.moves.find(item => item.ply === ply));
    tooltipEl.append(label);
    tooltipEl.hidden = false;
    positionTooltip(ply, clientX, clientY);
  };

  const hideTooltip = (): void => {
    tooltipEl.hidden = true;
    hoveredMarker?.classList.remove('game-analysis__node--hover');
    hoveredMarker = undefined;
  };

  graphEl.addEventListener('pointerleave', hideTooltip);
  graphEl.addEventListener('pointercancel', hideTooltip);
  graphEl.addEventListener('mouseleave', hideTooltip);
  const plotEl = tooltipEl.parentElement;
  plotEl?.addEventListener('pointerleave', hideTooltip);
  plotEl?.addEventListener('mouseleave', hideTooltip);
  window.addEventListener('blur', hideTooltip);

  const navigateMistake = (judgement: Judgement, color: Color): void => {
    activeMistake = { color, judgement };
    if (result) renderSummary(summaryEl, result, activeMistake, navigateMistake);
    options.onNavigateMistake?.(judgement, color);
  };

  const draw = (): void => {
    if (!result) return;
    badge.textContent = sourceLabel(result);
    badge.dataset.source = result.source;
    badge.title = statusLabel(result);
    analyzeBtn.disabled = analyzeBlocked || result.status === 'running';
    analyzeBtn.title = analyzeBlockReason ?? '';

    renderSummary(summaryEl, result, activeMistake, navigateMistake);
    graphEl.replaceChildren();
    hoveredMarker = undefined;
    graphEl.hidden = !graphVisible;
    if (!graphVisible) {
      hideTooltip();
      return;
    }

    const data = graphData(result);
    const startPly = result.startPly;
    const pending = [...states.entries()]
      .filter(
        ([ply, state]) =>
          ply > startPly &&
          (state === 'missing' || state === 'running') &&
          !data.some(point => point.ply === ply),
      )
      .sort((a, b) => a[0] - b[0]);
    const maxPly = Math.max(
      startPly + 1,
      data.reduce((max, point) => Math.max(max, point.ply), startPly),
      pending.reduce((max, [ply]) => Math.max(max, ply), startPly),
    );
    const innerW = GRAPH_W - PAD_X * 2;
    const zeroY = GRAPH_H / 2;
    const amplitude = zeroY - PAD_Y;
    const xFor = (ply: number): number =>
      maxPly === startPly
        ? GRAPH_W / 2
        : PAD_X + ((ply - startPly) / (maxPly - startPly)) * innerW;

    points = data.map(point => {
      const move = result!.moves.find(item => item.ply === point.ply);
      const x = xFor(point.ply);
      const y = zeroY - (point.winningChances / Y_RANGE) * amplitude;
      return { ...point, x, y, move };
    });

    if (points.length === 0 && pending.length === 0) {
      emptyEl.textContent =
        result.positions.length === 0
          ? 'No engine evaluations in this game yet.'
          : 'No move evaluations to plot.';
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    const svg = svgEl('svg');
    svg.setAttribute('viewBox', `0 0 ${GRAPH_W} ${GRAPH_H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Evaluation graph');
    svg.classList.add('game-analysis__svg');

    const clipId = `game-analysis-clip-${++seq}`;
    const defs = svgEl('defs');
    const clipWhite = svgEl('clipPath');
    clipWhite.setAttribute('id', `${clipId}-white`);
    const whiteRect = svgEl('rect');
    whiteRect.setAttribute('x', '0');
    whiteRect.setAttribute('y', '0');
    whiteRect.setAttribute('width', String(GRAPH_W));
    whiteRect.setAttribute('height', String(zeroY));
    clipWhite.append(whiteRect);
    const clipBlack = svgEl('clipPath');
    clipBlack.setAttribute('id', `${clipId}-black`);
    const blackRect = svgEl('rect');
    blackRect.setAttribute('x', '0');
    blackRect.setAttribute('y', String(zeroY));
    blackRect.setAttribute('width', String(GRAPH_W));
    blackRect.setAttribute('height', String(GRAPH_H - zeroY));
    clipBlack.append(blackRect);
    defs.append(clipWhite, clipBlack);
    svg.append(defs);

    const zero = svgEl('line');
    zero.setAttribute('x1', String(PAD_X));
    zero.setAttribute('x2', String(GRAPH_W - PAD_X));
    zero.setAttribute('y1', String(zeroY));
    zero.setAttribute('y2', String(zeroY));
    zero.classList.add('game-analysis__zero');
    zero.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.append(zero);

    if (points.length > 0) {
      const curve = points
        .map(
          (point, index) =>
            `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`,
        )
        .join(' ');
      const area = `M${points[0]!.x.toFixed(2)},${zeroY} ${points.map(point => `L${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} L${points[points.length - 1]!.x.toFixed(2)},${zeroY} Z`;

      const whiteArea = svgEl('path');
      whiteArea.setAttribute('d', area);
      whiteArea.setAttribute('clip-path', `url(#${clipId}-white)`);
      whiteArea.classList.add('game-analysis__area', 'game-analysis__area--white');
      const blackArea = svgEl('path');
      blackArea.setAttribute('d', area);
      blackArea.setAttribute('clip-path', `url(#${clipId}-black)`);
      blackArea.classList.add('game-analysis__area', 'game-analysis__area--black');
      svg.append(whiteArea, blackArea);

      const line = svgEl('path');
      line.setAttribute('d', curve);
      line.classList.add('game-analysis__line');
      line.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.append(line);
    }

    const division = (ply: number | undefined, phase: GamePhase): void => {
      if (ply === undefined || ply <= startPly || ply > maxPly) return;
      const x = xFor(ply);
      const marker = svgEl('line');
      marker.setAttribute('x1', String(x));
      marker.setAttribute('x2', String(x));
      marker.setAttribute('y1', String(PAD_Y));
      marker.setAttribute('y2', String(GRAPH_H - PAD_Y));
      marker.classList.add('game-analysis__division', `game-analysis__division--${phase}`);
      marker.setAttribute('vector-effect', 'non-scaling-stroke');
      const title = svgEl('title');
      title.textContent = phase === 'middlegame' ? 'Middlegame starts' : 'Endgame starts';
      marker.append(title);
      svg.append(marker);
    };
    division(result.division.middle, 'middlegame');
    division(result.division.end, 'endgame');

    for (const point of points) {
      const classification = point.move?.classification;
      if (classification) {
        // Only classified moves are painted: the graph line already shows
        // every evaluation, so a dot on every move was mostly visual noise.
        const dot = svgEl('circle');
        dot.setAttribute('cx', String(point.x));
        dot.setAttribute('cy', String(point.y));
        dot.setAttribute('r', '3.2');
        dot.dataset.ply = String(point.ply);
        dot.classList.add(`game-analysis__point--${classification.judgement}`);
        const state = states.get(point.ply) ?? 'accepted';
        dot.classList.add('game-analysis__point', `game-analysis__point--${state}`);
        const title = svgEl('title');
        title.textContent = `${tooltipMoveLabel(point.ply, point.move)}${point.move?.after ? ` ${scoreText(point.move.after.score)}` : ''}`;
        dot.append(title);
        svg.append(dot);
      } else {
        // Transparent hit target so the whole curve still responds to hover
        // and click without leaving a white dot on an ordinary move.
        const hit = svgEl('circle');
        hit.setAttribute('cx', String(point.x));
        hit.setAttribute('cy', String(point.y));
        hit.setAttribute('r', '5');
        hit.dataset.ply = String(point.ply);
        hit.classList.add('game-analysis__point-hit');
        svg.append(hit);
      }
    }

    pending.forEach(([ply, state], index) => {
      const marker = svgEl('text');
      marker.setAttribute('x', String(xFor(ply)));
      marker.setAttribute('y', String(zeroY + (index % 2 === 0 ? 8 : -6)));
      marker.dataset.ply = String(ply);
      marker.classList.add(
        'game-analysis__pending',
        `game-analysis__pending--${state}`,
      );
      marker.textContent = '?';
      const title = svgEl('title');
      title.textContent = tooltipMoveLabel(
        ply,
        result!.moves.find(item => item.ply === ply),
      );
      marker.append(title);
      marker.addEventListener('click', event => {
        event.stopPropagation();
        options.onJumpPly(ply);
      });
      svg.append(marker);
    });

    const selected = selection ?? { mainline: true, ply: currentPly };
    if (selected.ply > startPly && selected.ply <= maxPly) {
      const x = xFor(selected.ply);
      const current = svgEl('line');
      current.setAttribute('x1', String(x));
      current.setAttribute('x2', String(x));
      current.setAttribute('y1', String(PAD_Y));
      current.setAttribute('y2', String(GRAPH_H - PAD_Y));
      current.classList.add('game-analysis__current');
      if (!selected.mainline) current.classList.add('game-analysis__current--variation');
      current.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.append(current);
    }

    const hitPoints = [
      ...points.map(point => ({ ply: point.ply, x: point.x })),
      ...pending.map(([ply]) => ({ ply, x: xFor(ply) })),
    ];
    const nearest = (x: number): { ply: number; x: number } => {
      let closest = hitPoints[0]!;
      for (const point of hitPoints) {
        if (Math.abs(point.x - x) < Math.abs(closest.x - x)) closest = point;
      }
      return closest;
    };
    const pointAtClientX = (event: MouseEvent): { x: number; y: number } | undefined => {
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return undefined;
      return {
        x: ((event.clientX - rect.left) / rect.width) * GRAPH_W,
        y: ((event.clientY - rect.top) / rect.height) * GRAPH_H,
      };
    };

    svg.addEventListener('click', event => {
      const position = pointAtClientX(event);
      if (!position) return;
      options.onJumpPly(nearest(position.x).ply);
    });

    svg.addEventListener('pointermove', event => {
      const position = pointAtClientX(event);
      if (
        !position ||
        position.x < PAD_X ||
        position.x > GRAPH_W - PAD_X ||
        position.y < PAD_Y ||
        position.y > GRAPH_H - PAD_Y
      ) {
        hideTooltip();
        return;
      }
      const hit = nearest(position.x);
      const marker = svg.querySelector<SVGElement>(`[data-ply="${hit.ply}"]`);
      if (hoveredMarker !== marker) {
        hoveredMarker?.classList.remove('game-analysis__node--hover');
        hoveredMarker = marker ?? undefined;
        hoveredMarker?.classList.add('game-analysis__node--hover');
      }
      const point = points.find(item => item.ply === hit.ply);
      if (point) showTooltip(point, event.clientX, event.clientY);
      else showPendingTooltip(hit.ply, event.clientX, event.clientY);
    });
    svg.addEventListener('pointerleave', hideTooltip);
    svg.addEventListener('pointercancel', hideTooltip);

    graphEl.append(svg);
  };

  const setRunning = (running: boolean): void => {
    analyzeBtn.hidden = running;
    cancelBtn.hidden = !running;
    engineEl.disabled = running || ENGINE_REGISTRY.length === 0;
    timeEl.disabled = running;
    progressEl.textContent = '';
  };

  return {
    render(nextResult, nextCurrentPly, nextStates = [], nextSelection) {
      result = nextResult;
      currentPly = nextCurrentPly;
      selection = nextSelection;
      states = new Map(nextStates.map(item => [item.ply, item.state]));
      draw();
    },
    setRunning,
    setProgress(done, total) {
      progressEl.textContent = total > 0 ? `${done}/${total}` : '';
    },
    setGraphVisible(visible) {
      graphVisible = visible;
      draw();
    },
    setAnalyzeAvailability(available, reason) {
      analyzeBlocked = !available;
      analyzeBlockReason = reason;
      draw();
    },
    setEngineId(engineId) {
      if ([...engineEl.options].some(option => option.value === engineId)) {
        engineEl.value = engineId;
      }
      // A displayed stored analysis owns the label; the engine select only
      // names the engine for new analysis.
      if (!analysisEl?.value) renderEngineLabel(engineEl.value);
    },
    refreshEngines() {
      renderEngineOptions();
    },
    setLiveEnabled(enabled) {
      liveEnabled = enabled;
      renderLive();
    },
    setAnalysisOptions(nextOptions, selectedId) {
      if (!analysisEl) return;
      analysisEl.replaceChildren();
      const working = document.createElement('option');
      working.value = '';
      working.textContent = 'Live / working';
      analysisEl.append(working);
      for (const option of nextOptions) {
        const item = document.createElement('option');
        item.value = option.id;
        item.textContent = option.label;
        analysisEl.append(item);
      }
      const wanted = nextOptions.some(option => option.id === selectedId) ? selectedId : '';
      analysisEl.value = wanted;
      analysisEl.disabled = nextOptions.length === 0;
      const chosen = nextOptions.find(option => option.id === wanted);
      if (chosen) renderAnalysisLabel(chosen.label);
      else renderEngineLabel(engineEl.value);
    },
  };
};
