// Small helpers for the Electron main process, kept free of Electron imports so
// they can be tested with Node.
import { lstat, readFile, rename, rm, stat } from "node:fs/promises";

/** Parses a URL from the renderer or a request without throwing on malformed input. */
export function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Local studio URL whose search value drives the first SSR and hydration render. */
export function desktopWindowUrl(origin, locale) {
  const url = new URL("/", origin);
  url.searchParams.set("locale", locale === "en" ? "en" : "zh");
  return url.href;
}

/** Reads a persisted desktop UI locale from `preferences.json` if valid. */
export async function readSavedLocaleFile(file) {
  try {
    const details = await lstat(file);
    if (!details.isFile() || details.size > 4096) return null;
    const saved = JSON.parse(await readFile(file, "utf8"));
    return saved?.schema === 1 && (saved.locale === "zh" || saved.locale === "en")
      ? saved.locale
      : null;
  } catch {
    return null;
  }
}

/**
 * Moves a log over `limit` bytes to `<file>.1`, replacing the previous one, so
 * a long-lived install keeps at most two logs.
 * @param {string} file @param {number} limit
 */
export async function rotateLog(file, limit) {
  const size = await stat(file).then(
    (details) => details.size,
    () => 0,
  );
  if (size <= limit) return false;
  const previous = `${file}.1`;
  await rm(previous, { force: true });
  await rename(file, previous);
  return true;
}

/** IPC channel for the native window's visibility; preload.cjs uses the same name. */
export const windowVisibilityChannel = "luopian:window-visibility";
/** IPC channel read synchronously by each new preload document. */
export const getWindowVisibilityChannel = "luopian:get-window-visibility";
const visibilityEvents = ["hide", "minimize", "restore", "show"];

/** Current native visibility, including macOS's application-wide hidden state. */
export function windowIsVisible(window, application = null) {
  if (!window) return false;
  try {
    return (
      !window.isDestroyed() &&
      application?.isHidden?.() !== true &&
      window.isVisible() &&
      !window.isMinimized()
    );
  } catch {
    return false;
  }
}

/**
 * Reports whether a BrowserWindow can be seen. A hidden or minimized window
 * keeps document.visibilityState "visible", so the page is told directly.
 * Returns a function that stops watching.
 */
export function watchWindowVisibility(window, send, application = null) {
  // Keep the webContents now: reading window.webContents after the window is
  // destroyed throws "Object has been destroyed".
  const contents = window.webContents;
  let stopped = false;
  let lastVisible = null;
  const report = (force = false) => {
    if (stopped || window.isDestroyed()) return;
    const visible = windowIsVisible(window, application);
    if (!force && visible === lastVisible) return;
    lastVisible = visible;
    send(visible);
  };
  const onWindowTransition = () => report();
  const onDocumentReady = () => report(true);
  for (const name of visibilityEvents) window.on(name, onWindowTransition);
  contents.on("did-finish-load", onWindowTransition);
  contents.on("dom-ready", onDocumentReady);
  const onAppTransition = () => {
    // On macOS, the application-hidden flag can settle after the native
    // resign notification. Re-check without duplicating an already sent state.
    report();
    queueMicrotask(report);
  };
  application?.on?.("did-resign-active", onAppTransition);
  application?.on?.("did-become-active", onAppTransition);
  return () => {
    if (stopped) return;
    stopped = true;
    if (!window.isDestroyed()) {
      for (const name of visibilityEvents) window.off(name, onWindowTransition);
    }
    if (!contents.isDestroyed()) {
      contents.off("did-finish-load", onWindowTransition);
      contents.off("dom-ready", onDocumentReady);
    }
    application?.off?.("did-resign-active", onAppTransition);
    application?.off?.("did-become-active", onAppTransition);
  };
}

/** IPC channel for the language the page has not confirmed saving; see preload.cjs. */
export const pendingLocaleChannel = "luopian:pending-locale";
/** IPC channel for reading still-unsaved choice when reopening a window; see preload.cjs. */
export const getPendingLocaleChannel = "luopian:get-pending-locale";
/** IPC channel the renderer uses to reserve a process-wide language choice number. */
export const localeChoiceChannel = "luopian:next-locale-choice";

function readPending(value) {
  if (value === null) return null;
  const locale = value?.locale;
  const choice = value?.choice;
  if ((locale === "zh" || locale === "en") && Number.isSafeInteger(choice) && choice > 0) {
    return { locale, choice };
  }
  return undefined;
}

/** How a close-time save ended: "saved", "retry" (5xx, 408, 429, network) or "rejected". */
export function saveOutcome(response) {
  if (response.ok) return "saved";
  return response.status >= 500 || response.status === 408 || response.status === 429
    ? "retry"
    : "rejected";
}

/**
 * A 2xx response confirms the save when the service echoes `locale`. If it
 * echoes another valid locale, a newer choice already superseded this save,
 * so the flusher stops retrying. Unexpected payloads still trigger a retry.
 */
export async function saveLocaleOutcome(response, locale) {
  const outcome = saveOutcome(response);
  if (outcome !== "saved") return outcome;
  try {
    const saved = await response.json();
    if (saved?.locale === locale) return "saved";
    if (saved?.locale === "zh" || saved?.locale === "en") return "rejected";
    return "retry";
  } catch {
    return "retry";
  }
}

/**
 * AbortSignal.timeout requires an integer delay. Flush budgets come from
 * performance.now() and can be fractional, so round up while keeping the
 * per-request cap and the one-millisecond minimum.
 */
export function localeSaveTimeoutMs(remaining) {
  const bounded = Number.isFinite(remaining) ? remaining : 1;
  return Math.max(1, Math.min(2500, Math.ceil(bounded)));
}

