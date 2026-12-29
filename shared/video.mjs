/** @typedef {"best" | "hd1080"} Quality */
/** @typedef {(typeof OUTPUTS)[number]} Output */
/** @typedef {"live" | "upcoming" | "post_live"} LiveRejection */
/** @typedef {LiveRejection | "restricted" | "unavailable" | "format"} VideoErrorKind */

export const LIVE_MATCH_FILTER =
  "!is_live & live_status!=?is_live & live_status!=?is_upcoming & live_status!=?post_live";
export const LIVE_PRINT_TEMPLATE = "%(.{is_live,live_status})j";

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
]);
const EMBED_HOSTS = new Set(["youtube-nocookie.com", "www.youtube-nocookie.com"]);
const BILIBILI_HOSTS = new Set(["bilibili.com", "www.bilibili.com", "m.bilibili.com"]);
const BILIBILI_SHORT_HOST = "b23.tv";
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const BILIBILI_VIDEO_PATH = /^\/video\/((?:BV[A-Za-z0-9]{10}|av[1-9]\d{0,19}))\/?$/i;

export const VIDEO_FILENAME = "%(title).160B [%(id)s].%(ext)s";
export const OUTPUTS = /** @type {const} */ (["mp4", "mp4-silent", "mp3", "cover"]);
export const MAX_BATCH_URLS = 20;
export const MAX_SHARE_TEXT = 32_768;

/**
 * yt-dlp's resumable leftovers: partial downloads, fragment state and separate
 * format streams (`name.f137.mp4`) that are merged after every stream finishes.
 * @param {string} name
 */
export function isVideoScratch(name) {
  return /(?:\.part(?:-Frag\d+)?|\.ytdl|\.f\d+[\w.-]*\.[a-z0-9]+)$/i.test(name);
}

/** @param {unknown} raw @returns {string | null} */
export function normalizeFileUrl(raw) {
  if (typeof raw !== "string") return null;
  const input = raw.trim();
  if (input.length > 4096 || !/^https?:\/\/[^\s\\]+$/i.test(input)) return null;
  try {
    const url = new URL(input);
    const host = url.hostname.replace(/\.$/, "");
    if (
      url.username ||
      url.password ||
      /(?:^|\.)(?:youtube\.com|youtube-nocookie\.com|youtu\.be|bilibili\.com|b23\.tv)$/i.test(host)
    ) {
      return null;
    }
    url.hash = "";
    return url.href.length <= 4096 ? url.href : null;
  } catch {
    return null;
  }
}

