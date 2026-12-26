// The extensive engine configuration window (Settings → Engines → Configure).
//
// It renders whatever the engine announced, grouped by nothing but the
// announcement order: categories and richer metadata are a later phase. The
// window owns only presentation; edits live in EngineConfigurationStore.
//
// Options lay out in columns computed from the available width (see
// layout.ts): column 1 top-to-bottom, then column 2, and so on, with every
// full column the same height and the last column holding the remainder.

import { dialogShell } from '../dialogs';
import type { EngineConfig } from '../engineConfigRepository';
import type { SystemLimits } from '../settings';
import { createOptionControl } from './controls';
import { computeEngineOptionLayout } from './layout';
import type { EngineConfigurationStore } from './state';
import { applySystemLimits, optionSummary, type EngineOptionSchema } from './types';

export interface EngineConfigurationNavigation {
  onClose: () => void;
}

export interface EngineConfigurationErrorHandlers extends EngineConfigurationNavigation {
  onRetry: () => void;
}

export interface EngineConfigurationViewHandle {
  /** Recompute the column layout from the current container width. */
  refreshLayout: () => void;
  /** Detach observers/listeners. Safe to call more than once. */
  cleanup: () => void;
}

export interface EngineConfigurationPersistRequest {
  values: Record<string, string>;
  actions: string[];
  reset: boolean;
}

export interface EngineConfigurationPersistResult {
  active: Record<string, string>;
  applied: boolean;
}

export interface RenderEngineConfigurationOptions {
  /** Width override for tests; production measures the grid itself. */
  availableWidth?: number | (() => number);
  /** Hardware facts used to cap spin ranges at this system (threads, RAM,
   *  GPU memory). Null/omitted keeps the engine's announced maxima. */
  systemLimits?: SystemLimits | null;
  /** Persist explicit values and apply them when this engine is live. The
   *  backend owns UCI; this only forwards structured values. */
  persistAndApply?: (
    request: EngineConfigurationPersistRequest,
  ) => Promise<EngineConfigurationPersistResult>;
}

export interface OpenEngineConfigurationDialogOptions {
  engine: EngineConfig;
  /** Discover the schema (live process or standalone probe, caller's choice). */
  loadSchema: () => Promise<EngineOptionSchema>;
  store: EngineConfigurationStore;
  onClose?: () => void;
  doc?: Document;
  availableWidth?: number | (() => number);
  systemLimits?: SystemLimits | null;
  persistAndApply?: RenderEngineConfigurationOptions['persistAndApply'];
}

export interface EngineConfigurationDialogHandle {
  close: () => void;
  overlay: HTMLElement;
  panel: HTMLElement;
}

interface ConfigurationIdentity {
  name: string | null;
  version: string | null;
  path: string;
}

const identityOf = (engine: EngineConfig): ConfigurationIdentity => ({
  name: engine.detectedName,
  version: engine.detectedVersion,
  path: engine.executablePath,
});

const noopHandle: EngineConfigurationViewHandle = {
  refreshLayout: () => undefined,
  cleanup: () => undefined,
};

const configurationShell = (
  container: HTMLElement,
  engine: EngineConfig,
  identity: ConfigurationIdentity,
  navigation: EngineConfigurationNavigation,
): HTMLElement => {
  const doc = container.ownerDocument;
  container.replaceChildren();

  const header = doc.createElement('div');
  header.className = 'engine-config__header';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'settings__button engine-config__close';
  close.dataset.engineConfigClose = '';
  close.textContent = 'Close';
  close.addEventListener('click', navigation.onClose);

  const title = doc.createElement('div');
  title.className = 'engine-config__title';
  const heading = doc.createElement('h3');
  heading.textContent = identity.name ?? engine.displayName;
  const version = doc.createElement('span');
  version.className = 'engine-config__version';
  version.textContent = identity.version ?? 'version unknown';
  const path = doc.createElement('code');
  path.className = 'engine-config__path';
  path.textContent = identity.path;
  path.title = identity.path;
  title.append(heading, version, path);
  header.append(close, title);
  container.append(header);

  const body = doc.createElement('div');
  body.className = 'engine-config__body';
  container.append(body);
  return body;
};

