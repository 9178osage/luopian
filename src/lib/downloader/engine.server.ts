import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync, type Dirent } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify, stripVTControlCharacters } from "node:util";

import { brewPathEnv, resolveTools, toolCommand } from "../../../cli/tools.mjs";
import { processIsAlive, spawnTool } from "../../../shared/process-lifetime.mjs";
import {
  downloadDirectFile,
  FileDownloadError,
  inspectDirectCheckpoint,
  safeFilename,
} from "../../../shared/direct-download.mjs";
import {
  classifyVerifyFailure,
  classifyVideoError,
  isOutput,
  isQuality,
  isVideoScratch,
  LIVE_PRINT_TEMPLATE,
  MAX_BATCH_URLS,
  normalizeFileUrl,
  normalizeVideoUrl,
  outputExtension,
  outputPrintSpec,
  outputUsesQuality,
  parseLiveState,
  resolveVideoUrl,
  verifyArgs,
  videoArgs,
  videoFilename,
  type LiveRejection,
  type Output,
} from "../../../shared/video.mjs";
import { parseLocale, type Locale } from "../i18n.ts";
import { downloadMessages, videoErrorMessage } from "./messages.ts";
import {
  applyProgressPatch,
  createProgressTracker,
  DOWNLOAD_PROGRESS_TEMPLATE,
  JOB_STAGES,
  POSTPROCESS_PREFIX,
  POSTPROCESS_PROGRESS_TEMPLATE,
  PROGRESS_PREFIX,
  TRACKS_PREFIX,
  TRACKS_PRINT_TEMPLATE,
} from "./progress.ts";
import { JOB_ID, jobJson } from "./request-guard.ts";
import type { EngineInfo, FileDownloader, JobView } from "./types.ts";

const windows = process.platform === "win32";
const desktop = process.env.LUOPIAN_DESKTOP === "1";
// The Electron app holds a single-instance lock, so no other service can own a job.
const singleInstance = desktop && process.env.LUOPIAN_SINGLE_INSTANCE === "1";
const home = os.homedir();
const root = path.resolve(
  process.env.LUOPIAN_ROOT ||
    (!desktop
      ? path.join(os.tmpdir(), "luopian-preview")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "Luopian", "jobs")
        : windows
          ? path.join(
              process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
              "Luopian",
              "jobs",
            )
          : path.join(os.tmpdir(), "luopian")),
);
const manifest = ".luopian-job.json";
const minimumFreeBytes = 512n * 1024n ** 2n;
const previewMaxBytes = 2 * 1024 ** 3;
const keepFor = 3 * 60 * 60 * 1000;
const fileCheckTtlMs = 30 * 1000;
const manifestRetryDelays = [4000, 8000, 16_000, 32_000, 60_000];
const queueLimit = 100;
const keepCount = queueLimit;
const requestCacheTtlMs = 5 * 60 * 1000;
const requestCacheMax = 200;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const outputPrefix = "luopian-file:";
const livePrefix = "luopian-live:";
const exec = promisify(execFile);

type StopReason = "cancel" | "space" | "timeout" | "size" | "shutdown";
type Settings = { quality: JobView["quality"]; output?: Output; file?: FileDownloader };

type PendingPublish = {
  filename: string;
  bytes?: number;
  source?: string;
  verify?: boolean;
};

type SavedJob = {
  schema: 1;
  ownerPid: number;
  ownerInstance?: string;
  locale: Locale;
  finishedAt: number | null;
  staged?: boolean;
  ready?: PendingPublish;
  unverified?: boolean;
  queueOrder?: number;
  view: JobView;
};

type Job = SavedJob & {
  dir: string;
  child: ChildProcess | null;
  settled: Promise<void> | null;
  committing: boolean;
  finishing: boolean;
  serial: Promise<void>;
  needsPersist: boolean;
  persistRetryAt: number;
  recoveryPending: boolean;
  checkpointPending: boolean;
  preserveFiles: boolean;
  fileOutput: { filename: string; part: string; bytes: number } | null;
  verifiedOutput: { filename: string; bytes: number } | null;
  verifyPending: { filename: string; bytes?: number } | null;
  stopReason: StopReason | null;
  killTimer: NodeJS.Timeout | null;
  outputs: string[];
  toolError: string | null;
  liveState: LiveRejection | null;
  diskWriteFailed: boolean;
  fileVerifiedAt: number | null;
  progress: ReturnType<typeof createProgressTracker>;
};

type RequestCacheEntry = {
  fingerprint: string;
  createdAt: number;
  result?: JobView | JobView[];
  pending?: Promise<JobView | JobView[]>;
};

type Store = {
  instanceId: string;
  jobs: Map<string, Job>;
  pending: Promise<JobView> | null;
  active: Job | null;
  loading: Promise<void> | "loaded" | null;
  reloading?: { ids: Set<string>; done: Promise<void> };
  unreadable: Map<string, { retryAt: number; failures: number }>;
  requestCache: Map<string, RequestCacheEntry>;
  pruning: Promise<void> | null;
  pruneTimer: NodeJS.Timeout | null;
  mutations: Promise<void>;
  pump: Promise<void> | null;
  nextQueueOrder: number;
  shuttingDown: boolean;
};

const store: Store = ((globalThis as typeof globalThis & { __luopianVideo?: Store }).__luopianVideo ??= {
  instanceId: randomUUID(),
  jobs: new Map(),
  pending: null,
  active: null,
  loading: null,
  unreadable: new Map(),
  requestCache: new Map(),
  pruning: null,
  pruneTimer: null,
  mutations: Promise.resolve(),
  pump: null,
  nextQueueOrder: 1,
  shuttingDown: false,
});
// Vite can retain an older queue in the same process while reloading this module.
store.instanceId ??= randomUUID();
store.mutations ??= Promise.resolve();
store.unreadable ??= new Map();
store.requestCache ??= new Map();
store.pump ??= null;
store.pruneTimer ??= null;
store.nextQueueOrder ??=
  1 + Math.max(0, ...Array.from(store.jobs.values(), (job) => job.queueOrder ?? 0));

export class DownloadError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function validOutputFilename(name: unknown, { output, file }: Settings): name is string {
  return (
    typeof name === "string" &&
    path.basename(name) === name &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    (file
      ? name === safeFilename(name)
      : output === undefined
        ? /\.(mp4|webm|mkv|m4v|3gp|mov|flv)$/i.test(name)
        : path.extname(name).toLowerCase() === `.${outputExtension(output)}`)
  );
}

function dataDir(job: Job) {
  return path.join(job.dir, "files");
}

function transferDir(job: Job) {
  return path.join(job.dir, "transfer");
}

