// Automatic startup update check.
//
// The updater runs once, before the engine is initialised. It never throws:
// offline machines, missing releases and signature failures all fall through
// to a normal launch. A short-lived localStorage guard prevents a failed
// installer from causing an endless restart loop.

import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';

import { hasTauriRuntime } from './bridge';
import { IS_LOCAL_DEV_BUILD } from './channel';

const ATTEMPT_KEY = 'knightmare.update.lastAttempt';
const LOG_KEY = 'knightmare.update.log';
const RETRY_WINDOW_MS = 10 * 60 * 1000;
const CHECK_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_OVERLAY_MS = 400;
const MAX_LOG_ENTRIES = 20;

let started = false;

interface Attempt {
  version: string;
  at: number;
}

interface LogEntry {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  detail?: string;
}

/** Tauri reports a missing channel manifest (for example before the first
 *  stable release is published) with this message. It means "no update is
 *  available yet", not a broken updater, so it must not be logged as an error. */
export const isMissingUpdateManifestError = (error: unknown): boolean =>
  error instanceof Error &&
  /could not fetch a valid release json/i.test(error.message);

const appendLog = (
  level: LogEntry['level'],
  message: string,
  error?: unknown,
): void => {
  const detail =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : error === undefined
        ? undefined
        : String(error);

  try {
    const raw = localStorage.getItem(LOG_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    const entries: LogEntry[] = Array.isArray(parsed) ? parsed : [];
    entries.push({
      at: new Date().toISOString(),
      level,
      message,
      ...(detail ? { detail } : {}),
    });
    localStorage.setItem(
      LOG_KEY,
      JSON.stringify(entries.slice(-MAX_LOG_ENTRIES)),
    );
  } catch {
    // Diagnostics must never interfere with startup.
  }

  const line = `[updater] ${message}`;
  if (level === 'error') console.error(line, error ?? '');
  else if (level === 'warn') console.warn(line, error ?? '');
  else console.info(line);
};

const overlayEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update]');

const titleEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update-title]');

const detailEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update-detail]');

const barEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update-bar]');

const fillEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update-fill]');

const actionsEl = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-startup-update-actions]');

const installEl = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>('[data-startup-update-install]');

const laterEl = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>('[data-startup-update-later]');

const setActions = (visible: boolean): void => {
  const actions = actionsEl();
  if (actions) actions.hidden = !visible;
};

const setBusy = (busy: boolean): void => {
  const install = installEl();
  const later = laterEl();
  if (install) install.disabled = busy;
  if (later) later.disabled = busy;
};

const show = (heading: string, detail = '', progress?: number): void => {
  const overlay = overlayEl();
  if (overlay) overlay.hidden = false;
  const title = titleEl();
  if (title) title.textContent = heading;
  const detailNode = detailEl();
  if (detailNode) detailNode.textContent = detail;
  const bar = barEl();
  const fill = fillEl();
  if (bar) bar.hidden = progress === undefined;
  if (fill) {
    const percent = progress === undefined ? 0 : Math.max(0, Math.min(1, progress)) * 100;
    fill.style.width = `${percent}%`;
  }
};

const hide = (): void => {
  setActions(false);
  setBusy(false);
  const overlay = overlayEl();
  if (overlay) overlay.hidden = true;
};

const readAttempt = (): Attempt | undefined => {
  try {
    const raw = localStorage.getItem(ATTEMPT_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<Attempt>;
    if (typeof parsed.version !== 'string' || typeof parsed.at !== 'number') {
      return undefined;
    }
    return { version: parsed.version, at: parsed.at };
  } catch {
    return undefined;
  }
};

const writeAttempt = (version: string): void => {
  try {
    localStorage.setItem(ATTEMPT_KEY, JSON.stringify({ version, at: Date.now() }));
  } catch {
    // Storage may be unavailable; the update still proceeds.
  }
};

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
};

type AvailableUpdate = NonNullable<Awaited<ReturnType<typeof check>>>;

/**
 * Ask the user before downloading and installing an update. Resolves false
 * when the prompt is unavailable or the user chooses to postpone; the app
 * then continues starting normally.
 */
