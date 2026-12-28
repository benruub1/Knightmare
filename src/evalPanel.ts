// Analysis panel: eval gauge + engine bar (toggle, score, depth, progress,
// settings) + PV lines, mirroring lila's ceval view in plain DOM. Renders
// from ClientState only — no engine knowledge beyond the state shape.
//
// The gauge animates a white fill height instead of lila's registered-property
// gradient (`--eval-percent` + `@property`), which WebKitGTK cannot animate
// reliably; the look is otherwise identical.

import { Chess } from 'chessops/chess';
import { makeBoardFen, parseFen } from 'chessops/fen';
import { makeSanAndPlay } from 'chessops/san';
import { parseUci } from 'chessops/util';

import { Chessground } from '@lichess-org/chessground';
import type { Api } from '@lichess-org/chessground/api';
import { uciToMove } from '@lichess-org/chessground/util';

import { sideToMoveOf, type ClientState, type EngineSettings, type PvLine, type SideToMove, type WhiteScore } from './engineClient';
import {
  ENGINE_REGISTRY,
  MOVE_TIME_SLOTS,
  PRELIMINARY_LIMITS,
  hashCapMb,
  hashSliderIndex,
  hashSliderValues,
  movetimeLabel,
  parseCustomSeconds,
  slotIndexFor,
  threadsMax,
  type SystemLimits,
} from './settings';
import { createOptionControl } from './engineConfiguration/controls';
import { applySystemLimits, normalizeOptionValue } from './engineConfiguration/types';
import {
  isMemoryHashOptionName,
  type ResolvedQuickSetting,
} from './engineConfiguration/quickSettings';

/** Decimal places in evaluation text (1 = "0.1", 2 = "0.10"). */
let evalDecimals = 1;

/** Set the evaluation precision from the user preference. */
export const setEvalDecimals = (decimals: number): void => {
  evalDecimals = decimals === 2 ? 2 : 1;
};

export const renderEval = (cp: number): string => {
  const scale = evalDecimals === 2 ? 100 : 10;
  const clamped = Math.max(Math.min(cp / 100, 99), -99);
  const e = Math.round(clamped * scale) / scale;
  return (e > 0 ? '+' : '') + e.toFixed(evalDecimals);
};

/** Pearl/PV score text: "+1.2", "0.0", "−0.3", "#3", "−#3" (typographic minus). */
export const scoreText = (score: WhiteScore): string =>
  'mate' in score
    ? `${score.mate < 0 ? '−' : ''}#${Math.abs(score.mate)}`
    : renderEval(score.cp).replace('-', '−');

// Ported from lila ui/lib/src/ceval/winningChances.ts (sigmoid, MULTIPLIER
// from lichess-org/lila#11148).
const rawWinningChances = (cp: number): number =>
  2 / (1 + Math.exp(-0.00368208 * cp)) - 1;

export const winningChances = (score: WhiteScore, sideToMove?: SideToMove): number => {
  if ('mate' in score) {
    const cp = (21 - Math.min(10, Math.abs(score.mate))) * 100;
    // A zero mate is a completed checkmate. It has no sign of its own, so use
    // the side to move: that side is the one that has been checkmated. If the
    // caller has no position context, treat it as a White checkmate.
    const positive =
      score.mate === 0
        ? sideToMove === undefined || sideToMove === 'b'
        : score.mate > 0;
    return rawWinningChances(positive ? cp : -cp);
  }
  return rawWinningChances(Math.max(-1000, Math.min(1000, score.cp)));
};

export const npsText = (nodes: number, millis: number): string => {
  if (millis <= 0 || nodes <= 0) return '';
  const knps = nodes / millis;
  return knps > 1000
    ? `${(knps / 1000).toFixed(knps > 10000 ? 0 : 1)} Mn/s`
    : `${Math.round(knps)} kn/s`;
};

/** Group digits so a total node count stays readable once it reaches
 *  millions ("12,345,678"). */
