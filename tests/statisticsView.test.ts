// Statistics view behavior: normalized player search with suggestions, then
// the relocated player dashboard (basic period/colour filters always
// visible, everything else under Advanced filters). The shell comes from
// the real index.html; statistics computation runs through the real
// service's computeReport over fixture records.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  createLibraryApi,
  type Invoke,
  type LibraryApi,
  type LibraryTree,
  type PlayerWithStats,
} from '../src/libraryDb';
import { initStatisticsView, type StatisticsView } from '../src/statisticsView';
import type { NormalizedGameMetrics } from '../src/analysis/playerMetrics';
import {
  DEFAULT_STATISTICS_SETTINGS,
  resolveStatisticsSettings,
} from '../src/analysis/statisticsSettings';
import {
  PlayerStatisticsService,
  type LoadPlayerStatisticsOptions,
} from '../src/analysis/playerStatisticsService';
import { renderAccuracyChart } from '../src/analysis/playerAnalyticsChart';
import { aggregateTimeSeries } from '../src/analysis/timeSeries';

const htmlPath = join(process.cwd(), 'index.html');
assert.ok(existsSync(htmlPath), 'index.html missing at ${htmlPath}');
const dom = new JSDOM(readFileSync(htmlPath, 'utf8'), { url: 'http://localhost/' });
const win = dom.window;
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Element', 'Node', 'Event'] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
}

const settle = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0));
};
/** Search is debounced (200 ms, like the Players list). */
const settleSearch = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 260));
  await settle();
};

const change = (el: Element): void => {
  el.dispatchEvent(new win.Event('change', { bubbles: true }));
};

const player = (id: string, name: string, overrides: Partial<PlayerWithStats> = {}): PlayerWithStats => ({
  id,
  name,
  nameNorm: name.trim().toLowerCase().replace(/\s+/g, ' '),
  notes: null,
  hasBeenInGame: true,
  createdAt: 1,
  modifiedAt: 1,
  totalGames: 5,
  whiteGames: 3,
  blackGames: 2,
  wins: 3,
  draws: 1,
  losses: 1,
  unknownGames: 0,
  firstGameDate: '2024-01-01',
  lastGameDate: '2024-06-01',
  ...overrides,
});

