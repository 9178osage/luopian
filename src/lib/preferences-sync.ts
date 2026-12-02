import type { Locale } from "./i18n.ts";
import {
  claimLocaleRead,
  needsLocaleRead,
  setSharedLocale,
  subscribeSharedLocale,
} from "./locale-store.ts";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * What the desktop service said about the saved language:
 * - saved: use it
 * - missing: no file yet, so the browser cache may be migrated into it
 * - unknown: the file is unusable; keep the cache but do not overwrite the file
 * - retryable: the file could not be read right now (or the service did not answer)
 */
export type StartupResult =
  | { kind: "saved"; locale: Locale }
  | { kind: "missing" }
  | { kind: "unknown" }
  | { kind: "retryable" };

function isLocale(value: unknown): value is Locale {
  return value === "zh" || value === "en";
}

/** Root search state used to keep reload SSR in the same language as the UI. */
export function withLocaleSearch<T extends Record<string, unknown>>(search: T, locale: Locale) {
  return { ...search, locale };
}

export async function fetchSavedLocale(
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<StartupResult> {
  try {
    const response = await fetcher("/api/preferences", { cache: "no-store", signal });
    if (!response.ok) {
      return response.status === 503 || response.status >= 500
        ? { kind: "retryable" }
        : { kind: "unknown" };
    }
    const data = (await response.json()) as { locale?: unknown; state?: unknown } | null;
    if (isLocale(data?.locale)) return { kind: "saved", locale: data.locale };
    return data?.state === "missing" ? { kind: "missing" } : { kind: "unknown" };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "retryable" };
  }
}

/** The language to show now, and whether the cached choice should be saved to the file. */
export function startupLocale(result: StartupResult, cached: Locale | null) {
  if (result.kind === "saved") return { locale: result.locale, migrate: false };
  // Only a confirmed missing file is replaced; an unreadable one is left alone.
  return { locale: cached, migrate: result.kind === "missing" && cached !== null };
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/**
 * Loads the saved language at startup. On a read error the cached language is
 * shown for now and the request is retried; nothing is written back.
 */
export async function syncStartupLocale({
  fetcher,
  cached,
  signal,
  active,
  apply,
  persist,
  attempts = 3,
  retryDelayMs = 2000,
}: {
  fetcher: Fetcher;
  cached: Locale | null;
  signal?: AbortSignal;
  /** False once the user picked a language, which then wins. */
  active: () => boolean;
  /** `confirmed` is false for a cached language shown while the read is retried. */
  apply: (locale: Locale, confirmed: boolean) => void;
  persist: (locale: Locale) => unknown;
  attempts?: number;
  retryDelayMs?: number;
}): Promise<StartupResult["kind"]> {
  for (let attempt = 1; ; attempt++) {
    const result = await fetchSavedLocale(fetcher, signal);
    if (!active()) return result.kind;
    const { locale, migrate } = startupLocale(result, cached);
    if (locale || result.kind !== "retryable") {
      apply(locale ?? "zh", result.kind !== "retryable");
    }
    if (migrate && locale) await persist(locale);
    if (result.kind !== "retryable" || attempt >= attempts) return result.kind;
    await wait(retryDelayMs, signal);
    if (!active()) return result.kind;
  }
}

let lastChoice = 0;

/**
 * Numbers a language choice when the user makes it: the time in ms, kept
 * increasing. The service ignores a write for an older choice that arrives
 * after a newer one, whichever process sent it.
 */
export function nextChoice(now = Date.now()) {
  lastChoice = Math.max(now, lastChoice + 1);
  return lastChoice;
}

/** Resets page-local choice counter for isolated tests. */
export function resetChoiceCounter() {
  lastChoice = 0;
}

/** Saves a language choice. False when the service did not confirm it. */
export async function putLocale(
  fetcher: Fetcher,
  locale: Locale,
  choice?: number,
): Promise<boolean> {
  try {
    const response = await fetcher("/api/preferences", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(choice === undefined ? { locale } : { locale, choice }),
      keepalive: true,
    });
    if (!response.ok) return false;
    const confirmed = (await response.json()) as { locale?: unknown } | null;
    return confirmed?.locale === locale;
  } catch {
    return false;
  }
}

/**
 * Saves language choices one request at a time. A choice made while a request
 * is in flight waits, and only the newest waiting choice is sent next, so an
 * older request can never land after the newest one. `onFailure` gets the
 * language that is not saved, or null once the newest choice is saved or sent.
 */
export function createPreferenceSaver(
  save: (locale: Locale, choice: number) => Promise<boolean>,
  onFailure: (unsaved: Locale | null) => void,
  /**
   * The newest choice not yet confirmed saved and its number, or null; the
   * main process sends it again when the window closes.
   */
  onPending: (unsaved: Locale | null, choice?: number) => void = () => undefined,
  /** Main-process allocator in desktop windows; page-local fallback elsewhere. */
  allocateChoice: (locale: Locale) => number = () => nextChoice(),
) {
  type Choice = { locale: Locale; choice: number };
  let latest: Locale | null = null;
  let waiting: Choice | null = null;
  let draining: Promise<boolean> | null = null;

  async function drain() {
    let saved = false;
    while (waiting !== null) {
      const current: Choice = waiting;
      waiting = null;
      try {
        saved = await save(current.locale, current.choice);
      } catch {
        saved = false;
      }
      if (waiting === null) {
        onFailure(saved ? null : current.locale);
        if (saved) onPending(null);
        else onPending(current.locale, current.choice);
      }
    }
    draining = null;
    return saved;
  }

  /** Resolves with whether the newest choice at the end was saved. */
  function choose(locale: Locale) {
    const allocated = allocateChoice(locale);
    const choice = Number.isSafeInteger(allocated) && allocated > 0 ? allocated : nextChoice();
    latest = locale;
    waiting = { locale, choice };
    onFailure(null);
    onPending(locale, choice);
    draining ??= drain();
    return draining;
  }
  function seedUnsaved(locale: Locale) {
    if ((latest !== null && latest !== locale) || waiting !== null || draining !== null) return;
    latest = locale;
    onFailure(locale);
  }
  return {
    choose,
    retry: () => (latest ? choose(latest) : Promise.resolve(false)),
    seedUnsaved,
  };
}

/**
 * For views outside LocaleProvider (the error page): when the language is not
 * confirmed and nobody is reading it any more, take over the read with the
 * same retry rules. It never writes the preference. Returns a stop function.
 */
export function takeOverLocaleRead({
  fetcher,
  cached,
  retryDelayMs,
}: {
  fetcher: Fetcher;
  cached: () => Locale | null;
  retryDelayMs?: number;
}) {
  let controller: AbortController | null = null;
  let release: (() => void) | null = null;
  // One takeover per page, so an unreadable file is not retried forever.
  let started = false;
  function check() {
    if (started || !needsLocaleRead()) return;
    started = true;
    const mine = new AbortController();
    controller = mine;
    release = claimLocaleRead();
    void syncStartupLocale({
      fetcher,
      cached: cached(),
      signal: mine.signal,
      active: () => !mine.signal.aborted,
      apply: (locale, confirmed) => setSharedLocale(locale, { confirmed }),
      persist: () => undefined,
      retryDelayMs,
    })
      .catch(() => undefined)
      .finally(() => {
        if (controller !== mine) return;
        controller = null;
        const done = release;
        release = null;
        done?.();
      });
  }
  const unsubscribe = subscribeSharedLocale(check);
  check();
  return () => {
    unsubscribe();
    controller?.abort();
    controller = null;
    release?.();
    release = null;
  };
}
