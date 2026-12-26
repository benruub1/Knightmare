// settings.ts: registry, search-time slots, validation, persistence, migration.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONFIGURED_ENGINE_PREFIX,
  ENGINE_REGISTRY,
  HASH_VALUES,
  LS_KEYS,
  MOVE_TIME_SLOTS,
  SEARCH_SECONDS,
  hashCapMb,
  hashSliderIndex,
  hashSliderValues,
  isConfiguredEngineId,
  isEngineId,
  setConfiguredEngines,
  loadAnalysisGraphVisible,
  loadAnalysisPanelOpen,
  loadAnalysisProfileId,
  loadEngineSettings,
  loadExpandedLines,
  movetimeLabel,
  parseCustomSeconds,
  saveAnalysisGraphVisible,
  saveAnalysisPanelOpen,
  saveAnalysisProfileId,
  saveEngineSetting,
  saveExpandedLines,
  slotIndexFor,
  threadsMax,
  type SystemLimits,
} from '../src/settings';

const makeStore = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
};

// A mid-range machine: 8 logical CPUs, 16 GB RAM (cap 2048).
const LIMITS: SystemLimits = { logicalCpus: 8, totalRamMb: 16384 };
// A small machine: 4 logical CPUs, 2 GB RAM (cap 512).
const SMALL: SystemLimits = { logicalCpus: 4, totalRamMb: 2048 };

test('ENGINE_REGISTRY: no built-in engine ships; unknown ids rejected', () => {
  assert.equal(ENGINE_REGISTRY.length, 0, 'git cannot ship a real engine binary');
  assert.equal(isEngineId(''), false);
  assert.equal(isEngineId('stockfish-19'), false);
  assert.equal(isEngineId('not-a-real-engine'), false);
});

test('MOVE_TIME_SLOTS: finite values plus trailing Infinity', () => {
  assert.equal(MOVE_TIME_SLOTS.length, SEARCH_SECONDS.length + 1);
  assert.ok(Number.isFinite(MOVE_TIME_SLOTS[0]));
  assert.equal(MOVE_TIME_SLOTS[MOVE_TIME_SLOTS.length - 1], Infinity);
});

test('slotIndexFor: exact finite match, nearest for custom, Infinity → last slot', () => {
  assert.equal(slotIndexFor(2000), 0); // 2s
  assert.equal(slotIndexFor(8000), 3); // 8s is index 3 in [2,4,6,8,...]
  assert.equal(slotIndexFor(7000), 2); // 7 is 1 away from both 6 and 8; tie → lower (6) = index 2
  assert.equal(slotIndexFor(300000), SEARCH_SECONDS.length - 1); // 300s
  assert.equal(slotIndexFor(Infinity), MOVE_TIME_SLOTS.length - 1);
});

test('movetimeLabel: finite → "N s", Infinity → "Infinite"', () => {
  assert.equal(movetimeLabel(2000), '2 s');
  assert.equal(movetimeLabel(45000), '45 s');
  assert.equal(movetimeLabel(Infinity), 'Infinite');
});

test('parseCustomSeconds: integer seconds 1..3600, reject garbage/negatives/zero', () => {
  assert.equal(parseCustomSeconds('1'), 1);
  assert.equal(parseCustomSeconds('45'), 45);
  assert.equal(parseCustomSeconds('3600'), 3600);
  assert.equal(parseCustomSeconds('0'), null);
  assert.equal(parseCustomSeconds('-5'), null);
  assert.equal(parseCustomSeconds('3.5'), null);
  assert.equal(parseCustomSeconds('3601'), null);
  assert.equal(parseCustomSeconds('abc'), null);
  assert.equal(parseCustomSeconds(''), null);
  assert.equal(parseCustomSeconds('Infinity'), null);
});

test('HASH_VALUES: power-of-two intervals 16..2048', () => {
  assert.deepEqual([...HASH_VALUES], [16, 32, 64, 128, 256, 512, 1024, 2048]);
});

