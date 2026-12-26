// Knightmare's quick-setting definitions for the analysis popover.
//
// Knightmare decides which settings are worth quick access; each engine
// decides which of them it actually supports (announced over UCI). Matching
// is by normalized alias, so engines that spell a setting differently
// (`Hash` vs `HashSize`, or Lc0's `RamLimitMb` in place of a hash) still
// resolve. Unsupported definitions are simply omitted — the same code path
// renders Stockfish and Lc0.
//
// Threads and Hash keep their dedicated sliders inside the Engine quick
// settings section (Hash as logarithmic steps up to the system cap);
// NN Cache and Minibatch render as preset categories with a custom value
// box, like the search-time control. MultiPV is bound to the Knightmare
// "Multiple lines" preference (see Phase 4 spec 4.5) rather than duplicated.
// All of them share the Phase 3 configure path and ranges with the
// extensive configuration window.

import { hashCapMb, isMemoryHashOptionName, type SystemLimits } from '../settings';
import type { UciOption } from '../engineConfigRepository';
import {
  applySystemLimits,
  defaultValue,
  normalizeOptionValue,
  type EngineOptionSchema,
} from './types';

export type QuickSettingBinding = 'threads-slider' | 'hash-slider' | 'lines' | 'generic';

export interface QuickSettingPreset {
  label: string;
  value: number;
}

export interface QuickSettingDefinition {
  id: string;
  label: string;
  /** Normalized names (lowercase, alphanumeric only) that all mean this setting. */
  aliases: string[];
  binding: QuickSettingBinding;
  /** Preset categories for categorical controls; values outside the presets
   *  are "Custom" and entered in the companion numeric box. */
  presets?: readonly QuickSettingPreset[];
}

export const QUICK_SETTING_DEFINITIONS: readonly QuickSettingDefinition[] = [
  {
    id: 'threads',
    label: 'Threads',
    aliases: ['threads', 'threadcount', 'numthreads', 'cores', 'cpucores'],
    binding: 'threads-slider',
  },
  {
    id: 'hash',
    label: 'Hash',
    aliases: ['hash', 'hashsize', 'hashmb', 'ramlimitmb', 'ramlimit'],
    binding: 'hash-slider',
  },
  {
    id: 'nnCache',
    label: 'NN Cache',
    aliases: ['nncachesize', 'nncache'],
    binding: 'generic',
    presets: [
      { label: 'Small', value: 1_000_000 },
      { label: 'Medium', value: 2_000_000 },
      { label: 'Large', value: 4_000_000 },
      { label: 'Very large', value: 8_000_000 },
    ],
  },
  {
    id: 'multiPv',
    label: 'MultiPV',
    aliases: ['multipv'],
    binding: 'lines',
  },
  {
    id: 'minibatch',
    label: 'Minibatch size',
    aliases: ['minibatchsize', 'minibatch'],
    binding: 'generic',
    presets: [
      { label: 'Automatic', value: 0 },
      { label: 'Small', value: 64 },
      { label: 'Medium', value: 128 },
      { label: 'Large', value: 256 },
      { label: 'Very large', value: 512 },
    ],
  },
];

export interface ResolvedQuickSetting {
  definition: QuickSettingDefinition;
  /** The option exactly as the engine announced it (uncapped). */
  declaredOption: UciOption;
  /** The engine's actual announced option (system-capped). */
  option: UciOption;
  /** User value if saved and still valid, else the engine default. */
  value: string | null;
  /** Confirmed active value if known, else the engine default. */
  activeValue: string | null;
}

export interface ResolvedQuickSettings {
  entries: ResolvedQuickSetting[];
  /** Entries rendered with generic controls (everything but the three
   *  bindings that already have dedicated popover controls). */
  genericEntries: ResolvedQuickSetting[];
  /** Entries rendered in the Engine quick settings section: every supported
   *  definition except MultiPV, which is bound to the Multiple lines row. */
  quickEntries: ResolvedQuickSetting[];
  threadsSupported: boolean;
  hashSupported: boolean;
  /** The engine's actual MultiPV option name, when supported. */
  multiPvOptionName: string | null;
  /** Actual announced names for the slider-backed options. */
  threadsOptionName: string | null;
  hashOptionName: string | null;
}

const normalizeKey = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]/g, '');

export { isMemoryHashOptionName };

/** Clamp a hash-equivalent value to the same lower-of-engine-and-system range
 *  the quick settings and configuration screen use. The caller supplies a
 *  value already validated against the engine's announced range; this applies
 *  the system ceiling (total RAM for RamLimitMb, safe Hash cap otherwise). */
export const clampHashOptionValue = (
  optionName: string,
  value: number,
  limits: SystemLimits | null | undefined,
): number => {
  if (!Number.isFinite(value)) return isMemoryHashOptionName(optionName) ? 0 : 16;
  const memory = isMemoryHashOptionName(optionName);
  const min = memory ? 0 : 16;
  let max: number;
  if (!limits) {
    max = memory ? Number.MAX_SAFE_INTEGER : 2048;
  } else if (memory) {
    const ram = Math.floor(limits.totalRamMb);
    max = ram > 0 ? ram : Number.MAX_SAFE_INTEGER;
  } else {
    max = Math.min(2048, hashCapMb(limits));
  }
  max = Math.max(min, max);
  return Math.min(Math.max(min, Math.round(value)), max);
};

/**
 * Match Knightmare's quick-setting definitions against one engine's schema.
 * Ranges are the same system-capped ranges the extensive window uses, and
 * values come from the same saved/active maps — quick and extensive are two
 * presentations of one configuration.
 */
export function resolveQuickSettings(
  schema: EngineOptionSchema,
  limits?: SystemLimits | null,
): ResolvedQuickSettings {
  const effective = applySystemLimits(schema.options, limits);
  const entries: ResolvedQuickSetting[] = [];
  for (const definition of QUICK_SETTING_DEFINITIONS) {
    const aliases = new Set(definition.aliases);
    const declaredOption = schema.options.find(candidate =>
      aliases.has(normalizeKey(candidate.name)),
    );
    if (!declaredOption || declaredOption.type === 'button') continue;
    const option =
      effective.find(candidate => candidate.name === declaredOption.name) ?? declaredOption;
    const savedRaw = schema.savedValues[option.name];
    const saved = savedRaw !== undefined ? normalizeOptionValue(option, savedRaw) : null;
    entries.push({
      definition,
      declaredOption,
      option,
      value: saved ?? defaultValue(option),
      activeValue: schema.activeValues[option.name] ?? defaultValue(option),
    });
  }
  const byId = (id: string) => entries.find(entry => entry.definition.id === id);
  return {
    entries,
    genericEntries: entries.filter(entry => entry.definition.binding === 'generic'),
    quickEntries: entries.filter(entry => entry.definition.binding !== 'lines'),
    threadsSupported: byId('threads') !== undefined,
    hashSupported: byId('hash') !== undefined,
    multiPvOptionName: byId('multiPv')?.option.name ?? null,
    threadsOptionName: byId('threads')?.option.name ?? null,
    hashOptionName: byId('hash')?.option.name ?? null,
  };
}
