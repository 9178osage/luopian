import { useEffect, useSyncExternalStore } from "react";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";

import { copy, type Locale } from "@/lib/i18n";
import {
  getSharedLocale,
  needsLocaleRead,
  setSharedLocale,
  subscribeSharedLocale,
} from "@/lib/locale-store";
import { takeOverLocaleRead } from "@/lib/preferences-sync";

const isDesktop = import.meta.env.MODE === "desktop";

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

function cachedLocale(): Locale | null {
  try {
    const stored = localStorage.getItem("luopian.lang");
    return stored === "en" || stored === "zh" ? stored : null;
  } catch {
    // The error page can render with the default locale.
    return null;
  }
}

export function AppErrorComponent({ error }: ErrorComponentProps) {
  // Follows the language LocaleProvider shows, including later switches.
  const locale = useSyncExternalStore(subscribeSharedLocale, getSharedLocale, () => "zh" as const);
  useEffect(() => {
    if (!isDesktop) {
      if (needsLocaleRead())
        setSharedLocale(cachedLocale() ?? getSharedLocale(), { confirmed: true });
      return;
    }
    // If the language is not confirmed and LocaleProvider is gone (an error
    // above it, or it unmounted mid-retry), read it here. Never writes.
    return takeOverLocaleRead({ fetcher: fetch, cached: cachedLocale });
  }, []);
  const phrases = copy(locale);
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-bg px-6 text-center text-fg">
      <span className="text-danger" aria-hidden="true">
        <TriangleAlert className="size-10" strokeWidth={1.75} />
      </span>
      <h1 className="text-lg font-medium">{phrases.pageBroke}</h1>
      <p className="max-w-md text-sm break-words text-muted">
        {errorMessage(error, phrases.pageRetry)}
      </p>
    </main>
  );
}
