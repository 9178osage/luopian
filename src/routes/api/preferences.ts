import { createFileRoute } from "@tanstack/react-router";

import {
  desktopDownloads,
  guardStudioMutation,
  jobJson,
  readDownloadRequest,
} from "@/lib/downloader/request-guard";

export const Route = createFileRoute("/api/preferences")({
  server: {
    middleware: [desktopDownloads],
    handlers: {
      GET: async () => {
        const { readSavedLocale } = await import("@/lib/preferences.server");
        try {
          return jobJson({ locale: await readSavedLocale() });
        } catch {
          return jobJson({ error: "Could not read preferences." }, 500);
        }
      },
      PUT: async ({ request }) => {
        const guarded = guardStudioMutation(request);
        if (guarded) return guarded;
        const input = await readDownloadRequest(request);
        if (input instanceof Response) return input;
        if (input.locale !== "zh" && input.locale !== "en") {
          return jobJson({ error: "Invalid locale." }, 400);
        }
        const { writeSavedLocale } = await import("@/lib/preferences.server");
        try {
          return jobJson({ locale: await writeSavedLocale(input.locale) });
        } catch {
          return jobJson({ error: "Could not save preferences." }, 500);
        }
      },
    },
  },
});