async function discardFiles(job: Job) {
  await Promise.all(
    [dataDir(job), transferDir(job)].map((dir) =>
      rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
}

type CheckpointState = "present" | "none" | "unknown";

async function inspectVideoScratch(directory: string): Promise<CheckpointState> {
  try {
    if (!(await lstat(directory)).isDirectory()) return "none";
    const entries = await readdir(directory, { withFileTypes: true });
    let sawUnknown = false;
    for (const entry of entries) {
      if (!entry.isFile() || !isVideoScratch(entry.name)) continue;
      try {
        if ((await lstat(path.join(directory, entry.name))).size > 0) return "present";
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") sawUnknown = true;
      }
    }
    return sawUnknown ? "unknown" : "none";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "none" : "unknown";
  }
}

async function inspectCheckpoint(job: Job): Promise<CheckpointState> {
  if (!desktop) return "none";
  if (job.view.file) {
    const state = await inspectDirectCheckpoint(transferDir(job), job.view.url);
    if (state !== "none") return state;
    try {
      await readdir(transferDir(job));
      return "none";
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "none" : "unknown";
    }
  }
  const staged = await inspectVideoScratch(transferDir(job));
  if (staged === "present") return "present";
  const legacy = job.staged ? "none" : await inspectVideoScratch(dataDir(job));
  if (legacy === "present") return "present";
  return staged === "unknown" || legacy === "unknown" ? "unknown" : "none";
}

// A recorded owner PID can be reused by an unrelated process — or by this new
// service itself — after a crash. Only a manifest carrying this process's own
// instance ID belongs to an in-flight write from the current service; under the
// desktop single-instance lock, no other live service exists.
function ownedByLiveInstance(saved: SavedJob) {
  if (saved.ownerInstance === store.instanceId && saved.ownerPid === process.pid) return true;
  if (singleInstance || saved.ownerPid === process.pid) return false;
  return processIsAlive(saved.ownerPid);
}

function createJob(saved: SavedJob, dir: string): Job {
  return {
    ...saved,
    dir,
    child: null,
    settled: null,
    committing: false,
    finishing: false,
    serial: Promise.resolve(),
    needsPersist: false,
    persistRetryAt: 0,
    recoveryPending: false,
    checkpointPending: false,
    preserveFiles: Boolean(saved.unverified),
    fileOutput: null,
    verifiedOutput: null,
    verifyPending: null,
    stopReason: null,
    killTimer: null,
    outputs: [],
    toolError: null,
    liveState: null,
    diskWriteFailed: false,
    fileVerifiedAt: null,
    progress: createProgressTracker(),
  };
}

function terminalView(
  job: Job,
  status: "done" | "canceled" | "error",
  error: string | null,
  result?: { filename: string; bytes: number },
): JobView {
  const view: JobView = {
    ...job.view,
    status,
    percent: status === "done" ? 100 : null,
    speed: null,
    eta: null,
    filename: result?.filename ?? null,
    bytes: result?.bytes ?? null,
    error,
  };
  delete view.resumable;
  delete view.stage;
  delete view.track;
  return view;
}

async function persist(
  job: Job,
  view = job.view,
  finishedAt = job.finishedAt,
  ready = job.ready,
  unverified = job.unverified,
) {
  const temporary = path.join(job.dir, `${manifest}.${randomUUID()}.tmp`);
  const data: SavedJob = {
    schema: 1,
    ownerPid: job.ownerPid,
    ...(job.ownerInstance ? { ownerInstance: job.ownerInstance } : {}),
    locale: job.locale,
    finishedAt,
    ...(job.staged ? { staged: true } : {}),
    ...(ready ? { ready } : {}),
    ...(unverified ? { unverified: true } : {}),
    queueOrder: job.queueOrder,
    view,
  };
  try {
    await writeFile(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(temporary, path.join(job.dir, manifest));
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function nullable<T>(value: unknown, check: (value: unknown) => value is T) {
  return value === null || check(value);
}

function validReady(value: unknown, view: JobView): value is PendingPublish {
  if (!value || typeof value !== "object") return false;
  const ready = value as PendingPublish;
  const singleSegment = (text: unknown) =>
    typeof text === "string" &&
    text.length > 0 &&
    path.basename(text) === text &&
    !text.includes("/") &&
    !text.includes("\\") &&
    !text.includes("\0");
  return (
    validOutputFilename(ready.filename, view) &&
    (ready.bytes === undefined ||
      (typeof ready.bytes === "number" &&
        Number.isSafeInteger(ready.bytes) &&
        ready.bytes >= (view.file ? 0 : 1))) &&
    (ready.source === undefined || singleSegment(ready.source)) &&
    (ready.verify === undefined ||
      (ready.verify === true && !view.file && ready.source === undefined))
  );
}

const isText = (value: unknown): value is string => typeof value === "string";

// Every field rendered by the download list must have its declared type, or one
// damaged manifest could break the whole page.
function validViewFields(view: JobView) {
  return (
    ["queued", "running", "canceling", "done", "error", "canceled"].includes(view.status) &&
    view.recovering === undefined &&
    (view.stage === undefined || JOB_STAGES.includes(view.stage)) &&
    (view.track === undefined ||
      (typeof view.track === "object" &&
        view.track !== null &&
        Number.isSafeInteger(view.track.total) &&
        view.track.total >= 2 &&
        Number.isSafeInteger(view.track.current) &&
        view.track.current >= 1 &&
        view.track.current <= view.track.total)) &&
    nullable(
      view.percent,
      (value): value is number => typeof value === "number" && value >= 0 && value <= 100,
    ) &&
    nullable(view.speed, isText) &&
    nullable(view.eta, isText) &&
    nullable(view.filename, isText) &&
    nullable(view.error, isText) &&
    nullable(
      view.bytes,
      (value): value is number => Number.isSafeInteger(value) && (value as number) >= 0,
    )
  );
}

type ManifestRead = SavedJob | "missing" | "invalid" | "unreadable";

async function readManifest(dir: string, id: string): Promise<ManifestRead> {
  if (!JOB_ID.test(id)) return "invalid";
  try {
    if (!(await lstat(dir)).isDirectory()) return "invalid";
    const marker = path.join(dir, manifest);
    const details = await lstat(marker);
    if (!details.isFile() || details.size > 8192) return "invalid";
    const saved = JSON.parse(await readFile(marker, "utf8")) as SavedJob;
    const view = saved?.view;
    const file = view?.file;
    if (
      saved?.schema !== 1 ||
      !Number.isSafeInteger(saved.ownerPid) ||
      saved.ownerPid <= 0 ||
      (saved.ownerInstance !== undefined &&
        (typeof saved.ownerInstance !== "string" || !JOB_ID.test(saved.ownerInstance))) ||
      !["zh", "en"].includes(saved.locale) ||
      view?.id !== id ||
      typeof view.url !== "string" ||
      !view.url ||
      !validViewFields(view) ||
      (file === undefined
        ? normalizeVideoUrl(view.url) !== view.url
        : !desktop ||
          (file !== "curl" && file !== "aria2") ||
          normalizeFileUrl(view.url) !== view.url) ||
      (view.url.startsWith("https://b23.tv/") &&
        !["queued", "error", "canceled"].includes(view.status)) ||
      !isQuality(view.quality) ||
      (view.output !== undefined && !isOutput(view.output)) ||
      (view.resumable !== undefined && typeof view.resumable !== "boolean") ||
      (saved.staged !== undefined && typeof saved.staged !== "boolean") ||
      (saved.unverified !== undefined &&
        (typeof saved.unverified !== "boolean" || (saved.unverified && view.status !== "error"))) ||
      (view.retryOf !== undefined && (!JOB_ID.test(view.retryOf) || view.retryOf === id)) ||
      !Number.isFinite(view.startedAt) ||
      view.startedAt <= 0
    )
      return "invalid";

    if (view.status === "queued") {
      const order = saved.queueOrder;
      return saved.finishedAt === null &&
        typeof order === "number" &&
        Number.isSafeInteger(order) &&
        order > 0
        ? saved
        : "invalid";
    }
    if (view.status === "running" || view.status === "canceling") {
      return saved.finishedAt === null ? saved : "invalid";
    }
    if (!["done", "error", "canceled"].includes(view.status)) return "invalid";
    if (saved.ready !== undefined) {
      return view.status === "error" && saved.finishedAt === null && validReady(saved.ready, view)
        ? saved
        : "invalid";
    }
    if (
      typeof saved.finishedAt !== "number" ||
      !Number.isFinite(saved.finishedAt) ||
      saved.finishedAt < view.startedAt
    )
      return "invalid";
    if (
      view.status === "done" &&
      (!validOutputFilename(view.filename, view) ||
        view.bytes === null ||
        view.bytes < (file ? 0 : 1) ||
        !Number.isSafeInteger(view.bytes))
    )
      return "invalid";
    return saved;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (!code) return "invalid";
    if (code === "ENOENT") return "missing";
    return "unreadable";
  }
}

function findPublishedEntry(entries: Dirent[], job: Job) {
  const candidates = entries.filter(
    (entry) => entry.isFile() && (job.view.file || !isVideoScratch(entry.name)),
  );
  if (candidates.length !== 1) return null;
  const [candidate] = candidates;
  if (!candidate || !validOutputFilename(candidate.name, job.view)) return null;
  const extras = entries.filter((entry) => entry.name !== candidate.name);
  if (extras.some((entry) => job.view.file || !entry.isFile() || !isVideoScratch(entry.name))) {
    return null;
  }
  return { candidate, extras };
}

type RecoveryOutcome =
  | { kind: "done"; output: { filename: string; bytes: number }; extras: string[] }
  | { kind: "keep"; reason: "io" | "unverified" }
  | { kind: "none" };

async function inspectUnverifiedOutput(job: Job, directory: string): Promise<RecoveryOutcome> {
  let entries: Dirent[];
  try {
    if (!(await lstat(directory)).isDirectory()) return { kind: "none" };
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { kind: "none" }
      : { kind: "keep", reason: "io" };
  }
  if (entries.length === 0) return { kind: "none" };
  // Standalone scratch files belong to checkpoint recovery.
  if (entries.every((entry) => entry.isFile() && isVideoScratch(entry.name))) {
    return { kind: "none" };
  }
  const found = findPublishedEntry(entries, job);
  if (!found) return { kind: "keep", reason: "unverified" };
  const output = path.join(directory, found.candidate.name);
  let details;
  try {
    details = await lstat(output);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { kind: "none" }
      : { kind: "keep", reason: "io" };
  }
  if (!details.isFile() || details.size === 0 || (!desktop && details.size > previewMaxBytes)) {
    return { kind: "none" };
  }
  try {
    const handle = await open(output, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    await handle.close();
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { kind: "none" }
      : { kind: "keep", reason: "io" };
  }
  const tools = await getTools();
  if (!tools.info.ffmpeg) return { kind: "keep", reason: "io" };
  const verdict = await verifyFile(directory, output, job.view.output ?? "mp4", tools);
  if (verdict === "corrupt") return { kind: "none" };
  if (verdict === "unavailable") return { kind: "keep", reason: "io" };
  // Without durable proof of completed postprocessing, preserve the file without auto-publishing.
  return { kind: "keep", reason: "unverified" };
}

async function recoverCompletedOutput(job: Job): Promise<RecoveryOutcome> {
  if (job.view.status !== "running") return { kind: "none" };
  const outputDir = dataDir(job);
  if (!job.staged && !job.view.file) {
    return inspectUnverifiedOutput(job, outputDir);
  }

  let entries: Dirent[] = [];
  try {
    if ((await lstat(outputDir)).isDirectory()) {
      entries = await readdir(outputDir, { withFileTypes: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { kind: "keep", reason: "io" };
    }
  }

  if (entries.length > 0) {
    // Staged videos and direct files only enter `files/` after finishing verification.
    const found = findPublishedEntry(entries, job);
    if (found) {
      const output = path.join(outputDir, found.candidate.name);
      let details;
      try {
        details = await lstat(output);
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "ENOENT"
          ? { kind: "none" }
          : { kind: "keep", reason: "io" };
      }
      if (
        details.isFile() &&
        (job.view.file || details.size > 0) &&
        (desktop || details.size <= previewMaxBytes)
      ) {
        return {
          kind: "done",
          output: { filename: found.candidate.name, bytes: details.size },
          extras: found.extras.map((entry) => entry.name),
        };
      }
      return { kind: "none" };
    }
  }

  // Without durable proof in `files/` or `ready`, keep unproved transfer outputs for inspection.
  const staging = transferDir(job);
  if (!job.view.file) {
    return inspectUnverifiedOutput(job, staging);
  }
  const checkpoint = await inspectDirectCheckpoint(staging, job.view.url);
  if (checkpoint === "unknown") return { kind: "keep", reason: "io" };
  if (checkpoint === "present") return { kind: "none" };
  try {
    const part = await lstat(path.join(staging, "transfer.part"));
    if (!part.isFile() || part.size === 0 || (!desktop && part.size > previewMaxBytes)) {
      return { kind: "none" };
    }
    try {
      await lstat(path.join(staging, "transfer.part.aria2"));
      return { kind: "none" };
    } catch (ariaError) {
      return (ariaError as NodeJS.ErrnoException)?.code === "ENOENT"
        ? { kind: "keep", reason: "unverified" }
        : { kind: "keep", reason: "io" };
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { kind: "none" }
      : { kind: "keep", reason: "io" };
  }
}

async function applyRecovery(job: Job, recovered: RecoveryOutcome) {
  job.ownerPid = process.pid;
  if (recovered.kind === "done") {
    job.recoveryPending = false;
    job.checkpointPending = false;
    job.preserveFiles = false;
    job.unverified = undefined;
    job.finishedAt = Math.max(job.view.startedAt, Date.now());
    job.view = terminalView(job, "done", null, recovered.output);
    await Promise.all([
      ...recovered.extras.map((name) =>
        rm(path.join(dataDir(job), name), { force: true }).catch(() => undefined),
      ),
      rm(transferDir(job), { recursive: true, force: true }).catch(() => undefined),
    ]);
    await persist(job).catch(() => {
      job.needsPersist = true;
      job.persistRetryAt = Date.now() + 5000;
    });
    return;
  }
  if (recovered.kind === "keep" && recovered.reason === "io") {
    job.recoveryPending = true;
    job.checkpointPending = false;
    job.preserveFiles = true;
    job.finishedAt = null;
    job.view = terminalView(job, "error", downloadMessages(job.locale).storage);
    return;
  }
  if (recovered.kind === "keep") {
    job.recoveryPending = false;
    job.checkpointPending = false;
    job.unverified = true;
    job.preserveFiles = true;
    job.finishedAt = Math.max(job.view.startedAt, Date.now());
    job.view = terminalView(job, "error", downloadMessages(job.locale).interrupted);
    await persist(job).catch(() => undefined);
    return;
  }
  job.recoveryPending = false;
  job.unverified = undefined;
  job.preserveFiles = false;
  job.finishedAt = Math.max(job.view.startedAt, Date.now());
  job.view = terminalView(job, "error", downloadMessages(job.locale).interrupted);
  const checkpoint = await inspectCheckpoint(job);
  if (checkpoint === "present") {
    job.checkpointPending = false;
    job.view.resumable = true;
  } else if (checkpoint === "unknown") {
    job.checkpointPending = true;
    job.preserveFiles = true;
  } else {
    job.checkpointPending = false;
  }
  await persist(job).catch(() => undefined);
  if (checkpoint === "none") await discardFiles(job);
  else if (checkpoint === "present" && (job.staged || job.view.file)) {
    await rm(dataDir(job), { recursive: true, force: true }).catch(() => undefined);
  }
}

function serializeJob<T>(job: Job, task: () => Promise<T>): Promise<T> {
  const run = job.serial.then(task);
  job.serial = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function flushPersistUnlocked(job: Job, force = false) {
  if (!job.needsPersist) return;
  if (!force && Date.now() < job.persistRetryAt) return;
  job.persistRetryAt = Date.now() + 5000;
  try {
    await persist(job);
    job.needsPersist = false;
  } catch {
    // Keep trying until the storage error clears or shutdown flushes.
  }
}

async function retryCheckpointUnlocked(job: Job) {
  if (!job.checkpointPending) return;
  const checkpoint = await inspectCheckpoint(job);
  if (!job.checkpointPending || checkpoint === "unknown") return;
  job.checkpointPending = false;
  if (checkpoint === "present") {
    job.preserveFiles = false;
    job.view = { ...job.view, resumable: true };
    await persist(job).catch(() => undefined);
    if (job.staged || job.view.file) {
      await rm(dataDir(job), { recursive: true, force: true }).catch(() => undefined);
    }
    return;
  }
  job.preserveFiles = false;
  await discardFiles(job);
}

async function publishPendingUnlocked(job: Job) {
  const ready = job.ready;
  if (!ready) return;
  const destDir = dataDir(job);
  const dest = path.join(destDir, ready.filename);
  const stageDir = transferDir(job);
  const staged = path.join(stageDir, ready.source ?? ready.filename);
  const finish = async (bytes: number) => {
    job.ready = undefined;
    job.preserveFiles = false;
    job.unverified = undefined;
    job.finishedAt = Math.max(job.view.startedAt, Date.now());
    job.view = terminalView(job, "done", null, { filename: ready.filename, bytes });
    job.fileVerifiedAt = Date.now();
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    try {
      await persist(job);
      job.needsPersist = false;
    } catch {
      job.needsPersist = true;
      job.persistRetryAt = Date.now() + 5000;
    }
  };
  const markUnverified = async () => {
    job.ready = undefined;
    job.unverified = true;
    job.preserveFiles = true;
    job.finishedAt = Math.max(job.view.startedAt, Date.now());
    job.view = terminalView(job, "error", downloadMessages(job.locale).interrupted);
    await persist(job).catch(() => undefined);
  };
  const failClean = async (errorText: string) => {
    job.ready = undefined;
    job.preserveFiles = false;
    job.unverified = undefined;
    job.finishedAt = Math.max(job.view.startedAt, Date.now());
    job.view = terminalView(job, "error", errorText);
    await persist(job).catch(() => undefined);
    await discardFiles(job);
  };
  const tryAlreadyPublished = async (expectedBytes: number) => {
    let publishedStats;
    try {
      publishedStats = await lstat(dest);
    } catch (destError) {
      if ((destError as NodeJS.ErrnoException)?.code === "ENOENT") {
        await failClean(downloadMessages(job.locale).missingOutput);
      }
      return;
    }
    if (
      !publishedStats.isFile() ||
      publishedStats.size !== expectedBytes ||
      (!job.view.file && publishedStats.size === 0) ||
      (!desktop && publishedStats.size > previewMaxBytes)
    ) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    await finish(publishedStats.size);
  };

  if (ready.verify && ready.bytes !== undefined) {
    if (job.view.file) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    const verifiedBytes = ready.bytes;
    let before;
    try {
      before = await lstat(staged);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await tryAlreadyPublished(verifiedBytes);
      }
      return;
    }
    if (!before.isFile() || before.size === 0 || before.size !== verifiedBytes) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    let entries;
    try {
      entries = await readdir(stageDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await tryAlreadyPublished(verifiedBytes);
      }
      return;
    }
    const found = findPublishedEntry(entries, job);
    if (!found || found.candidate.name !== ready.filename) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    try {
      const handle = await open(staged, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await tryAlreadyPublished(verifiedBytes);
      }
      return;
    }
    const tools = await getTools();
    if (!tools.info.ffmpeg) return;
    const verdict = await verifyFile(stageDir, staged, job.view.output ?? "mp4", tools);
    if (verdict === "unavailable") return;
    if (verdict === "corrupt") {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    let after;
    try {
      after = await lstat(staged);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await tryAlreadyPublished(verifiedBytes);
      }
      return;
    }
    if (!after.isFile() || after.size === 0 || after.size !== verifiedBytes) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    if (!desktop && after.size > previewMaxBytes) {
      await failClean(downloadMessages(job.locale).size);
      return;
    }
    job.ready = { filename: ready.filename, bytes: verifiedBytes };
    try {
      await persist(job);
      job.needsPersist = false;
    } catch {
      job.needsPersist = true;
      job.persistRetryAt = Date.now() + 5000;
    }
  }

  const activeReady = job.ready;
  if (!activeReady) return;
  if (activeReady.bytes === undefined) {
    // Without the verified byte count, never auto-publish as done; keep valid candidates unverified.
    if (!job.view.file) {
      const stagedOutcome = await inspectUnverifiedOutput(job, stageDir);
      if (stagedOutcome.kind === "keep" && stagedOutcome.reason === "io") return;
      if (stagedOutcome.kind === "keep") {
        await markUnverified();
        return;
      }
      const destOutcome = await inspectUnverifiedOutput(job, destDir);
      if (destOutcome.kind === "keep" && destOutcome.reason === "io") return;
      if (destOutcome.kind === "keep") {
        await markUnverified();
        return;
      }
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
    for (const candidate of [staged, dest]) {
      try {
        const stats = await lstat(candidate);
        if (stats.isFile() && stats.size > 0 && (desktop || stats.size <= previewMaxBytes)) {
          await markUnverified();
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return;
      }
    }
    await failClean(downloadMessages(job.locale).missingOutput);
    return;
  }

  const expectedBytes = activeReady.bytes;
  let stagedStats;
  try {
    stagedStats = await lstat(staged);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      await tryAlreadyPublished(expectedBytes);
    }
    return;
  }
  if (
    !stagedStats.isFile() ||
    stagedStats.size !== expectedBytes ||
    (!job.view.file && stagedStats.size === 0)
  ) {
    await failClean(downloadMessages(job.locale).missingOutput);
    return;
  }
  if (!desktop && stagedStats.size > previewMaxBytes) {
    await failClean(downloadMessages(job.locale).size);
    return;
  }
  if (!job.view.file) {
    let entries;
    try {
      entries = await readdir(stageDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await tryAlreadyPublished(expectedBytes);
      }
      return;
    }
    const found = findPublishedEntry(entries, job);
    if (!found || found.candidate.name !== activeReady.filename) {
      await failClean(downloadMessages(job.locale).missingOutput);
      return;
    }
  }

  try {
    await mkdir(destDir, { mode: 0o700, recursive: true });
    await rename(staged, dest);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (desktop && (code === "ENOSPC" || code === "EDQUOT")) {
      await failClean(downloadMessages(job.locale).space);
    }
    return;
  }
  await finish(expectedBytes);
}

async function retryRecoveryUnlocked(job: Job) {
  if (!job.recoveryPending) return;
  const recovered = await recoverCompletedOutput({
    ...job,
    view: { ...job.view, status: "running" },
  });
  if (!job.recoveryPending || (recovered.kind === "keep" && recovered.reason === "io")) return;
  await applyRecovery(job, recovered);
}

function needsSync(job: Job) {
  return (
    job.finishing ||
    job.recoveryPending ||
    Boolean(job.ready) ||
    job.checkpointPending ||
    job.needsPersist
  );
}

export function hasPendingSync() {
  for (const pending of store.unreadable.values()) {
    if (Number.isFinite(pending.retryAt)) return true;
  }
  for (const job of store.jobs.values()) {
    if (needsSync(job)) return true;
  }
  return false;
}

async function syncJob(job: Job, forcePersist: boolean) {
  if (!needsSync(job)) {
    return;
  }
  await serializeJob(job, async () => {
    await retryRecoveryUnlocked(job);
    await publishPendingUnlocked(job);
    await retryCheckpointUnlocked(job);
    await flushPersistUnlocked(job, forcePersist);
  });
}

async function restoreJobs(ids: Iterable<string>) {
  for (const id of ids) {
    if (store.jobs.has(id)) continue;
    const dir = path.join(root, id);
    const saved = await readManifest(dir, id);
    if (saved === "unreadable") {
      const pending = store.unreadable.get(id);
      const now = Date.now();
      // Early manual checks neither consume nor restart the automatic retry budget.
      if (!pending || now >= pending.retryAt) {
        const failures = (pending?.failures ?? 0) + 1;
        const delay = manifestRetryDelays[failures - 1] ?? Infinity;
        store.unreadable.set(id, { retryAt: now + delay, failures });
      }
      continue;
    }
    store.unreadable.delete(id);
    if (typeof saved === "string") continue;
    const job = createJob(saved, dir);
    if (job.view.status === "queued") {
      if (ownedByLiveInstance(saved)) continue;
      job.ownerPid = process.pid;
      job.ownerInstance = store.instanceId;
      store.nextQueueOrder = Math.max(store.nextQueueOrder, job.queueOrder! + 1);
    } else if (job.ready) {
      if (ownedByLiveInstance(saved)) continue;
      job.ownerPid = process.pid;
      job.ownerInstance = store.instanceId;
      job.preserveFiles = true;
      await publishPendingUnlocked(job);
    } else if (job.finishedAt === null) {
      if (ownedByLiveInstance(saved)) continue;
      await applyRecovery(job, await recoverCompletedOutput(job));
    }
    store.jobs.set(id, job);
  }
}

async function loadJobs() {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await restoreJobs(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
}

async function pruneJobs() {
  const cutoff = Date.now() - keepFor;
  let kept = 0;
  for (const job of [...store.jobs.values()].sort(byRecency)) {
    if (job.finishedAt === null || store.active === job) continue;
    if (job.finishedAt >= cutoff && ++kept <= keepCount) continue;
    const saved = await readManifest(job.dir, job.view.id);
    if (job.finishedAt === null || store.jobs.get(job.view.id) !== job) continue;
    if (saved === "unreadable") continue;
    if (typeof saved !== "string") {
      try {
        await rm(job.dir, { recursive: true, force: true });
      } catch {
        // Windows can hold a file open while it is being saved. Retry on the next pass.
        continue;
      }
    }
    store.jobs.delete(job.view.id);
  }
}

function schedulePrune() {
  store.pruning ??= pruneJobs().finally(() => {
    store.pruning = null;
    armPruneTimer();
  });
  return store.pruning;
}

// Expired folders are removed on time even when no window is polling the service.
function armPruneTimer() {
  if (store.pruneTimer) clearTimeout(store.pruneTimer);
  store.pruneTimer = null;
  if (store.shuttingDown) return;
  let next = Infinity;
  for (const job of store.jobs.values()) {
    if (job.finishedAt !== null) next = Math.min(next, job.finishedAt + keepFor);
  }
  if (next === Infinity) return;
  const now = Date.now();
  // A folder that could not be removed yet (Windows file locks) is retried once a minute.
  const delay = next > now ? next - now + 1000 : 60_000;
  store.pruneTimer = setTimeout(
    () => {
      store.pruneTimer = null;
      void schedulePrune();
    },
    Math.min(delay, 2 ** 31 - 1),
  );
  store.pruneTimer.unref();
}

let lastSweep = 0;

async function ready({ refresh = false, jobId }: { refresh?: boolean; jobId?: string } = {}) {
  if (store.loading !== "loaded") {
    store.loading ??= loadJobs().catch((error: unknown) => {
      store.loading = null;
      throw error;
    });
    await store.loading;
    store.loading = "loaded";
  } else if (store.unreadable.size || store.reloading) {
    const now = Date.now();
    const ids = new Set<string>();
    for (const [id, pending] of store.unreadable) {
      if (refresh || id === jobId || now >= pending.retryAt) ids.add(id);
    }
    // A foreground refresh may need more IDs than the passive batch it joins.
    while (store.reloading) {
      for (const id of store.reloading.ids) ids.delete(id);
      await store.reloading.done;
    }
    if (ids.size) {
      const done = restoreJobs(ids).finally(() => {
        store.reloading = undefined;
        lastSweep = 0;
      });
      store.reloading = { ids, done };
      await done;
    }
  }
  if (Date.now() - lastSweep >= 60_000) {
    lastSweep = Date.now();
    await schedulePrune();
  } else if (store.pruning) {
    await store.pruning;
  }
  kickQueue();
}

function byRecency(a: Job, b: Job) {
  return b.view.startedAt - a.view.startedAt;
}

type ResolvedTools = {
  command: string;
  prefix: string[];
  env: NodeJS.ProcessEnv;
  ffmpeg: string;
  curl: string;
  aria2: string | null;
  nodeBin: string | null;
  info: EngineInfo;
};

let checkingTools: Promise<ResolvedTools> | null = null;
let toolCache: { expiresAt: number; tools: ResolvedTools } | null = null;

async function inspectTools(): Promise<ResolvedTools> {
  const tools = resolveTools();
  const vendor = process.env.LUOPIAN_VENDOR || path.resolve("vendor", "ytdlp");
  const vendorAvailable = existsSync(vendor);
  const env: NodeJS.ProcessEnv = vendorAvailable
    ? brewPathEnv({
        PYTHONPATH: [vendor, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
        PYTHONIOENCODING: "utf-8",
      })
    : brewPathEnv({ PYTHONIOENCODING: "utf-8" });
  if (tools.nodeBin !== process.execPath || !process.versions.electron) {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  const options = { env, timeout: 3500, maxBuffer: 64 * 1024, windowsHide: true };
  const checkVersion = (bin: string, prefix: string[]) => {
    const tool = toolCommand(bin, [...prefix, "--version"]);
    return exec(tool.command, tool.args, options)
      .then(({ stdout }) => stdout.trim().split("\n", 1)[0]?.slice(0, 80) || null)
      .catch(() => null);
  };
  const checkDownloader = async () => {
    const version = await checkVersion(tools.ytdlp, []);
    if (version || process.env.LUOPIAN_YTDLP || !vendorAvailable) {
      const { command, args: prefix } = toolCommand(tools.ytdlp, []);
      return { command, prefix, version };
    }
    const command = process.env.LUOPIAN_PYTHON || "python3";
    const prefix = ["-m", "yt_dlp"];
    return { command, prefix, version: await checkVersion(command, prefix) };
  };
  const ffmpegVersion = toolCommand(tools.ffmpeg, ["-version"]);
  const [{ command, prefix, version }, ffmpeg, curl, aria2] = await Promise.all([
    checkDownloader(),
    exec(ffmpegVersion.command, ffmpegVersion.args, options).then(
      () => true,
      () => false,
    ),
    desktop ? checkVersion(tools.curl, ["--disable"]) : null,
    desktop && tools.aria2 ? checkVersion(tools.aria2, ["--no-conf=true"]) : null,
  ]);
  return {
    command,
    prefix,
    env,
    ffmpeg: tools.ffmpeg,
    curl: tools.curl,
    aria2: aria2 ? tools.aria2 : null,
    nodeBin: tools.nodeBin,
    info: {
      ytdlp: Boolean(version),
      ffmpeg,
      version,
      files: desktop,
      curl: Boolean(curl),
      aria2: Boolean(aria2),
    },
  };
}

export async function getTools(refresh = false) {
  if (!refresh && toolCache && Date.now() < toolCache.expiresAt) return toolCache.tools;
  checkingTools ??= inspectTools()
    .then((tools) => {
      const ttl = tools.info.ytdlp && tools.info.ffmpeg ? 30_000 : 2000;
      toolCache = { tools, expiresAt: Date.now() + ttl };
      return tools;
    })
    .finally(() => {
      checkingTools = null;
    });
  return checkingTools;
}

export async function getEngineInfo(refresh = false): Promise<EngineInfo> {
  return (await getTools(refresh)).info;
}

// Stops the whole process tree: yt-dlp starts FFmpeg and JavaScript runtimes of its own.
export function stopProcess(child: ChildProcess, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
  const pid = child.pid;
  if (!pid) return;
  if (windows) {
    const task = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    task.on("error", () => child.kill());
    task.on("exit", (code) => {
      if (code !== 0) child.kill();
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

function stopJob(job: Job, reason: StopReason) {
  if (job.committing || job.stopReason !== null || job.view.status !== "running") return;
  job.stopReason = reason;
  job.view = { ...job.view, status: "canceling", speed: null, eta: null };
  const child = job.child;
  if (!child) return;
  stopProcess(child);
  if (!windows) {
    job.killTimer = setTimeout(() => stopProcess(child, "SIGKILL"), 1200);
    job.killTimer.unref();
  }
}

function watchLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void) {
  let tail = "";
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    const lines = (tail + chunk).split(/\r?\n/);
    tail = (lines.pop() ?? "").slice(-8192);
    for (const line of lines) onLine(line);
  });
  stream?.on("end", () => {
    if (tail) onLine(tail);
  });
}

function recordLine(job: Job, line: string, stdout: boolean) {
  if (stdout && line.startsWith(livePrefix)) {
    const state = parseLiveState(line.slice(livePrefix.length));
    if (state) job.liveState = state;
    return;
  }
  if (stdout && line.startsWith(outputPrefix)) {
    const raw = line.slice(outputPrefix.length).trim();
    if (job.view.output === "cover" && (!raw || raw === "NA")) {
      job.toolError ??= downloadMessages(job.locale).noCover;
      return;
    }
    try {
      const output = JSON.parse(raw) as unknown;
      if (typeof output === "string" && job.outputs.length < 2) job.outputs.push(output);
      else if (output === null && job.view.output === "cover") {
        job.toolError ??= downloadMessages(job.locale).noCover;
      }
    } catch {
      job.toolError ??=
        job.view.output === "cover"
          ? downloadMessages(job.locale).noCover
          : downloadMessages(job.locale).missingOutput;
    }
    return;
  }
  if (job.view.status === "running" && stdout && line.startsWith(TRACKS_PREFIX)) {
    const patch = job.progress.setTracks(line.slice(TRACKS_PREFIX.length));
    if (patch) job.view = applyProgressPatch(job.view, patch);
    return;
  }
  if (job.view.status === "running" && line.startsWith(PROGRESS_PREFIX)) {
    const patch = job.progress.onDownloadLine(line.slice(PROGRESS_PREFIX.length), job.view.percent);
    if (patch) job.view = applyProgressPatch(job.view, patch);
    return;
  }
  if (job.view.status === "running" && line.startsWith(POSTPROCESS_PREFIX)) {
    const patch = job.progress.onPostprocessLine(line.slice(POSTPROCESS_PREFIX.length));
    if (patch) job.view = applyProgressPatch(job.view, patch);
    return;
  }
  const detail = stripVTControlCharacters(line).trim();
  if (
    desktop &&
    /\b(?:ENOSPC|EDQUOT)\b|no space left on (?:the )?device|not enough space on the disk|disk quota exceeded|the disk is full/i.test(
      detail,
    )
  ) {
    job.diskWriteFailed = true;
  }
  if (/^ERROR:/i.test(detail)) {
    job.toolError = detail.replace(/^ERROR:\s*/i, "").slice(0, 320);
  }
}

function explainFailure(job: Job): string {
  const messages = downloadMessages(job.locale);
  const detail = job.toolError;
  if (job.view.file) return detail ?? messages.fileFailed;
  if (job.liveState) return videoErrorMessage(job.liveState, job.locale, job.view.output);
  if (!detail) return messages.failed;
  const kind = classifyVideoError(detail);
  if (kind) return videoErrorMessage(kind, job.locale, job.view.output);
  return detail;
}

type PublishOutcome =
  | { kind: "done"; output: { filename: string; bytes: number } }
  | { kind: "oversize" }
  | { kind: "pending"; ready: PendingPublish }
  | { kind: "missing" };

async function inspectOutput(job: Job): Promise<PublishOutcome> {
  if (job.outputs.length !== 1) return { kind: "missing" };
  const stageDir = transferDir(job);
  const output = job.view.file
    ? job.fileOutput?.filename === job.outputs[0]
      ? path.resolve(job.fileOutput.part)
      : null
    : path.resolve(stageDir, job.outputs[0]!);
  if (!output) return { kind: "missing" };
  const filename = job.view.file ? job.fileOutput!.filename : path.basename(output);
  if (
    path.relative(stageDir, path.dirname(output)) !== "" ||
    !validOutputFilename(filename, job.view) ||
    (!job.view.file && isVideoScratch(filename))
  ) {
    return { kind: "missing" };
  }
  const source = path.basename(output);
  const trustedBytes = job.view.file
    ? job.fileOutput?.bytes
    : job.verifiedOutput?.filename === filename
      ? job.verifiedOutput.bytes
      : undefined;
  if (!job.view.file && job.verifyPending?.filename === filename) {
    return {
      kind: "pending",
      ready: {
        filename,
        ...(job.verifyPending.bytes !== undefined ? { bytes: job.verifyPending.bytes } : {}),
        verify: true,
      },
    };
  }
  if (trustedBytes === undefined) {
    return job.view.file
      ? { kind: "missing" }
      : { kind: "pending", ready: { filename, verify: true } };
  }
  let bytes: number;
  try {
    if (!(await lstat(stageDir)).isDirectory()) return { kind: "missing" };
    if (!job.view.file) {
      const entries = await readdir(stageDir, { withFileTypes: true });
      const found = findPublishedEntry(entries, job);
      if (!found || found.candidate.name !== filename) return { kind: "missing" };
    }
    const details = await lstat(output);
    if (!details.isFile() || (!job.view.file && details.size === 0)) return { kind: "missing" };
    if (details.size !== trustedBytes) return { kind: "missing" };
    if (!desktop && details.size > previewMaxBytes) return { kind: "oversize" };
    bytes = details.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    if (desktop && (code === "ENOSPC" || code === "EDQUOT")) {
      job.diskWriteFailed = true;
      return { kind: "missing" };
    }
    return {
      kind: "pending",
      ready: {
        filename,
        bytes: trustedBytes,
        ...(source !== filename ? { source } : {}),
      },
    };
  }
  try {
    await mkdir(dataDir(job), { mode: 0o700, recursive: true });
    await rename(output, path.join(dataDir(job), filename));
    return { kind: "done", output: { filename, bytes } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (desktop && (code === "ENOSPC" || code === "EDQUOT")) {
      job.diskWriteFailed = true;
      return { kind: "missing" };
    }
    return {
      kind: "pending",
      ready: {
        filename,
        bytes,
        ...(source !== filename ? { source } : {}),
      },
    };
  }
}

async function diskIsLow(directory: string) {
  try {
    const { bavail, bsize } = await statfs(directory, { bigint: true });
    return bsize > 0n && bavail * bsize < minimumFreeBytes;
  } catch {
    // The filesystem may not report capacity. The downloader still reports write failures.
    return false;
  }
}

async function previewIsOverSize(job: Job) {
  let bytes = 0;
  for (const directory of [transferDir(job), dataDir(job)]) {
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const item = await lstat(path.join(directory, entry.name)).catch(() => null);
        bytes += item?.size ?? 0;
        if (bytes > previewMaxBytes) return true;
      }
    } catch {
      // A finished or canceled job may already have removed its staging directory.
    }
  }
  return false;
}

async function finishJob(job: Job, code: number | null, signal: NodeJS.Signals | null) {
  job.committing = true;
  job.finishing = true;
  await serializeJob(job, async () => {
    try {
      const messages = downloadMessages(job.locale);
      const toolFailed = code !== 0 || signal !== null || job.toolError !== null;
      const publish = !job.stopReason && !toolFailed ? await inspectOutput(job) : null;
      const diskFull =
        job.stopReason === "space" ||
        (!job.stopReason && (toolFailed || publish?.kind === "missing") && job.diskWriteFailed);

      let view: JobView;
      let ready: PendingPublish | undefined;
      let finishedAt: number | null = Math.max(job.view.startedAt, Date.now());
      let preserveFiles = false;
      if (job.stopReason === "cancel") {
        view = terminalView(job, "canceled", null);
      } else if (diskFull) {
        view = terminalView(job, "error", messages.space);
      } else if (job.stopReason) {
        const key = job.stopReason === "shutdown" ? "interrupted" : job.stopReason;
        view = terminalView(job, "error", messages[key]);
      } else if (toolFailed) {
        view = terminalView(job, "error", explainFailure(job));
      } else if (!publish || publish.kind === "missing") {
        view = terminalView(
          job,
          "error",
          job.liveState
            ? videoErrorMessage(job.liveState, job.locale)
            : job.view.output === "cover"
              ? messages.noCover
              : messages.missingOutput,
        );
      } else if (publish.kind === "oversize") {
        view = terminalView(job, "error", messages.size);
      } else if (publish.kind === "pending") {
        view = terminalView(job, "error", messages.storage);
        ready = publish.ready;
        finishedAt = null;
        preserveFiles = true;
      } else {
        view = terminalView(job, "done", null, publish.output);
      }

      let checkpointPending = false;
      if (
        view.status === "error" &&
        !diskFull &&
        !preserveFiles &&
        (toolFailed || job.stopReason === "shutdown")
      ) {
        const checkpoint = await inspectCheckpoint(job);
        if (checkpoint === "present") view.resumable = true;
        else if (checkpoint === "unknown") {
          checkpointPending = true;
          preserveFiles = true;
        }
      }
      if (diskFull) {
        await discardFiles(job);
      }
      let persisted = true;
      try {
        await persist(job, view, finishedAt, ready, job.unverified);
      } catch {
        persisted = false;
        // Keep a verified finished file savable even when the manifest could not be updated.
        if (view.status !== "done" && view.status !== "canceled" && !diskFull && !ready)
          view = terminalView(job, "error", messages.storage);
      }
      if (view.status !== "done" && !diskFull && !preserveFiles) {
        if (!view.resumable) await discardFiles(job);
        else if (job.staged || job.view.file)
          await rm(dataDir(job), { recursive: true, force: true }).catch(() => undefined);
      } else if (view.status === "done") {
        await rm(transferDir(job), { recursive: true, force: true }).catch(() => undefined);
      }
      job.ready = ready;
      job.checkpointPending = checkpointPending;
      job.preserveFiles = preserveFiles;
      job.finishedAt = finishedAt;
      job.view = view;
      job.fileVerifiedAt = view.status === "done" ? Date.now() : null;
      job.needsPersist = !persisted && (view.status === "done" || Boolean(ready));
      job.persistRetryAt = job.needsPersist ? Date.now() + 5000 : 0;
    } finally {
      job.finishing = false;
      // Only the job holding the slot may release it.
      if (store.active === job) store.active = null;
    }
  });
}

function trackChild(job: Job, child: ChildProcess | null) {
  if (!child && job.child && job.killTimer) {
    clearTimeout(job.killTimer);
    job.killTimer = null;
    stopProcess(job.child, "SIGKILL");
  }
  job.child = child;
}

async function normalizeStagedCover(job: Job) {
  if (job.view.output !== "cover" || job.outputs.length !== 1) return;
  const staging = transferDir(job);
  const reported = path.resolve(staging, job.outputs[0]!);
  if (path.relative(staging, path.dirname(reported)) !== "") return;
  const filename = path.basename(reported);
  if (path.extname(filename).toLowerCase() !== ".jpeg") return;
  const jpgPath = path.join(staging, `${filename.slice(0, -5)}.jpg`);
  try {
    const source = await lstat(reported);
    if (!source.isFile()) return;
    const existing = await lstat(jpgPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing) {
      job.toolError ??= downloadMessages(job.locale).missingOutput;
      return;
    }
    await rename(reported, jpgPath);
    job.outputs[0] = jpgPath;
  } catch {
    // Keep reported entry untouched so inspect/verify surfaces any storage error.
  }
}

function runVideoDownload(job: Job, tools: ResolvedTools) {
  const staging = transferDir(job);
  const { url, quality, output = "mp4" } = job.view;
  const printOutput = outputPrintSpec(output);
  const child = spawnTool(
    tools.command,
    [
      ...tools.prefix,
      ...videoArgs({
        url,
        quality,
        ffmpeg: tools.ffmpeg,
        nodeBin: tools.nodeBin,
        output,
      }),
      "--continue",
      "--no-simulate",
      "--progress",
      "--progress-template",
      `download:${PROGRESS_PREFIX}${DOWNLOAD_PROGRESS_TEMPLATE}`,
      "--progress-template",
      `postprocess:${POSTPROCESS_PREFIX}${POSTPROCESS_PROGRESS_TEMPLATE}`,
      "--print",
      `pre_process:${livePrefix}${LIVE_PRINT_TEMPLATE}`,
      ...(output === "cover"
        ? []
        : ["--print", `before_dl:${TRACKS_PREFIX}${TRACKS_PRINT_TEMPLATE}`]),
      "--print",
      `${printOutput.when}:${outputPrefix}${printOutput.template}`,
      "-P",
      staging,
      "-o",
      videoFilename(output, quality),
      "--",
      url,
    ],
    { cwd: staging, env: tools.env },
  );
  trackChild(job, child);
  watchLines(child.stdout, (line) => recordLine(job, line, true));
  watchLines(child.stderr, (line) => recordLine(job, line, false));
  child.once("error", () => {
    job.toolError = downloadMessages(job.locale).missingTools;
  });

  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      trackChild(job, null);
      resolve({ code, signal });
    });
  }).then(async (result) => {
    if (result.code !== 0 || result.signal || job.toolError || job.stopReason) return result;
    if (output === "cover") await normalizeStagedCover(job);
    if (job.toolError) return { code: 1, signal: null };
    return (await verifyOutput(job, tools)) === "invalid" ? { code: 1, signal: null } : result;
  });
}

// Reads every packet of a media file without writing anything.
async function verifyFile(
  outputDir: string,
  output: string,
  outputMode: Output,
  tools: ResolvedTools,
  job?: Job,
): Promise<"valid" | "corrupt" | "unavailable"> {
  const { command, args } = toolCommand(tools.ffmpeg, verifyArgs(output, outputMode));
  const child = spawnTool(command, args, {
    cwd: outputDir,
    env: tools.env,
    stdout: "ignore",
  });
  if (job) trackChild(job, child);
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 16_384) stderr += chunk;
  });
  const verdict = await new Promise<"valid" | "corrupt" | "unavailable">((resolve) => {
    child.once("error", () => resolve("unavailable"));
    child.once("close", (code, signal) => {
      if (code === 0 && signal === null) resolve("valid");
      else if (signal !== null) resolve("unavailable");
      else resolve(classifyVerifyFailure(stderr));
    });
  });
  if (job) trackChild(job, null);
  return verdict;
}

async function measureStagedFile(
  output: string,
): Promise<{ kind: "ok"; bytes: number } | { kind: "invalid" } | { kind: "unavailable" }> {
  try {
    const stats = await lstat(output);
    return stats.isFile() && stats.size > 0
      ? { kind: "ok", bytes: stats.size }
      : { kind: "invalid" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "invalid" };
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(output, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stats = await handle.stat();
    return stats.isFile() && stats.size > 0
      ? { kind: "ok", bytes: stats.size }
      : { kind: "invalid" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") {
      return { kind: "invalid" };
    }
    return { kind: "unavailable" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// Reads every packet of the reported file, the same check the CLI makes before saving.
async function verifyOutput(
  job: Job,
  tools: ResolvedTools,
): Promise<"valid" | "pending" | "invalid"> {
  if (job.outputs.length !== 1) return "valid";
  const staging = transferDir(job);
  const output = path.resolve(staging, job.outputs[0]!);
  const filename = path.basename(output);
  // inspectOutput rejects any other path or name, so only check a file it can accept.
  if (
    path.relative(staging, path.dirname(output)) !== "" ||
    !validOutputFilename(filename, job.view) ||
    isVideoScratch(filename)
  )
    return "valid";
  if (job.view.status === "running") {
    job.view = applyProgressPatch(job.view, {
      stage: "verifying",
      track: undefined,
      percent: null,
      speed: null,
      eta: null,
    });
  }
  const before = await measureStagedFile(output);
  if (job.stopReason) return "invalid";
  if (before.kind === "invalid") {
    job.toolError = downloadMessages(job.locale).missingOutput;
    return "invalid";
  }
  const beforeSize = before.kind === "ok" ? before.bytes : null;
  const verdict = await verifyFile(staging, output, job.view.output ?? "mp4", tools, job);
  if (job.stopReason) return "invalid";
  if (verdict === "corrupt") {
    job.toolError = downloadMessages(job.locale).missingOutput;
    return "invalid";
  }
  if (verdict === "unavailable" || beforeSize === null) {
    job.verifyPending = beforeSize !== null ? { filename, bytes: beforeSize } : { filename };
    return "pending";
  }
  try {
    const after = await lstat(output);
    if (!after.isFile() || after.size === 0 || after.size !== beforeSize) {
      if (!job.stopReason) job.toolError = downloadMessages(job.locale).missingOutput;
      return "invalid";
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (!job.stopReason) job.toolError = downloadMessages(job.locale).missingOutput;
      return "invalid";
    }
    job.verifyPending = { filename, bytes: beforeSize };
    return "pending";
  }
  job.verifiedOutput = { filename, bytes: beforeSize };
  return "valid";
}

async function runFileDownload(job: Job, tools: ResolvedTools) {
  const messages = downloadMessages(job.locale);
  try {
    const { filename, part, bytes } = await downloadDirectFile({
      url: job.view.url,
      directory: transferDir(job),
      curl: tools.curl,
      aria2: job.view.file === "aria2" ? tools.aria2 : null,
      env: tools.env,
      checkActive: () => {
        if (job.stopReason) throw new Error("Download stopped");
      },
      onProcess: (child) => trackChild(job, child),
      onProgress: ({ percent, speed, eta }) => {
        if (job.view.status !== "running") return;
        job.view = {
          ...job.view,
          percent: Math.min(99, percent),
          speed: speed ?? null,
          eta: eta ?? null,
        };
      },
    });
    if (!job.stopReason) {
      job.fileOutput = { filename, part, bytes };
      job.outputs.push(filename);
    }
    return { code: 0, signal: null };
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException;
    const failure = cause instanceof FileDownloadError ? cause.kind : null;
    job.diskWriteFailed =
      error.code === "ENOSPC" ||
      error.code === "EDQUOT" ||
      failure === "space" ||
      (failure === "write" && (await diskIsLow(job.dir)));
    job.toolError =
      cause instanceof FileDownloadError
        ? cause.kind === "webpage"
          ? messages.fileWebpage
          : cause.kind === "http" && cause.status
            ? messages.fileHttp(cause.status)
            : failure === "write"
              ? messages.storage
              : messages.fileFailed
        : error.code === "ENOENT"
          ? messages.missingCurl
          : messages.fileFailed;
    return { code: 1, signal: null };
  }
}

function startDownloader(job: Job, tools: ResolvedTools) {
  const outputDir = dataDir(job);
  const transfer = job.view.file ? runFileDownload(job, tools) : runVideoDownload(job, tools);

  const storageLimitReason = desktop ? "space" : "size";
  let checking = false;
  const storageTimer = setInterval(async () => {
    if (checking || job.view.status !== "running") return;
    checking = true;
    try {
      const shouldStop = desktop ? await diskIsLow(outputDir) : await previewIsOverSize(job);
      if (shouldStop && store.active === job) stopJob(job, storageLimitReason);
    } finally {
      checking = false;
    }
  }, 2000);
  const timeTimer = desktop
    ? null
    : setTimeout(() => stopJob(job, "timeout"), 12 * 60 * 1000).unref();
  storageTimer.unref();

  job.settled = transfer
    .then(async ({ code, signal }) => {
      clearInterval(storageTimer);
      if (timeTimer) clearTimeout(timeTimer);
      await finishJob(job, code, signal);
    })
    .finally(() => {
      void schedulePrune();
      kickQueue();
    });
}

function newJob(url: string, settings: Settings, locale: Locale, queueOrder?: number) {
  const id = randomUUID();
  return createJob(
    {
      schema: 1,
      ownerPid: process.pid,
      ownerInstance: store.instanceId,
      finishedAt: null,
      staged: true,
      queueOrder,
      locale,
      view: {
        id,
        url,
        ...settings,
        status: queueOrder === undefined ? "running" : "queued",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now(),
      },
    },
    path.join(root, id),
  );
}

function requireOpen(locale: Locale) {
  if (store.shuttingDown) throw new DownloadError(downloadMessages(locale).closing, 503);
}

function requireTools(tools: ResolvedTools, locale: Locale, file?: FileDownloader) {
  if (file) {
    if (!tools.info.curl) throw new DownloadError(downloadMessages(locale).missingCurl, 503);
    return;
  }
  if (!tools.info.ytdlp || !tools.info.ffmpeg) {
    throw new DownloadError(downloadMessages(locale).missingTools, 503);
  }
}

function asStorageError(error: unknown, locale: Locale) {
  if (error instanceof DownloadError) return error;
  const messages = downloadMessages(locale);
  const code = (error as NodeJS.ErrnoException)?.code;
  return desktop && (code === "ENOSPC" || code === "EDQUOT")
    ? new DownloadError(messages.space, 507)
    : new DownloadError(messages.storage, 500);
}

async function prepareFiles(job: Job) {
  const outputDir = dataDir(job);
  const staging = transferDir(job);
  await mkdir(outputDir, { mode: 0o700, recursive: true });
  await mkdir(staging, { mode: 0o700, recursive: true });
  if (!(await lstat(outputDir)).isDirectory() || !(await lstat(staging)).isDirectory()) {
    throw new Error("Invalid download directory");
  }
  if (!job.view.file) {
    // Migrate resumable leftovers from legacy `files/` into `transfer/` and clear incomplete files.
    for (const entry of await readdir(outputDir, { withFileTypes: true })) {
      const source = path.join(outputDir, entry.name);
      if (entry.isFile() && isVideoScratch(entry.name)) {
        await rename(source, path.join(staging, entry.name));
      } else {
        await rm(source, { recursive: true, force: true });
      }
    }
    // Keep resumable fragments in staging while clearing cut-off files left under final names.
    for (const entry of await readdir(staging, { withFileTypes: true })) {
      if (entry.isFile() && isVideoScratch(entry.name)) continue;
      await rm(path.join(staging, entry.name), { recursive: true, force: true });
    }
    job.staged = true;
  }
  if (desktop && (await diskIsLow(outputDir))) {
    throw new DownloadError(downloadMessages(job.locale).space, 507);
  }
}

async function launch(normalized: string, settings: Settings, locale: Locale) {
  const [url, tools] = await Promise.all([
    settings.file ? normalized : resolveVideoUrl(normalized),
    getTools(),
  ]);
  if (!url) throw new DownloadError(downloadMessages(locale).shortLink, 422);
  requireTools(tools, locale, settings.file);
  requireOpen(locale);
  const job = newJob(url, settings, locale);

  let created = false;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(job.dir, { mode: 0o700 });
    created = true;
    await prepareFiles(job);
    await persist(job);
    requireOpen(locale);
    startDownloader(job, tools);
  } catch (error) {
    if (created) await rm(job.dir, { recursive: true, force: true }).catch(() => undefined);
    throw asStorageError(error, locale);
  }

  store.active = job;
  store.jobs.set(job.view.id, job);
  return job.view;
}

function mutate<T>(update: () => Promise<T>) {
  const completed = store.mutations.then(update);
  store.mutations = completed.then(
    () => undefined,
    () => undefined,
  );
  return completed;
}

function queuedJobs() {
  return [...store.jobs.values()]
    .filter((job) => job.view.status === "queued")
    .sort((a, b) => a.queueOrder! - b.queueOrder!);
}

async function launchQueued(job: Job) {
  try {
    const [url, tools] = await Promise.all([
      job.view.file ? job.view.url : resolveVideoUrl(job.view.url),
      getTools(),
    ]);
    if (store.shuttingDown || job.stopReason === "cancel") return;
    if (!url) throw new DownloadError(downloadMessages(job.locale).shortLink, 422);
    requireTools(tools, job.locale, job.view.file);
    await prepareFiles(job);
    if (!store.shuttingDown && job.stopReason === null) {
      const running: JobView = { ...job.view, url, status: "running" };
      await persist(job, running);
      if (!store.shuttingDown && job.stopReason === null) {
        job.view = running;
        startDownloader(job, tools);
        store.active = job;
        return;
      }
      // A cancellation or shutdown reached the job before its process spawned.
      await persist(job);
    }
    if (!job.view.resumable) await discardFiles(job);
  } catch (error) {
    if (job.stopReason === "cancel") return;
    const failure = asStorageError(error, job.locale);
    const view = terminalView(job, "error", failure.message);
    const checkpoint = failure.status === 507 ? "none" : await inspectCheckpoint(job);
    if (checkpoint === "present") {
      job.checkpointPending = false;
      view.resumable = true;
    } else if (checkpoint === "unknown") {
      job.checkpointPending = true;
      job.preserveFiles = true;
    } else {
      job.checkpointPending = false;
      await discardFiles(job);
    }
    const finishedAt = Math.max(job.view.startedAt, Date.now());
    await persist(job, view, finishedAt).catch(() => undefined);
    job.view = view;
    job.finishedAt = finishedAt;
    void schedulePrune();
  }
}

function kickQueue() {
  if (store.shuttingDown || store.pending || store.active || store.pump || !queuedJobs().length) {
    return;
  }
  store.pump = mutate(async () => {
    if (store.shuttingDown || store.pending || store.active) return;
    const [next] = queuedJobs();
    if (next) await launchQueued(next);
  }).finally(() => {
    store.pump = null;
    kickQueue();
  });
}

function downloadSettings(qualityValue: unknown, outputValue: unknown, locale: Locale) {
  const messages = downloadMessages(locale);
  const output = outputValue === undefined ? "mp4" : outputValue;
  if (!isOutput(output)) throw new DownloadError(messages.badOutput, 400);
  const quality = outputUsesQuality(output)
    ? qualityValue === undefined
      ? "best"
      : qualityValue
    : "best";
  if (!isQuality(quality)) throw new DownloadError(messages.badQuality, 400);
  return { output, quality };
}

function normalizeRequestUrl(raw: unknown, locale: Locale) {
  const video = normalizeVideoUrl(raw);
  if (video) return { url: video, file: false };
  if (desktop) {
    const file = normalizeFileUrl(raw);
    if (file) return { url: file, file: true };
  }
  const messages = downloadMessages(locale);
  throw new DownloadError(desktop ? messages.badDownloadUrl : messages.badUrl, 400);
}

function fileSettings(accelerate: unknown, locale: Locale): Settings {
  if (accelerate !== undefined && typeof accelerate !== "boolean") {
    throw new DownloadError(downloadMessages(locale).badAcceleration, 400);
  }
  return { quality: "best", file: accelerate ? "aria2" : "curl" };
}

function requireCapacity(count: number, locale: Locale) {
  if (queuedJobs().length + Number(store.active !== null) + count > queueLimit) {
    throw new DownloadError(downloadMessages(locale).queueFull(queueLimit), 409);
  }
}

async function acceptQueued(
  requests: { url: string; settings: Settings; retryOf?: string }[],
  locale: Locale,
) {
  requireOpen(locale);
  const jobs = requests.map(({ url, settings, retryOf }) => {
    const job = newJob(url, settings, locale, store.nextQueueOrder++);
    if (retryOf) job.view.retryOf = retryOf;
    return job;
  });
  const created = [];
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (const job of jobs) {
      await mkdir(job.dir, { mode: 0o700 });
      created.push(job.dir);
      await persist(job);
    }
  } catch (error) {
    await Promise.all(
      created.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
    );
    throw asStorageError(error, locale);
  }

  for (const job of jobs) store.jobs.set(job.view.id, job);
  kickQueue();
  return jobs.map((job) => job.view);
}

function parseRequestId(value: unknown, locale: Locale): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw new DownloadError(downloadMessages(locale).badRequestId, 400);
  }
  return value;
}

function pruneRequestCache(now = Date.now()) {
  for (const [id, entry] of store.requestCache) {
    if (!entry.pending && now - entry.createdAt > requestCacheTtlMs) {
      store.requestCache.delete(id);
    }
  }
  while (store.requestCache.size > requestCacheMax) {
    let evicted = false;
    for (const [id, entry] of store.requestCache) {
      if (entry.pending) continue;
      store.requestCache.delete(id);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

async function refreshCachedResult<Result extends JobView | JobView[]>(
  result: Result,
  locale: Locale,
): Promise<Result> {
  const latest = async (view: JobView): Promise<JobView> => {
    const job = store.jobs.get(view.id);
    if (job && !hasExpired(job)) return currentView(job, true);
    if (view.status === "done") {
      const missing: JobView = {
        ...view,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: downloadMessages(locale).missingFile,
      };
      delete missing.resumable;
      delete missing.stage;
      delete missing.track;
      delete missing.recovering;
      return missing;
    }
    return view;
  };
  if (Array.isArray(result)) {
    return (await Promise.all(result.map(latest))) as Result;
  }
  return (await latest(result)) as Result;
}

function withRequestId<Result extends JobView | JobView[]>(
  requestId: string | null,
  fingerprint: string,
  locale: Locale,
  run: () => Promise<Result>,
): Promise<Result> {
  if (!requestId) return run();
  pruneRequestCache();
  const existing = store.requestCache.get(requestId);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return Promise.reject(new DownloadError(downloadMessages(locale).requestConflict, 409));
    }
    if (existing.pending) return existing.pending as Promise<Result>;
    return refreshCachedResult(existing.result as Result, locale);
  }
  const entry: RequestCacheEntry = { fingerprint, createdAt: Date.now() };
  let task: Promise<Result>;
  try {
    task = run().then(
      (result) => {
        store.requestCache.set(requestId, {
          fingerprint,
          createdAt: Date.now(),
          result,
        });
        pruneRequestCache();
        return result;
      },
      (error) => {
        if (store.requestCache.get(requestId) === entry) store.requestCache.delete(requestId);
        throw error;
      },
    );
  } catch (error) {
    return Promise.reject(error);
  }
  entry.pending = task;
  store.requestCache.set(requestId, entry);
  pruneRequestCache();
  return task;
}

export async function enqueueJobs(input: {
  urls?: unknown;
  quality?: unknown;
  output?: unknown;
  accelerate?: unknown;
  requestId?: unknown;
  lang?: unknown;
}) {
  const locale = parseLocale(input.lang);
  const messages = downloadMessages(locale);
  const requestId = parseRequestId(input.requestId, locale);
  if (!Array.isArray(input.urls) || !input.urls.length || input.urls.length > MAX_BATCH_URLS) {
    throw new DownloadError(messages.badBatch(MAX_BATCH_URLS), 400);
  }
  const normalized = input.urls.map((raw) => normalizeRequestUrl(raw, locale));
  const files = fileSettings(input.accelerate, locale);
  const videos = normalized.some((item) => !item.file)
    ? downloadSettings(input.quality, input.output, locale)
    : files;
  const requests = normalized.map(({ url, file }) => ({ url, settings: file ? files : videos }));
  const fingerprint = JSON.stringify({ kind: "batch", requests });
  return withRequestId(requestId, fingerprint, locale, () => {
    requireOpen(locale);
    return mutate(async () => {
      await ready();
      requireOpen(locale);
      requireCapacity(normalized.length, locale);
      return acceptQueued(requests, locale);
    });
  });
}

export async function startJob(input: {
  url?: unknown;
  quality?: unknown;
  output?: unknown;
  accelerate?: unknown;
  requestId?: unknown;
  lang?: unknown;
}) {
  const locale = parseLocale(input.lang);
  const messages = downloadMessages(locale);
  const requestId = parseRequestId(input.requestId, locale);
  const { url, file } = normalizeRequestUrl(input.url, locale);
  const settings = file
    ? fileSettings(input.accelerate, locale)
    : downloadSettings(input.quality, input.output, locale);
  const fingerprint = JSON.stringify({ kind: "single", url, settings });
  return withRequestId(requestId, fingerprint, locale, async () => {
    requireOpen(locale);
    if (store.pending || store.active) throw new DownloadError(messages.busy, 409);

    store.pending = mutate(async () => {
      await ready();
      requireOpen(locale);
      // A queued job may have started while this request waited for the lock.
      if (store.active || queuedJobs().length) throw new DownloadError(messages.busy, 409);
      return launch(url, settings, locale);
    });
    try {
      return await store.pending;
    } finally {
      store.pending = null;
      kickQueue();
    }
  });
}

function hasExpired(job: Job, now = Date.now()) {
  return job.finishedAt !== null && now - job.finishedAt > keepFor;
}

/**
 * The job list and its headers, built from one snapshot at one time. A row that
 * expired while the views were being checked is dropped, so a finished row in
 * the body always comes with x-luopian-expires-in.
 */
export async function listJobsSnapshot({ verifyFiles = true }: { verifyFiles?: boolean } = {}) {
  await ready({ refresh: verifyFiles });
  let finished = 0;
  const recent = [...store.jobs.values()]
    .filter((job) => job.view.status !== "queued")
    .sort(byRecency)
    .filter((job) => !hasExpired(job) && (job.finishedAt === null || ++finished <= keepCount));
  const rows = [...recent, ...queuedJobs()];
  const views = await Promise.all(rows.map((job) => currentView(job, verifyFiles)));
  const now = Date.now();
  const jobs: JobView[] = [];
  let next = Infinity;
  rows.forEach((job, index) => {
    if (hasExpired(job, now)) return;
    jobs.push(views[index]!);
    // hasExpired is strict, so the row is gone one millisecond after keepFor.
    if (job.finishedAt !== null) next = Math.min(next, job.finishedAt + keepFor + 1);
  });
  const headers: Record<string, string> = {};
  if (hasPendingSync()) headers["x-luopian-pending-sync"] = "1";
  if (next !== Infinity) headers["x-luopian-expires-in"] = String(Math.max(0, next - now));
  return { jobs, headers };
}

export async function listJobs(options: { verifyFiles?: boolean } = {}): Promise<JobView[]> {
  return (await listJobsSnapshot(options)).jobs;
}

async function findJob(id: string) {
  if (!JOB_ID.test(id)) return null;
  await ready({ jobId: id });
  const job = store.jobs.get(id);
  return job && !hasExpired(job) ? job : null;
}

export async function getJob(id: string) {
  const job = await findJob(id);
  return job ? currentView(job) : null;
}

export async function cancelJob(id: string) {
  const job = await findJob(id);
  if (!job) return null;
  if (job.view.status === "queued") {
    job.stopReason = "cancel";
    return mutate(async () => {
      if (job.view.status === "queued") {
        // Leave the queue in memory first, so a failed write can never let this job start.
        job.view = terminalView(job, "canceled", null);
        job.finishedAt = Math.max(job.view.startedAt, Date.now());
        try {
          await persist(job);
          await discardFiles(job);
        } catch (error) {
          // Without its manifest, a restart cannot pick the job up again either.
          await rm(job.dir, { recursive: true, force: true }).catch(() => {
            throw asStorageError(error, job.locale);
          });
        } finally {
          void schedulePrune();
          kickQueue();
        }
      } else if (!job.committing) {
        stopJob(job, "cancel");
      }
      return currentView(job);
    });
  }
  if (job.committing) await job.settled;
  else stopJob(job, "cancel");
  return currentView(job);
}

export async function retryJob(id: string, lang?: unknown) {
  const locale = parseLocale(lang);
  requireOpen(locale);
  return mutate(async () => {
    const original = await findJob(id);
    if (!original) return null;
    const { status, recovering } = await currentView(original);
    if (recovering) throw new DownloadError(downloadMessages(locale).recovering, 409);
    if (status !== "error" && status !== "canceled") {
      throw new DownloadError(downloadMessages(locale).cannotRetry, 409);
    }
    const retryOf = original.view.retryOf ?? id;
    const activeRetry = [...store.jobs.values()].find(
      (job) => job.finishedAt === null && (job.view.retryOf ?? job.view.id) === retryOf,
    );
    if (activeRetry) {
      if (isRecovering(activeRetry)) throw new DownloadError(downloadMessages(locale).recovering, 409);
      return activeRetry.view;
    }
    const succeededRetries = [...store.jobs.values()].filter(
      (job) =>
        (job.view.retryOf ?? job.view.id) === retryOf &&
        job.view.status === "done" &&
        !hasExpired(job),
    );
    for (const candidate of succeededRetries) {
      if ((await currentView(candidate)).status === "done") {
        throw new DownloadError(downloadMessages(locale).alreadyRetried, 409);
      }
    }
    requireCapacity(1, locale);
    if (
      status === "error" &&
      !original.unverified &&
      original.view.error !== downloadMessages(original.locale).space &&
      (!original.preserveFiles || original.checkpointPending || original.view.resumable)
    ) {
      const finishedAt = original.finishedAt;
      // The expiry sweep must leave this directory alone while it is requeued.
      original.finishedAt = null;
      try {
        const checkpoint = await inspectCheckpoint(original);
        if (checkpoint === "unknown") {
          throw new DownloadError(downloadMessages(locale).storage, 500);
        }
        if (checkpoint === "present") {
          const view: JobView = {
            ...original.view,
            status: "queued",
            startedAt: Date.now(),
            error: null,
          };
          const resumed = createJob(
            {
              schema: 1,
              ownerPid: process.pid,
              ownerInstance: store.instanceId,
              locale,
              finishedAt: null,
              ...(original.staged ? { staged: true } : {}),
              queueOrder: store.nextQueueOrder++,
              view,
            },
            original.dir,
          );
          await persist(resumed);
          store.jobs.set(id, resumed);
          kickQueue();
          return view;
        }
      } finally {
        original.finishedAt = finishedAt;
      }
    }
    const { url, quality, output, file } = original.view;
    const settings = file ? { file, quality } : { quality, output: output ?? "mp4" };
    const [retried] = await acceptQueued([{ url, settings, retryOf }], locale);
    return retried;
  });
}

async function locateFile(job: Job) {
  const { filename, status, bytes } = job.view;
  if (status !== "done" || !validOutputFilename(filename, job.view) || bytes === null) {
    job.fileVerifiedAt = null;
    return null;
  }
  const dir = dataDir(job);
  try {
    if (!(await lstat(job.dir)).isDirectory() || !(await lstat(dir)).isDirectory()) {
      job.fileVerifiedAt = null;
      return null;
    }
    const filePath = path.join(dir, filename);
    const details = await lstat(filePath);
    if (details.isFile() && details.size === bytes) {
      job.fileVerifiedAt = Date.now();
      return { filePath, filename, bytes };
    }
    job.fileVerifiedAt = null;
    return null;
  } catch {
    job.fileVerifiedAt = null;
    return null;
  }
}

function isRecovering(job: Job) {
  return job.recoveryPending || Boolean(job.ready);
}

async function currentView(job: Job, verifyFiles = true): Promise<JobView> {
  await syncJob(job, false);
  if (isRecovering(job)) return { ...job.view, recovering: true };
  if (job.view.status === "done") {
    const fresh =
      !verifyFiles &&
      job.fileVerifiedAt !== null &&
      Date.now() - job.fileVerifiedAt < fileCheckTtlMs;
    if (!fresh && !(await locateFile(job))) {
      return terminalView(job, "error", downloadMessages(job.locale).missingFile);
    }
  }
  return job.view;
}

function contentType(filename: string) {
  switch (path.extname(filename).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".mp3":
      return "audio/mpeg";
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mkv":
      return "video/x-matroska";
    default:
      return "application/octet-stream";
  }
}

export async function openJobFile(id: string, locale: Locale = "zh"): Promise<Response> {
  const missing = () => jobJson({ error: downloadMessages(locale).missingFile }, 404);
  const job = await findJob(id);
  if (!job) return missing();
  await syncJob(job, true);
  const output = await locateFile(job);
  if (!output) return missing();
  const { filename, filePath, bytes } = output;
  try {
    const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const details = await file.stat();
      if (!details.isFile() || details.size !== bytes) {
        job.fileVerifiedAt = null;
        await file.close();
        return missing();
      }
      const printable = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "") || "video";
      const encoded = encodeURIComponent(filename).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const body = Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>;
      return new Response(body, {
        headers: {
          "content-type": job.view.file ? "application/octet-stream" : contentType(filename),
          "content-length": String(details.size),
          "content-disposition": `attachment; filename="${printable}"; filename*=UTF-8''${encoded}`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      job.fileVerifiedAt = null;
      await file.close().catch(() => undefined);
      return missing();
    }
  } catch {
    job.fileVerifiedAt = null;
    return missing();
  }
}

export async function shutdownDownloads() {
  store.shuttingDown = true;
  if (store.pruneTimer) clearTimeout(store.pruneTimer);
  store.pruneTimer = null;
  await store.mutations;
  const job = store.active;
  if (job) {
    stopJob(job, "shutdown");
    await job.settled;
  }
  await Promise.all([...store.jobs.values()].map((item) => syncJob(item, true)));
}

const shutdownKey = Symbol.for("luopian.shutdownDownloads");
const runtime = globalThis as Record<symbol, unknown>;
if (!runtime[shutdownKey]) {
  const halt = () => {
    void shutdownDownloads().finally(() => process.exit(0));
  };
  if (!desktop) {
    process.prependOnceListener("SIGTERM", halt);
    process.prependOnceListener("SIGINT", halt);
  }
  process.once("exit", () => {
    const pid = store.active?.child?.pid;
    if (!pid) return;
    if (windows) {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 2000,
      });
    } else {
      stopProcess(store.active!.child!, "SIGKILL");
    }
  });
}
runtime[shutdownKey] = shutdownDownloads;
