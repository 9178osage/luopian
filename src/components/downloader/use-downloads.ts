import { useEffect, useRef, useState } from "react";

import type { JobView } from "@/lib/downloader/types";
import type { Locale } from "@/lib/i18n";
import { abortSignalTimeout, anyAbortSignal } from "@/lib/abort-signal";
import {
  createPollGate,
  isActive,
  nextPollDelay,
  OFFLINE_RETRY_MAX_MS,
  OFFLINE_RETRY_MIN_MS,
  readExpiresIn,
  shouldRefreshOnFocus,
} from "./poll-policy";
import { desktopWindowBridge, isPageHidden } from "./window-visibility";

export { isActive };

function orderJobs(jobs: JobView[]) {
  function rank(job: JobView) {
    if (job.status === "running" || job.status === "canceling") return 0;
    return job.status === "queued" ? 1 : 2;
  }
  return jobs.sort((first, second) => {
    const firstRank = rank(first);
    const difference = firstRank - rank(second);
    return difference || (firstRank === 2 ? second.startedAt - first.startedAt : 0);
  });
}

export function useDownloads(locale: Locale) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [connection, setConnection] = useState<"loading" | "ready" | "offline">("loading");
  const [revision, setRevision] = useState(0);
  const currentPoll = useRef<AbortController | null>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = OFFLINE_RETRY_MIN_MS;
    let lastFreshAt = 0;
    const bridge = desktopWindowBridge();
    const hidden = () => isPageHidden(document, bridge);

    function clearTimer() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    const gate = createPollGate({ isHidden: hidden, start: (passive) => void fetchJobs(passive) });
    // Every request, including a locale change or a timer, waits while hidden.
    const poll = (passive: boolean) => {
      if (!lifetime.signal.aborted) gate.request(passive);
    };

    async function fetchJobs(passive: boolean) {
      if (lifetime.signal.aborted) return;
      clearTimer();
      currentPoll.current?.abort();
      const controller = new AbortController();
      currentPoll.current = controller;
      const signal = anyAbortSignal([lifetime.signal, controller.signal, abortSignalTimeout(8000)]);
      let delayRetry = retryDelay;
      let nextJobs: JobView[] = [];
      let pendingSync = false;
      let expiresIn: number | null = null;
      let offline = false;
      const query = passive ? `lang=${locale}&poll=1` : `lang=${locale}`;
      try {
        const response = await fetch(`/api/jobs?${query}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error(String(response.status));
        pendingSync = response.headers.get("x-luopian-pending-sync") === "1";
        expiresIn = readExpiresIn(response.headers);
        nextJobs = await response.json();
        if (signal.aborted) return;
        setJobs(orderJobs(nextJobs));
        setConnection("ready");
        retryDelay = OFFLINE_RETRY_MIN_MS;
        if (!passive) lastFreshAt = performance.now();
      } catch {
        if (lifetime.signal.aborted || controller.signal.aborted) return;
        offline = true;
        setConnection("offline");
        delayRetry = retryDelay;
        retryDelay = Math.min(retryDelay * 2, OFFLINE_RETRY_MAX_MS);
      } finally {
        if (currentPoll.current === controller) currentPoll.current = null;
      }
      if (lifetime.signal.aborted || controller.signal.aborted) return;
      const delay = nextPollDelay({
        hidden: hidden(),
        offline,
        retryDelay: delayRetry,
        jobs: nextJobs,
        pendingSync,
        expiresIn,
      });
      if (delay !== null) {
        timer = setTimeout(() => poll(true), delay);
      }
    }

    function onVisibilityChange() {
      if (hidden()) {
        // Remember whether this stops polling, so the restore picks it up again.
        const stopped = timer !== undefined || currentPoll.current !== null;
        clearTimer();
        currentPoll.current?.abort();
        gate.hide(stopped);
        return;
      }
      gate.restore();
    }

    function onFocus() {
      if (
        shouldRefreshOnFocus({
          hidden: hidden(),
          inFlight: currentPoll.current !== null,
          now: performance.now(),
          lastFreshAt,
        })
      ) {
        gate.restore();
      }
    }

    function onOnline() {
      gate.restore();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    // A hidden or minimized desktop window stays "visible" to the document.
    // Only a change matters: the first "show" must not refetch what just loaded.
    let windowHidden = hidden();
    const stopWindowWatch = bridge?.onWindowVisibility(() => {
      if (hidden() === windowHidden) return;
      windowHidden = hidden();
      onVisibilityChange();
    });
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    poll(false);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopWindowWatch?.();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      clearTimer();
      gate.dispose();
      lifetime.abort();
    };
  }, [locale, revision]);

  function refresh(updates: JobView[] = []) {
    currentPoll.current?.abort();
    if (updates.length) {
      setJobs((current) => {
        const byId = new Map(current.map((job) => [job.id, job]));
        for (const job of updates) byId.set(job.id, job);
        return orderJobs([...byId.values()]);
      });
    }
    setRevision((value) => value + 1);
  }

  return { jobs, connection, refresh };
}