/** Show the discovery-in-progress state for one engine. */
export function renderEngineConfigurationLoading(
  container: HTMLElement,
  engine: EngineConfig,
  navigation: EngineConfigurationNavigation,
): EngineConfigurationViewHandle {
  const body = configurationShell(container, engine, identityOf(engine), navigation);
  const status = body.ownerDocument.createElement('p');
  status.className = 'settings__group-hint';
  status.dataset.engineConfigStatus = 'loading';
  status.setAttribute('aria-live', 'polite');
  status.textContent = 'Reading the options announced by this engine…';
  body.append(status);
  return noopHandle;
}

/** Show a discovery failure with Retry and Close. */
export function renderEngineConfigurationError(
  container: HTMLElement,
  engine: EngineConfig,
  message: string,
  handlers: EngineConfigurationErrorHandlers,
): EngineConfigurationViewHandle {
  const body = configurationShell(container, engine, identityOf(engine), handlers);
  const doc = body.ownerDocument;
  const status = doc.createElement('p');
  status.className = 'settings__group-hint settings__group-hint--error';
  status.dataset.engineConfigStatus = 'error';
  status.textContent = `Could not read engine options: ${message}`;
  const retry = doc.createElement('button');
  retry.type = 'button';
  retry.className = 'settings__button';
  retry.dataset.engineConfigRetry = '';
  retry.textContent = 'Retry';
  retry.addEventListener('click', handlers.onRetry);
  body.append(status, retry);
  return noopHandle;
}

/**
 * Render the configuration controls for an engine.
 *
 * Every control comes from the announced schema; the engine's identity never
 * influences which control is generated. Cards are placed by a column-flow
 * grid whose row count the layout helper derives from the available width, so
 * resizing reflows the same DOM nodes instead of rebuilding them.
 */
