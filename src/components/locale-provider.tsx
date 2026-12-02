import {
  useCallback,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "@tanstack/react-router";

import { copy, type Locale } from "@/lib/i18n";
import { claimLocaleRead, setSharedLocale } from "@/lib/locale-store";
import { desktopWindowBridge } from "@/components/downloader/window-visibility";
import {
  createPreferenceSaver,
  nextChoice,
  putLocale,
  syncStartupLocale,
  withLocaleSearch,
} from "@/lib/preferences-sync";

const KEY = "luopian.lang";
const isDesktop = import.meta.env.MODE === "desktop";

type LocaleValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  /** The language the desktop service has not confirmed saving, if any. */
  unsavedLocale: Locale | null;
  retrySave: () => void;
};

const LocaleContext = createContext<LocaleValue>({
  locale: "zh",
  setLocale: () => undefined,
  unsavedLocale: null,
  retrySave: () => undefined,
});

const save = (locale: Locale, choice: number) => putLocale(fetch, locale, choice);

function allocateLocaleChoice(locale: Locale) {
  const choice = desktopWindowBridge()?.nextLocaleChoice?.(locale);
  return typeof choice === "number" && Number.isSafeInteger(choice) && choice > 0
    ? choice
    : nextChoice();
}

export function LocaleProvider({
  children,
  initialLocale = "zh",
}: {
  children: ReactNode;
  initialLocale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const [ready, setReady] = useState(false);
  const [unsavedLocale, setUnsavedLocale] = useState<Locale | null>(null);
  const userChanged = useRef(false);
  const navigate = useNavigate();
  const syncLocaleSearch = useCallback(
    (next: Locale) => {
      if (isDesktop) {
        void navigate({
          to: ".",
          search: (current) => withLocaleSearch(current, next),
          hash: true,
          replace: true,
        });
      }
    },
    [navigate],
  );
  const saver = useMemo(
    () =>
      createPreferenceSaver(
        save,
        setUnsavedLocale,
        (unsaved, choice) => {
          // The main process sends this again if the window closes before it is saved.
          desktopWindowBridge()?.setPendingLocale?.(unsaved, choice);
        },
        allocateLocaleChoice,
      ),
    [],
  );

  useEffect(() => {
    const carried = isDesktop ? desktopWindowBridge()?.getPendingLocale?.() : null;
    if (carried) {
      userChanged.current = true;
      setLocaleState(carried.locale);
      syncLocaleSearch(carried.locale);
      setSharedLocale(carried.locale, { confirmed: true });
      saver.seedUnsaved(carried.locale);
      setReady(true);
      return;
    }

    let cached: Locale | null = null;
    try {
      const stored = localStorage.getItem(KEY);
      if (stored === "en" || stored === "zh") cached = stored;
    } catch {
      // The default locale still works when storage is unavailable.
    }

    if (!isDesktop) {
      if (cached) setLocaleState(cached);
      setSharedLocale(cached ?? "zh", { confirmed: true });
      setReady(true);
      return;
    }

    const controller = new AbortController();
    // While this read retries, the error page knows someone still owns it.
    const releaseRead = claimLocaleRead();
    void syncStartupLocale({
      fetcher: fetch,
      cached,
      signal: controller.signal,
      active: () => !controller.signal.aborted && !userChanged.current,
      apply: (next, confirmed) => {
        setLocaleState(next);
        syncLocaleSearch(next);
        setSharedLocale(next, { confirmed });
        setReady(true);
      },
      // Only reached when the service confirmed there is no preferences file. It
      // goes through the same queue and notice as a manual choice, which still wins.
      persist: (next) => saver.choose(next),
    })
      .catch(() => undefined)
      .finally(() => {
        releaseRead();
        if (!controller.signal.aborted) setReady(true);
      });

    return () => {
      controller.abort();
      releaseRead();
    };
  }, [saver, syncLocaleSearch]);

  useEffect(() => {
    if (!ready) return;
    setSharedLocale(locale);
    document.documentElement.lang = locale === "en" ? "en" : "zh-Hans";
    document.title = copy(locale).title;
    try {
      localStorage.setItem(KEY, locale);
    } catch {
      // A storage error should not affect the current language.
    }
  }, [locale, ready]);

  function setLocale(next: Locale) {
    userChanged.current = true;
    setLocaleState(next);
    syncLocaleSearch(next);
    setSharedLocale(next, { confirmed: true });
    setReady(true);
    if (isDesktop) void saver.choose(next);
  }

  return (
    <LocaleContext.Provider
      value={{ locale, setLocale, unsavedLocale, retrySave: () => void saver.retry() }}
    >
      {children}
    </LocaleContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- Hook shares the provider's context.
export function useLocale() {
  return useContext(LocaleContext);
}
