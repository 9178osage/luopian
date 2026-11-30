import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { copy, type Locale } from "@/lib/i18n";

const KEY = "luopian.lang";
const isDesktop = import.meta.env.MODE === "desktop";

type LocaleValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
};

const LocaleContext = createContext<LocaleValue>({
  locale: "zh",
  setLocale: () => undefined,
});

function persistDesktopLocale(locale: Locale) {
  return fetch("/api/preferences", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ locale }),
    keepalive: true,
  }).catch(() => undefined);
}

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>("zh");
  const [ready, setReady] = useState(false);
  const userChanged = useRef(false);

  useEffect(() => {
    let fallbackStored: Locale | null = null;
    try {
      const stored = localStorage.getItem(KEY);
      if (stored === "en" || stored === "zh") fallbackStored = stored;
    } catch {
      // The default locale still works when storage is unavailable.
    }

    if (!isDesktop) {
      if (fallbackStored) setLocaleState(fallbackStored);
      setReady(true);
      return;
    }

    const controller = new AbortController();
    void fetch("/api/preferences", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const data = (await response.json()) as { locale?: unknown };
        if (controller.signal.aborted || userChanged.current) return;
        if (data.locale === "en" || data.locale === "zh") {
          setLocaleState(data.locale);
        } else if (fallbackStored) {
          setLocaleState(fallbackStored);
          void persistDesktopLocale(fallbackStored);
        }
      })
      .catch(() => {
        if (controller.signal.aborted || userChanged.current) return;
        if (fallbackStored) setLocaleState(fallbackStored);
      })
      .finally(() => {
        if (!controller.signal.aborted) setReady(true);
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!ready) return;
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
    setReady(true);
    if (isDesktop) void persistDesktopLocale(next);
  }

  return <LocaleContext.Provider value={{ locale, setLocale }}>{children}</LocaleContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- Hook shares the provider's context.
export function useLocale() {
  return useContext(LocaleContext);
}