const askConsent = (update: AvailableUpdate): Promise<boolean> => {
  const install = installEl();
  const later = laterEl();
  if (!install || !later || !actionsEl()) {
    appendLog('warn', 'update prompt is unavailable; postponing update');
    return Promise.resolve(false);
  }

  show(
    `Knightmare ${update.version} is available`,
    `You are running ${update.currentVersion}. Installing downloads the update, verifies its signature, and restarts the application.`,
  );
  setActions(true);
  setBusy(false);
  later.focus();

  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (accepted: boolean): void => {
      if (settled) return;
      settled = true;
      install.removeEventListener('click', onInstall);
      later.removeEventListener('click', onLater);
      document.removeEventListener('keydown', onKey);
      setActions(false);
      setBusy(false);
      resolve(accepted);
    };
    const onInstall = (): void => finish(true);
    const onLater = (): void => finish(false);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') finish(false);
    };
    install.addEventListener('click', onInstall);
    later.addEventListener('click', onLater);
    document.addEventListener('keydown', onKey);
  });
};

const waitForMinimum = async (startedAt: number): Promise<void> => {
  const remaining = MIN_OVERLAY_MS - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise<void>(resolve => {
      setTimeout(resolve, remaining);
    });
  }
};

/**
 * Check the configured channel for an update and ask the user before
 * installing it. Updates are never installed silently.
 *
 * Returns when the app should continue starting. On Windows a successful
 * install exits the process and the installer restarts the application; on
 * other platforms the app is relaunched explicitly.
 */
export async function checkForUpdatesOnStartup(): Promise<void> {
  if (started) return;
  started = true;

  if (!hasTauriRuntime()) {
    hide();
    return;
  }

  // `pnpm tauri dev` produces a local development binary, not an installed
  // release. It has no installer identity to update, and its channel manifest
  // may not exist yet, so skip the check instead of showing a startup error.
  if (IS_LOCAL_DEV_BUILD) {
    appendLog('info', 'skipping update check in a development build');
    hide();
    return;
  }

  // The updater artifacts are Windows-only in this distribution. Linux builds
  // are for development and must not fail startup because the manifest has no
  // Linux entry.
  if (!/Windows/i.test(navigator.userAgent)) {
    hide();
    return;
  }

  const startedAt = Date.now();
  show('Checking for updates…', 'Knightmare will continue if no update is available.');

  try {
    const update = await check({ timeout: CHECK_TIMEOUT_MS });
    if (!update) {
      await waitForMinimum(startedAt);
      hide();
      return;
    }

    const previous = readAttempt();
    if (
      previous &&
      previous.version === update.version &&
      Date.now() - previous.at < RETRY_WINDOW_MS
    ) {
      appendLog(
        'warn',
        `${update.version} was attempted recently; skipping this launch`,
      );
      await waitForMinimum(startedAt);
      hide();
      return;
    }

    const accepted = await askConsent(update);
    if (!accepted) {
      appendLog('info', `update ${update.version} postponed by user`);
      await waitForMinimum(startedAt);
      hide();
      return;
    }

    appendLog('info', `user accepted ${update.version}; downloading`);
    writeAttempt(update.version);

    let downloaded = 0;
    let total = 0;
    show(`Downloading Knightmare ${update.version}…`, 'Do not close the application.', 0);

    await update.downloadAndInstall(
      event => {
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength ?? 0;
            show(
              `Downloading Knightmare ${update.version}…`,
              total > 0 ? `0% of ${formatBytes(total)}` : '',
              total > 0 ? 0 : undefined,
            );
            break;
          case 'Progress':
            downloaded += event.data.chunkLength;
            show(
              `Downloading Knightmare ${update.version}…`,
              total > 0
                ? `${Math.floor((downloaded / total) * 100)}% of ${formatBytes(total)}`
                : formatBytes(downloaded),
              total > 0 ? downloaded / total : undefined,
            );
            break;
          case 'Finished':
            show('Installing update…', 'Knightmare will restart automatically.', 1);
            break;
        }
      },
      { timeout: DOWNLOAD_TIMEOUT_MS },
    );

    appendLog('info', `installed ${update.version}; restarting`);
    show('Restarting…', 'The update was installed successfully.', 1);
    await relaunch();
  } catch (error) {
    // Offline, server errors, interrupted downloads and invalid signatures
    // all land here. Log for diagnostics and continue with the installed app.
    if (isMissingUpdateManifestError(error)) {
      appendLog(
        'info',
        'no update manifest is published for this channel yet; continuing',
        error,
      );
    } else {
      appendLog('error', 'startup update check failed', error);
    }
    await waitForMinimum(startedAt);
    hide();
  }
}
