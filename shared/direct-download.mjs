import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { processIsAlive, spawnTool, waitForProcessExit } from "./process-lifetime.mjs";

const partialName = "transfer.part";
const stateName = "transfer.json";
const ariaLogName = "transfer.aria2.log";
const curlOptions = [
  "--disable",
  "--globoff",
  "--proto",
  "=http,https",
  "--proto-redir",
  "=http,https",
  "--suppress-connect-headers",
  "--no-buffer",
  "--connect-timeout",
  "15",
  "--speed-limit",
  "1",
  "--speed-time",
  "60",
  "--fail",
  "--header",
  "Accept-Encoding: identity",
  "--dump-header",
  "-",
  "--write-out",
  "\nluopian-url:%{url_effective}\n",
];

/** @typedef {{ percent: number, speed?: string, eta?: string }} Progress */
/** @typedef {{ url: string, directory: string, curl: string, aria2?: string | null, env: NodeJS.ProcessEnv, onProcess?: (child: import('node:child_process').ChildProcess | null) => void, onProgress?: (progress: Progress) => void, checkActive?: () => void }} Transfer */
/** @typedef {{ length: number | null, resource: string | null, validator: string | null, filename: string, ranges: boolean, html: boolean }} Metadata */
/** @typedef {{ url: string, meta: Metadata, backend: 'aria2', writer?: number }} AriaRecovery */
/** @typedef {({ url: string, meta: Metadata } & ({ backend: 'curl', bytes: number } | { backend: 'curl', bytes: null, writer: number })) | AriaRecovery} Recovery */

export class FileDownloadError extends Error {
  /** @param {'webpage' | 'http' | 'transfer' | 'space' | 'write'} kind @param {number} [status] */
  constructor(kind, status) {
    super(kind);
    this.kind = kind;
    this.status = status;
  }
}

/** @param {string} name */
function usableName(name) {
  if (!name || name === partialName) return "download";
  return /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(name) ? `_${name}` : name;
}

/** @param {string} value @returns {string} */
export function safeFilename(value) {
  const name = usableName(
    (value.split(/[/\\]/).at(-1) ?? "")
      .replace(/[<>:"|?*\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "_")
      .trim()
      .replace(/[. ]+$/, ""),
  );
  if (Buffer.byteLength(name) <= 180) return name;
  const extension = path.extname(name);
  const suffix = Buffer.byteLength(extension) <= 24 ? extension : "";
  let shortened = "";
  for (const character of suffix ? name.slice(0, -suffix.length) : name) {
    if (Buffer.byteLength(shortened + character + suffix) > 180) break;
    shortened += character;
  }
  // Cutting the name can expose a reserved device name, trailing dots or spaces,
  // or the staging file's own name, so the shortened result is checked again.
  const stem = shortened.replace(/[. ]+$/, "");
  const result = usableName(stem ? stem + suffix : suffix && `download${suffix}`);
  // A device-name prefix can add one byte. The prefixed name is no longer reserved.
  return Buffer.byteLength(result) > 180 ? safeFilename(result) : result;
}

/** @param {string} value */
function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** @param {string} value @param {string} [base] */
function parseUrl(value, base) {
  try {
    return new URL(value, base);
  } catch {
    // A malformed Location or effective URL is a failed transfer, not a crash.
    return null;
  }
}

/** @param {string} value */
function strongETag(value) {
  return /^"[!#-~]*"$/.test(value);
}

/** @param {string} value */
function byteCount(value) {
  const size = /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(size) ? size : null;
}

/** @param {string} output @param {string} originalUrl @param {boolean} singleRequest */
function responseInfo(output, originalUrl, singleRequest = false) {
  const headers = new Map();
  let status = 0;
  let collecting = false;
  let effective = null;
  for (const line of output.split(/\r?\n/)) {
    const match = /^HTTP\/\S+ (\d{3})(?:\s|$)/.exec(line);
    if (match) {
      status = Number(match[1]);
      headers.clear();
      collecting = true;
    } else if (!collecting && line.startsWith("luopian-url:") && line.length > 12) {
      // Only curl's --write-out trailer follows a finished header block. A
      // response header with the same name must not choose the checkpoint URI.
      effective = line.slice(12);
    } else if (!line) {
      collecting = false;
    } else if (collecting) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
  }
  const url = parseUrl(effective ?? originalUrl) ?? new URL(originalUrl);
  url.hash = "";
  const disposition = headers.get("content-disposition") ?? "";
  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1];
  const basic = /(?:^|;)\s*filename\s*=\s*(?:"([^"\r\n]*)"|([^;]+))/i.exec(disposition);
  const title = extended ? decode(extended.trim()) : (basic?.[1] ?? basic?.[2]);
  const etag = headers.get("etag") ?? "";
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers.get("content-range") ?? "");
  const meta = {
    length:
      status === 206 && range
        ? byteCount(range[3])
        : byteCount(headers.get("content-length") ?? ""),
    // Validators are scoped to the effective URI, including its query.
    resource:
      effective || singleRequest ? createHash("sha256").update(url.href).digest("hex") : null,
    validator: strongETag(etag) ? etag : null,
    filename: safeFilename(title || decode(url.pathname.split("/").filter(Boolean).at(-1) ?? "")),
    ranges: /^bytes$/i.test(headers.get("accept-ranges") ?? ""),
    html:
      /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(
        headers.get("content-type") ?? "",
      ) && !/^attachment(?:\s*;|$)/i.test(disposition),
  };
  return {
    status,
    effectiveUrl: url.href,
    location: headers.get("location"),
    start: range ? byteCount(range[1]) : null,
    end: range ? byteCount(range[2]) : null,
    meta,
  };
}

