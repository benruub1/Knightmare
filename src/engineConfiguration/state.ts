// Session engine option edits, keyed by configured engine id.
//
// Explicit user values are seeded from the persisted set (Phase 3) and
// reconciled against the discovered schema: valid saved values become the
// session's edits, invalid ones (type/range changed, or above a system cap)
// are left in the database untouched but not shown. Confirmed active values
// are tracked separately so the UI can tell "saved" from "applied".

import type { UciOption } from '../engineConfigRepository';
import { defaultValue, normalizeOptionValue } from './types';

export interface EngineConfigurationSession {
  readonly engineId: string;
  /** The schema this session was last reconciled against. */
  options: UciOption[];
  /** Explicit user values by option name; absent entries mean "engine default". */
  values: Map<string, string>;
  /** Values the running process has confirmed, by option name. */
  activeValues: Map<string, string>;
  /** Button options activated but not yet confirmed executed. */
  pendingActions: Set<string>;
}

export interface EngineConfigurationSeed {
  savedValues?: Record<string, string>;
  activeValues?: Record<string, string>;
}

export class EngineConfigurationStore {
  private readonly sessions = new Map<string, EngineConfigurationSession>();

  /** Open (or refresh) the session for an engine. Compatible saved values
   *  seed a new session; an existing session keeps its edits through
   *  reconciliation and refreshes its active values when provided. */
  open(
    engineId: string,
    options: UciOption[],
    seed?: EngineConfigurationSeed,
  ): EngineConfigurationSession {
    const existing = this.sessions.get(engineId);
    if (existing) {
      this.reconcile(existing, options);
      if (seed?.activeValues) {
        existing.activeValues = new Map(Object.entries(seed.activeValues));
      }
      return existing;
    }
    const session: EngineConfigurationSession = {
      engineId,
      options: [],
      values: new Map(),
      pendingActions: new Set(),
      activeValues: new Map(Object.entries(seed?.activeValues ?? {})),
    };
    // Seed only values the current schema accepts. Invalid saved rows stay
    // in the database (merge semantics) but are not shown or applied.
    for (const [name, raw] of Object.entries(seed?.savedValues ?? {})) {
      const option = options.find(candidate => candidate.name === name);
      if (!option) continue;
      const normalized = normalizeOptionValue(option, raw);
      if (normalized !== null) session.values.set(name, normalized);
    }
    this.reconcile(session, options);
    this.sessions.set(engineId, session);
    return session;
  }

  get(engineId: string): EngineConfigurationSession | undefined {
    return this.sessions.get(engineId);
  }

  /** The value a control should show: the edit if present, else the default. */
  value(session: EngineConfigurationSession, option: UciOption): string | null {
    return session.values.get(option.name) ?? defaultValue(option);
  }

  /** The value the running process has confirmed, else the engine default. */
  activeValue(session: EngineConfigurationSession, option: UciOption): string | null {
    return session.activeValues.get(option.name) ?? defaultValue(option);
  }

  /** Replace the confirmed-active snapshot (from a configure result). */
  setActive(session: EngineConfigurationSession, active: Record<string, string>): void {
    session.activeValues = new Map(Object.entries(active));
  }

  /** True when the user value differs from what the process is running. */
  isPendingApply(session: EngineConfigurationSession, option: UciOption): boolean {
    const current = this.value(session, option);
    return current !== null && current !== this.activeValue(session, option);
  }

  pendingApplyCount(session: EngineConfigurationSession): number {
    return session.options.filter(option => this.isPendingApply(session, option)).length;
  }

  /** The full explicit user map, as sent to the persistence/apply backend. */
  explicitMap(session: EngineConfigurationSession): Record<string, string> {
    return Object.fromEntries(session.values);
  }

  /** Record an edit. Returns false when the raw value is not valid yet, in
   *  which case nothing is stored and the control can show an invalid state. */
  setValue(session: EngineConfigurationSession, option: UciOption, raw: string): boolean {
    const normalized = normalizeOptionValue(option, raw);
    if (normalized === null) return false;
    session.values.set(option.name, normalized);
    return true;
  }

  isModified(session: EngineConfigurationSession, option: UciOption): boolean {
    const current = this.value(session, option);
    return current !== null && current !== defaultValue(option);
  }

  modifiedCount(session: EngineConfigurationSession): number {
    return session.options.filter(option => this.isModified(session, option)).length;
  }

  /** Queue a button action for the apply step that Phase 3 introduces. */
  queueButton(session: EngineConfigurationSession, option: UciOption): void {
    if (option.type === 'button') session.pendingActions.add(option.name);
  }

  reset(session: EngineConfigurationSession): void {
    session.values.clear();
    session.pendingActions.clear();
  }

  private reconcile(session: EngineConfigurationSession, options: UciOption[]): void {
    const previous = new Map(session.options.map(option => [option.name, option]));
    const next = new Map(options.map(option => [option.name, option]));
    for (const [name, value] of [...session.values]) {
      const option = next.get(name);
      const old = previous.get(name);
      if (
        !option ||
        (old !== undefined && old.type !== option.type) ||
        normalizeOptionValue(option, value) === null
      ) {
        session.values.delete(name);
      }
    }
    for (const name of [...session.pendingActions]) {
      if (next.get(name)?.type !== 'button') session.pendingActions.delete(name);
    }
    session.options = options;
  }
}