export const nodeTotalText = (nodes: number): string => {
  if (!Number.isFinite(nodes) || nodes <= 0) return '';
  return String(Math.round(nodes)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
};

const MAX_PV_MOVES = 16;

// lila's stepwiseScroll treats tiny pixel deltas as macOS trackpad jitter;
// detect the platform the same way (navigator.userAgentData is Chrome-only).
const isMac = (): boolean =>
  typeof navigator !== 'undefined' &&
  (/Mac/i.test(navigator.platform ?? '') || /Mac/i.test(navigator.userAgent ?? ''));

export interface PvMoveDisplay {
  /** 0-based index within the line. */
  index: number;
  uci: string;
  san: string;
  /** Board-only FEN after the move — what chessground's `fen` accepts. */
  boardFen: string;
  /** Move-number prefix ("12." before a white move, "12..." before black's
   *  first move), rendered as its own span like lila. */
  moveNumber?: string;
}

/** Walk a PV from `fen`, converting each UCI to SAN and collecting the
 *  board-only FEN after it — the data the hover preview board and the
 *  click-to-play handler both need, computed once at render time. Stops at
 *  the first illegal/unknown move rather than failing the panel. */
export function pvMoveDisplays(
  fen: string,
  uciMoves: string[],
  limit = MAX_PV_MOVES,
): PvMoveDisplay[] {
  const chess = parseFen(fen).chain(setup => Chess.fromSetup(setup));
  if (chess.isErr) return [];
  const pos = chess.value;
  const out: PvMoveDisplay[] = [];
  for (let i = 0; i < uciMoves.length && i < limit; i++) {
    const uci = uciMoves[i]!;
    const move = parseUci(uci);
    // makeSanAndPlay formats a move; it does not verify legality. An engine
    // line must never become a SAN string (or a clickable PV) for an illegal
    // or foreign move.
    if (!move || !pos.isLegal(move)) break;
    let moveNumber: string | undefined;
    if (pos.turn === 'white') moveNumber = `${pos.fullmoves}.`;
    else if (i === 0) moveNumber = `${pos.fullmoves}...`;
    let san: string;
    try {
      san = makeSanAndPlay(pos, move);
    } catch {
      break;
    }
    if (san === '--') break;
    out.push({ index: i, uci, san, boardFen: makeBoardFen(pos.board), moveNumber });
  }
  return out;
}

/** UCI → SAN list from the given fen. Stops at the first illegal/unknown
 *  move; an unparseable fen yields no moves rather than leaking raw UCI. */
export function pvSans(fen: string, uciMoves: string[], limit = MAX_PV_MOVES): string[] {
  return pvMoveDisplays(fen, uciMoves, limit).map(d => d.san);
}

export interface EvalPanelActions {
  onToggle(enabled: boolean): void;
  onSetting(key: keyof EngineSettings, value: number | string): void;
  /** A dynamic engine quick setting changed (engine option name + value). */
  onQuickSetting?(optionName: string, value: string): void;
  /** The settings popover was opened; refresh engine-derived rows. */
  onSettingsOpened?(): void;
  /** A PV move was clicked: play the line's moves up to and including it. */
  onPvClick(ucis: string[]): void;
  /** A line's wrap toggle flipped: persist the new expanded-index set. */
  onLinesWrap(lines: Set<number>): void;
  /** Recover from a failed engine by starting a fresh process. */
  onRetry(): void;
}

export class EvalPanel {
  private doc: Document;
  private barEl!: HTMLElement;
  private switchEl!: HTMLButtonElement;
  private pearlEl!: HTMLElement;
  private engineNameEl!: HTMLElement;
  private metaEl!: HTMLElement;
  private depthEl!: HTMLElement;
  private nodesEl!: HTMLElement;
  private nodeTotalEl!: HTMLElement;
  /** Settings → Engines: append the total node count after the node rate. */
  private showEvalNodes = false;
  private progressEl!: HTMLElement;
  private retryEl!: HTMLButtonElement;
  private gearEl!: HTMLButtonElement;
  private settingsEl!: HTMLElement;
  private pvBoxEl!: HTMLElement;
  private gaugeFill!: HTMLElement;
  private inputs: Partial<Record<keyof EngineSettings, HTMLInputElement | HTMLSelectElement>> = {};
  private valueEls: Partial<Record<keyof EngineSettings, HTMLElement>> = {};
  private quickSettingsEl!: HTMLElement;
  private quickEntriesEl!: HTMLElement;
  private threadsRowEl?: HTMLElement;
  private hashRowEl?: HTMLElement;
  private hashLabelEl?: HTMLElement;
  /** Slider-backed option metadata from the selected engine's quick settings;
   *  absent for the built-in/unknown-engine fallback. */
  private threadsEntry?: ResolvedQuickSetting;
  private hashEntry?: ResolvedQuickSetting;
  private timeValueEl!: HTMLElement;
  private timeNumEl!: HTMLInputElement;
  private lastState?: ClientState;
  /** Set while the user is dragging the search-time slider; state pushes from
   *  a running engine must not snap the thumb back to the committed slot. */
  private timeSliderActive = false;
  /** Hardware bounds for the threads/hash sliders; replaced by the detected
   *  system_info via applyLimits once the backend answers. */
  private limits: SystemLimits = PRELIMINARY_LIMITS;
  private orientation: 'white' | 'black' = 'white';
  // Hover state for the PV preview board (lila's ceval pv-board): the
  // hovered line's first UCI identifies the line across engine re-renders,
  // pvMoves/pvUcis are collected from the line's data-board attributes, and
  // pvIndex is the hovered move (also advanced by the mouse wheel).
  private hoverLineUci: string | null = null;
  private pvMoves: (string | null)[] = [];
  private pvUcis: string[] = [];
  private pvIndex: number | null = null;
  private wheelAccum = 0;
  private pvBoardEl?: HTMLElement;
  private pvBoardCg?: Api;
  /** PV line indices (0-based) the user expanded past the single-row
   *  ellipsised view. Survives re-renders (moves played, new evals) and,
   *  via onLinesWrap → settings persistence, app restarts. */
  private expandedLines = new Set<number>();
  /** Layout-editor template mode: show a stable worst-case footprint while
   *  remembering the live state and the user's real line wrapping. */
  private templateMode = false;
  private templateExpandedLines: Set<number> | undefined;

  constructor(
    cevalHost: HTMLElement,
    private gaugeEl: HTMLElement,
    private actions: EvalPanelActions,
  ) {
    this.doc = cevalHost.ownerDocument;
    this.buildBar(cevalHost);
    this.buildGauge();
    const win = this.doc.defaultView;
    const reposition = (): void => this.positionSettings();
    win?.addEventListener('resize', reposition);
    this.doc.addEventListener('scroll', reposition, true);
  }

  update(state: ClientState, orientation: 'white' | 'black'): void {
    this.lastState = state;
    this.orientation = orientation;
    // A running engine keeps updating while the layout editor is open. Keep
    // the live snapshot but leave the template on screen until editing ends.
    if (this.templateMode) return;
    this.render(state, orientation);
  }

  private render(state: ClientState, orientation: 'white' | 'black'): void {
    this.renderBar(state);
    this.renderPvs(state);
    this.renderGauge(state, orientation);
    if (!this.settingsEl.hidden) this.syncSettings(state.settings);
  }

  /** Swap the panel into its layout-editor template: five expanded PV lines,
   *  the maximum footprint, without touching the persisted user settings. */
  setTemplate(active: boolean): void {
    if (this.templateMode === active) return;
    this.templateMode = active;
    if (active) {
      this.templateExpandedLines = new Set(this.expandedLines);
      this.expandedLines = new Set([0, 1, 2, 3, 4]);
      this.render(this.templateState(), this.orientation);
      return;
    }
    if (this.templateExpandedLines) {
      this.expandedLines = this.templateExpandedLines;
      this.templateExpandedLines = undefined;
    }
    if (this.lastState) this.render(this.lastState, this.orientation);
  }

  private templateState(): ClientState {
    const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const moves = [
      'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5',
      'd2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 f1d3 d7d5 g1f3 c7c5',
      'c2c4 e7e5 b1c3 g8f6 g1f3 b8c6 g2g3 d7d5 c4d5 f6d5 f1g2 d5b6',
      'g1f3 d7d5 g2g3 g8f6 f1g2 g7g6 e1g1 f8g7 d2d3 e8g8 b1d2 b8c6',
      'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 f1e2 e7e5',
    ];
    const scores: WhiteScore[] = [
      { cp: 24 },
      { cp: 12 },
      { cp: 8 },
      { cp: 3 },
      { cp: -6 },
    ];
    const settings: EngineSettings = this.lastState?.settings
      ? { ...this.lastState.settings, multipleLines: 5 }
      : {
          multipleLines: 5,
          multipleArrows: 0,
          movetimeMs: 1000,
          threads: 1,
          hashMb: 16,
          engineId: '',
        };
    return {
      status: 'ready',
      enabled: true,
      settings,
      fen,
      eval: {
        depth: 24,
        nodes: 12_500_000,
        millis: 1500,
        pvs: moves.map((line, index) => ({
          score: scores[index]!,
          moves: line.split(' '),
        })),
      },
    };
  }

  /** Rebuild the engine select after configured engines are added, edited or
   *  removed. The current value is preserved when it still exists. */
  refreshEngines(): void {
    const select = this.inputs.engineId as HTMLSelectElement | undefined;
    if (!select) return;
    const current = select.value;
    this.fillEngineSelect(select, this.lastState?.settings.engineId ?? current);
    if (this.lastState) this.syncSettings(this.lastState.settings);
  }

  /** Fill an engine select from the registry. With no configured engine the
   *  select gets a single disabled placeholder instead of claiming a
   *  built-in that cannot exist in a git checkout. */
  private fillEngineSelect(select: HTMLSelectElement, wanted?: string): void {
    select.replaceChildren();
    if (ENGINE_REGISTRY.length === 0) {
      const placeholder = this.doc.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'No engine configured';
      placeholder.disabled = true;
      select.append(placeholder);
      select.value = '';
      return;
    }
    for (const def of ENGINE_REGISTRY) {
      const option = this.doc.createElement('option');
      option.value = def.id;
      option.textContent = def.label;
      select.append(option);
    }
    if (wanted && [...select.options].some(option => option.value === wanted)) {
      select.value = wanted;
    }
  }

  /** Current Threads slider ceiling: the lower of the engine's announced
   *  maximum and this machine's logical processors. */
  private currentThreadsMax(): number {
    const limit = threadsMax(this.limits);
    const declared = this.threadsEntry?.declaredOption;
    if (!declared) return limit;
    const effective = applySystemLimits([declared], this.limits)[0];
    return effective?.type === 'spin' ? Math.max(1, Math.min(limit, effective.max)) : limit;
  }

  /** Current Hash/RamLimitMb slider steps. The option's effective range is
   *  always the lower of the engine's announced maximum and the system cap
   *  (safe Hash cap for Hash, total RAM for Lc0's RamLimitMb). Its minimum is
   *  kept when non-zero, and 0 (Lc0's "unlimited") is an explicit first step. */
  private currentHashValues(): readonly number[] {
    const declared = this.hashEntry?.declaredOption;
    if (!declared || declared.type !== 'spin') {
      return hashSliderValues(hashCapMb(this.limits));
    }
    const effective = applySystemLimits([declared], this.limits)[0];
    if (!effective || effective.type !== 'spin') {
      return hashSliderValues(hashCapMb(this.limits));
    }
    const max = Math.max(effective.min, effective.max);
    if (max <= 0) return [max];
    let values = hashSliderValues(max);
    if (effective.min > 1) values = values.filter(value => value >= effective.min);
    if (values.length === 0) values = [max];
    if (effective.min <= 0 && values[0] !== 0) values = [0, ...values];
    return values;
  }

  /** Rebind the dedicated Threads/Hash sliders to their current engine and
   *  system ranges. */
  private refreshQuickSliderBounds(): void {
    const threads = this.inputs.threads as HTMLInputElement | undefined;
    if (threads) {
      threads.min = '1';
      threads.max = String(this.currentThreadsMax());
    }
    const hash = this.inputs.hashMb as HTMLInputElement | undefined;
    if (hash) {
      hash.min = '0';
      hash.max = String(Math.max(0, this.currentHashValues().length - 1));
    }
    const hashName = this.hashEntry?.option.name;
    if (this.hashLabelEl) {
      this.hashLabelEl.textContent =
        hashName && isMemoryHashOptionName(hashName) ? hashName : 'Hash (MB)';
    }
  }

  /** Rebound the threads/hash sliders to the detected hardware and re-sync
   *  the open panel (or next open) against the new ranges. */
  applyLimits(limits: SystemLimits): void {
    this.limits = limits;
    this.refreshQuickSliderBounds();
    if (!this.settingsEl.hidden && this.lastState) this.syncSettings(this.lastState.settings);
  }

  /**
   * Render the dynamic engine quick settings from the definitions the
   * selected engine supports (NN Cache, Minibatch, …; Threads/Hash keep their
   * sliders in this section, MultiPV binds to Multiple lines above).
   * Entries come from `resolveQuickSettings`, so ranges and values match the
   * extensive configuration window exactly — including system caps.
   */
  setQuickSettings(
    entries: readonly ResolvedQuickSetting[],
    supported: { threads: boolean; hash: boolean },
  ): void {
    if (this.threadsRowEl) this.threadsRowEl.hidden = !supported.threads;
    if (this.hashRowEl) this.hashRowEl.hidden = !supported.hash;
    this.threadsEntry = entries.find(entry => entry.definition.id === 'threads');
    this.hashEntry = entries.find(entry => entry.definition.id === 'hash');
    const genericEntries = entries.filter(entry => entry.definition.binding === 'generic');
    this.refreshQuickSliderBounds();
    const host = this.quickSettingsEl;
    const entriesHost = this.quickEntriesEl;
    if (!host || !entriesHost) return;
    entriesHost.replaceChildren();
    genericEntries.forEach((entry, index) => {
      const rowEl = this.doc.createElement('div');
      rowEl.className = 'ceval__setting ceval__quick-setting';
      rowEl.dataset.quickSetting = entry.definition.id;
      const label = this.doc.createElement('span');
      label.className = 'ceval__label';
      label.textContent = entry.definition.label;
      const valueEl = this.doc.createElement('span');
      valueEl.className = 'ceval__value';
      valueEl.textContent = entry.activeValue ?? '';
      if (entry.activeValue !== entry.value) {
        valueEl.title = `Active: ${entry.activeValue ?? ''}`;
      }
      if (entry.definition.presets && entry.definition.presets.length > 0) {
        rowEl.append(label, this.categoricalQuickControl(entry), valueEl);
      } else {
        const control = createOptionControl(this.doc, {
          option: entry.option,
          value: entry.value,
          id: `quick-option-${index}`,
          handlers: {
            onValueChange: raw => {
              const valid = normalizeOptionValue(entry.option, raw);
              if (valid !== null) this.actions.onQuickSetting?.(entry.option.name, valid);
              return valid !== null;
            },
            onButtonAction: () => undefined,
          },
        });
        rowEl.append(label, control, valueEl);
      }
      entriesHost.append(rowEl);
    });
    host.hidden = genericEntries.length === 0 && !supported.threads && !supported.hash;
    if (!this.settingsEl.hidden) {
      if (this.lastState) this.syncSettings(this.lastState.settings);
      this.positionSettings();
    }
  }

  /**
   * Categorical quick control in the shape of the search-time row: a preset
   * select plus a typable numeric box showing the current value. Choosing a
   * preset fills the box; typing a preset value selects that preset, typing
   * anything else selects Custom. Commits through `onQuickSetting`.
   */
  private categoricalQuickControl(entry: ResolvedQuickSetting): HTMLElement {
    const presets = entry.definition.presets!;
    const wrap = this.doc.createElement('div');
    wrap.className = 'ceval__quick-categorical';
    let committed = entry.value ?? '';

    const presetFor = (value: string) =>
      presets.find(preset => String(preset.value) === value);
    const select = this.doc.createElement('select');
    select.setAttribute('aria-label', entry.definition.label);
    for (const preset of presets) {
      const item = this.doc.createElement('option');
      item.value = String(preset.value);
      item.textContent = preset.label;
      select.append(item);
    }
    const customItem = this.doc.createElement('option');
    customItem.value = '__custom__';
    customItem.textContent = 'Custom';
    select.append(customItem);
    select.value = presetFor(committed) ? committed : '__custom__';

    const input = this.doc.createElement('input');
    input.type = 'number';
    input.className = 'ceval__num';
    input.min = '0';
    input.step = '1';
    input.value = committed;
    input.setAttribute('aria-label', `${entry.definition.label} value`);

    select.addEventListener('change', () => {
      if (select.value === '__custom__') {
        input.focus();
        input.select();
        return;
      }
      input.value = select.value;
      committed = select.value;
      this.actions.onQuickSetting?.(entry.option.name, select.value);
    });
    input.addEventListener('input', () => {
      // Live position feedback like the time slider: a typed preset selects
      // itself, anything else is Custom. Commits happen on change.
      select.value = presetFor(input.value.trim()) ? input.value.trim() : '__custom__';
    });
    input.addEventListener('change', () => {
      const valid = normalizeOptionValue(entry.option, input.value);
      if (valid === null) {
        input.value = committed;
        select.value = presetFor(committed) ? committed : '__custom__';
        return;
      }
      committed = valid;
      input.value = valid;
      select.value = presetFor(valid) ? valid : '__custom__';
      this.actions.onQuickSetting?.(entry.option.name, valid);
    });

    wrap.append(select, input);
    return wrap;
  }

  /** Install the persisted wrap-toggle state (loaded from settings) and
   *  re-render the current lines against it. */
  setExpandedLines(lines: Set<number>): void {
    // While templating, keep the user's real preference aside; the template
    // itself must stay fully expanded.
    if (this.templateMode) {
      this.templateExpandedLines = new Set(lines);
      return;
    }
    this.expandedLines = new Set(lines);
    if (this.lastState) this.renderPvs(this.lastState);
  }

  /** Settings → Engines: show the total number of evaluated positions
   *  (nodes) after the node rate. */
  setShowEvaluatedNodes(show: boolean): void {
    this.showEvalNodes = show;
    if (this.lastState) this.update(this.lastState, this.orientation);
  }

  private buildBar(host: HTMLElement): void {
    host.innerHTML = '';

    const bar = this.doc.createElement('div');
    bar.className = 'ceval';
    this.barEl = bar;

    const mainRow = this.doc.createElement('div');
    mainRow.className = 'ceval__row ceval__row--main';

    this.switchEl = this.doc.createElement('button');
    this.switchEl.type = 'button';
    this.switchEl.className = 'ceval__switch';
    this.switchEl.setAttribute('role', 'switch');
    this.switchEl.setAttribute('aria-label', 'Toggle local evaluation');
    this.switchEl.addEventListener('click', () => {
      this.actions.onToggle(this.switchEl.getAttribute('aria-checked') !== 'true');
    });

    this.pearlEl = this.doc.createElement('span');
    this.pearlEl.className = 'ceval__pearl';

    this.engineNameEl = this.doc.createElement('span');
    this.engineNameEl.className = 'ceval__engine-name';

    this.metaEl = this.doc.createElement('span');
    this.metaEl.className = 'ceval__meta';

    this.gearEl = this.doc.createElement('button');
    this.gearEl.type = 'button';
    this.gearEl.className = 'ceval__gear icon-btn';
    this.gearEl.setAttribute('aria-label', 'Engine settings');
    this.gearEl.setAttribute('aria-expanded', 'false');
    this.gearEl.innerHTML =
      '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2.5 4h11"/><path d="M2.5 8h11"/><path d="M2.5 12h11"/></svg>';
    this.gearEl.addEventListener('click', () => this.toggleSettings());

    const progress = this.doc.createElement('div');
    progress.className = 'ceval__progress';
    this.progressEl = this.doc.createElement('span');
    progress.append(this.progressEl);

    this.retryEl = this.doc.createElement('button');
    this.retryEl.type = 'button';
    this.retryEl.className = 'ceval__retry';
    this.retryEl.textContent = 'Retry';
    this.retryEl.title = 'Restart the engine on the current position';
    this.retryEl.hidden = true;
    this.retryEl.addEventListener('click', () => this.actions.onRetry());

    // Row 1 keeps the original, taller height: power, evaluation, status and
    // the settings button. Depth/nodes/progress move to a compact second row.
    mainRow.append(
      this.switchEl,
      this.pearlEl,
      this.engineNameEl,
      this.metaEl,
      this.retryEl,
      this.gearEl,
    );

    const statsRow = this.doc.createElement('div');
    statsRow.className = 'ceval__row ceval__row--stats';
    this.depthEl = this.doc.createElement('span');
    this.depthEl.className = 'ceval__depth';
    this.nodesEl = this.doc.createElement('span');
    this.nodesEl.className = 'ceval__nodes';
    this.nodeTotalEl = this.doc.createElement('span');
    this.nodeTotalEl.className = 'ceval__node-total';
    statsRow.append(this.depthEl, this.nodesEl, this.nodeTotalEl, progress);

    bar.append(mainRow, statsRow);
    host.append(bar);

    this.settingsEl = this.doc.createElement('div');
    this.settingsEl.className = 'ceval__settings';
    this.settingsEl.hidden = true;
    this.buildSettings(this.settingsEl);
    host.append(this.settingsEl);

    this.pvBoxEl = this.doc.createElement('div');
    this.pvBoxEl.className = 'pv_box';
    // Delegated listeners survive renderPvs' row rebuilds (engine updates
    // re-render the lines several times a second). Desktop hover shows the
    // preview board; a click plays the line up to the clicked move.
    this.pvBoxEl.addEventListener('mouseover', e => this.onPvMouseOver(e as MouseEvent));
    this.pvBoxEl.addEventListener('mouseleave', () => this.resetPvHover());
    this.pvBoxEl.addEventListener('wheel', e => this.onPvWheel(e as WheelEvent), {
      passive: false,
    });
    this.pvBoxEl.addEventListener('click', e => this.onPvClick(e as MouseEvent));
    host.append(this.pvBoxEl);
  }

  private buildSettings(el: HTMLElement): void {
    const labelEl = (text: string): HTMLElement => {
      const span = this.doc.createElement('span');
      span.className = 'ceval__label';
      span.textContent = text;
      return span;
    };
    const groupTitle = (text: string): HTMLElement => {
      const title = this.doc.createElement('div');
      title.className = 'ceval__group-title';
      title.textContent = text;
      return title;
    };
    const row = (labelText: string, ...controls: HTMLElement[]): HTMLElement => {
      const rowEl = this.doc.createElement('label');
      rowEl.className = 'ceval__setting';
      rowEl.append(labelEl(labelText), ...controls);
      return rowEl;
    };
    const slider = (key: keyof EngineSettings, min: number, max: number): HTMLInputElement => {
      const input = this.doc.createElement('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = '1';
      input.dataset.setting = key;
      return input;
    };
    const valueSpan = (key: keyof EngineSettings): HTMLElement => {
      const span = this.doc.createElement('span');
      span.className = 'ceval__value';
      span.dataset.value = key;
      this.valueEls[key] = span;
      return span;
    };
    const showValue = (key: keyof EngineSettings, value: string): void => {
      const el = this.valueEls[key];
      if (el && el.textContent !== value) el.textContent = value;
    };

    // Engine (registry-backed select — only configured engines are listed).
    const engineSel = this.doc.createElement('select');
    engineSel.dataset.setting = 'engineId';
    engineSel.setAttribute('aria-label', 'Engine');
    this.fillEngineSelect(engineSel, this.lastState?.settings.engineId);
    engineSel.addEventListener('change', () => {
      this.actions.onSetting('engineId', engineSel.value);
    });
    this.inputs.engineId = engineSel;

    // Search time: slider (predefined slots + Infinite) + true-value label +
    // numeric seconds input (1..3600). The slider is only a handle position
    // for custom times — the label always shows the effective value.
    const timeRow = this.doc.createElement('div');
    timeRow.className = 'ceval__setting ceval__setting--time';
    const timeRange = slider('movetimeMs', 0, MOVE_TIME_SLOTS.length - 1);
    timeRange.setAttribute('aria-label', 'Search time slider');
    this.timeValueEl = valueSpan('movetimeMs');
    this.timeNumEl = this.doc.createElement('input');
    this.timeNumEl.type = 'number';
    this.timeNumEl.min = '1';
    this.timeNumEl.max = '3600';
    this.timeNumEl.step = '1';
    this.timeNumEl.placeholder = '∞';
    this.timeNumEl.className = 'ceval__num';
    this.timeNumEl.dataset.setting = 'movetimeSeconds';
    this.timeNumEl.setAttribute('aria-label', 'Search time in seconds');
    const syncTimeFromSlider = (): void => {
      this.timeValueEl.textContent = movetimeLabel(MOVE_TIME_SLOTS[Number(timeRange.value)]!);
    };
    // While the thumb is held, engine state pushes arrive several times a
    // second. Mark the drag so syncTime never rewrites the value underneath
    // the user; the committed value is applied after release.
    timeRange.addEventListener('pointerdown', () => {
      this.timeSliderActive = true;
    });
    timeRange.addEventListener('pointerup', () => {
      this.timeSliderActive = false;
    });
    timeRange.addEventListener('pointercancel', () => {
      this.timeSliderActive = false;
    });
    timeRange.addEventListener('blur', () => {
      this.timeSliderActive = false;
    });
    timeRange.addEventListener('input', syncTimeFromSlider);
    timeRange.addEventListener('change', () => {
      this.timeSliderActive = false;
      syncTimeFromSlider();
      this.actions.onSetting('movetimeMs', MOVE_TIME_SLOTS[Number(timeRange.value)]!);
    });
    this.timeNumEl.addEventListener('change', () => {
      const seconds = parseCustomSeconds(this.timeNumEl.value);
      if (seconds === null) {
        // Invalid/empty input: never reach the engine — show the effective value.
        this.syncTime(this.lastState?.settings ?? { movetimeMs: 8000 }, true);
        return;
      }
      showValue('movetimeMs', movetimeLabel(seconds * 1000));
      this.actions.onSetting('movetimeMs', seconds * 1000);
    });
    this.inputs.movetimeMs = timeRange;
    timeRow.append(labelEl('Search time'), timeRange, this.timeValueEl, this.timeNumEl);

    const lines = slider('multipleLines', 0, 5);
    lines.addEventListener('input', () => showValue('multipleLines', lines.value));
    lines.addEventListener('change', () => {
      showValue('multipleLines', lines.value);
      this.actions.onSetting('multipleLines', Number(lines.value));
    });
    this.inputs.multipleLines = lines;

    const arrows = slider('multipleArrows', 0, 5);
    arrows.addEventListener('input', () => showValue('multipleArrows', arrows.value));
    arrows.addEventListener('change', () => {
      showValue('multipleArrows', arrows.value);
      this.actions.onSetting('multipleArrows', Number(arrows.value));
    });
    this.inputs.multipleArrows = arrows;

    const linesRow = row('Multiple lines', lines, valueSpan('multipleLines'));
    const arrowsRow = row('Multiple arrows', arrows, valueSpan('multipleArrows'));

    // Threads slider, bounded by the lower of the engine maximum and the
    // machine's logical CPUs.
    const threads = slider('threads', 1, threadsMax(this.limits));
    threads.addEventListener('input', () => showValue('threads', threads.value));
    threads.addEventListener('change', () => {
      showValue('threads', threads.value);
      this.actions.onSetting('threads', Number(threads.value));
    });
    this.inputs.threads = threads;

    // Hash as a slider over logarithmic (power-of-two) steps — position 1 is
    // 16 MB, 2 is 32 MB, … — up to the lower of the engine maximum and the
    // machine's cap (safe Hash cap, or total RAM for Lc0's RamLimitMb).
    const hash = slider('hashMb', 0, this.currentHashValues().length - 1);
    hash.addEventListener('input', () =>
      showValue('hashMb', String(this.currentHashValues()[Number(hash.value)] ?? 16)),
    );
    hash.addEventListener('change', () => {
      const mb = this.currentHashValues()[Number(hash.value)] ?? 16;
      showValue('hashMb', String(mb));
      this.actions.onSetting('hashMb', mb);
    });
    this.inputs.hashMb = hash;

    const threadsRow = row('Threads', threads, valueSpan('threads'));
    this.threadsRowEl = threadsRow;
    const hashRow = row('Hash (MB)', hash, valueSpan('hashMb'));
    this.hashRowEl = hashRow;
    this.hashLabelEl = hashRow.querySelector<HTMLElement>('.ceval__label') ?? undefined;

    // Engine quick settings: the Threads/Hash sliders above plus the
    // dynamic entries filled in by setQuickSettings (categorical NN Cache /
    // Minibatch controls). The whole section hides while the selected engine
    // supports none of it.
    this.quickSettingsEl = this.doc.createElement('div');
    this.quickSettingsEl.className = 'ceval__quick-settings';
    this.quickSettingsEl.dataset.quickSettings = '';
    this.quickSettingsEl.hidden = true;
    const quickTitle = this.doc.createElement('div');
    quickTitle.className = 'ceval__group-title';
    quickTitle.textContent = 'Engine Quick Settings';
    this.quickEntriesEl = this.doc.createElement('div');
    this.quickSettingsEl.append(quickTitle, threadsRow, hashRow, this.quickEntriesEl);
    this.refreshQuickSliderBounds();

    el.append(
      groupTitle('Engine'),
      row('Engine', engineSel),
      groupTitle('Analysis'),
      timeRow,
      linesRow,
      arrowsRow,
      this.quickSettingsEl,
    );
  }

  private toggleSettings(): void {
    const open = this.settingsEl.hidden === true;
    this.settingsEl.hidden = !open;
    this.gearEl.setAttribute('aria-expanded', String(open));
    this.gearEl.classList.toggle('active', open);
    if (open) {
      if (this.lastState) this.syncSettings(this.lastState.settings);
      this.positionSettings();
      this.actions.onSettingsOpened?.();
    }
    this.syncOverlay();
  }

  /** Float the settings card under the engine bar. It is `position: fixed`, so
   *  the engine component's overflow clip can never cut it off; the layout
   *  item is lifted separately so sibling components cannot paint over it. */
  private positionSettings(): void {
    if (this.settingsEl.hidden) return;
    const anchor = this.barEl.getBoundingClientRect();
    const win = this.doc.defaultView;
    const viewportWidth = win?.innerWidth || 1024;
    const viewportHeight = win?.innerHeight || 768;
    const margin = 8;
    const width = Math.max(
      200,
      Math.min(anchor.width || 260, viewportWidth - margin * 2),
    );
    const left = Math.max(
      margin,
      Math.min(anchor.left || margin, viewportWidth - width - margin),
    );
    const top = Math.max(margin, Math.min((anchor.bottom || 0) + 4, viewportHeight - 120));
    this.settingsEl.style.left = `${left}px`;
    this.settingsEl.style.top = `${top}px`;
    this.settingsEl.style.width = `${width}px`;
    this.settingsEl.style.maxHeight = `${Math.max(120, viewportHeight - top - margin)}px`;
  }

  /** Lift the whole engine layout item while a popover (settings or the PV
   *  preview) is visible. Fixed descendants still paint inside this item's
   *  stacking context, so without this the move tree would cover them. */
  private syncOverlay(): void {
    const active =
      !this.settingsEl.hidden ||
      (this.pvBoardEl !== undefined && !this.pvBoardEl.hidden);
    // Resolve lazily: the layout manager adds `.layout-item` after the panel
    // is constructed, so caching this at construction would miss it.
    this.barEl.closest<HTMLElement>('.layout-item')?.classList.toggle(
      'layout-item--overlay',
      active,
    );
  }

  private syncSettings(s: EngineSettings): void {
    const sync = (el: HTMLInputElement | HTMLSelectElement | undefined, value: string): void => {
      if (el && el.value !== value) el.value = value;
    };
    const show = (key: keyof EngineSettings, value: string): void => {
      const el = this.valueEls[key];
      if (el && el.textContent !== value) el.textContent = value;
    };
    const engineSelect = this.inputs.engineId as HTMLSelectElement | undefined;
    if (
      engineSelect &&
      engineSelect.value !== s.engineId &&
      [...engineSelect.options].some(option => option.value === s.engineId)
    ) {
      engineSelect.value = s.engineId;
    }
    this.syncTime(s);
    sync(this.inputs.multipleLines, String(s.multipleLines));
    sync(this.inputs.multipleArrows, String(s.multipleArrows));
    sync(this.inputs.threads, String(Math.min(s.threads, this.currentThreadsMax())));
    sync(this.inputs.hashMb, String(hashSliderIndex(s.hashMb, this.currentHashValues())));
    show('multipleLines', String(s.multipleLines));
    show('multipleArrows', String(s.multipleArrows));
    show('threads', String(s.threads));
    show('hashMb', String(s.hashMb));
  }

  /** Sync the search-time row from the effective value. The numeric input is
   *  left alone while it holds focus (unless `force`, e.g. invalid-input
   *  revert) so typing is never clobbered by state pushes. */
  private syncTime(s: Pick<EngineSettings, 'movetimeMs'>, force = false): void {
    const range = this.inputs.movetimeMs;
    const slot = String(slotIndexFor(s.movetimeMs));
    // Do not fight an in-progress drag or a focused keyboard adjustment:
    // engine info pushes would otherwise reset the thumb to the last
    // committed slot on every render.
    const editing = this.timeSliderActive || this.doc.activeElement === range;
    if (range && !editing && range.value !== slot) range.value = slot;
    const label = movetimeLabel(s.movetimeMs);
    if (this.timeValueEl && this.timeValueEl.textContent !== label) {
      this.timeValueEl.textContent = label;
    }
    const num = this.timeNumEl;
    const numValue = Number.isFinite(s.movetimeMs) ? String(s.movetimeMs / 1000) : '';
    if (num && (force || this.doc.activeElement !== num) && num.value !== numValue) {
      num.value = numValue;
    }
  }

  private renderBar(state: ClientState): void {
    const on = state.enabled;
    const hasEngine = state.settings.engineId !== '';
    const engineName = hasEngine
      ? (ENGINE_REGISTRY.find(def => def.id === state.settings.engineId)?.label ??
        'Unknown engine')
      : '';
    this.switchEl.setAttribute('aria-checked', String(on));
    this.switchEl.classList.toggle('on', on);
    this.switchEl.disabled = !hasEngine;
    this.switchEl.title = hasEngine
      ? 'Toggle engine analysis'
      : 'Configure an engine in settings first';
    this.engineNameEl.hidden = !hasEngine;
    if (this.engineNameEl.textContent !== engineName) {
      this.engineNameEl.textContent = engineName;
    }
    this.engineNameEl.title = engineName;

    const best = state.eval?.pvs[0];
    this.pearlEl.classList.toggle('threat', false);
    this.pearlEl.classList.toggle('failed', state.status === 'failed');
    this.retryEl.hidden = state.status !== 'failed';
    if (state.status === 'failed') {
      this.retryEl.title = `Restart the engine (${state.failure?.category ?? 'failure'})`;
    }

    if (state.status === 'failed') {
      this.pearlEl.textContent = '!';
      this.metaEl.textContent = state.error || 'Engine failed';
      this.metaEl.classList.add('error');
    } else {
      this.metaEl.classList.remove('error');
      this.pearlEl.textContent = !hasEngine
        ? ''
        : !on
          ? '–'
          : best
            ? scoreText(best.score)
            : state.status === 'computing' || state.status === 'starting'
              ? '…'
              : '';
      if (!hasEngine) this.metaEl.textContent = 'No engine configured';
      else if (!on) this.metaEl.textContent = 'Engine off';
      else if (state.status === 'starting') this.metaEl.textContent = 'Starting engine…';
      else if (state.status === 'recovering') this.metaEl.textContent = 'Restarting engine…';
      else if (state.status === 'computing' && !best) this.metaEl.textContent = 'Thinking…';
      else this.metaEl.textContent = '';
    }

    // Depth and nodes live on their own compact row; depth is always shown
    // with its label, nodes keep the existing Mn/s / kn/s formatting.
    const evalNow = on && hasEngine ? state.eval : undefined;
    this.depthEl.textContent = evalNow ? `Depth ${evalNow.depth}` : '';
    this.nodesEl.textContent = evalNow ? npsText(evalNow.nodes, evalNow.millis) : '';
    // Optional total node count, after the node rate (Settings → Engines).
    this.nodeTotalEl.textContent =
      evalNow && this.showEvalNodes && evalNow.nodes > 0
        ? `Nodes ${nodeTotalText(evalNow.nodes)}`
        : '';

    const pct =
      state.status === 'computing' &&
      state.eval &&
      Number.isFinite(state.settings.movetimeMs) &&
      state.settings.movetimeMs > 0
        ? Math.min(100, (state.eval.millis / state.settings.movetimeMs) * 100)
        : 0;
    this.progressEl.style.width = `${pct}%`;
  }

  private renderPvs(state: ClientState): void {
    // Remove only the line rows — the preview board element (and its
    // chessground instance) must survive engine re-renders while hovering.
    this.pvBoxEl.querySelectorAll('.pv').forEach(el => el.remove());
    const eval_ = state.eval;
    const raw = state.settings.multipleLines;
    const lines = Number.isFinite(raw) ? Math.max(0, Math.min(5, Math.trunc(raw))) : 1;
    if (!state.enabled || !eval_ || eval_.pvs.length === 0 || lines === 0) {
      this.pvBoxEl.hidden = true;
      this.resetPvHover();
      return;
    }
    this.pvBoxEl.hidden = false;
    this.pvBoxEl.dataset.fen = state.fen ?? '';
    const showScores = lines > 1;
    let shown = 0;
    for (const pv of eval_.pvs) {
      if (shown >= lines) break;
      this.pvBoxEl.append(this.renderPvLine(state, pv, showScores, shown));
      shown += 1;
    }
    // The engine redraws the lines under a resting cursor; restore the
    // preview from the new DOM (lila's snabbdom diffing preserves it
    // automatically; we rebuild imperatively).
    if (this.pvIndex !== null) this.restorePvHover();
  }

  private renderPvLine(
    state: ClientState,
    pv: PvLine,
    showScore: boolean,
    index: number,
  ): HTMLElement {
    const row = this.doc.createElement('div');
    row.className = 'pv';
    if (!this.expandedLines.has(index)) row.classList.add('pv--nowrap');
    if (pv.moves[0]) row.dataset.uci = pv.moves[0];
    if (showScore) {
      const strong = this.doc.createElement('strong');
      strong.textContent = scoreText(pv.score);
      row.append(strong);
    }
    if (!state.fen) return row;
    const displays = pvMoveDisplays(state.fen, pv.moves);
    if (displays.length === 0 && pv.moves.length > 0) {
      // Unparseable fen: show the raw UCI text (not clickable).
      const span = this.doc.createElement('span');
      span.textContent = pv.moves.slice(0, MAX_PV_MOVES).join(' ');
      row.append(span);
      return row;
    }
    for (const d of displays) {
      if (d.moveNumber) {
        const num = this.doc.createElement('span');
        num.className = 'pv__num';
        num.textContent = d.moveNumber;
        row.append(num);
      }
      const span = this.doc.createElement('span');
      span.className = 'pv-san';
      span.dataset.moveIndex = String(d.index);
      span.dataset.board = `${d.boardFen}|${d.uci}`;
      span.textContent = d.san;
      row.append(span);
    }
    // lila's pv-wrap-toggle: flips this line between the single-row
    // ellipsised view and the fully wrapped one (▲/▼ via CSS).
    const toggle = this.doc.createElement('span');
    toggle.className = 'pv-wrap-toggle';
    row.append(toggle);
    return row;
  }

  /** mouseover (delegated): hovering a move shows the preview board at the
   *  position after that move, with the move highlighted as lastMove. */
  private onPvMouseOver(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const san = (target.closest?.('.pv-san') ?? null) as HTMLElement | null;
    if (!san?.dataset.board) return;
    const line = san.closest('.pv') as HTMLElement | null;
    if (!line) return;
    this.hoverLineUci = line.dataset.uci ?? null;
    this.collectPvLine(line);
    this.pvIndex = Number(san.dataset.moveIndex);
    this.showPvBoard(san.dataset.board);
  }

  /** click (delegated): the wrap toggle flips the line's expanded state;
   *  a move click plays the line's moves up to and including it on the main
   *  board and in the move tree. On touch there is no preceding hover, so
   *  the tapped span sets the index itself. */
  private onPvClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    if (target.closest?.('.pv-wrap-toggle')) {
      e.preventDefault();
      const line = target.closest('.pv') as HTMLElement | null;
      if (line) this.toggleLineWrap(line);
      return;
    }
    const san = (target.closest?.('.pv-san') ?? null) as HTMLElement | null;
    if (san?.dataset.board) {
      const line = san.closest('.pv') as HTMLElement | null;
      if (line) {
        this.hoverLineUci = line.dataset.uci ?? null;
        this.collectPvLine(line);
        this.pvIndex = Number(san.dataset.moveIndex);
      }
    }
    const pvIndex = this.pvIndex;
    if (pvIndex === null || pvIndex >= this.pvUcis.length) return;
    e.preventDefault();
    this.actions.onPvClick(this.pvUcis.slice(0, pvIndex + 1));
    this.resetPvHover();
  }

  /** Flip one line between the collapsed (single ellipsised row) and the
   *  expanded (wrapped) view, and hand the new set to the persist action. */
  private toggleLineWrap(line: HTMLElement): void {
    const index = [...this.pvBoxEl.querySelectorAll('.pv')].indexOf(line);
    if (index < 0) return;
    if (this.expandedLines.has(index)) this.expandedLines.delete(index);
    else this.expandedLines.add(index);
    line.classList.toggle('pv--nowrap', !this.expandedLines.has(index));
    this.actions.onLinesWrap(new Set(this.expandedLines));
  }

  /** wheel (delegated): step the preview board through the hovered line.
   *  Port of lila's stepwiseScroll: pixel deltas accumulate until they
   *  cross a threshold (macOS trackpads emit tiny deltas), and ctrl-wheel
   *  (touchpad zoom) is left alone. */
  private onPvWheel(e: WheelEvent): void {
    if (e.ctrlKey) return;
    if (this.pvIndex === null) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (e.deltaMode === 0) {
      this.wheelAccum += e.deltaY;
      if (isMac() && Math.abs(this.wheelAccum) < 10) return;
    }
    this.wheelAccum = 0;
    if (e.deltaY < 0 && this.pvIndex > 0) this.pvIndex -= 1;
    else if (e.deltaY > 0 && this.pvIndex < this.pvMoves.length - 1) this.pvIndex += 1;
    const board = this.pvMoves[this.pvIndex];
    if (board) this.showPvBoard(board);
  }

  private collectPvLine(line: HTMLElement): void {
    this.pvMoves = [...line.querySelectorAll<HTMLElement>('span.pv-san')].map(
      s => s.dataset.board ?? null,
    );
    this.pvUcis = this.pvMoves.map(b => b?.split('|')[1] ?? '');
  }

  /** Re-read the hovered line from freshly rendered DOM (after an engine
   *  update rebuilt the rows) and re-show the preview at the same index. */
  private restorePvHover(): void {
    const line = [...this.pvBoxEl.querySelectorAll<HTMLElement>('div.pv')].find(
      l => l.dataset.uci === this.hoverLineUci,
    );
    if (!line) {
      this.resetPvHover();
      return;
    }
    this.collectPvLine(line);
    const board = this.pvIndex !== null ? this.pvMoves[this.pvIndex] : null;
    if (board) this.showPvBoard(board);
    else this.resetPvHover();
  }

  private resetPvHover(): void {
    this.pvIndex = null;
    this.hoverLineUci = null;
    this.pvMoves = [];
    this.pvUcis = [];
    this.hidePvBoard();
  }

  /** Show the preview board at `boardAttr` ("<boardFen>|<uci>"), below the
   *  PV box like lila's ceval preview. The chessground instance is created
   *  once and reconfigured with set() on every step. */
  private showPvBoard(boardAttr: string): void {
    const [fen, uci] = boardAttr.split('|');
    const config: CgConfig = {
      fen,
      lastMove: uciToMove(uci),
      orientation: this.orientation,
      coordinates: false,
      viewOnly: true,
      drawable: { enabled: false, visible: false },
    };
    if (!this.pvBoardCg) {
      const board = this.doc.createElement('div');
      board.className = 'pv-board';
      const square = this.doc.createElement('div');
      square.className = 'pv-board-square';
      const cgWrap = this.doc.createElement('div');
      cgWrap.className = 'cg-wrap is2d';
      square.append(cgWrap);
      board.append(square);
      // The board is a descendant of pvBox so enter/leave semantics keep it
      // alive while hovered, but fixed positioning lets it escape the
      // engine panel's overflow clip.
      board.addEventListener('mouseleave', () => this.resetPvHover());
      this.pvBoxEl.append(board);
      this.pvBoardEl = board;
      this.pvBoardCg = Chessground(cgWrap, config);
    } else {
      this.pvBoardCg.set(config);
    }
    this.positionPvBoard();
    this.pvBoardEl!.hidden = false;
    this.syncOverlay();
  }

  /** Anchor the fixed preview just under the PV box, clamped inside the
   *  viewport so it can never hang off the bottom or right edge. */
  private positionPvBoard(): void {
    const board = this.pvBoardEl;
    if (!board) return;
    const win = this.doc.defaultView;
    const viewportWidth = win?.innerWidth || 1024;
    const viewportHeight = win?.innerHeight || 768;
    const size = Math.min(
      240,
      viewportWidth * 0.8,
      Math.min(viewportWidth, viewportHeight) * 0.4,
    );
    const anchor = this.pvBoxEl.getBoundingClientRect();
    const margin = 4;
    const left = Math.max(
      margin,
      Math.min((anchor.left || 0) + 41.6, viewportWidth - size - margin),
    );
    const top = Math.max(
      margin,
      Math.min((anchor.bottom || 0) + margin, viewportHeight - size - margin),
    );
    board.style.width = `${size}px`;
    board.style.left = `${left}px`;
    board.style.top = `${top}px`;
  }

  private hidePvBoard(): void {
    if (this.pvBoardEl) this.pvBoardEl.hidden = true;
    this.syncOverlay();
  }

  private buildGauge(): void {
    this.gaugeEl.innerHTML = '';
    this.gaugeFill = this.doc.createElement('div');
    this.gaugeFill.className = 'eval-gauge__fill';
    this.gaugeEl.append(this.gaugeFill);
    for (let i = 0; i < 7; i++) {
      const tick = this.doc.createElement('span');
      tick.className = i === 3 ? 'tick zero' : 'tick';
      tick.style.height = `${(i + 1) * 12.5}%`;
      this.gaugeEl.append(tick);
    }
  }

  private renderGauge(state: ClientState, orientation: 'white' | 'black'): void {
    const best = state.enabled ? state.eval?.pvs[0] : undefined;
    this.gaugeEl.classList.toggle('empty', !best);
    this.gaugeEl.classList.toggle('reverse', orientation === 'black');
    const chance = best
      ? winningChances(best.score, state.fen ? sideToMoveOf(state.fen) : undefined)
      : 0;
    // White fills from the bottom; ev = +1 → 100% white, −1 → 0%.
    this.gaugeFill.style.height = `${(chance + 1) * 50}%`;
  }
}
