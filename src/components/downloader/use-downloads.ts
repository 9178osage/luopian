import { useEffect, useRef, useState } from "react";

import type { JobView } from "@/lib/downloader/types";
import type { Locale } from "@/lib/i18n";
import {
  isActive,
  nextPollDelay,
  OFFLINE_RETRY_MAX_MS,
  OFFLINE_RETRY_MIN_MS,
  shouldRefreshOnFocus,
} from "./poll-policy";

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

    function clearTimer() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    async function poll(passive: boolean) {
      if (lifetime.signal.aborted) return;
      clearTimer();
      currentPoll.current?.abort();
      const controller = new AbortController();
      currentPoll.current = controller;
      const signal = AbortSignal.any([
        lifetime.signal,
        controller.signal,
        AbortSignal.timeout(8000),
      ]);
      let delayRetry = retryDelay;
      let nextJobs: JobView[] = [];
      let pendingSync = false;
      let offline = false;
      const query = passive ? `lang=${locale}&poll=1` : `lang=${locale}`;
      try {
        const response = await fetch(`/api/jobs?${query}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error(String(response.status));
        pendingSync = response.headers.get("x-luopian-pending-sync") === "1";
        nextJobs = await response.json();
        if (signal.aborted) return;
        setJobs(orderJobs(nextJobs));
        setConnection("ready");
        retryDelay = OFFLINE_RETRY_MIN_MS;
        if (!passive) lastFreshAt = Date.now();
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
        hidden: document.visibilityState === "hidden",
        offline,
        retryDelay: delayRetry,
        jobs: nextJobs,
        pendingSync,
      });
      if (delay !== null) {
        timer = setTimeout(() => void poll(true), delay);
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        clearTimer();
        currentPoll.current?.abort();
        return;
      }
      void poll(false);
    }

    function onFocus() {
      if (
        shouldRefreshOnFocus({
          hidden: document.visibilityState === "hidden",
          inFlight: currentPoll.current !== null,
          now: Date.now(),
          lastFreshAt,
        })
      ) {
        void poll(false);
      }
    }

    function onOnline() {
      if (document.visibilityState !== "hidden") void poll(false);
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    void poll(false);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      clearTimer();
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