test('hashCapMb: quarter of RAM, floored to a power of two, bounded [16, 2048]', () => {
  assert.equal(hashCapMb({ logicalCpus: 8, totalRamMb: 32768 }), 2048); // capped at 2048
  assert.equal(hashCapMb(LIMITS), 2048); // 16 GB → 4096 → capped 2048
  assert.equal(hashCapMb({ logicalCpus: 4, totalRamMb: 8192 }), 2048); // 8 GB → 2048
  assert.equal(hashCapMb(SMALL), 512); // 2 GB → 512
  assert.equal(hashCapMb({ logicalCpus: 4, totalRamMb: 1024 }), 256); // 1 GB → 256
  assert.equal(hashCapMb({ logicalCpus: 4, totalRamMb: 128 }), 32); // tiny VM
  assert.equal(hashCapMb({ logicalCpus: 4, totalRamMb: 32 }), 16); // floor
});

test('hashSliderValues: prefix of HASH_VALUES up to the cap', () => {
  assert.deepEqual([...hashSliderValues(2048)], [...HASH_VALUES]);
  assert.deepEqual([...hashSliderValues(512)], [16, 32, 64, 128, 256, 512]);
  assert.deepEqual([...hashSliderValues(16)], [16]);
});

test('hashSliderValues: extends past 2048 and ends at a non-power-of-two cap', () => {
  assert.deepEqual(
    [...hashSliderValues(4096)],
    [16, 32, 64, 128, 256, 512, 1024, 2048, 4096],
  );
  assert.deepEqual(
    [...hashSliderValues(5000)],
    [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 5000],
  );
});

test('hashSliderIndex: exact match, else nearest offered step at or below', () => {
  const all = hashSliderValues(2048);
  assert.equal(hashSliderIndex(16, all), 0);
  assert.equal(hashSliderIndex(128, all), 3);
  assert.equal(hashSliderIndex(2048, all), 7);
  const small = hashSliderValues(512);
  assert.equal(hashSliderIndex(512, small), 5);
  assert.equal(hashSliderIndex(600, small), 5); // nearest below is 512
  assert.equal(hashSliderIndex(8, small), 0); // below all → first
});

test('threadsMax: logical CPUs, at least 1', () => {
  assert.equal(threadsMax(LIMITS), 8);
  assert.equal(threadsMax(SMALL), 4);
  assert.equal(threadsMax({ logicalCpus: 0, totalRamMb: 16384 }), 1);
});

test('loadEngineSettings: defaults on empty store', () => {
  const { enabled, settings } = loadEngineSettings(makeStore(), LIMITS);
  assert.equal(enabled, true);
  assert.equal(settings.movetimeMs, 8000);
  assert.equal(settings.multipleLines, 1);
  assert.equal(settings.multipleArrows, 1);
  assert.equal(settings.threads, 2);
  assert.equal(settings.hashMb, 16);
  assert.equal(settings.engineId, '');
});

test('loadEngineSettings: enabled=false honored', () => {
  const { enabled } = loadEngineSettings(makeStore({ [LS_KEYS.enabled]: 'false' }));
  assert.equal(enabled, false);
});

test('loadEngineSettings: legacy ceval.multipv migrates to multipleLines when new key absent', () => {
  const { settings } = loadEngineSettings(makeStore({ [LS_KEYS.legacyMultipv]: '4' }));
  assert.equal(settings.multipleLines, 4);
  assert.equal(settings.multipleArrows, 1);
});

test('loadEngineSettings: new-format lines key wins over legacy multipv', () => {
  const { settings } = loadEngineSettings(
    makeStore({ [LS_KEYS.lines]: '2', [LS_KEYS.legacyMultipv]: '4' }),
  );
  assert.equal(settings.multipleLines, 2);
});

test('loadEngineSettings: out-of-range stored values fall back to defaults', () => {
  const { settings } = loadEngineSettings(
    makeStore({
      [LS_KEYS.lines]: '9',
      [LS_KEYS.arrows]: '7',
      [LS_KEYS.searchMs]: 'not-a-number',
      [LS_KEYS.threads]: 'not-a-number',
      [LS_KEYS.hash]: '3', // not a power of two
      [LS_KEYS.engine]: 'ghost-engine',
    }),
    LIMITS,
  );
  assert.equal(settings.multipleLines, 1);
  assert.equal(settings.multipleArrows, 1);
  assert.equal(settings.movetimeMs, 8000);
  assert.equal(settings.threads, 2);
  assert.equal(settings.hashMb, 16);
  assert.equal(settings.engineId, '');
});

