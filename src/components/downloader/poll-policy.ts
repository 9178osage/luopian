import type { JobView } from "@/lib/downloader/types";

export const ACTIVE_POLL_MS = 950;
export const PENDING_SYNC_POLL_MS = 4000;
export const OFFLINE_RETRY_MIN_MS = 1000;
export const OFFLINE_RETRY_MAX_MS = 8000;
export const FOCUS_REFRESH_COOLDOWN_MS = 1000;

export function isActive(job: Pick<JobView, "status">) {
  return job.status === "queued" || job.status === "running" || job.status === "canceling";
}

export function nextPollDelay({
  hidden,
  offline,
  retryDelay,
  jobs,
  pendingSync,
}: {
  hidden: boolean;
  offline: boolean;
  retryDelay: number;
  jobs: readonly Pick<JobView, "status">[];
  pendingSync: boolean;
}): number | null {
  if (hidden) return null;
  if (offline) return retryDelay;
  if (jobs.some(isActive)) return ACTIVE_POLL_MS;
  if (pendingSync) return PENDING_SYNC_POLL_MS;
  return null;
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