/** @param {unknown} raw @returns {string | null} */
export function normalizeVideoUrl(raw) {
  if (typeof raw !== "string") return null;
  const input = raw.trim();
  if (input.length > 4096 || !/^https?:\/\//i.test(input)) return null;

  try {
    const url = new URL(input);
    if (url.username || url.password || url.port) return null;

    if (BILIBILI_HOSTS.has(url.hostname)) {
      const video = BILIBILI_VIDEO_PATH.exec(url.pathname);
      if (!video) return null;
      const id = video[1];
      const prefix = id.slice(0, 2).toLowerCase() === "bv" ? "BV" : "av";
      const pages = url.searchParams.getAll("p");
      if (pages.length > 1 || (pages.length === 1 && !/^[1-9]\d{0,8}$/.test(pages[0]))) return null;
      const page = pages.length === 1 ? `?p=${pages[0]}` : "";
      return `https://www.bilibili.com/video/${prefix}${id.slice(2)}${page}`;
    }
    if (url.hostname === BILIBILI_SHORT_HOST) {
      const code = /^\/([A-Za-z0-9]{1,32})\/?$/.exec(url.pathname);
      return code ? `https://${BILIBILI_SHORT_HOST}/${code[1]}` : null;
    }

    const pathname = url.pathname.replace(/\/$/, "");
    const [, kind, pathId, extra] = pathname.split("/");
    let id;
    if (url.hostname === "youtu.be") {
      if (pathId === undefined) id = kind;
    } else if (YOUTUBE_HOSTS.has(url.hostname)) {
      if (pathname === "/watch") {
        const ids = url.searchParams.getAll("v");
        if (ids.length === 1) id = ids[0];
      } else if (extra === undefined && ["shorts", "live", "embed", "v"].includes(kind)) {
        id = pathId;
      }
    } else if (EMBED_HOSTS.has(url.hostname) && kind === "embed" && extra === undefined) {
      id = pathId;
    }

    if (id && YOUTUBE_ID.test(id)) return `https://www.youtube.com/watch?v=${id}`;
  } catch {
    // An incomplete or malformed paste is not a video link.
  }
  return null;
}

/** @param {unknown} raw @returns {string[]} */
export function extractVideoUrls(raw) {
  return extractDownloadUrls(raw, false);
}

const FILE_EXT = /(?:\.[A-Za-z][A-Za-z0-9]{0,9}|\.7z)$/i;
const TAIL_HAS_FILE_EXT =
  /\.(?:[A-Za-z][A-Za-z0-9]{0,9}|7z)(?:$|[#)\]）.,!?;:，。！？、；：…])/i;
const WRAPPER_PAIRS = /** @type {const} */ ([
  ["(", ")", "%28", "%29", /%28/gi, /%29/gi],
  ["（", "）", "%ef%bc%88", "%ef%bc%89", /%ef%bc%88/gi, /%ef%bc%89/gi],
  ["[", "]", "%5b", "%5d", /%5b/gi, /%5d/gi],
]);

/**
 * Counts trailing closing wrapper characters that lack a matching opener
 * (including percent-encoded openers/closers such as `%28A)`).
 * @param {string} text
 * @param {string} open
 * @param {string} close
 * @param {RegExp} encodedOpen
 * @param {RegExp} encodedClose
 */
function unmatchedCloserCount(text, open, close, encodedOpen, encodedClose) {
  const opens = text.split(open).length - 1 + (text.match(encodedOpen)?.length ?? 0);
  const closes = text.split(close).length - 1 + (text.match(encodedClose)?.length ?? 0);
  return Math.max(0, closes - opens);
}

/** @param {string} text */
function hasUnmatchedCloser(text) {
  return WRAPPER_PAIRS.some(
    ([open, close, , , encodedOpen, encodedClose]) =>
      text.endsWith(close) &&
      unmatchedCloserCount(text, open, close, encodedOpen, encodedClose) > 0,
  );
}

/**
 * Tracks unclosed wrapper openers (`(`, `（`, `[`) in text preceding a matched
 * URL and cuts the URL at the first literal closer that closes one of those
 * outer wrappers, while respecting nested literal or percent-encoded pairs
 * inside the URL (such as `%28A)` or `(bar)`).
 * @param {string} link
 * @param {string} prefix
 */
function stripMatchedOuterWrapper(link, prefix) {
  /** @type {Array<(typeof WRAPPER_PAIRS)[number]>} */
  const outer = [];
  for (const ch of prefix) {
    const openPair = WRAPPER_PAIRS.find(([open]) => open === ch);
    if (openPair) {
      outer.push(openPair);
      continue;
    }
    for (let i = outer.length - 1; i >= 0; i--) {
      if (outer[i][1] === ch) {
        outer.splice(i, 1);
        break;
      }
    }
  }
  if (!outer.length) return { value: link, matched: false };

  const outerKinds = new Set(outer);
  const innerDepth = new Map(outer.map((pair) => [pair, 0]));
  for (let index = 0; index < link.length; ) {
    if (link[index] === "%") {
      let matchedEncoded = false;
      for (const pair of outerKinds) {
        const [, , encodedOpen, encodedClose] = pair;
        if (link.slice(index, index + encodedOpen.length).toLowerCase() === encodedOpen) {
          innerDepth.set(pair, (innerDepth.get(pair) ?? 0) + 1);
          index += encodedOpen.length;
          matchedEncoded = true;
          break;
        }
        if (link.slice(index, index + encodedClose.length).toLowerCase() === encodedClose) {
          const current = innerDepth.get(pair) ?? 0;
          if (current > 0) innerDepth.set(pair, current - 1);
          index += encodedClose.length;
          matchedEncoded = true;
          break;
        }
      }
      if (matchedEncoded) continue;
    }

    const ch = link[index];
    for (const pair of outerKinds) {
      const [open, close] = pair;
      if (ch === open) {
        innerDepth.set(pair, (innerDepth.get(pair) ?? 0) + 1);
      } else if (ch === close) {
        const current = innerDepth.get(pair) ?? 0;
        if (current > 0) innerDepth.set(pair, current - 1);
        else return { value: link.slice(0, index), matched: true };
      }
    }
    index += 1;
  }
  return { value: link, matched: false };
}

/**
 * Strips unmistakable trailing Chinese share-message copy from a URL candidate
 * while prioritizing preservation of Chinese punctuation inside filenames and
 * query parameters.
 *
 * Ambiguity policy:
 * - Path filenames and query values whose punctuation precedes a trailing file
 *   extension (e.g. `/报告.pdf，修订版.pdf`, `/项目.v2，最终版.zip`,
 *   `/a.zip?name=报告。最终版.pdf`) are preserved intact.
 * - Bare unquoted query values preserve internal `，！？、；：` (for instance
 *   `?name=2026，最终版` and structurally identical `?token=123，请查收`) to avoid
 *   truncating legitimate query strings on HTTP 200; share copy after query
 *   values is stripped via whitespace, closing wrappers `(url)，请查收`, or
 *   sentence-ending `。`/`…` not followed by URL structure or a file extension.
 * @param {string} candidate
 */
function trimCjkShareTail(candidate) {
  const schemeEnd = candidate.indexOf("://");
  if (schemeEnd === -1) return candidate;
  const queryIndex = candidate.indexOf("?", schemeEnd + 3);
  const hashIndex = candidate.indexOf("#", schemeEnd + 3);
  const punctPattern = /[，。！？、；：…]/g;
  punctPattern.lastIndex = schemeEnd + 3;
  for (let match = punctPattern.exec(candidate); match; match = punctPattern.exec(candidate)) {
    const index = match.index;
    const before = candidate.slice(0, index);
    const punct = match[0];
    const tail = candidate.slice(index + 1);
    if (!tail) return before;
    // URL path or query structure continues after this punctuation, so protect
    // it before checking whether the preceding text ends with a closer.
    const structureTail =
      hashIndex === -1 || index >= hashIndex ? tail : candidate.slice(index + 1, hashIndex);
    if (/[/?&=]/.test(structureTail)) continue;
    if (hasUnmatchedCloser(before)) return before;
    const inQuery = queryIndex !== -1 && index > queryIndex;
    const beforeHasExt = FILE_EXT.test(before);
    const beforeHasPathExt = !inQuery && beforeHasExt;
    const sentenceEnd = punct === "。" || punct === "…";
    // Continue across internal punctuation when the remaining tail still leads
    // to a filename extension (unless we already ended a filename at `。`/`…`).
    if (!(beforeHasExt && sentenceEnd) && TAIL_HAS_FILE_EXT.test(tail)) {
      continue;
    }
    if (beforeHasPathExt || sentenceEnd) {
      return before;
    }
  }
  return candidate;
}

/**
 * Strips trailing CJK share copy only from the final segment or query value of a
 * video URL candidate after dropping any `#fragment` (e.g. `#热门`), so earlier
 * query parameters (including `?title=你好，世界&p=2` or duplicate/invalid `p`
 * values) stay intact for canonical validation.
 * @param {string} candidate
 */
function trimVideoShareTail(candidate) {
  const schemeEnd = candidate.indexOf("://");
  if (schemeEnd === -1) return null;
  const hashIndex = candidate.indexOf("#", schemeEnd + 3);
  const withoutHash = hashIndex === -1 ? candidate : candidate.slice(0, hashIndex);
  const lastBoundary = Math.max(
    withoutHash.lastIndexOf("/"),
    withoutHash.lastIndexOf("?"),
    withoutHash.lastIndexOf("&"),
    withoutHash.lastIndexOf("="),
  );
  const start = Math.max(schemeEnd + 3, lastBoundary + 1);
  const offset = withoutHash.slice(start).search(/[，。！？、；：…]/);
  return offset >= 0 ? withoutHash.slice(0, start + offset) : null;
}

/** @param {string} candidate @param {boolean} includeFiles */
function normalizeExtractedCandidate(candidate, includeFiles) {
  const direct = normalizeVideoUrl(candidate) ?? (includeFiles ? normalizeFileUrl(candidate) : null);
  if (direct) return direct;
  const trimmed = trimVideoShareTail(candidate);
  if (trimmed) return normalizeVideoUrl(trimmed);
  return null;
}

/** @param {unknown} raw @param {boolean} [includeFiles] @returns {string[]} */
export function extractDownloadUrls(raw, includeFiles = true) {
  if (typeof raw !== "string" || raw.length > MAX_SHARE_TEXT) return [];

  const urls = new Set();
  for (const line of raw.split(/\r?\n|[,，、；;。！？…](?=[^\s/?&=]*https?:\/\/)/i)) {
    const whole = line.trim();
    if (/^https?:\/\/[^\s<>"'{}「」『』【】《》〈〉]+$/i.test(whole)) {
      const url = normalizeExtractedCandidate(trimCjkShareTail(whole), includeFiles);
      if (url) {
        urls.add(url);
        continue;
      }
    }
    for (const match of line.matchAll(/https?:\/\/[^\s<>"'{}《》〈〉【】「」『』]+/gi)) {
      const prefix = line.slice(0, match.index ?? 0);
      const unwrapped = stripMatchedOuterWrapper(match[0], prefix);
      if (unwrapped.matched) {
        const direct =
          normalizeVideoUrl(unwrapped.value) ??
          (includeFiles ? normalizeFileUrl(unwrapped.value) : null);
        if (direct) {
          urls.add(direct);
          continue;
        }
      }
      let candidate = trimCjkShareTail(unwrapped.value).replace(/[.,!?;:]+$/, "");
      for (const [open, close, , , encodedOpen, encodedClose] of WRAPPER_PAIRS) {
        const unmatched = unmatchedCloserCount(candidate, open, close, encodedOpen, encodedClose);
        for (let index = 0; index < unmatched && candidate.endsWith(close); index++) {
          candidate = candidate.slice(0, -1);
        }
      }
      const url = normalizeExtractedCandidate(candidate, includeFiles);
      if (url) urls.add(url);
    }
  }
  return [...urls];
}

/** @param {string} normalized @param {typeof fetch} [fetchUrl] @returns {Promise<string | null>} */
export async function resolveVideoUrl(normalized, fetchUrl = fetch) {
  const initial = new URL(normalized);
  if (initial.hostname !== BILIBILI_SHORT_HOST) return normalized;

  const signal = AbortSignal.timeout(6000);
  let shortUrl = normalized;
  const visited = new Set();
  try {
    while (visited.size < 4 && !visited.has(shortUrl)) {
      visited.add(shortUrl);
      const response = await fetchUrl(shortUrl, { redirect: "manual", signal });
      void response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return null;
      const target = normalizeVideoUrl(new URL(location, shortUrl).href);
      if (!target) return null;
      const host = new URL(target).hostname;
      if (BILIBILI_HOSTS.has(host)) return target;
      if (host !== BILIBILI_SHORT_HOST) return null;
      shortUrl = target;
    }
  } catch {
    // The redirect was unavailable or invalid.
  }
  return null;
}

/** @param {unknown} value @returns {value is Quality} */
export function isQuality(value) {
  return value === "best" || value === "hd1080";
}

/** @param {unknown} value @returns {value is Output} */
export function isOutput(value) {
  return OUTPUTS.some((output) => output === value);
}

/** @param {Output} output */
export function outputUsesQuality(output) {
  return output !== "mp3" && output !== "cover";
}

/** @param {Output} output */
export function outputExtension(output) {
  if (output === "mp3") return "mp3";
  if (output === "cover") return "jpg";
  return "mp4";
}

/** @param {Output} output */
export function outputPrintSpec(output) {
  return output === "cover"
    ? { when: "after_video", template: "%(thumbnails.-1.filepath)j" }
    : { when: "after_move", template: "%(filepath)j" };
}

/** @param {Output} output @param {Quality} quality */
export function videoFilename(output, quality) {
  const mode = output === "mp4-silent" ? " [silent]" : "";
  const resolution =
    outputUsesQuality(output) && quality === "hd1080" ? "%(height& [{}p]|)s" : "";
  return VIDEO_FILENAME.replace(".%(ext)s", `${mode}${resolution}.%(ext)s`);
}

/**
 * FFmpeg arguments that read every packet of a finished file without writing
 * anything. A file cut short during a merge or conversion fails this check.
 * MP4 with sound accepts a source that has no audio stream at all.
 * Cover images are decoded with `jpeg_pipe` + `mjpeg` so literal `%02d` in
 * titles never expands as a sequence and non-JPEG bytes fail validation.
 * @param {string} file @param {Output} [output]
 */
export function verifyArgs(file, output = "mp4") {
  if (output === "cover") {
    return [
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      "-err_detect",
      "+explode",
      "-f",
      "jpeg_pipe",
      "-c:v",
      "mjpeg",
      "-protocol_whitelist",
      "file",
      "-i",
      file,
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ];
  }
  return [
    "-nostdin",
    "-v",
    "error",
    "-xerror",
    "-f",
    outputExtension(output),
    "-protocol_whitelist",
    "file",
    "-i",
    file,
    ...(output === "mp3" ? ["-map", "0:a:0"] : ["-map", "0:V:0"]),
    ...(output === "mp4" ? ["-map", "0:a:0?"] : []),
    // Any mapped audio track is forced empty, so its presence fails verification.
    ...(output === "mp4-silent"
      ? ["-map", "0:a?", "-frames:a", "0", "-abort_on", "empty_output_stream"]
      : []),
    "-c",
    "copy",
    "-f",
    "null",
    "-",
  ];
}

/**
 * Classifies an unsupported live state from yt-dlp metadata.
 * Normal videos, finished replays (`was_live`), and missing fields return `null`.
 * @param {unknown} raw
 * @returns {LiveRejection | null}
 */
export function parseLiveState(raw) {
  let info = raw;
  if (typeof raw === "string") {
    try {
      info = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!info || typeof info !== "object") return null;
  const { is_live: isLive, live_status: status } = /** @type {Record<string, unknown>} */ (info);
  if (isLive === true || status === "is_live") return "live";
  if (status === "is_upcoming") return "upcoming";
  if (status === "post_live") return "post_live";
  return null;
}

/**
 * Fallback classification from a yt-dlp ERROR line when pre_process metadata is unavailable.
 * @param {string | null | undefined} detail
 * @returns {LiveRejection | null}
 */
export function liveStateFromError(detail) {
  if (!detail) return null;
  if (/this live event will begin|premieres in/i.test(detail)) return "upcoming";
  if (/post[- ]?live|live stream recording is being processed/i.test(detail)) return "post_live";
  if (/live stream recording is not available|is currently live/i.test(detail)) return "live";
  return null;
}

/**
 * Classifies yt-dlp error lines into stable categories shared by preview and download.
 * @param {string | null | undefined} detail
 * @returns {VideoErrorKind | null}
 */
export function classifyVideoError(detail) {
  if (!detail) return null;
  const live = liveStateFromError(detail);
  if (live) return live;
  if (/sign[ -]?in|log[ -]?in|confirm you.re not a bot/i.test(detail)) return "restricted";
  if (
    /unavailable|private video|removed|\bdeleted\b|geo[- ]?restricted|not (?:made this video )?available in your country|blocked.*in your country|no longer available|copyright claim|account associated with this video has been terminated/i.test(
      detail,
    )
  ) {
    return "unavailable";
  }
  if (/requested format|no video formats/i.test(detail)) return "format";
  return null;
}

/** @param {string} stderr @returns {"corrupt" | "unavailable"} */
export function classifyVerifyFailure(stderr) {
  if (!stderr) return "unavailable";
  if (
    /permission denied|operation not permitted|input\/output error|i\/o error|device or resource busy|resource temporarily unavailable|no such file or directory|cannot allocate memory/i.test(
      stderr,
    )
  ) {
    return "unavailable";
  }
  if (
    /invalid data found when processing input|moov atom not found|ebml header parsing failed|header missing|failed to find two consecutive mpeg audio frames|matches no streams|does not contain any stream|empty output (?:on )?stream|invalid nal unit|packet corrupt/i.test(
      stderr,
    )
  ) {
    return "corrupt";
  }
  return "unavailable";
}

/** @param {{ url: string, quality: Quality, ffmpeg: string | null, nodeBin: string | null, output?: Output }} options */
export function videoArgs({ url, quality, ffmpeg, nodeBin, output = "mp4" }) {
  const limit = quality === "hd1080" ? "[height<=1080]" : "";
  const args = [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-playlist",
    "--no-write-subs",
    "--no-write-auto-subs",
    "--no-embed-subs",
    "--no-colors",
    "--newline",
    "--no-mtime",
    "--no-overwrites",
    "--abort-on-unavailable-fragments",
    "--retries",
    "3",
    "--fragment-retries",
    "3",
    "--windows-filenames",
    "--match-filter",
    LIVE_MATCH_FILTER,
  ];
  if (output === "mp3") {
    args.push("--format", "ba/b", "--extract-audio", "--audio-format", "mp3");
  } else if (output === "cover") {
    args.push(
      "--skip-download",
      "--ignore-no-formats-error",
      "--write-thumbnail",
      "--convert-thumbnails",
      "jpg",
    );
  } else {
    const formats = output === "mp4-silent" ? `bv${limit}/b${limit}` : `bv*${limit}+ba/b${limit}`;
    args.push("--format", formats, "--merge-output-format", "mp4", "--remux-video", "mp4");
    if (output === "mp4-silent") {
      // This postprocessor remuxes even an existing MP4, which may have come from the muxed fallback.
      args.push(
        "--embed-metadata",
        "--no-embed-chapters",
        "--postprocessor-args",
        "Metadata+ffmpeg_o:-an -sn -dn -map_chapters -1",
      );
    }
  }
  if (ffmpeg) args.push("--ffmpeg-location", ffmpeg);
  if (new URL(url).hostname === "www.bilibili.com") {
    // Some interactive videos still return multiple entries with --no-playlist.
    args.push("--use-extractors", "BiliBili", "--break-match-filters", "!playlist_index");
  } else {
    if (nodeBin) args.push("--js-runtimes", `node:${nodeBin}`);
    args.push("--remote-components", "ejs:github");
  }
  return args;
}
