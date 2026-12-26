// Shared shapes for the generic engine configuration screen.
//
// The option schema comes from the Rust backend (Phase 1); nothing here knows
// about a particular engine. Values are kept as strings because that is exactly
// what `setoption name ... value ...` will carry once applying is implemented.

import type { UciOption } from '../engineConfigRepository';
import { hashCapMb, threadsMax, type SystemLimits } from '../settings';

/** One engine's discovered options plus the identity they belong to. */
export interface EngineOptionSchema {
  path: string;
  name: string | null;
  author: string | null;
  version: string | null;
  options: UciOption[];
  /** Saved explicit user values by option name (may include options the
   *  engine does not currently announce; those are kept, not shown). */
  savedValues: Record<string, string>;
  /** Values confirmed applied to the running process, when this schema came
   *  from the live engine. Empty for standalone probes. */
  activeValues: Record<string, string>;
}

const hasControlCharacters = (value: string): boolean => /[\u0000-\u001f\u007f]/.test(value);

/** The engine-announced default, as the string a control edits. Buttons are
 *  actions and have no value. */
export const defaultValue = (option: UciOption): string | null => {
  switch (option.type) {
    case 'spin':
      return String(option.default);
    case 'check':
      return String(option.default);
    case 'combo':
    case 'string':
      return option.default;
    case 'button':
      return null;
  }
};

/**
 * Validate a raw control value against the announced schema.
 *
 * Returns the canonical string to store, or null when the value must be
 * rejected (wrong shape, out of the engine's range, or not an announced choice).
 * The schema is the authority: the UI never offers an option the engine did not
 * announce.
 */
export function normalizeOptionValue(option: UciOption, raw: string): string | null {
  switch (option.type) {
    case 'spin': {
      const text = raw.trim();
      if (!/^-?\d+$/.test(text)) return null;
      const value = Number(text);
      if (!Number.isSafeInteger(value) || value < option.min || value > option.max) return null;
      return String(value);
    }
    case 'check':
      return raw === 'true' || raw === 'false' ? raw : null;
    case 'combo':
      // Some engines report a default that is not among their vars; it is
      // still a legal current value.
      return option.vars.includes(raw) || raw === option.default ? raw : null;
    case 'string':
      return hasControlCharacters(raw) ? null : raw;
    case 'button':
      return null;
  }
}

/** Human-readable facts shown under an option's control. */
export function optionSummary(option: UciOption): string {
  switch (option.type) {
    case 'spin':
      return `Default ${option.default} · Range ${option.min}–${option.max}`;
    case 'check':
      return `Default ${option.default ? 'enabled' : 'disabled'}`;
    case 'combo':
      return `Default ${option.default === '' ? '(empty)' : option.default} · ${option.vars.length} choices`;
    case 'string':
      return `Default ${option.default === '' ? '(empty)' : option.default}`;
    case 'button':
      return 'Action';
  }
}

// ---------------------------------------------------------- system limits
//
// Engines announce ranges for hardware they have never seen (Stockfish
// allows 1024 threads on every machine). Knightmare lowers those maxima to
// what this system can actually provide: logical CPUs for thread options,
// the existing safe Hash cap for hash options, total RAM for memory-sized
// options, and detected GPU memory for VRAM options. The lower of the
// engine's maximum and the system limit always wins; unknown options keep
// the engine's range untouched.

const THREADS_OPTIONS = new Set([
  'threads',
  'thread',
  'threadcount',
  'numthreads',
  'cores',
  'cpucores',
  'cpucount',
]);

const HASH_OPTIONS = new Set(['hash', 'hashsize', 'hashmb', 'transpositiontablesize']);

const MEMORY_OPTIONS = new Set([
  'memory',
  'memorymb',
  'ram',
  'ramsize',
  'rammb',
  'ramlimit',
  'ramlimitmb',
]);

const GPU_OPTIONS = new Set([
  'gpumemory',
  'gpumemorymb',
  'gpumemorysize',
  'gpumemorylimit',
  'gpumem',
  'gpumemmb',
  'gpulimit',
  'vram',
  'vrammb',
]);

const optionKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The system-provided maximum for a spin option, or null when this system
 *  imposes no known limit on it. */
export function systemCapForOption(
  option: UciOption,
  limits: SystemLimits | null | undefined,
): number | null {
  if (option.type !== 'spin' || !limits) return null;
  const key = optionKey(option.name);
  if (THREADS_OPTIONS.has(key)) return threadsMax(limits);
  if (HASH_OPTIONS.has(key)) return hashCapMb(limits);
  if (MEMORY_OPTIONS.has(key)) {
    const ram = Math.floor(limits.totalRamMb);
    return ram > 0 ? ram : null;
  }
  if (GPU_OPTIONS.has(key)) {
    const gpu = limits.gpuMemoryMb ?? null;
    return gpu !== null && gpu > 0 ? Math.floor(gpu) : null;
  }
  return null;
}

/**
 * Lower each spin option's maximum (and clamp its default) to this system's
 * limits. Options without a known system limit keep the engine's announced
 * range, and untouched options keep their identity.
 */
export function applySystemLimits(
  options: UciOption[],
  limits: SystemLimits | null | undefined,
): UciOption[] {
  if (!limits) return options;
  return options.map(option => {
    const cap = systemCapForOption(option, limits);
    if (option.type !== 'spin' || cap === null) return option;
    const max = Math.max(option.min, Math.min(option.max, cap));
    const defaultValueClamped = Math.min(max, Math.max(option.min, option.default));
    if (max === option.max && defaultValueClamped === option.default) return option;
    return { ...option, max, default: defaultValueClamped };
  });
}