export function renderEngineConfiguration(
  container: HTMLElement,
  engine: EngineConfig,
  schema: EngineOptionSchema,
  store: EngineConfigurationStore,
  navigation: EngineConfigurationNavigation,
  renderOptions: RenderEngineConfigurationOptions = {},
): EngineConfigurationViewHandle {
  const body = configurationShell(
    container,
    engine,
    { name: schema.name, version: schema.version, path: schema.path },
    navigation,
  );
  const doc = body.ownerDocument;
  // Spin maxima lowered to what this system actually has (e.g. Stockfish
  // allows 1024 threads everywhere; a 16-core machine shows 16). The session
  // and controls only ever see the effective ranges.
  const effectiveOptions = applySystemLimits(schema.options, renderOptions.systemLimits);
  const announcedByName = new Map(schema.options.map(option => [option.name, option]));
  const session = store.open(engine.id, effectiveOptions, {
    savedValues: schema.savedValues,
    activeValues: schema.activeValues,
  });

  // The returned handle delegates to the newest render, so Reset (which
  // re-renders in place) cannot strand a stale cleanup with the caller.
  let active: EngineConfigurationViewHandle | null = null;
  const handle: EngineConfigurationViewHandle = {
    refreshLayout: () => active?.refreshLayout(),
    cleanup: () => active?.cleanup(),
  };

  const toolbar = doc.createElement('div');
  toolbar.className = 'engine-config__toolbar';
  const summary = doc.createElement('span');
  summary.className = 'engine-config__summary';
  summary.dataset.engineConfigSummary = '';
  summary.setAttribute('aria-live', 'polite');
  const reset = doc.createElement('button');
  reset.type = 'button';
  reset.className = 'settings__button';
  reset.dataset.engineConfigReset = '';
  reset.textContent = 'Reset';
  toolbar.append(summary, reset);

  const list = doc.createElement('div');
  list.className = 'engine-config__list';
  list.dataset.engineConfigList = '';

  const noResults = doc.createElement('p');
  noResults.className = 'settings__group-hint';
  noResults.dataset.engineConfigNoResults = '';
  noResults.hidden = true;

  const refreshers: Array<() => void> = [];
  let saveFailed = false;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;

  const updateSummary = (): void => {
    const modified = store.modifiedCount(session);
    const pendingActions = session.pendingActions.size;
    const count = effectiveOptions.length;
    const parts = [`${count} option${count === 1 ? '' : 's'}`, `${modified} modified`];
    if (pendingActions > 0) parts.push(`${pendingActions} queued`);
    if (saveFailed) parts.push('save failed');
    summary.textContent = parts.join(' · ');
    reset.disabled = session.values.size === 0 && pendingActions === 0;
  };

  const persistNow = async (
    actions: string[] = [],
    resetValues = false,
  ): Promise<EngineConfigurationPersistResult | null> => {
    const persist = renderOptions.persistAndApply;
    if (!persist) return null;
    try {
      const result = await persist({
        values: resetValues ? {} : store.explicitMap(session),
        actions,
        reset: resetValues,
      });
      store.setActive(session, result.active);
      saveFailed = false;
      for (const refresh of refreshers) refresh();
      return result;
    } catch {
      saveFailed = true;
      updateSummary();
      return null;
    }
  };

  const schedulePersist = (): void => {
    if (!renderOptions.persistAndApply) return;
    if (persistTimer !== null) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistNow();
    }, 250);
  };

  const flushPersist = (): void => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
      void persistNow();
    }
  };

  reset.addEventListener('click', () => {
    store.reset(session);
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    void (async () => {
      const result = await persistNow([], true);
      cleanupLayout();
      const nextSchema = result
        ? { ...schema, savedValues: {}, activeValues: result.active }
        : schema;
      active = renderEngineConfiguration(
        container,
        engine,
        nextSchema,
        store,
        navigation,
        renderOptions,
      );
    })();
  });

  const cards: Array<{ name: string; element: HTMLElement }> = [];

  const measuredWidth = (): number => {
    const override = renderOptions.availableWidth;
    if (typeof override === 'function') return override();
    if (typeof override === 'number') return override;
    return list.clientWidth;
  };

  const applyLayout = (): void => {
    const visibleCount = cards.filter(card => !card.element.hidden).length;
    const layout = computeEngineOptionLayout(visibleCount, measuredWidth());
    list.style.gridTemplateRows =
      layout.rowsPerColumn > 0 ? `repeat(${layout.rowsPerColumn}, auto)` : '';
    list.dataset.engineConfigColumns = String(layout.columns);
    list.dataset.engineConfigRows = String(layout.rowsPerColumn);
    list.dataset.engineConfigColumnSizes = layout.columnSizes.join(',');
    if (visibleCount === 0) {
      noResults.textContent = 'This engine announced no configuration options.';
      noResults.hidden = false;
    } else {
      noResults.hidden = true;
    }
  };

  effectiveOptions.forEach((option, index) => {
    const card = doc.createElement('div');
    card.className = 'engine-option';
    card.dataset.optionName = option.name;
    card.dataset.optionType = option.type;

    const head = doc.createElement('div');
    head.className = 'engine-option__head';
    const label = doc.createElement(option.type === 'button' ? 'span' : 'label');
    label.className = 'engine-option__name';
    label.textContent = option.name;
    if (option.type !== 'button') {
      (label as HTMLLabelElement).htmlFor = `engine-option-${index}`;
    }
    const badge = doc.createElement('span');
    badge.className = 'engine-option__type';
    badge.textContent = option.type;
    const pending = doc.createElement('span');
    pending.className = 'engine-option__pending';
    pending.textContent = 'modified';
    pending.hidden = true;
    head.append(label, badge, pending);

    const meta = doc.createElement('p');
    meta.className = 'engine-option__meta';
    const announced = announcedByName.get(option.name);
    const systemLimited =
      option.type === 'spin' &&
      announced?.type === 'spin' &&
      option.max < announced.max;
    meta.textContent = systemLimited
      ? `${optionSummary(option)} · limited by this system`
      : optionSummary(option);

    const refresh = (): void => {
      const modified = store.isModified(session, option);
      card.classList.toggle('is-modified', modified);
      const queued = session.pendingActions.has(option.name);
      const pendingApply = store.isPendingApply(session, option);
      card.classList.toggle('is-pending', queued || pendingApply);
      // One badge: "modified" covers both differs-from-default and
      // not-yet-applied (values apply when the engine next starts/applies).
      pending.hidden = !(queued || modified || pendingApply);
      pending.textContent = queued ? 'queued' : 'modified';
      updateSummary();
    };
    refreshers.push(refresh);

    const element = createOptionControl(doc, {
      option,
      value: store.value(session, option),
      id: `engine-option-${index}`,
      handlers: {
        onValueChange: raw => {
          const accepted = store.setValue(session, option, raw);
          if (accepted) {
            refresh();
            schedulePersist();
          }
          return accepted;
        },
        onButtonAction: () => {
          store.queueButton(session, option);
          refresh();
          if (persistTimer !== null) {
            clearTimeout(persistTimer);
            persistTimer = null;
          }
          void persistNow([option.name]).then(result => {
            if (result?.applied) session.pendingActions.delete(option.name);
            refresh();
          });
        },
      },
    });

    card.append(head, element, meta);
    list.append(card);
    cards.push({ name: option.name, element: card });
    refresh();
  });

  // Reflow when the window (and therefore the dialog) changes width. Only the
  // grid row template changes; card nodes keep their state and focus.
  let observer: ResizeObserver | null = null;
  const view = doc.defaultView;
  const cleanupLayout = (): void => {
    observer?.disconnect();
    observer = null;
    view?.removeEventListener('resize', applyLayout);
  };
  const ResizeObserverCtor = (
    view as (Window & { ResizeObserver?: typeof ResizeObserver }) | null
  )?.ResizeObserver;
  if (ResizeObserverCtor) {
    observer = new ResizeObserverCtor(applyLayout);
    observer.observe(list);
  } else {
    view?.addEventListener('resize', applyLayout);
  }

  updateSummary();
  body.append(toolbar, list, noResults);
  applyLayout();
  active = {
    refreshLayout: applyLayout,
    cleanup: () => {
      // Closing the window must not lose the last debounced edit.
      flushPersist();
      cleanupLayout();
    },
  };
  return handle;
}

