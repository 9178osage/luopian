import type { JobStage, JobTrack, JobView } from "./types.ts";

export const TRACKS_PREFIX = "luopian-tracks:";
export const PROGRESS_PREFIX = "luopian-progress:";
export const POSTPROCESS_PREFIX = "luopian-postprocess:";

export const JOB_STAGES: readonly JobStage[] = [
  "downloading",
  "video",
  "audio",
  "merging",
  "processing",
  "verifying",
];

export const TRACKS_PRINT_TEMPLATE =
  "%(requested_formats.:.{format_id,vcodec,acodec,filesize,filesize_approx})j";

export const DOWNLOAD_PROGRESS_TEMPLATE =
  "%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.status)s|%(info.format_id)s|%(info.vcodec)s|%(info.acodec)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s";

export const POSTPROCESS_PROGRESS_TEMPLATE = "%(progress.status)s|%(progress.postprocessor)s";

export type ProgressPatch = {
  percent: number | null;
  speed: string | null;
  eta: string | null;
  stage?: JobStage | undefined;
  track?: JobTrack | undefined;
};

type PlannedTrack = {
  formatId: string | null;
  kind: Extract<JobStage, "downloading" | "video" | "audio">;
  exactBytes: number | null;
  completed: boolean;
  downloadedBytes: number;
};

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /^(?:NA|N\/A|None|Unknown(?:\s+B\/s)?)$/i.test(trimmed)) return null;
  return trimmed;
}