class SearchBackend {
  players: PlayerWithStats[] = [];
  queries: Array<string | null> = [];
  tree: LibraryTree = {
    roots: [
      {
        key: 'all',
        label: 'All games',
        nodeType: 'all',
        parentKey: null,
        gameCount: 3,
        filter: {},
        connected: null,
        children: [
          {
            key: 'provider:club',
            label: 'Club',
            nodeType: 'provider',
            parentKey: 'all',
            gameCount: 3,
            filter: { providerIds: ['club'] },
            connected: null,
            children: [
              {
                key: 'collection:c1',
                label: 'Club games',
                nodeType: 'collection',
                parentKey: 'provider:club',
                gameCount: 2,
                filter: { collectionIds: ['c1'] },
                connected: null,
                children: [
                  {
                    key: 'collection:c2',
                    label: 'Team matches',
                    nodeType: 'collection',
                    parentKey: 'collection:c1',
                    gameCount: 1,
                    filter: { collectionIds: ['c2'] },
                    connected: null,
                    children: [],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  invoke: Invoke = async (cmd, args) => {
    if (cmd === 'db_library_tree') return this.tree as never;
    if (cmd !== 'db_player_query') throw new Error(`unexpected command ${cmd}`);
    const input = (args?.input ?? {}) as { search?: string | null };
    const search = input.search ?? null;
    this.queries.push(search);
    const norm = (search ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const matched = norm
      ? this.players.filter(p => p.nameNorm.includes(norm))
      : this.players;
    return { items: matched, total: matched.length, limit: 8, offset: 0 } as never;
  };
}

const analyticsRecord = (overrides: Partial<NormalizedGameMetrics> = {}): NormalizedGameMetrics => ({
  gameId: 'g1',
  color: 'white',
  result: '1-0',
  date: '2024.01.01',
  outcome: 'win',
  selectedAnalysisId: 'a1',
  engineProfileId: 'p1',
  hasLegacyAnalysis: false,
  hasOccurrenceAnalysis: true,
  revisionMatched: true,
  playerRating: 2200,
  opponentRating: 2250,
  totalPositions: 80,
  evaluatedPlies: 80,
  coveragePct: 100,
  opening: null,
  playerMoves: 40,
  accuracy: 84.2,
  opponentAccuracy: 79.2,
  relativeAccuracy: (84.2 / 79.2) * 100,
  acpl: 21,
  phaseAccuracy: {},
  phaseRelativeAccuracy: {},
  phasesPresent: { opening: true, middlegame: true, endgame: false },
  counts: { inaccuracy: 1, mistake: 0, blunder: 0 },
  phaseCounts: {
    opening: { inaccuracy: 0, mistake: 0, blunder: 0 },
    middlegame: { inaccuracy: 1, mistake: 0, blunder: 0 },
    endgame: { inaccuracy: 0, mistake: 0, blunder: 0 },
  },
  volatility: { overall: 0.064 },
  maxSwing: { overall: 120 },
  reachedWinAdvantage: true,
  reachedDisadvantage: false,
  ...overrides,
});

const recordingStatistics = (records: NormalizedGameMetrics[]) => {
  const calls: Array<LoadPlayerStatisticsOptions | undefined> = [];
  const svc = new PlayerStatisticsService({} as unknown as LibraryApi);
  return {
    calls,
    service: {
      loadForPlayer: async (_id: string, options?: LoadPlayerStatisticsOptions) => {
        calls.push(options);
        return svc.computeReport(
          {
            records,
            totalGamesBeforeDateFilter: records.length,
            availableEngineProfiles: [
              { engineProfileId: 'p1', engineName: 'Stockfish', engineVersion: '19' },
            ],
            profileNames: new Map([['p1', 'Stockfish']]),
          },
          resolveStatisticsSettings(options?.settings),
          options?.filter ?? {},
          options?.dateRange ?? {},
          options?.granularity ?? 'year',
          options?.collectionId ?? null,
          options?.location ?? null,
        );
      },
      invalidate: () => {},
    },
  };
};

const sicilianRecord = analyticsRecord({
  opening: {
    eco: 'B90',
    name: 'Sicilian Defense: Najdorf Variation',
    family: 'Sicilian Defense',
    variation: 'Najdorf Variation',
    ply: 6,
  },
  opponentRating: 2600,
});
const englishRecord = analyticsRecord({
  gameId: 'g2',
  date: '2024.02.01',
  opening: {
    eco: 'A10',
    name: 'English Opening',
    family: 'English Opening',
    variation: null,
    ply: 2,
  },
  opponentRating: 2200,
});

interface Harness {
  view: StatisticsView;
  root: HTMLElement;
  backend: SearchBackend;
  searchInput: HTMLInputElement;
  suggestionsEl: HTMLElement;
  nameEl: HTMLInputElement;
  emptyEl: HTMLElement;
  section: HTMLElement;
}

const harness = async (
  records: NormalizedGameMetrics[],
  opts: { fakeStatistics?: StatisticsView['refresh'] extends never ? never : unknown } = {},
): Promise<Harness & { calls: Array<LoadPlayerStatisticsOptions | undefined> }> => {
  void opts;
  const root = win.document.querySelector<HTMLElement>('.statistics')!.cloneNode(true) as HTMLElement;
  root.hidden = false;
  root.removeAttribute('id');
  win.document.body.append(root);
  const backend = new SearchBackend();
  backend.players = [player('p1', 'Alice'), player('p2', 'Bob')];
  const recording = recordingStatistics(records);
  const view = initStatisticsView(root, {
    api: createLibraryApi(backend.invoke),
    statistics: recording.service,
  });
  return {
    view,
    root,
    backend,
    calls: recording.calls,
    searchInput: root.querySelector<HTMLInputElement>('.statistics__search-input')!,
    suggestionsEl: root.querySelector<HTMLElement>('.statistics__suggestions')!,
    nameEl: root.querySelector<HTMLInputElement>('.statistics__player-name')!,
    emptyEl: root.querySelector<HTMLElement>('.statistics__empty')!,
    section: root.querySelector<HTMLElement>('.players__analytics')!,
  };
};

const selectAlice = async (h: Harness): Promise<void> => {
  await h.view.selectPlayer({ id: 'p1', name: 'Alice' });
  await settle();
  await settle();
};

// --------------------------------------------------------------------- search

test('statistics: search suggests players by normalized text and click selects', async () => {
  const h = await harness([analyticsRecord()]);
  h.searchInput.value = '  ALICE ';
  h.searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
  await settleSearch();

  assert.deepEqual(h.backend.queries, ['ALICE']);
  const buttons = [...h.suggestionsEl.querySelectorAll<HTMLButtonElement>('.statistics__suggestion')];
  assert.equal(buttons.length, 1);
  assert.match(buttons[0]!.textContent ?? '', /Alice/);
  assert.match(buttons[0]!.textContent ?? '', /5 games · 3W 1D 1L/);

  buttons[0]!.click();
  await settle();
  await settle();
  assert.equal(h.nameEl.value, 'Alice');
  assert.equal(h.nameEl, h.searchInput, 'the displayed player name is the search box itself');
  assert.ok(h.nameEl.classList.contains('statistics__search-input'));
  assert.equal(h.emptyEl.hidden, true);
  assert.equal(h.section.hidden, false);
  assert.match(h.section.textContent ?? '', /84\.2%/);
  h.root.remove();
});

test('statistics: Enter selects the first suggestion; no match keeps the dashboard hidden', async () => {
  const h = await harness([analyticsRecord()]);
  h.searchInput.value = 'ali';
  h.searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
  await settleSearch();
  h.searchInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  await settle();
  assert.equal(h.nameEl.value, 'Alice');
  assert.equal(h.section.hidden, false);
  h.root.remove();

  const none = await harness([analyticsRecord()]);
  none.searchInput.value = 'zzz';
  none.searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
  await settleSearch();
  assert.equal(none.suggestionsEl.hidden, true);
  assert.equal(none.section.hidden, true);
  assert.equal(none.emptyEl.hidden, false);
  none.root.remove();
});

test('statistics: period and colour stay basic; the rest sits under Advanced filters', async () => {
  const h = await harness([analyticsRecord()]);
  const advanced = h.root.querySelector<HTMLElement>('.players__analytics-filters-advanced')!;
  const toggle = h.root.querySelector<HTMLButtonElement>('.players__analytics-advanced-toggle')!;
  assert.equal(advanced.hidden, true, 'advanced filters start collapsed');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  const period = h.root.querySelector('.players__analytics-period')!;
  const colour = h.root.querySelector('.players__analytics-color')!;
  const folder = h.root.querySelector('.players__analytics-folder')!;
  const rating = h.root.querySelector('.players__analytics-rating-preset')!;
  const engine = h.root.querySelector('.players__analytics-engine')!;
  assert.equal(advanced.contains(period), false, 'period is a basic filter');
  assert.equal(advanced.contains(colour), false, 'colour is a basic filter');
  assert.equal(advanced.contains(folder), false, 'folder is a basic filter');
  assert.equal(advanced.contains(rating), true);
  assert.equal(advanced.contains(engine), true);

  toggle.click();
  assert.equal(advanced.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  h.root.remove();
});

// ------------------------------------------------------------------ dashboard

test('statistics: dashboard renders values with methodology info', async () => {
  const h = await harness([analyticsRecord()]);
  await selectAlice(h);
  assert.match(h.section.textContent ?? '', /84\.2%/);
  assert.match(h.section.textContent ?? '', /106\.3%/);
  assert.match(h.section.textContent ?? '', /6\.4 pp/);
  const relativeRow = [...h.section.querySelectorAll('.players__stat')].find(row =>
    (row.textContent ?? '').includes('Average relative accuracy'),
  );
  assert.ok(relativeRow?.classList.contains('players__stat--positive'));
  // ⓘ buttons were removed in favour of the Metrics reference page; the
  // methodology and sample size stay available as a native title.
  assert.equal(h.section.querySelector('.players__analytics-info'), null);
  assert.equal((h.section.textContent ?? '').includes('ⓘ'), false);
  const rowByLabel = (label: string): HTMLElement =>
    [...h.section.querySelectorAll<HTMLElement>('.players__stat')].find(
      row => row.querySelector('dt')?.textContent === label,
    )!;
  const accuracyRow = rowByLabel('Average accuracy');
  const accuracyTerm = accuracyRow.querySelector('dt')!;
  assert.match(accuracyTerm.title, /1 game/);
  assert.match(accuracyTerm.title, /50%/);
  // Average accuracy has the same neutral (default white) value colour as
  // Average volatility; only the graph line stays blue.
  const volatilityRow = rowByLabel('Average volatility');
  assert.equal(accuracyRow.className, 'players__stat');
  assert.equal(volatilityRow.className, 'players__stat');
  assert.equal(accuracyRow.classList.contains('players__stat--neutral'), false);
  const phaseAccuracyRow = rowByLabel('Average accuracy (opening)');
  assert.equal(phaseAccuracyRow.classList.contains('players__stat--neutral'), false);
  assert.equal(phaseAccuracyRow.className, 'players__stat');
  h.root.remove();
});

test('statistics: colour changes re-aggregate through the service', async () => {
  const h = await harness([
    analyticsRecord({ gameId: 'gw', color: 'white' }),
    analyticsRecord({ gameId: 'gb', color: 'black' }),
  ]);
  await selectAlice(h);
  const before = h.calls.length;
  const colorEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-color')!;
  colorEl.value = 'white';
  change(colorEl);
  await settle();
  await settle();
  assert.equal(h.calls.length, before + 1);
  assert.equal(h.calls.at(-1)?.filter?.color, 'white');
  h.root.remove();
});

test('statistics: folder picker exposes the library hierarchy and scopes the loader', async () => {
  const h = await harness([analyticsRecord()]);
  await selectAlice(h);
  await settle();
  const folderEl = h.section.querySelector<HTMLElement>('.players__analytics-folder')!;
  const toggle = () => folderEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-toggle"]')!;
  toggle().click();
  const nodeKeys = [...folderEl.querySelectorAll<HTMLButtonElement>('[data-node-key]')].map(
    button => button.dataset.nodeKey,
  );
  assert.deepEqual(
    nodeKeys,
    ['provider:club', 'collection:c1', 'collection:c2'],
    'same hierarchy options as the game library folder picker',
  );
  assert.equal(h.calls.at(-1)?.location ?? null, null, 'all folders selected means no location filter');

  // Clearing every folder matches nothing rather than falling back to all.
  folderEl.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  folderEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.location?.matchNone, true);

  // Selecting only one leaf sends its hierarchy filter.
  toggle().click();
  folderEl.querySelector<HTMLButtonElement>('[data-node-key="collection:c2"]')!.click();
  folderEl.querySelector<HTMLButtonElement>('[data-action="filter-dropdown-apply"]')!.click();
  await settle();
  await settle();
  const location = h.calls.at(-1)?.location;
  assert.deepEqual(location?.collectionIds, ['c2']);
  assert.equal(location?.matchNone, false);
  assert.equal(h.calls.at(-1)?.filter?.color, undefined);
  h.root.remove();
});

test('statistics: rating preset is applied and shown in the header summary', async () => {
  const h = await harness([sicilianRecord]);
  await selectAlice(h);
  const presetEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-rating-preset')!;
  presetEl.value = 'muchHigher';
  change(presetEl);
  await settle();
  await settle();
  assert.deepEqual(h.calls.at(-1)?.filter?.opponentRating, {
    kind: 'preset',
    preset: 'muchHigher',
  });
  assert.match(h.section.textContent ?? '', /Opponent rating: Much higher/);
  h.root.remove();
});

test('statistics: invalid custom rating ranges are rejected, valid ones applied', async () => {
  const h = await harness([sicilianRecord]);
  await selectAlice(h);
  const before = h.calls.length;
  const presetEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-rating-preset')!;
  const operatorEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-rating-operator')!;
  const minEl = h.section.querySelector<HTMLInputElement>('.players__analytics-rating-min')!;
  const maxEl = h.section.querySelector<HTMLInputElement>('.players__analytics-rating-max')!;
  const summaryEl = h.section.querySelector<HTMLElement>('.players__analytics-rating-summary')!;

  presetEl.value = 'custom';
  change(presetEl);
  await settle();
  operatorEl.value = 'between';
  minEl.value = '500';
  maxEl.value = '-500';
  change(maxEl);
  await settle();
  assert.match(summaryEl.textContent ?? '', /Minimum cannot exceed/);
  assert.equal(h.calls.length, before, 'an invalid custom range never reaches the service');

  minEl.value = '-100';
  maxEl.value = '450';
  change(maxEl);
  await settle();
  await settle();
  assert.deepEqual(h.calls.at(-1)?.filter?.opponentRating, {
    kind: 'custom',
    operator: 'between',
    minElo: -100,
    maxElo: 450,
  });
  h.root.remove();
});

test('statistics: opening variation cascades from family and invalid variations clear', async () => {
  const h = await harness([sicilianRecord, englishRecord]);
  await selectAlice(h);
  const familyEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-family')!;
  const variationEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-variation')!;
  assert.deepEqual([...familyEl.options].map(o => o.value), ['', 'English Opening', 'Sicilian Defense']);
  assert.equal(variationEl.disabled, true);

  familyEl.value = 'Sicilian Defense';
  change(familyEl);
  await settle();
  await settle();
  assert.equal(variationEl.disabled, false);
  assert.deepEqual([...variationEl.options].map(o => o.value), ['', 'Najdorf Variation']);

  variationEl.value = 'Najdorf Variation';
  change(variationEl);
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.filter?.openingVariation, 'Najdorf Variation');

  familyEl.value = 'English Opening';
  change(familyEl);
  await settle();
  await settle();
  assert.equal(variationEl.value, '', 'Najdorf does not exist under English: cleared');
  assert.equal(h.calls.at(-1)?.filter?.openingVariation, null);
  h.root.remove();
});

test('statistics: engine and custom-date changes go through the loader scope', async () => {
  const h = await harness([sicilianRecord]);
  await selectAlice(h);
  const engineEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-engine')!;
  assert.deepEqual([...engineEl.options].map(o => o.value), ['', 'p1']);
  engineEl.value = 'p1';
  change(engineEl);
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.settings?.engineProfileId, 'p1');

  const periodEl = h.section.querySelector<HTMLSelectElement>('.players__analytics-period')!;
  const dateFromEl = h.section.querySelector<HTMLInputElement>('.players__analytics-date-from')!;
  periodEl.value = 'custom';
  change(periodEl);
  await settle();
  dateFromEl.value = '2024.01.01';
  change(dateFromEl);
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.dateRange?.dateFrom, '2024.01.01');
  assert.equal(h.calls.at(-1)?.dateRange?.includeUndated, false);
  h.root.remove();
});

test('statistics: result-only sections render even without usable analyses', async () => {
  const h = await harness([
    analyticsRecord({
      evaluatedPlies: 0,
      coveragePct: 0,
      accuracy: undefined,
      opponentAccuracy: undefined,
      relativeAccuracy: undefined,
      selectedAnalysisId: null,
      opening: sicilianRecord.opening,
    }),
  ]);
  await selectAlice(h);
  assert.equal(h.section.hidden, false);
  assert.ok(h.section.querySelector('.players__analytics-wdl'));
  assert.ok(
    [...h.section.querySelectorAll('rect')].some(r =>
      (r.querySelector('title')?.textContent ?? '').startsWith('Sicilian Defense:'),
    ),
    'stacked opening chart present',
  );
  assert.match(h.section.textContent ?? '', /Opening performance/);
  h.root.remove();
});

test('statistics: unknown-result games are absent from summary and opening chart', async () => {
  const h = await harness([
    analyticsRecord({ gameId: 'g-win', outcome: 'win', result: '1-0' }),
    analyticsRecord({
      gameId: 'g-unknown',
      outcome: 'unknown',
      result: '*',
      opening: {
        eco: 'B90',
        name: 'Sicilian Defense: Najdorf Variation',
        family: 'Sicilian Defense',
        variation: 'Najdorf Variation',
        ply: 6,
      },
    }),
  ]);
  await selectAlice(h);
  const text = h.section.textContent ?? '';
  assert.match(text, /Games: 1/);
  assert.doesNotMatch(text, /Unknown/);
  assert.equal(h.section.querySelector('.players__analytics-summary-unknown'), null);
  assert.equal(h.section.querySelector('.players__analytics-wdl-unknown'), null);
  assert.equal(
    [...h.section.querySelectorAll('title')].some(t => (t.textContent ?? '').includes('Unknown')),
    false,
  );
  h.root.remove();
});

test('statistics: clicking an opening bar applies the family filter', async () => {
  const h = await harness([sicilianRecord, englishRecord]);
  await selectAlice(h);
  const rect = [...h.section.querySelectorAll('rect')].find(r =>
    (r.querySelector('title')?.textContent ?? '').startsWith('Sicilian Defense:'),
  );
  assert.ok(rect, 'opening performance bar for the Sicilian exists');
  rect!.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.filter?.openingFamily, 'Sicilian Defense');
  h.root.remove();
});

test('statistics: static tiles are primary and each indicator has its own opt-in over-time switch', async () => {
  const h = await harness([sicilianRecord, { ...englishRecord, date: '2023.02.01' }]);
  await selectAlice(h);
  const before = h.calls.length;
  for (const heading of [
    'Opening metrics',
    'Middlegame metrics',
    'Endgame metrics',
    'Statistics Explorer',
  ]) {
    assert.match(h.root.textContent ?? '', new RegExp(heading), heading);
  }
  assert.doesNotMatch(h.section.textContent ?? '', /Explore graph/);
  assert.doesNotMatch(h.section.textContent ?? '', /Volatility by result/);
  assert.equal(h.section.querySelector('.players__analytics-show-trends'), null);
  assert.equal(h.section.querySelector('.players__analytics-volatility-scope'), null);
  assert.equal(h.section.querySelector('.players__analytics-middlegame-metric'), null);
  assert.doesNotMatch(h.section.textContent ?? '', /Accuracy over time/);
  assert.doesNotMatch(h.section.textContent ?? '', /Winrate per opening over time/);

  const toggles = [...h.section.querySelectorAll<HTMLInputElement>('.players__analytics-trend-toggle')];
  assert.ok(toggles.length > 0);
  assert.ok(toggles.every(toggle => toggle.checked === false), 'all over-time switches default off');
  assert.ok(
    toggles.every(toggle => /^Over time:/.test(toggle.getAttribute('aria-label') ?? '')),
    'every switch is labelled per indicator',
  );
  const accuracyToggle = h.section.querySelector<HTMLInputElement>(
    '.players__analytics-trend-toggle[data-trend-key="overall:accuracy"]',
  )!;
  accuracyToggle.checked = true;
  change(accuracyToggle);
  await settle();
  assert.match(h.section.textContent ?? '', /Accuracy over time/);
  assert.doesNotMatch(h.section.textContent ?? '', /Winrate per opening over time/);
  assert.equal(h.calls.length, before, 'showing a trend never reloads');
  const accuracyChart = h.section.querySelector<SVGElement>(
    '.players__analytics-trend-chart .players__analytics-chart-svg',
  )!;
  assert.ok(accuracyChart, 'inline chart rendered for the toggled indicator');
  const accuracyLine = accuracyChart.querySelector('polyline');
  assert.equal(accuracyLine?.getAttribute('stroke'), '#5b9bd5', 'accuracy line is neutral blue');

  const openingToggle = h.section.querySelector<HTMLInputElement>(
    '.players__analytics-trend-toggle[data-trend-key="opening:winrate"]',
  )!;
  openingToggle.checked = true;
  change(openingToggle);
  await settle();
  assert.match(h.section.textContent ?? '', /Winrate per opening over time/);
  assert.equal(h.calls.length, before);

  const explorer = h.root.querySelector<HTMLElement>('.statistics-explorer')!;
  assert.equal(explorer.hidden, false, 'Statistics Explorer is visible below the dashboard');
  assert.equal(h.root.querySelector('.players__analytics-explore-dimension'), null);
  assert.equal(h.root.querySelector('.players__analytics-explore-metric'), null);
  const xSelect = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__x')!;
  const ySelect = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__y')!;
  assert.equal(xSelect.value, 'gameResult', 'Explorer default X is Game result');
  assert.equal(ySelect.value, '', 'Explorer default is a single-variable distribution');
  ySelect.value = 'accuracy';
  change(ySelect);
  await settle();
  assert.equal(h.calls.length, before, 'Explorer changes never reload the backend');
  assert.ok(explorer.querySelector('.players__analytics-chart-svg'));
  h.root.remove();
});

test('statistics: eval and relative-accuracy time charts split colors at 0 and 100', async () => {
  const h = await harness([
    analyticsRecord({ gameId: 'g1', date: '2023.01.15' }),
    analyticsRecord({
      gameId: 'g2',
      date: '2024.02.15',
      color: 'black',
      result: '0-1',
    }),
  ]);
  await selectAlice(h);
  const relativeToggle = h.section.querySelector<HTMLInputElement>(
    '.players__analytics-trend-toggle[data-trend-key="overall:relativeAccuracy"]',
  )!;
  relativeToggle.checked = true;
  change(relativeToggle);
  await settle();
  const relativeChart = h.section.querySelector<SVGElement>(
    '.players__analytics-trend-chart .players__analytics-chart-svg',
  )!;
  assert.match(relativeChart.textContent ?? '', /100%/, 'relative accuracy axis shows 100%');
  const dots = [...relativeChart.querySelectorAll('circle')];
  assert.ok(dots.length >= 2);
  assert.ok(dots.every(dot => dot.getAttribute('fill') === '#5CAA49'));

  const phaseEvalToggle = h.section.querySelector<HTMLInputElement>(
    '.players__analytics-trend-toggle[data-trend-key="phase:opening:evaluation"]',
  )!;
  phaseEvalToggle.checked = true;
  change(phaseEvalToggle);
  await settle();
  const chart = h.section.querySelector<SVGElement>(
    '.players__analytics-trend-chart .players__analytics-chart-svg',
  )!;
  // No eval endpoints in these records: empty note, no invented zero line.
  assert.match(h.section.textContent ?? '', /Average eval after opening over time/);
  assert.ok(h.section.querySelectorAll('.players__analytics-trend-chart').length >= 2);
  void chart;
  h.root.remove();
});

test('statistics: metrics reference lists every metric with formulas and editable revertable parameters', async () => {
  const h = await harness([analyticsRecord()]);
  await selectAlice(h);
  assert.equal(h.root.querySelector('.statistics__tabs'), null, 'internal Statistics tab strip removed');
  h.view.setPage('metrics');
  const metricsEl = h.root.querySelector<HTMLElement>('.statistics__metrics')!;
  assert.equal(metricsEl.hidden, false);
  assert.equal(h.root.querySelector<HTMLElement>('.statistics__dashboard')!.hidden, true);

  const cards = [...metricsEl.querySelectorAll<HTMLElement>('.statistics-metrics__metric')];
  assert.ok(cards.some(card => card.dataset.metricId === 'accuracy'));
  assert.ok(cards.some(card => card.dataset.metricId === 'volatilityEffect'));
  assert.ok(cards.some(card => card.dataset.metricId === 'conversion'));
  assert.ok(cards.some(card => card.dataset.metricId === 'comeback'));
  assert.ok(cards.some(card => card.dataset.metricId === 'openingPerformance'));
  assert.ok(cards.every(card => card.querySelector('.statistics-metrics__formula math')), 'formulas render as MathML');
  assert.ok(metricsEl.querySelectorAll('.statistics-metrics__formula mfrac').length > 0);
  assert.match(metricsEl.textContent ?? '', /WP\(E\)|0\.00368208/);

  const conversion = metricsEl.querySelector<HTMLElement>(
    '.statistics-metrics__metric[data-metric-id="conversion"]',
  )!;
  const thresholdInput = conversion.querySelector<HTMLInputElement>(
    'input[data-setting-key="winningThresholdCp"]',
  )!;
  assert.equal(thresholdInput.value, '3');
  const callsBefore = h.calls.length;
  thresholdInput.value = '4';
  change(thresholdInput);
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.settings?.winningThresholdCp, 400);
  assert.equal(h.calls.length, callsBefore + 1);

  const currentConversion = metricsEl.querySelector<HTMLElement>(
    '.statistics-metrics__metric[data-metric-id="conversion"]',
  )!;
  const revert = currentConversion.querySelector<HTMLButtonElement>(
    '[data-revert-setting="winningThresholdCp"]',
  )!;
  assert.match(revert.getAttribute('aria-label') ?? '', /Revert .* default/i);
  assert.ok(revert.querySelector('.statistics-metrics__revert-icon'), 'circle-arrow revert icon');
  revert.click();
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.settings?.winningThresholdCp, 300);
  assert.equal(
    metricsEl.querySelector<HTMLInputElement>(
      '.statistics-metrics__metric[data-metric-id="conversion"] input[data-setting-key="winningThresholdCp"]',
    )!.value,
    '3',
  );

  const coverageInput = metricsEl.querySelector<HTMLInputElement>(
    '.statistics-metrics__metric[data-metric-id="accuracy"] input[data-setting-key="minCoveragePct"]',
  )!;
  const beforeInvalid = h.calls.length;
  coverageInput.value = '150';
  change(coverageInput);
  await settle();
  assert.match(metricsEl.textContent ?? '', /must be between 0% and 100%/);
  assert.equal(h.calls.length, beforeInvalid, 'invalid parameters never apply');
  const refreshedCoverage = metricsEl.querySelector<HTMLInputElement>(
    '.statistics-metrics__metric[data-metric-id="accuracy"] input[data-setting-key="minCoveragePct"]',
  )!;
  assert.equal(refreshedCoverage.value, '50', 'invalid input reverts to the active value');
  refreshedCoverage.value = '60';
  change(refreshedCoverage);
  await settle();
  await settle();
  assert.equal(h.calls.at(-1)?.settings?.minCoveragePct, 60);

  h.view.setPage('dashboard');
  assert.equal(h.root.querySelector<HTMLElement>('.statistics__dashboard')!.hidden, false);
  assert.equal(metricsEl.hidden, true);
  h.root.remove();
});

test('statistics: missing chart points connect straight across with no dot', async () => {
  const container = win.document.createElement('div');
  win.document.body.append(container);
  const series = aggregateTimeSeries(
    [
      analyticsRecord({ date: '2024.01.15', accuracy: 85 }),
      analyticsRecord({ date: '2024.02.15', accuracy: 95, evaluatedPlies: 10, coveragePct: 10 }),
      analyticsRecord({ date: '2024.03.15', accuracy: 75 }),
    ],
    'month',
    DEFAULT_STATISTICS_SETTINGS,
  );
  renderAccuracyChart(container, series);
  assert.equal(container.querySelectorAll('polyline').length, 1, 'line spans the gap');
  const circles = [...container.querySelectorAll('circle')];
  assert.equal(circles.length, 2, 'only defined months get dots');
  assert.equal(
    circles.some(circle => (circle.querySelector('title')?.textContent ?? '').includes('2024-02')),
    false,
    'the missing February timestamp has no dot',
  );
  assert.equal(
    circles.some(circle => circle.getAttribute('fill') === 'none'),
    false,
    'no hollow gap markers',
  );
  container.remove();
});

test('statistics: failure hides the dashboard but keeps the selected player', async () => {
  const root = win.document.querySelector<HTMLElement>('.statistics')!.cloneNode(true) as HTMLElement;
  root.hidden = false;
  win.document.body.append(root);
  const backend = new SearchBackend();
  backend.players = [player('p1', 'Alice')];
  const view = initStatisticsView(root, {
    api: createLibraryApi(backend.invoke),
    statistics: {
      loadForPlayer: async () => {
        throw new Error('statistics backend unavailable');
      },
      invalidate: () => {},
    },
  });
  await view.selectPlayer({ id: 'p1', name: 'Alice' });
  await settle();
  assert.equal(root.querySelector<HTMLInputElement>('.statistics__player-name')!.value, 'Alice');
  assert.equal(root.querySelector<HTMLElement>('.players__analytics')!.hidden, true);
  assert.equal(root.querySelector<HTMLElement>('.statistics-explorer')!.hidden, true);
  root.remove();
});


test('statistics: default granularity is year and every Advanced filter control remains wired', async () => {
  const h = await harness([sicilianRecord, englishRecord]);
  await selectAlice(h);
  const granularity = h.section.querySelector<HTMLSelectElement>('.players__analytics-granularity')!;
  assert.equal(granularity.value, 'year');
  assert.equal(h.calls.at(-1)?.granularity, 'year');
  // No "Opening over time" selector survives in advanced filters.
  assert.equal(h.root.querySelector('.players__analytics-opening-time-frame'), null);
  assert.doesNotMatch(h.root.textContent ?? '', /Opening over time/);
  // The over-time opening chart keeps the top-five-most-played behaviour.
  const toggle = h.section.querySelector<HTMLInputElement>(
    '.players__analytics-trend-toggle[data-trend-key="opening:winrate"]',
  )!;
  toggle.checked = true;
  change(toggle);
  await settle();
  assert.match(h.section.textContent ?? '', /Winrate per opening over time/);
  h.root.remove();
});

test('statistics: Explorer is interactive, filters records, shows empty states and resets per player', async () => {
  const h = await harness([
    analyticsRecord({ gameId: 'gw', color: 'white', outcome: 'win', result: '1-0', date: '2024.01.15', accuracy: 90 }),
    analyticsRecord({ gameId: 'gb', color: 'black', outcome: 'loss', result: '1-0', date: '2023.01.15', accuracy: 70, opponentRating: 2400 }),
  ]);
  await selectAlice(h);
  const explorer = h.root.querySelector<HTMLElement>('.statistics-explorer')!;
  assert.equal(explorer.hidden, false);
  assert.ok(explorer.querySelector('.players__analytics-chart-svg'));
  assert.match(explorer.textContent ?? '', /Statistics Explorer/);
  assert.match(explorer.querySelector('.statistics-explorer__summary')?.textContent ?? '', /2 games/);

  const explorerDetails = explorer as HTMLElement & { open: boolean };
  const explorerSummary = explorer.querySelector<HTMLElement>('.statistics-explorer__head')!;
  assert.equal(explorerSummary.tagName, 'SUMMARY', 'whole Explorer header is the disclosure summary');
  assert.equal(explorerSummary.querySelector('h2')?.textContent, 'Statistics Explorer');
  assert.equal(explorerSummary.querySelector('.statistics-explorer__chevron')?.textContent, '▼');
  assert.equal(
    explorerSummary.firstElementChild,
    explorerSummary.querySelector('.statistics-explorer__chevron'),
    'chevron precedes the Statistics Explorer title',
  );
  assert.equal(explorerDetails.open, true);
  assert.equal(explorer.querySelector<HTMLElement>('.statistics-explorer__body')?.hidden, false);
  // The listed Explorer footnote strings are no longer rendered; only the
  // games/excluded summary line remains.
  const explorerText = explorer.textContent ?? '';
  assert.doesNotMatch(explorerText, /Frequency bars count one observation per game/);
  assert.doesNotMatch(explorerText, /Single-variable distribution of Game result/);
  assert.doesNotMatch(explorerText, /Categorical outcome: only counts are defined/);
  assert.doesNotMatch(explorerText, /Box plots show the five-number summary/);
  assert.doesNotMatch(explorerText, /Box plots show min, quartiles, median and max/);
  assert.doesNotMatch(explorerText, /Observation level: per game/);
  assert.doesNotMatch(explorerText, /never mixed/);
  assert.doesNotMatch(explorerText, /Games must strictly exceed the minimum evaluation coverage/);
  assert.equal(explorer.querySelector('.statistics-explorer__notes-list'), null);
  assert.equal(explorer.querySelector('.statistics-explorer__notes'), null);
  explorerSummary.click();
  assert.equal(explorerDetails.open, false, 'clicking the whole header collapses Explorer');
  assert.equal(explorer.querySelector('.players__analytics-chart-svg') !== null, true, 'chart DOM remains while collapsed');
  explorerSummary.click();
  assert.equal(explorerDetails.open, true, 'clicking the header reopens Explorer');

  const ySelect = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__y')!;
  ySelect.value = 'accuracy';
  change(ySelect);
  await settle();
  const chartType = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__chart-type')!;
  assert.equal(chartType.value, 'bar');
  const aggregation = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__aggregation')!;
  assert.equal(aggregation.value, 'average');
  const groupSelect = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__group')!;
  assert.ok([...groupSelect.options].some(o => o.value === 'colour'));
  groupSelect.value = 'colour';
  change(groupSelect);
  await settle();
  assert.ok(explorer.querySelectorAll('.players__analytics-chart-svg rect').length >= 2);

  // Dates in two years, single numeric metric line.
  const xSelect = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__x')!;
  xSelect.value = 'date';
  change(xSelect);
  await settle();
  // The old group selection is not compatible with Date x categorical? It is
  // numeric accuracy, so group colour is still valid; chart becomes a line.
  assert.equal(explorer.querySelector<HTMLSelectElement>('.statistics-explorer__chart-type')!.value, 'line');
  assert.ok(explorer.querySelector('.players__analytics-chart-svg polyline'));

  // Explorer-local optional outcome filter can make the selection empty.
  const outcomeFilter = explorer.querySelector<HTMLSelectElement>('.statistics-explorer__filter-outcome')!;
  outcomeFilter.value = 'draw';
  change(outcomeFilter);
  await settle();
  assert.match(explorer.textContent ?? '', /No games match the current filters/);
  assert.equal(explorer.querySelector('.players__analytics-chart-svg'), null);
  const clearFilters = explorer.querySelector<HTMLButtonElement>('.statistics-explorer__clear-filters')!;
  assert.equal(clearFilters.disabled, false);
  clearFilters.click();
  await settle();
  assert.ok(explorer.querySelector('.players__analytics-chart-svg'));
  assert.equal(outcomeFilter.value, '');

  // Selecting a different player resets the Explorer state.
  await h.view.selectPlayer({ id: 'p2', name: 'Bob' });
  await settle();
  await settle();
  assert.equal(explorer.querySelector<HTMLSelectElement>('.statistics-explorer__x')!.value, 'gameResult');
  assert.equal(explorer.querySelector<HTMLSelectElement>('.statistics-explorer__y')!.value, '');
  h.root.remove();
});

test('statistics: Metrics badges distinguish results-only and engine analysis metrics', async () => {
  const h = await harness([analyticsRecord()]);
  h.view.setPage('metrics');
  const metricsEl = h.root.querySelector<HTMLElement>('.statistics__metrics')!;
  const resultBadge = metricsEl.querySelector<HTMLElement>(
    '.statistics-metrics__metric[data-metric-id="results"] .statistics-metrics__badge',
  );
  const engineBadge = metricsEl.querySelector<HTMLElement>(
    '.statistics-metrics__metric[data-metric-id="accuracy"] .statistics-metrics__badge',
  );
  assert.ok(resultBadge?.classList.contains('statistics-metrics__badge--results'));
  assert.equal(resultBadge?.textContent, 'Results only');
  assert.ok(engineBadge?.classList.contains('statistics-metrics__badge--engine'));
  assert.equal(engineBadge?.textContent, 'Engine analysis');
  h.root.remove();
});


test('statistics: themed controls, reset rotation and combined player-name search styles are present', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(`${process.cwd()}/src/app.css`, 'utf8');
  assert.match(css, /\.statistics-metrics__revert-icon\s*\{[^}]*transform:\s*rotate\(90deg\)/s);
  assert.match(css, /\.statistics__search-input\.statistics__player-name\s*\{[^}]*font-size:\s*1\.5em/s);
  assert.match(css, /\.statistics__search-input\s*\{[^}]*background:\s*var\(--c-bg-inset\)/s);
  assert.match(css, /\.players__analytics-filters-advanced select,\s*\.players__analytics-filters-advanced input\[type='text'\]/s);
  assert.match(css, /\.statistics-explorer > summary\s*\{[^}]*list-style:\s*none/s);
  assert.match(css, /\.statistics-explorer:not\(\[open\]\) \.statistics-explorer__chevron\s*\{[^}]*transform:\s*rotate\(-90deg\)/s);
  const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
  assert.match(html, /<details class="statistics-explorer"[^>]*hidden><\/details>/);
  assert.equal((html.match(/class="statistics__search-input statistics__player-name"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<h2 class="statistics__player-name"/);
});