/**
 * Open the configuration window for one engine and discover its options.
 *
 * Closing (button or Escape) removes the overlay, detaches every listener,
 * and invalidates any in-flight discovery so a late response can never
 * repaint a closed window.
 */
export function openEngineConfigurationDialog(
  options: OpenEngineConfigurationDialogOptions,
): EngineConfigurationDialogHandle {
  const doc = options.doc ?? document;
  const { overlay, panel } = dialogShell(doc);
  panel.classList.add('engine-config-dialog');
  panel.setAttribute(
    'aria-label',
    `${options.engine.displayName} configuration${options.engine.detectedVersion ? ` ${options.engine.detectedVersion}` : ''}`,
  );

  // Lock background scrolling while the window is open: the page behind the
  // overlay must not scroll when the wheel is over the dimmed backdrop.
  doc.documentElement.classList.add('engine-config-scroll-lock');
  const onOverlayWheel = (event: WheelEvent): void => {
    if (event.target === overlay) event.preventDefault();
  };
  overlay.addEventListener('wheel', onOverlayWheel, { passive: false });

  const container = doc.createElement('div');
  container.className = 'engine-config engine-config__dialog-body';
  panel.append(container);

  let closed = false;
  let latestRequest = 0;
  let current: EngineConfigurationViewHandle = noopHandle;

  const close = (): void => {
    if (closed) return;
    closed = true;
    latestRequest += 1;
    doc.removeEventListener('keydown', onEscape, true);
    overlay.removeEventListener('wheel', onOverlayWheel);
    doc.documentElement.classList.remove('engine-config-scroll-lock');
    current.cleanup();
    overlay.remove();
    options.onClose?.();
  };

  const onEscape = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  doc.addEventListener('keydown', onEscape, true);

  const focusClose = (): void => {
    container.querySelector<HTMLButtonElement>('[data-engine-config-close]')?.focus();
  };

  const load = async (): Promise<void> => {
    const request = ++latestRequest;
    current.cleanup();
    current = renderEngineConfigurationLoading(container, options.engine, { onClose: close });
    focusClose();
    try {
      const schema = await options.loadSchema();
      if (closed || request !== latestRequest) return;
      current = renderEngineConfiguration(
        container,
        options.engine,
        schema,
        options.store,
        { onClose: close },
        { availableWidth: options.availableWidth, systemLimits: options.systemLimits, persistAndApply: options.persistAndApply },
      );
      focusClose();
    } catch (error) {
      if (closed || request !== latestRequest) return;
      current = renderEngineConfigurationError(container, options.engine, String(error), {
        onClose: close,
        onRetry: () => {
          void load();
        },
      });
      container.querySelector<HTMLButtonElement>('[data-engine-config-retry]')?.focus();
    }
  };
  void load();

  return { close, overlay, panel };
}