/** @param {string} directory @param {string} validator */
async function verifyAriaLog(directory, validator) {
  const filename = path.join(directory, ariaLogName);
  if (!(await fileSize(filename))) return { verified: false, changed: false };
  let waitingForStatus = false;
  let status = 0;
  let etag = "";
  let verified = false;
  let changed = false;
  const lines = createInterface({ input: createReadStream(filename), crlfDelay: Infinity });
  for await (const raw of lines) {
    const line = raw.trimEnd();
    // aria2 flushes this info record before consuming the corresponding response body.
    if (
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ \[INFO\] \[.+:\d+\] CUID#\d+ - Response received:$/.test(
        line,
      )
    ) {
      changed ||= Boolean(status || waitingForStatus);
      waitingForStatus = true;
    } else if (waitingForStatus) {
      waitingForStatus = false;
      status = Number(/^HTTP\/\S+ (\d{3})(?:\s|$)/.exec(line)?.[1] ?? 0);
      changed ||= status === 0;
      etag = "";
    } else if (status && !line) {
      if (status === 200 || status === 206) {
        if (etag === validator) verified = true;
        else changed = true;
      } else if (status >= 300 && status < 400) {
        // A redirect can select a different resource with the same ETag.
        changed = true;
      }
      status = 0;
    } else if (status && /^etag:/i.test(line)) {
      etag = etag ? "invalid" : line.slice(5).trim();
    }
  }
  return { verified: verified && !changed && !status && !waitingForStatus, changed };
}

/** @param {string} filename */
async function fileSize(filename) {
  try {
    const details = await lstat(filename);
    if (!details.isFile()) throw new Error("Unexpected transfer path");
    return details.size;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
}

/** @param {Transfer} options @param {string} command @param {string[]} args @param {'curl' | 'aria2'} backend @param {{ onSpawn?: (pid: number) => Promise<void>, onHeaders?: (head: string, pid: number) => Promise<boolean | void> }} controls */
function run(options, command, args, backend, { onSpawn, onHeaders } = {}) {
  options.checkActive?.();
  return new Promise((resolve) => {
    // aria2 already watches this process via --stop-with-process.
    const child =
      backend === "curl"
        ? spawnTool(command, args, { env: options.env })
        : spawn(command, args, {
            env: options.env,
            windowsHide: true,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
    const stopWriter = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (child.connected) child.send("stop");
      else child.kill("SIGTERM");
    };
    let stdout = "";
    let stderr = "";
    let tail = "";
    /** @type {Promise<void> | undefined} */
    let headerSaved;
    /** @type {NodeJS.ErrnoException | undefined} */
    let error;
    /** @type {NodeJS.ErrnoException | undefined} */
    let checkpointError;
    let rejected = false;
    const progress = (/** @type {string} */ chunk) => {
      const lines = (tail + chunk).split(/[\r\n]/);
      tail = (lines.pop() ?? "").slice(-2000);
      for (const line of lines) {
        const info =
          backend === "aria2"
            ? /\((\d+)%\).*?\bDL:([^\s\]]+)(?:\s+ETA:([^\s\]]+))?/.exec(line)
            : /(\d+(?:\.\d+)?)%\s*$/.exec(line);
        if (info) options.onProgress?.({ percent: Number(info[1]), speed: info[2], eta: info[3] });
      }
    };
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      if (backend === "aria2") progress(chunk);
      else {
        stdout = (stdout + chunk).slice(-128 * 1024);
        if (onHeaders && !headerSaved && child.pid) {
          const heads = stdout.split(/\r?\n\r?\n/);
          // A probe following redirects needs the final response, not the first 3xx.
          const head = heads.slice(0, -1).find((part) => /^HTTP\/\S+ [245]\d\d\b/.test(part));
          if (head) {
            // Bytes written without a saved checkpoint could not be verified after a crash.
            headerSaved = onHeaders(head, child.pid).then(
              (accepted) => {
                // Stop a rejected resume or a header-only probe before consuming the body.
                if (accepted !== false) return;
                rejected = true;
                stopWriter();
              },
              (cause) => {
                checkpointError = cause;
                stopWriter();
              },
            );
          }
        }
      }
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
      progress(chunk);
    });
    child.once("error", (cause) => {
      error = cause;
    });
    child.once("close", async (code) => {
      options.onProcess?.(null);
      await writerSaved;
      await headerSaved;
      const diskFull =
        (backend === "aria2" && code === 9) ||
        (code === 23 && /no space left|disk quota exceeded|disk is full/i.test(stderr)) ||
        checkpointError?.code === "ENOSPC" ||
        checkpointError?.code === "EDQUOT";
      resolve({
        code,
        stdout,
        error,
        rejected,
        writeFailure: diskFull
          ? "space"
          : checkpointError || (backend === "curl" && code === 23)
            ? "write"
            : null,
      });
    });
    const writerSaved = child.pid
      ? onSpawn?.(child.pid).catch((cause) => {
          error = cause;
          stopWriter();
        })
      : undefined;
    options.onProcess?.(child);
  });
}