function display(value: unknown): string | null {
  return clean(value)?.slice(0, 24) ?? null;
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  const text = clean(value);
  if (!text || !/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function positiveInt(value: unknown): number | null {
  const parsed = nonNegativeInt(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function cleanCodec(value: unknown): string | null {
  const text = clean(value);
  if (!text || text.toLowerCase() === "none") return null;
  return text;
}

function trackKind(
  vcodec: unknown,
  acodec: unknown,
): Extract<JobStage, "downloading" | "video" | "audio"> {
  const hasVideo = cleanCodec(vcodec) !== null;
  const hasAudio = cleanCodec(acodec) !== null;
  if (hasVideo && !hasAudio) return "video";
  if (hasAudio && !hasVideo) return "audio";
  return "downloading";
}

export function applyProgressPatch(view: JobView, patch: ProgressPatch): JobView {
  const next: JobView = {
    ...view,
    percent: patch.percent,
    speed: patch.speed,
    eta: patch.eta,
  };
  if ("stage" in patch) {
    if (patch.stage === undefined) delete next.stage;
    else next.stage = patch.stage;
  }
  if ("track" in patch) {
    if (patch.track === undefined) delete next.track;
    else next.track = patch.track;
  }
  return next;
}

/**
 * Tracks single- and multi-stream progress across yt-dlp downloads, postprocessing,
 * and FFmpeg verification without letting an earlier track latch progress at 99%.
 */
export function createProgressTracker() {
  let planned: PlannedTrack[] = [];
  let activeIndex = 0;
  let lastCombinedPercent: number | null = null;
  const seenFormats = new Set<string>();
  let finishedAny = false;
  let unplannedMulti = false;

  function findPlannedIndex(formatId: string | null) {
    if (formatId) {
      const pending = planned.findIndex((item) => !item.completed && item.formatId === formatId);
      if (pending !== -1) return pending;
      if (planned[activeIndex]?.formatId === formatId) return activeIndex;
      const any = planned.findIndex((item) => item.formatId === formatId);
      if (any !== -1) return any;
    }
    return activeIndex;
  }

  function combinedPercent(): number | null {
    let doneAll = 0;
    let totalAll = 0;
    for (const track of planned) {
      if (track.exactBytes === null || track.exactBytes <= 0) return null;
      totalAll += track.exactBytes;
      doneAll += track.completed
        ? track.exactBytes
        : Math.min(track.downloadedBytes, track.exactBytes);
    }
    if (totalAll <= 0) return null;
    const pct = Math.min(99, Math.max(lastCombinedPercent ?? 0, (doneAll / totalAll) * 100));
    lastCombinedPercent = pct;
    return pct;
  }

  return {
    setTracks(rawJson: string): ProgressPatch | null {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        return null;
      }
      if (!Array.isArray(parsed) || parsed.length < 2) return null;
      const tracks: PlannedTrack[] = [];
      for (const entry of parsed) {
        if (!entry || typeof entry !== "object") return null;
        const record = entry as Record<string, unknown>;
        tracks.push({
          formatId: clean(record.format_id),
          kind: trackKind(record.vcodec, record.acodec),
          // Ignore filesize_approx so unreliable estimates never produce misleading percentages.
          exactBytes: positiveInt(record.filesize),
          completed: false,
          downloadedBytes: 0,
        });
      }
      planned = tracks;
      activeIndex = 0;
      lastCombinedPercent = null;
      return {
        stage: planned[0]!.kind,
        track: { current: 1, total: planned.length },
        percent: null,
        speed: null,
        eta: null,
      };
    },

    onDownloadLine(payload: string, currentPercent: number | null): ProgressPatch | null {
      const parts = payload.split("|");
      // Preserve legacy 3-field progress lines used by older test fixtures.
      if (parts.length <= 3) {
        const [rawPercent, rawSpeed, rawEta] = parts;
        const percent = Number.parseFloat(rawPercent ?? "");
        return {
          percent: Number.isFinite(percent)
            ? Math.max(currentPercent ?? 0, Math.min(99, percent))
            : currentPercent,
          speed: display(rawSpeed),
          eta: display(rawEta),
        };
      }

      const [
        _rawPercent,
        rawSpeed,
        rawEta,
        rawStatus,
        rawFormatId,
        rawVcodec,
        rawAcodec,
        rawDownloaded,
        rawTotal,
      ] = parts;
      const status = clean(rawStatus)?.toLowerCase();
      if (status !== "downloading" && status !== "finished") return null;

      const formatId = clean(rawFormatId);
      const kind = trackKind(rawVcodec, rawAcodec);
      const downloadedBytes = nonNegativeInt(rawDownloaded);
      const totalBytes = positiveInt(rawTotal);
      const speed = display(rawSpeed);
      const eta = display(rawEta);

      if (planned.length >= 2) {
        const idx = findPlannedIndex(formatId);
        for (let i = 0; i < idx; i++) {
          const prior = planned[i]!;
          prior.completed = true;
          if (prior.exactBytes !== null) prior.downloadedBytes = prior.exactBytes;
        }
        const current = planned[idx]!;
        if (totalBytes !== null) current.exactBytes = totalBytes;

        if (status === "finished") {
          current.completed = true;
          if (downloadedBytes !== null && downloadedBytes > 0) {
            current.downloadedBytes = downloadedBytes;
            current.exactBytes ??= downloadedBytes;
          } else if (current.exactBytes !== null) {
            current.downloadedBytes = current.exactBytes;
          }
          const nextIdx =
            idx + 1 < planned.length && !planned[idx + 1]!.completed
              ? idx + 1
              : planned.findIndex((track) => !track.completed);
          if (nextIdx !== -1) {
            activeIndex = nextIdx;
            return {
              stage: planned[nextIdx]!.kind,
              track: { current: nextIdx + 1, total: planned.length },
              percent: combinedPercent(),
              speed: null,
              eta: null,
            };
          }
          return {
            stage: "merging",
            track: undefined,
            percent: null,
            speed: null,
            eta: null,
          };
        }

        activeIndex = idx;
        if (downloadedBytes !== null) current.downloadedBytes = downloadedBytes;
        return {
          stage: current.kind !== "downloading" ? current.kind : kind,
          track: { current: idx + 1, total: planned.length },
          percent: downloadedBytes !== null ? combinedPercent() : null,
          speed,
          eta,
        };
      }

      if (formatId) {
        if (seenFormats.size > 0 && !seenFormats.has(formatId)) unplannedMulti = true;
        seenFormats.add(formatId);
      }
      if (status === "downloading" && finishedAny) unplannedMulti = true;

      if (unplannedMulti) {
        if (status === "finished") {
          finishedAny = true;
          return { stage: "merging", track: undefined, percent: null, speed: null, eta: null };
        }
        return { stage: kind, track: undefined, percent: null, speed, eta };
      }

      if (status === "finished") {
        finishedAny = true;
        return { stage: "processing", track: undefined, percent: null, speed: null, eta: null };
      }

      const percent =
        totalBytes !== null && downloadedBytes !== null
          ? Math.min(99, Math.max(currentPercent ?? 0, (downloadedBytes / totalBytes) * 100))
          : null;
      return { stage: kind, track: undefined, percent, speed, eta };
    },

    onPostprocessLine(payload: string): ProgressPatch | null {
      const [rawStatus, rawPostprocessor] = payload.split("|");
      const status = clean(rawStatus)?.toLowerCase();
      const postprocessor = clean(rawPostprocessor) ?? "";
      if (/^MoveFiles/i.test(postprocessor)) return null;
      if (status === "started" || status === "processing") {
        return {
          stage: /merge/i.test(postprocessor) ? "merging" : "processing",
          track: undefined,
          percent: null,
          speed: null,
          eta: null,
        };
      }
      if (status === "finished") {
        return {
          stage: "processing",
          track: undefined,
          percent: null,
          speed: null,
          eta: null,
        };
      }
      return null;
    },
  };
}
