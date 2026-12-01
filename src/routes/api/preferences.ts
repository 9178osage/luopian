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
        const { readSavedPreferences } = await import("@/lib/preferences.server");
        try {
          const saved = await readSavedPreferences();
          return jobJson({
            locale: saved.state === "saved" ? saved.locale : null,
            state: saved.state,
          });
        } catch {
          // The file exists but could not be read. The client keeps its cached
          // language for now and must not overwrite the file.
          return jobJson({ error: "Could not read preferences.", retryable: true }, 503, {
            "retry-after": "2",
          });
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
        const { parseChoice, writeSavedLocale } = await import("@/lib/preferences.server");
        try {
          return jobJson({
            locale: await writeSavedLocale(input.locale, parseChoice(input.choice)),
          });
        } catch {
          return jobJson({ error: "Could not save preferences." }, 500);
        }
      },
    },
  },
});
