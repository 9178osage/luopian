import { useEffect, useState } from "react";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";

import { copy, type Locale } from "@/lib/i18n";

const isDesktop = import.meta.env.MODE === "desktop";

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

export function AppErrorComponent({ error }: ErrorComponentProps) {
  const [locale, setLocale] = useState<Locale>("zh");
  useEffect(() => {
    let fallbackStored: Locale | null = null;
    try {
      const stored = localStorage.getItem("luopian.lang");
      if (stored === "en" || stored === "zh") fallbackStored = stored;
    } catch {
      // The error page can render with the default locale.
    }
    if (!isDesktop) {
      if (fallbackStored) setLocale(fallbackStored);
      return;
    }
    const controller = new AbortController();
    void fetch("/api/preferences", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const data = (await response.json()) as { locale?: unknown };
        if (controller.signal.aborted) return;
        if (data.locale === "en" || data.locale === "zh") setLocale(data.locale);
        else if (fallbackStored) setLocale(fallbackStored);
      })
      .catch(() => {
        if (!controller.signal.aborted && fallbackStored) setLocale(fallbackStored);
      });
    return () => controller.abort();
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