/** @param {unknown} error */
function isFsError(error) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      typeof (/** @type {{ code?: unknown }} */ (error).code) === "string",
  );
}

/** @param {string} directory @param {string} url @returns {Promise<{ kind: 'state', state: Recovery } | { kind: 'none' } | { kind: 'unreadable', error: unknown }>} */
async function readRecovery(directory, url) {
  const filename = path.join(directory, stateName);
  let size;
  try {
    size = await fileSize(filename);
  } catch (error) {
    return isFsError(error) ? { kind: "unreadable", error } : { kind: "none" };
  }
  if (size === null || size > 8192) return { kind: "none" };
  let raw;
  try {
    raw = await readFile(filename, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return { kind: "none" };
    return isFsError(error) ? { kind: "unreadable", error } : { kind: "none" };
  }
  try {
    const state = /** @type {Recovery} */ (JSON.parse(raw));
    const meta = state.meta;
    const v = meta?.validator;
    if (
      state.url === url &&
      ["curl", "aria2"].includes(state.backend) &&
      typeof meta?.resource === "string" &&
      /^[a-f0-9]{64}$/.test(meta.resource) &&
      typeof meta.filename === "string" &&
      meta.filename === safeFilename(meta.filename) &&
      (meta.length === null || (Number.isSafeInteger(meta.length) && meta.length >= 0)) &&
      typeof v === "string" &&
      strongETag(v) &&
      (state.backend === "curl"
        ? state.bytes === null
          ? Number.isSafeInteger(state.writer) && state.writer > 0
          : Number.isSafeInteger(state.bytes) &&
            state.bytes > 0 &&
            (meta.length === null || state.bytes < meta.length)
        : state.writer === undefined || (Number.isSafeInteger(state.writer) && state.writer >= 0))
    )
      return { kind: "state", state };
  } catch {
    /* A missing or invalid checkpoint means starting fresh. */
  }
  return { kind: "none" };
}

/** @param {string} directory @param {Recovery} state */
async function checkpoint(directory, state) {
  const temporary = path.join(directory, stateName + ".tmp");
  await rm(temporary, { force: true });
  await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  await rename(temporary, path.join(directory, stateName));
}

/** @param {string} directory */
async function clearPartial(directory) {
  for (const name of [stateName, partialName, `${partialName}.aria2`, ariaLogName]) {
    await rm(path.join(directory, name), { force: true });
  }
}

/** @param {Recovery} state @param {number} size */
function recoverableBytes(state, size) {
  if (state.backend !== "curl") return 0;
  const bytes = state.bytes ?? size;
  return bytes <= size && (state.meta.length === null || bytes < state.meta.length) ? bytes : 0;
}

/** @param {ReturnType<typeof responseInfo>} info @param {Metadata} resume @param {number} offset */
function matchesResume({ status, meta, start, end }, resume, offset) {
  return (
    status === 206 &&
    start === offset &&
    meta.length !== null &&
    end === meta.length - 1 &&
    meta.resource === resume.resource &&
    (resume.length === null || meta.length === resume.length) &&
    meta.validator === resume.validator
  );
}

/** @param {Transfer} options @param {string} part @param {Recovery | null} state */
async function curlDownload(options, part, state) {
  if (state?.backend === "curl" && state.bytes === null) {
    // The runner may exit before curl finishes flushing the partial file.
    const writer = process.platform === "win32" ? state.writer : -state.writer;
    if (!(await waitForProcessExit(writer))) throw new FileDownloadError("transfer");
    options.checkActive?.();
  }
  const existing = state?.backend === "curl" ? ((await fileSize(part)) ?? 0) : 0;
  const offset = state ? recoverableBytes(state, existing) : 0;
  const resume = offset ? state?.meta : null;
  if (!resume) await clearPartial(options.directory);
  else {
    // Freeze the verified prefix until this request's headers validate any new bytes.
    await checkpoint(options.directory, {
      url: options.url,
      backend: "curl",
      meta: resume,
      bytes: offset,
    });
    if (existing > offset) await truncate(part, offset);
  }
  const args = [
    ...curlOptions,
    "--progress-bar",
    ...(resume ? ["--continue-at", "-", "--header", `If-Range: ${resume.validator}`] : []),
    "--output",
    part,
    "--",
  ];
  let url = options.url;
  let result;
  let info;
  // Request each redirect target explicitly, so an in-flight checkpoint knows
  // the exact URI even if curl never reaches its final --write-out.
  for (let redirects = 0; ; redirects++) {
    result = await run(options, options.curl, [...args, url], "curl", {
      async onHeaders(head, writer) {
        const info = responseInfo(head, url, true);
        const { meta } = info;
        // The server sent a different or whole file. Its body would be appended to the
        // verified prefix and then discarded, so stop and start over at once.
        if (
          resume &&
          (info.status === 200 || info.status === 206) &&
          !matchesResume(info, resume, offset)
        )
          return false;
        if (meta.html || !meta.validator || meta.length === 0) return;
        if (resume ? !matchesResume(info, resume, offset) : info.status !== 200) return;
        await checkpoint(options.directory, {
          url: options.url,
          backend: "curl",
          meta: { ...meta, filename: resume?.filename ?? meta.filename },
          bytes: null,
          writer,
        });
      },
    });
    if (result.rejected) {
      await clearPartial(options.directory);
      return curlDownload(options, part, null);
    }
    if (result.writeFailure) {
      await clearPartial(options.directory);
      throw new FileDownloadError(result.writeFailure);
    }
    info = responseInfo(result.stdout, url, true);
    if (info.status < 300 || info.status >= 400 || !info.location) break;
    const next = parseUrl(info.location, url);
    if (
      !next ||
      redirects >= 10 ||
      !["http:", "https:"].includes(next.protocol) ||
      next.username ||
      next.password
    ) {
      if (!resume) await clearPartial(options.directory);
      throw new FileDownloadError("transfer");
    }
    if (resume) {
      const size = await fileSize(part);
      if (size === null || size < offset) return curlDownload(options, part, null);
      if (size > offset) await truncate(part, offset);
    } else {
      await rm(part, { force: true });
    }
    url = next.href;
  }
  const { status, meta } = info;
  if (
    resume &&
    (status === 200 ||
      status === 204 ||
      status === 412 ||
      status === 416 ||
      (status === 206 && !matchesResume(info, resume, offset)))
  ) {
    await clearPartial(options.directory);
    return curlDownload(options, part, null);
  }
  if (meta.html && status < 400) {
    await clearPartial(options.directory);
    throw new FileDownloadError("webpage");
  }
  const expected = resume ? status === 206 : status === 200 || status === 204;
  let size = await fileSize(part);
  if (expected && result.code === 0 && size === null) {
    await writeFile(part, "", { flag: "wx", mode: 0o600 });
    size = 0;
  }
  if (
    expected &&
    result.code === 0 &&
    size !== null &&
    (meta.length === null || meta.length === size)
  ) {
    return { part, filename: resume?.filename ?? meta.filename, bytes: size };
  }
  // Keep only bytes from a response that can be checked on the next attempt.
  if (
    expected &&
    size &&
    meta.resource &&
    meta.validator &&
    (meta.length === null || size < meta.length)
  ) {
    await checkpoint(options.directory, {
      url: options.url,
      backend: "curl",
      meta: { ...meta, filename: resume?.filename ?? meta.filename },
      bytes: size,
    });
  } else if (!resume || expected) {
    await clearPartial(options.directory);
  }
  if (result.error) throw result.error;
  throw new FileDownloadError(status >= 400 ? "http" : "transfer", status);
}

/** @param {string} directory @param {string} part @param {AriaRecovery} state */
async function canResumeAria(directory, part, state) {
  if (!(await fileSize(part)) || !(await fileSize(`${part}.aria2`))) return false;
  if (state.writer === undefined) return true;
  if (!state.writer || !state.meta.validator) return false;
  // The retry waits for a surviving writer before inspecting its journal or touching its files.
  return (
    processIsAlive(state.writer) || (await verifyAriaLog(directory, state.meta.validator)).verified
  );
}

/** @param {Transfer} options @param {"HEAD" | "range" | "GET"} mode */
async function probeFile(options, mode) {
  const head = mode === "HEAD";
  const result = await run(
    options,
    options.curl,
    [
      ...curlOptions,
      "--location",
      "--max-redirs",
      "10",
      ...(mode === "range" ? ["--range", "0-0"] : []),
      ...(head ? ["--head"] : ["--max-filesize", "1", "--output", devNull]),
      "--silent",
      "--show-error",
      "--max-time",
      "15",
      "--",
      options.url,
    ],
    "curl",
    {
      async onHeaders(headers) {
        // Older curl versions cannot enforce --max-filesize on a chunked response.
        if (head) return;
        const { status, meta } = responseInfo(headers, options.url);
        if (status === 200 && meta.length === null) return false;
      },
    },
  );
  return { ...result, ...responseInfo(result.stdout, options.url) };
}

/** @param {Transfer} options @param {string} part @param {Recovery | null} state */
async function ariaDownload(options, part, state) {
  const result = await probeFile(options, "HEAD");
  const { status, meta, effectiveUrl } = result;
  // curl --fail exits non-zero for every 4xx, so classify by the HTTP status first.
  // A failure below 400 means the check never finished, e.g. a redirect target timed out.
  const transient =
    (result.code !== 0 && status < 400) || status === 408 || status === 429 || status >= 500;
  if (
    state?.backend === "aria2" &&
    transient &&
    (await canResumeAria(options.directory, part, state))
  ) {
    // The server could not be checked right now. Keep the verified segments for
    // the next attempt instead of restarting the whole file with curl.
    if (result.error) throw result.error;
    throw new FileDownloadError("transfer", status >= 400 ? status : undefined);
  }
  if (status === 404 || status === 410) {
    // For a fresh transfer the ordinary download itself is the confirming GET.
    if (!state) return curlDownload(options, part, null);
    const ranged = await probeFile(options, "range");
    // Even byte zero is out of range on an empty replacement. Confirm with a plain GET.
    const get = ranged.status === 416 && !ranged.error ? await probeFile(options, "GET") : ranged;
    if (get.error) throw get.error;
    if (get.status === 404 || get.status === 410) {
      await clearPartial(options.directory);
      throw new FileDownloadError("http", get.status);
    }
    if (get.status >= 400) throw new FileDownloadError("http", get.status);
    // A full response can hit curl's one-byte limit (exit 63) or be stopped at its headers.
    if (
      ![200, 204, 206].includes(get.status) ||
      (get.code !== 0 && !(get.status === 200 && (get.code === 63 || get.rejected)))
    ) {
      throw new FileDownloadError("transfer");
    }
    if (get.meta.html) throw new FileDownloadError("webpage");
    if (ranged.status === 416 && get.code === 0 && get.status === 200 && get.meta.length === 0) {
      await clearPartial(options.directory);
      await writeFile(part, "", { flag: "wx", mode: 0o600 });
      return { part, filename: get.meta.filename, bytes: 0 };
    }
    return curlDownload(options, part, null);
  }
  if (
    result.code !== 0 ||
    status !== 200 ||
    !meta.resource ||
    !meta.validator ||
    meta.html ||
    !meta.ranges ||
    meta.length === null ||
    meta.length < 8 * 1024 ** 2
  ) {
    return curlDownload(options, part, null);
  }
  /** @type {AriaRecovery} */
  const confirmed = { url: options.url, backend: "aria2", meta };
  const resuming =
    state?.backend === "aria2" &&
    state.meta.validator === meta.validator &&
    state.meta.resource === meta.resource &&
    state.meta.length === meta.length &&
    (await canResumeAria(options.directory, part, state));
  if (resuming) {
    // Record the accepted prefix before rotating its journal for the next attempt.
    await checkpoint(options.directory, confirmed);
  } else {
    await clearPartial(options.directory);
  }
  const log = path.join(options.directory, ariaLogName);
  await rm(log, { force: true });
  await writeFile(log, "", { flag: "wx", mode: 0o600 });
  // The HEAD metadata is provisional until the actual GET responses are audited.
  await checkpoint(options.directory, { ...confirmed, writer: 0 });
  const download = await run(
    options,
    options.aria2 ?? "aria2c",
    [
      "--no-conf=true",
      "--no-netrc=true",
      "--follow-torrent=false",
      "--follow-metalink=false",
      "--allow-overwrite=true",
      "--auto-file-renaming=false",
      "--file-allocation=none",
      "--continue=true",
      ...(resuming ? ["--use-head=true"] : []),
      "--max-connection-per-server=4",
      "--split=4",
      "--min-split-size=2M",
      "--connect-timeout=15",
      "--timeout=60",
      "--max-tries=3",
      "--retry-wait=1",
      "--summary-interval=0",
      `--log=${log}`,
      "--log-level=info",
      "--auto-save-interval=1",
      `--stop-with-process=${process.pid}`,
      "--enable-color=false",
      "--header=Accept-Encoding: identity",
      `--header=If-Match: ${meta.validator}`,
      `--dir=${options.directory}`,
      `--out=${partialName}`,
      "--",
      effectiveUrl,
    ],
    "aria2",
    { onSpawn: (writer) => checkpoint(options.directory, { ...confirmed, writer }) },
  );
  if (download.writeFailure) {
    await clearPartial(options.directory);
    throw new FileDownloadError(download.writeFailure);
  }
  const responses = await verifyAriaLog(options.directory, meta.validator);
  const size =
    download.code === 0 && !download.error && responses.verified ? await fileSize(part) : null;
  if (size !== null && size === meta.length && (await fileSize(`${part}.aria2`)) === null) {
    await rm(path.join(options.directory, stateName), { force: true });
    await rm(log, { force: true });
    return { part, filename: meta.filename, bytes: size };
  }
  // A server that declines range requests can still be downloaded with curl.
  if (
    download.code === 0 ||
    download.code === 8 ||
    download.code === 22 ||
    responses.changed ||
    download.error?.code === "ENOENT"
  )
    return curlDownload(options, part, null);
  if (responses.verified && (await fileSize(`${part}.aria2`)) !== null) {
    await checkpoint(options.directory, confirmed);
    await rm(log, { force: true });
  } else {
    await clearPartial(options.directory);
  }
  if (download.error) throw download.error;
  throw new FileDownloadError("transfer");
}

/** @param {Transfer} options */
export async function downloadDirectFile(options) {
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(options.directory)).isDirectory())
    throw new Error("Unexpected transfer directory");
  const part = path.join(options.directory, partialName);
  const loaded = await readRecovery(options.directory, options.url);
  if (loaded.kind === "unreadable") throw new FileDownloadError("write");
  const saved = loaded.kind === "state" ? loaded.state : null;
  if (saved?.backend === "aria2" && saved.writer && !(await waitForProcessExit(saved.writer))) {
    throw new FileDownloadError("transfer");
  }
  return options.aria2 && saved?.backend !== "curl"
    ? ariaDownload(options, part, saved)
    : curlDownload(options, part, saved);
}

/** @param {string} directory @param {string} url @returns {Promise<'present' | 'none' | 'unknown'>} */
export async function inspectDirectCheckpoint(directory, url) {
  const loaded = await readRecovery(directory, url);
  if (loaded.kind === "unreadable") return "unknown";
  if (loaded.kind === "none") return "none";
  const saved = loaded.state;
  const part = path.join(directory, partialName);
  try {
    if (saved.backend === "aria2") {
      return (await canResumeAria(directory, part, saved)) ? "present" : "none";
    }
    return recoverableBytes(saved, (await fileSize(part)) ?? 0) > 0 ? "present" : "none";
  } catch (error) {
    return isFsError(error) ? "unknown" : "none";
  }
}

/** @param {string} directory @param {string} url */
export async function hasDirectCheckpoint(directory, url) {
  return (await inspectDirectCheckpoint(directory, url)) === "present";
}
