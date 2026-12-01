import { useEffect, useRef, useState } from "react";

import { abortSignalTimeout, anyAbortSignal } from "@/lib/abort-signal";
import type { VideoPreview } from "@/lib/downloader/probe.server";
import { copy, type Locale } from "@/lib/i18n";

class PreviewError extends Error {}

export function useVideoPreview(locale: Locale) {
  const fallback = copy(locale).cantPreview;
  const [result, setResult] = useState<{ requestUrl: string; details: VideoPreview } | null>(null);
  const [loading, setLoading] = useState(false);
  // The server's explanation, or null when the preview has not failed.
  const [failed, setFailed] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  // The failure text is in the previous language after a switch, so drop it.
  const [failedLocale, setFailedLocale] = useState(locale);
  if (failedLocale !== locale) {
    setFailedLocale(locale);
    setFailed(null);
  }

  useEffect(() => () => request.current?.abort(), []);

  function reset() {
    request.current?.abort();
    request.current = null;
    setResult(null);
    setLoading(false);
    setFailed(null);
  }

  async function load(url: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(null);
    try {
      const response = await fetch("/api/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, lang: locale }),
        signal: anyAbortSignal([controller.signal, abortSignalTimeout(30_000)]),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
        throw new PreviewError(typeof data?.error === "string" ? data.error : "");
      }
      const details: VideoPreview = await response.json();
      if (!controller.signal.aborted) setResult({ requestUrl: url, details });
    } catch (error) {
      if (!controller.signal.aborted)
        setFailed(error instanceof PreviewError && error.message ? error.message : fallback);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  return { result, loading, failed, load, reset };
}