/**
 * The exact locale flusher used by Electron main. Keeping the request callback
 * here makes close-time retry tests exercise production wiring instead of a
 * separately reconstructed PUT.
 */
export function createDesktopLocaleFlusher({
  getWorker,
  fetcher = fetch,
  timeoutMs,
  retryDelayMs,
  now,
}) {
  return createLocaleFlusher({
    timeoutMs,
    retryDelayMs,
    now,
    put: async (locale, choice, remaining) => {
      const worker = getWorker();
      if (!worker?.origin || worker.stopped) return "rejected";
      const response = await fetcher(`${worker.origin}/api/preferences`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "X-Luopian-Desktop": worker.token,
        },
        body: JSON.stringify({ locale, choice }),
        signal: AbortSignal.timeout(localeSaveTimeoutMs(remaining)),
      });
      return saveLocaleOutcome(response, locale);
    },
  });
}

/**
 * Resolves initial window locale when opening or reopening a window. Any
 * still-unsaved pending choice is flushed before reading disk; if flushing
 * still fails, keeps that pending choice instead of loading stale disk state.
 */
export async function resolveWindowLocale(flusher, readSaved) {
  if (flusher.pending() !== null) await flusher.flush();
  const pending = flusher.pending();
  if (pending !== null) return { locale: pending.locale, pending };
  const saved = await readSaved();
  return { locale: saved, pending: null };
}

/**
 * Allocates choice numbers for every window in one main-process lifetime.
 * A wall-clock rollback cannot make a newly allocated choice older.
 */
export function createLocaleChoiceAllocator(now = Date.now) {
  let last = 0;
  return () => {
    last = Math.max(last + 1, Math.trunc(now()));
    return last;
  };
}

/**
 * Holds the newest language the page has not confirmed saving, so it can be
 * sent before the window closes or the app quits. `put(locale, choice,
 * timeoutMs)` saves through the local service and resolves with saveOutcome();
 * a throw counts as "retry". The value is only cleared after the service
 * confirmed it (or rejected it outright); retryable failures are retried.
 * One deadline, fixed when a flush starts, covers every send and retry in it.
 */
export function createLocaleFlusher({
  put,
  timeoutMs = 3000,
  retryDelayMs = 200,
  now = () => performance.now(),
}) {
  let pending = null;
  let flushing = null;
  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }
  async function attempt(current, remaining) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("retry"), remaining);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        Promise.resolve()
          .then(() => put(current.locale, current.choice, remaining))
          .catch(() => "retry"),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function run() {
    const deadline = now() + timeoutMs;
    try {
      while (pending !== null) {
        const remaining = deadline - now();
        if (remaining <= 0) break;
        const current = pending;
        const outcome = await attempt(current, remaining);
        // A newer choice arrived meanwhile: send that next.
        if (pending !== current) continue;
        if (outcome === "saved" || outcome === "rejected") {
          pending = null;
          break;
        }
        const left = deadline - now();
        if (left <= 0) break;
        await sleep(Math.min(retryDelayMs, left));
      }
    } finally {
      flushing = null;
    }
  }
  return {
    /** Accepts { locale: "zh" | "en", choice } or null (nothing unsaved); anything else is ignored. */
    set(value) {
      const next = readPending(value);
      if (next !== undefined) pending = next;
    },
    pending: () => pending,
    flush() {
      flushing ??= run();
      return flushing;
    },
  };
}

/**
 * Coordinates every before-quit event through one save/stop/final-quit pass.
 * Repeated requests are prevented while the pass runs and share its promise.
 */
export function createQuitCoordinator({
  flush,
  stop,
  allowClose = () => undefined,
  quit,
  onStart = () => undefined,
  onError = () => undefined,
}) {
  let started = false;
  let ready = false;
  let running = null;
  async function finish() {
    try {
      await flush();
    } catch (error) {
      onError(error);
    }
    try {
      await stop();
    } catch (error) {
      onError(error);
    }
    try {
      await allowClose();
    } catch (error) {
      onError(error);
    } finally {
      ready = true;
    }
    try {
      await quit();
    } catch (error) {
      onError(error);
    }
  }
  return {
    beforeQuit(event) {
      if (ready) return undefined;
      event.preventDefault();
      if (!started) {
        started = true;
        onStart();
        running = finish();
      }
      return running;
    },
    started: () => started,
    ready: () => ready,
  };
}

/** True when a failed window load only means the user closed that window (or is quitting). */
export function loadAbortedByUser({ quitting, window, current, closeApproved = false }) {
  if (quitting) return true;
  if (closeApproved) return true;
  // Before the first window exists, a failure is a real startup error.
  if (!window) return false;
  return window.isDestroyed() || current !== window;
}

/**
 * Delays closing `window` until the newest unsaved language is flushed (or the
 * flush times out), then closes it for real. Returns a function that stops it.
 */
export function holdCloseForLocale(window, flusher) {
  let releasing = false;
  let closeAllowed = false;
  let closeApproved = false;
  const onClose = (event) => {
    if (closeAllowed || flusher.pending() === null) {
      closeApproved = true;
      return;
    }
    event.preventDefault();
    if (releasing) return;
    releasing = true;
    void flusher.flush().finally(() => {
      closeAllowed = true;
      closeApproved = true;
      if (!window.isDestroyed()) window.close();
    });
  };
  window.on("close", onClose);
  const dispose = () => {
    if (!window.isDestroyed()) window.off("close", onClose);
  };
  dispose.allowClose = () => {
    closeAllowed = true;
    closeApproved = true;
  };
  dispose.isCloseApproved = () => closeApproved;
  dispose.isClosing = dispose.isCloseApproved;
  return dispose;
}
