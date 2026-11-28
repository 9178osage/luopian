import { createFileRoute } from "@tanstack/react-router";

import { downloadMessages } from "@/lib/downloader/messages";
import { desktopDownloads, jobJson } from "@/lib/downloader/request-guard";
import { parseLocale } from "@/lib/i18n";

export const Route = createFileRoute("/api/engine")({
  server: {
    middleware: [desktopDownloads],
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        try {
          const { getEngineInfo } = await import("@/lib/downloader/engine.server");
          return jobJson(await getEngineInfo(url.searchParams.get("refresh") === "1"));
        } catch {
          const locale = parseLocale(url.searchParams.get("lang"));
          return jobJson({ error: downloadMessages(locale).engineFailed }, 500);
        }
      },
    },
  },
});