test('loadEngineSettings: threads clamps down to logical CPUs, hash to the RAM cap', () => {
  const { settings } = loadEngineSettings(
    makeStore({ [LS_KEYS.threads]: '16', [LS_KEYS.hash]: '2048' }),
    SMALL, // 4 CPUs, cap 512
  );
  assert.equal(settings.threads, 4);
  assert.equal(settings.hashMb, 512);
});

test('loadEngineSettings: hash below 16 or above 2048 falls back to 16', () => {
  const low = loadEngineSettings(makeStore({ [LS_KEYS.hash]: '8' }), LIMITS);
  assert.equal(low.settings.hashMb, 16);
  const high = loadEngineSettings(makeStore({ [LS_KEYS.hash]: '4096' }), LIMITS);
  assert.equal(high.settings.hashMb, 16);
});

test('loadEngineSettings: memory hash option accepts 0 and values above 2048', () => {
  const zero = loadEngineSettings(
    makeStore({ [LS_KEYS.hashOption]: 'RamLimitMb', [LS_KEYS.hash]: '0' }),
    LIMITS,
  );
  assert.equal(zero.settings.hashMb, 0);
  const large = loadEngineSettings(
    makeStore({ [LS_KEYS.hashOption]: 'RamLimitMb', [LS_KEYS.hash]: '16384' }),
    LIMITS,
  );
  assert.equal(large.settings.hashMb, 16384);
  const invalid = loadEngineSettings(
    makeStore({ [LS_KEYS.hashOption]: 'RamLimitMb', [LS_KEYS.hash]: '-1' }),
    LIMITS,
  );
  assert.equal(invalid.settings.hashMb, 16);
});

test('loadEngineSettings: Infinity movetimeMs round-trips', () => {
  const { settings } = loadEngineSettings(makeStore({ [LS_KEYS.searchMs]: 'Infinity' }), LIMITS);
  assert.equal(settings.movetimeMs, Infinity);
});

test('loadEngineSettings: custom movetimeMs rounds to nearest 1s min 1s', () => {
  const { settings } = loadEngineSettings(makeStore({ [LS_KEYS.searchMs]: '45000' }), LIMITS);
  assert.equal(settings.movetimeMs, 45000);
  const { settings: s2 } = loadEngineSettings(makeStore({ [LS_KEYS.searchMs]: '500' }), LIMITS);
  assert.equal(s2.movetimeMs, 1000);
});

test('saveEngineSetting: persists under correct lila key, loadEngineSettings reads it back', () => {
  const store = makeStore();
  saveEngineSetting(store, 'multipleLines', 3);
  saveEngineSetting(store, 'multipleArrows', 2);
  saveEngineSetting(store, 'movetimeMs', 30000);
  saveEngineSetting(store, 'threads', 4);
  saveEngineSetting(store, 'hashMb', 128);
  saveEngineSetting(store, 'engineId', 'configured:engine-1');
  assert.equal(store.map.get(LS_KEYS.lines), '3');
  assert.equal(store.map.get(LS_KEYS.arrows), '2');
  assert.equal(store.map.get(LS_KEYS.searchMs), '30000');
  assert.equal(store.map.get(LS_KEYS.threads), '4');
  assert.equal(store.map.get(LS_KEYS.hash), '128');
  assert.equal(store.map.get(LS_KEYS.engine), 'configured:engine-1');
  const { settings } = loadEngineSettings(store, LIMITS);
  assert.equal(settings.multipleLines, 3);
  assert.equal(settings.multipleArrows, 2);
  assert.equal(settings.movetimeMs, 30000);
  assert.equal(settings.threads, 4);
  assert.equal(settings.hashMb, 128);
  assert.equal(settings.engineId, 'configured:engine-1');
});

test('loadExpandedLines: missing/empty → empty set; parses valid indices', () => {
  assert.deepEqual([...loadExpandedLines(makeStore())], []);
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: '' }))], []);
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: '0,2' }))], [0, 2]);
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: ' 1 ' }))], [1]);
});

test('loadExpandedLines: ignores garbage and out-of-range indices', () => {
  // Number('') is 0 — an empty part must never expand line 0
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: ',,1' }))], [1]);
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: 'a,3x,-1,5.5,9' }))], []);
  assert.deepEqual([...loadExpandedLines(makeStore({ [LS_KEYS.expandedLines]: '0,4,7' }))], [0, 4]);
});

