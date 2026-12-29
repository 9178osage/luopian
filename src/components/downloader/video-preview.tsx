import { Film, Image as ImageIcon, LoaderCircle } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import type { VideoPreview } from "@/lib/downloader/probe.server";
import { copy, type Locale } from "@/lib/i18n";

function formatDuration(seconds: number) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  const remainder = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
}

export function VideoPreviewCard({
  preview,
  locale,
  part,
  showDetails,
  onPartChange,
  canDownloadCover = false,
  downloadingCover = false,
  onDownloadCover,
}: {
  preview: VideoPreview;
  locale: Locale;
  part: number | null;
  showDetails: boolean;
  onPartChange: (part: number) => void;
  canDownloadCover?: boolean;
  downloadingCover?: boolean;
  onDownloadCover?: () => void;
}) {
  const text = copy(locale);
  const partKey = `${preview.url}\0${part ?? ""}`;
  const [syncedKey, setSyncedKey] = useState(partKey);
  const [customPart, setCustomPart] = useState(part != null ? String(part) : "");
  const [partError, setPartError] = useState<string | null>(null);
  if (syncedKey !== partKey) {
    setSyncedKey(partKey);
    setCustomPart(part != null ? String(part) : "");
    setPartError(null);
  }

  function jumpToPart() {
    const trimmed = customPart.trim();
    const parsed = Number(trimmed);
    if (
      !/^\d+$/.test(trimmed) ||
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > preview.totalParts
    ) {
      setPartError(text.invalidPart(preview.totalParts));
      return;
    }
    setPartError(null);
    if (parsed !== part) onPartChange(parsed);
  }

  return (
    <div className="mt-3 rounded-sm border border-line bg-bg p-3" aria-live="polite">
      {showDetails && (
        <div className="flex items-start gap-3">
          <div className="relative grid aspect-video w-24 shrink-0 place-items-center overflow-hidden rounded-sm bg-subtle sm:w-32">
            <Film className="size-4 text-muted" aria-hidden />
            {preview.thumbnail && (
              <img
                key={preview.thumbnail}
                src={preview.thumbnail}
                alt=""
                referrerPolicy="no-referrer"
                className="absolute inset-0 size-full object-cover"
                onError={(event) => {
                  event.currentTarget.style.visibility = "hidden";
                }}
              />
            )}
          </div>
          <div className="min-w-0">
            <p className="break-words text-sm font-medium">{preview.title}</p>
            {preview.duration != null && (
              <p className="mt-1 text-xs text-muted tabular-nums">
                {formatDuration(preview.duration)}
              </p>
            )}
            {preview.heights.length > 0 ? (
              <p className="mt-1 text-xs text-muted">
                {text.previewQuality(preview.heights.map((height) => `${height}p`).join(" / "))}
              </p>
            ) : preview.maxHeight != null ? (
              <p className="mt-1 text-xs text-muted">
                {text.previewMaxQuality(preview.maxHeight)}
              </p>
            ) : (
              preview.limited && (
                <p role="status" className="mt-1 text-xs text-danger">
                  {text.previewLimited}
                </p>
              )
            )}
            {onDownloadCover && (
              <Button
                type="button"
                variant="quiet"
                size="sm"
                className="mt-2"
                disabled={!canDownloadCover || downloadingCover}
                onClick={onDownloadCover}
              >
                {downloadingCover ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <ImageIcon className="size-3.5" aria-hidden />
                )}
                {text.downloadCover}
              </Button>
            )}
          </div>
        </div>
      )}
      {preview.parts.length > 1 && (
        <div className={showDetails ? "mt-3" : undefined}>
          <label className="block text-xs font-medium">
            {text.part}
            <select
              value={part ?? preview.parts[0]?.number}
              onChange={(event) => onPartChange(Number(event.target.value))}
              className="mt-1 block min-h-10 w-full rounded-sm border border-line-strong bg-bg px-2 text-sm focus:border-accent focus:outline-none"
            >
              {preview.parts.map(({ number, title }) => (
                <option key={number} value={number}>
                  P{number} · {title}
                </option>
              ))}
              {part != null && !preview.parts.some((item) => item.number === part) && (
                <option value={part}>P{part}</option>
              )}
            </select>
          </label>
          {preview.partsTruncated && (
            <div className="mt-2">
              <p className="text-xs text-muted">
                {text.partsTruncated(preview.parts.length, preview.totalParts)}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={preview.totalParts}
                  step={1}
                  aria-label={text.partNumber}
                  aria-invalid={Boolean(partError)}
                  value={customPart}
                  onChange={(event) => {
                    setCustomPart(event.target.value);
                    setPartError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      jumpToPart();
                    }
                  }}
                  className="min-h-9 w-28 rounded-sm border border-line-strong bg-bg px-2 text-sm tabular-nums focus:border-accent focus:outline-none"
                />
                <Button type="button" variant="quiet" size="sm" onClick={jumpToPart}>
                  {text.goToPart}
                </Button>
              </div>
              {partError && (
                <p role="alert" className="mt-1 text-xs text-danger">
                  {partError}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
