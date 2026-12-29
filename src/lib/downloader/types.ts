import type { Output, Quality } from "../../../shared/video.mjs";

export type JobStatus = "queued" | "running" | "canceling" | "done" | "error" | "canceled";
export type FileDownloader = "curl" | "aria2";
export type JobStage = "downloading" | "video" | "audio" | "merging" | "processing" | "verifying";

export type JobTrack = {
  current: number;
  total: number;
};

export type JobView = {
  id: string;
  url: string;
  quality: Quality;
  // Absent from jobs saved before output selection was added.
  output?: Output;
  file?: FileDownloader;
  resumable?: boolean;
  // Only exposed while restoring or publishing; never persisted in schema 1.
  recovering?: true;
  // Only set on an idempotent replay whose original job has already expired or been pruned; never persisted in schema 1.
  expired?: true;
  retryOf?: string;
  status: JobStatus;
  stage?: JobStage;
  track?: JobTrack;
  percent: number | null;
  speed: string | null;
  eta: string | null;
  filename: string | null;
  bytes: number | null;
  error: string | null;
  startedAt: number;
};

export type EngineInfo = {
  ytdlp: boolean;
  ffmpeg: boolean;
  version: string | null;
  files: boolean;
  curl: boolean;
  aria2: boolean;
};