test('saveExpandedLines: sorted, range-filtered, and loadable round-trip', () => {
  const store = makeStore();
  saveExpandedLines(store, new Set([3, 0, 99, 1]));
  assert.equal(store.map.get(LS_KEYS.expandedLines), '0,1,3');
  assert.deepEqual([...loadExpandedLines(store)], [0, 1, 3]);
  saveExpandedLines(store, new Set());
  assert.equal(store.map.get(LS_KEYS.expandedLines), '');
  assert.deepEqual([...loadExpandedLines(store)], []);
});

test('analysis profile and graph visibility persist under their own keys', () => {
  const store = makeStore();
  assert.equal(loadAnalysisProfileId(store), null);
  assert.equal(loadAnalysisGraphVisible(store), true);
  saveAnalysisProfileId(store, 'ep_stockfish');
  saveAnalysisGraphVisible(store, false);
  assert.equal(store.map.get(LS_KEYS.analysisProfile), 'ep_stockfish');
  assert.equal(store.map.get(LS_KEYS.analysisGraph), 'false');
  assert.equal(loadAnalysisProfileId(store), 'ep_stockfish');
  assert.equal(loadAnalysisGraphVisible(store), false);
  assert.equal(loadAnalysisGraphVisible(store, true), false);
});

test('the Game Analysis panel state survives a restart, defaulting to collapsed', () => {
  const store = makeStore();
  assert.equal(loadAnalysisPanelOpen(store), false, 'a fresh install starts collapsed');

  saveAnalysisPanelOpen(store, true);
  assert.equal(store.map.get(LS_KEYS.analysisPanelOpen), 'true');
  assert.equal(loadAnalysisPanelOpen(store), true, 'an expanded panel comes back expanded');

  saveAnalysisPanelOpen(store, false);
  assert.equal(store.map.get(LS_KEYS.analysisPanelOpen), 'false');
  assert.equal(loadAnalysisPanelOpen(store), false, 'a collapsed panel comes back collapsed');

  // Garbage falls back to the caller's default instead of guessing.
  const broken = makeStore({ [LS_KEYS.analysisPanelOpen]: 'yes' });
  assert.equal(loadAnalysisPanelOpen(broken), false);
  assert.equal(loadAnalysisPanelOpen(broken, true), true);
});

test('configured engines join the registry without displacing built-ins', () => {
  try {
    setConfiguredEngines([
      {
        id: 'engine-1',
        label: 'TestFish 19',
        executablePath: '/opt/testfish',
        detectedVersion: '19',
      },
      {
        id: 'engine-2',
        label: 'Mystery (version unknown)',
        executablePath: '/opt/mystery',
        detectedVersion: null,
      },
    ]);
    const configured = ENGINE_REGISTRY.filter(engine => isConfiguredEngineId(engine.id));
    assert.deepEqual(
      configured.map(engine => engine.id),
      [`${CONFIGURED_ENGINE_PREFIX}engine-1`, `${CONFIGURED_ENGINE_PREFIX}engine-2`],
    );
    assert.equal(configured[0]!.executablePath, '/opt/testfish');
    assert.equal(configured[1]!.detectedVersion, null);
    assert.equal(isEngineId(`${CONFIGURED_ENGINE_PREFIX}engine-1`), true);
    assert.equal(
      ENGINE_REGISTRY.filter(engine => !isConfiguredEngineId(engine.id)).length,
      0,
      'the app ships no built-in engine',
    );
  } finally {
    setConfiguredEngines([]);
  }
  assert.equal(isEngineId(`${CONFIGURED_ENGINE_PREFIX}engine-1`), true);
  assert.equal(
    ENGINE_REGISTRY.some(engine => engine.id === `${CONFIGURED_ENGINE_PREFIX}engine-1`),
    false,
  );
});

test('a persisted configured engine id loads before the database list arrives', () => {
  const store = makeStore({ [LS_KEYS.engine]: `${CONFIGURED_ENGINE_PREFIX}not-loaded-yet` });
  const loaded = loadEngineSettings(store, LIMITS);
  assert.equal(loaded.settings.engineId, `${CONFIGURED_ENGINE_PREFIX}not-loaded-yet`);
});
