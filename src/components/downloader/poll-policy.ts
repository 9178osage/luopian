import type { JobView } from "@/lib/downloader/types";

export const ACTIVE_POLL_MS = 950;
export const PENDING_SYNC_POLL_MS = 4000;
export const OFFLINE_RETRY_MIN_MS = 1000;
export const OFFLINE_RETRY_MAX_MS = 8000;
export const FOCUS_REFRESH_COOLDOWN_MS = 1000;
// A little after the server's expiry, so the refresh no longer sees the job.
export const EXPIRY_REFRESH_MARGIN_MS = 500;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The server's x-luopian-expires-in header: ms until a finished job leaves the list. */
export function readExpiresIn(headers: Pick<Headers, "get">): number | null {
  const value = headers.get("x-luopian-expires-in");
  if (value === null || !/^\d+$/.test(value)) return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) ? ms : null;
}

export function isActive(job: Pick<JobView, "status">) {
  return job.status === "queued" || job.status === "running" || job.status === "canceling";
}

export function nextPollDelay({
  hidden,
  offline,
  retryDelay,
  jobs,
  pendingSync,
  expiresIn = null,
}: {
  hidden: boolean;
  offline: boolean;
  retryDelay: number;
  jobs: readonly Pick<JobView, "status">[];
  pendingSync: boolean;
  expiresIn?: number | null;
}): number | null {
  if (hidden) return null;
  if (offline) return retryDelay;
  if (jobs.some(isActive)) return ACTIVE_POLL_MS;
  // When idle, the only scheduled request is one refresh after the next job expires.
  const expiry =
    expiresIn === null ? null : Math.min(expiresIn + EXPIRY_REFRESH_MARGIN_MS, MAX_TIMER_MS);
  if (pendingSync)
    return expiry === null ? PENDING_SYNC_POLL_MS : Math.min(PENDING_SYNC_POLL_MS, expiry);
  return expiry;
}

export function shouldRefreshOnFocus({
  hidden,
  inFlight,
  now,
  lastFreshAt,
}: {
  hidden: boolean;
  inFlight: boolean;
  now: number;
  lastFreshAt: number;
}) {
  return !hidden && !inFlight && now - lastFreshAt >= FOCUS_REFRESH_COOLDOWN_MS;
}

// Restore, visibilitychange and focus often arrive together; one request covers them.
export const RESTORE_DEDUPE_MS = 500;

/**
 * Every jobs request goes through here. While the page or native window is
 * hidden nothing is sent; the request waits for the window to come back.
 * When hiding stopped polling (a timer or request was dropped), the restore
 * always refreshes: at once, or when the dedupe window after the last request
 * ends. Show, focus and visibilitychange of one restore share that refresh.
 */
export function createPollGate({
  isHidden,
  start,
  now = () => performance.now(),
  schedule = (run, ms) => setTimeout(run, ms),
  cancel = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}: {
  isHidden: () => boolean;
  start: (passive: boolean) => void;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}) {
  // A refresh is owed: a request was held back, or hiding stopped polling.
  let owed = false;
  let lastStartAt = -Infinity;
  let restoreTimer: unknown = null;
  function cancelRestore() {
    if (restoreTimer !== null) {
      cancel(restoreTimer);
      restoreTimer = null;
    }
  }
  function request(passive = false) {
    cancelRestore();
    if (isHidden()) {
      owed = true;
      return false;
    }
    owed = false;
    lastStartAt = now();
    start(passive);
    return true;
  }
  /** The page or window was hidden; `stopped` says a timer or request was dropped. */
  function hide(stopped: boolean) {
    cancelRestore();
    if (stopped) owed = true;
  }
  return {
    /** Sends now if visible; otherwise remembers that a refresh is owed. */
    request,
    hide,
    /** When a poll ends: allows scheduling while visible, or records owed if hidden. */
    onComplete(needsFollowUp: boolean) {
      if (!isHidden()) return true;
      hide(needsFollowUp);
      return false;
    },
    /** The page or window became visible (or focused, or online): refresh once. */
    restore() {
      if (isHidden()) return false;
      const wait = lastStartAt + RESTORE_DEDUPE_MS - now();
      if (wait <= 0) return request(false);
      // A request that just started covers this, unless hiding dropped it.
      if (!owed || restoreTimer !== null) return false;
      restoreTimer = schedule(() => {
        restoreTimer = null;
        if (owed) request(false);
      }, wait);
      return false;
    },
    deferred: () => owed,
    dispose: cancelRestore,
  };
}
