import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LIVE_MATCH_FILTER,
  normalizeVideoUrl,
  VIDEO_FILENAME,
  videoArgs,
  videoFilename,
} from "../shared/video.mjs";

const id = "abcDEF123_9";
const url = `https://www.youtube.com/watch?v=${id}`;
const cli = fileURLToPath(new URL("../bin/luopian.mjs", import.meta.url));

test("canonicalizes one YouTube video from watch, share, mobile, Shorts, live and embed links", () => {
  for (const input of [
    ` https://www.youtube.com/watch?v=${id}&list=PL123&t=120 `,
    `https://youtu.be/${id}?si=sample`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://youtube.com/shorts/${id}`,
    `https://youtube.com/live/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
  ]) {
    assert.equal(normalizeVideoUrl(input), url);
  }
});

test("rejects playlist-only, ambiguous, malformed and unsupported links", () => {
  for (const input of [
    "https://www.youtube.com/playlist?list=PL123",
    "https://www.youtube.com/watch",
    `https://example.com/watch?v=${id}`,
    `https://www.youtube.com/watch?v=${id}&v=aBcdef12_34`,
    `https://www.youtube.com:8443/watch?v=${id}`,
    `https://name@www.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}/another-path`,
    "https://youtu.be/not-a-video-id",
    "https://www.youtube.com/@channel",
  ]) {
    assert.equal(normalizeVideoUrl(input), null);
  }
});

test("caps both 1080p format branches and prevents skipped fragments from succeeding", () => {
  const common = { url, ffmpeg: "/tools/ffmpeg", nodeBin: "/tools/node" };
  const limited = videoArgs({ quality: "hd1080", ...common });
  assert.deepEqual(limited[limited.indexOf("--format") + 1].split("/"), [
    "bv*[height<=1080]+ba",
    "b[height<=1080]",
  ]);
  assert.ok(limited.includes("--abort-on-unavailable-fragments"));
  assert.ok(limited.includes("--ignore-config"));
  assert.ok(limited.includes("--no-playlist"));
  assert.equal(limited[limited.indexOf("--match-filter") + 1], LIVE_MATCH_FILTER);
  assert.ok(limited.includes("node:/tools/node"));
  const best = videoArgs({ quality: "best", ...common });
  assert.equal(best[best.indexOf("--format") + 1], "bv*+ba/b");
  assert.equal(best[best.indexOf("--match-filter") + 1], LIVE_MATCH_FILTER);
});

function runCli(args, { input = "", env = {} } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    input,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, LUOPIAN_LANG: "en", ...env },
  });
}

const windows = process.platform === "win32";
// "|" is valid in macOS and Linux folder names, and Windows rejects it.
const piped = (name) => (windows ? name.replaceAll("|", "-") : name);

function fixture(t, folder = "Saved videos") {
  const root = mkdtempSync(path.join(tmpdir(), "luopian-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Node scripts stand in for the tools. The CLI runs them with Node, so they work on Windows too.
  const ytdlp = path.join(root, "yt-dlp.cjs");
  const ffmpeg = path.join(root, "ffmpeg.cjs");
  const curl = path.join(root, "curl.cjs");
  const argsFile = path.join(root, "arguments");
  const outDir = path.join(root, folder);
  writeFileSync(
    ffmpeg,
    `const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-version") {
  console.log("ffmpeg test version");
  process.exit(0);
}
writeFileSync(process.env.LUOPIAN_TEST_ARGS + ".ffmpeg", JSON.stringify(args));
process.exit(process.env.LUOPIAN_TEST_MODE === "corrupt" ? 1 : 0);
`,
  );
  writeFileSync(curl, 'console.log("curl test version");\n');
  writeFileSync(
    ytdlp,
    `const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("yt-dlp test version");
  process.exit(0);
}
writeFileSync(process.env.LUOPIAN_TEST_ARGS, JSON.stringify(args));
function printFile(prefix) {
  for (let index = 0; index < args.length - 2; index++) {
    if (args[index] === "--print-to-file" && args[index + 1].startsWith(prefix)) {
      return args[index + 2];
    }
  }
  return null;
}
const liveFile = printFile("pre_process:");
if (process.env.LUOPIAN_TEST_MODE === "exit") process.exit(8);
if (process.env.LUOPIAN_TEST_MODE === "empty") process.exit(0);
if (process.env.LUOPIAN_TEST_MODE === "bili-filtered") process.exit(0);
if (process.env.LUOPIAN_TEST_MODE === "live") {
  if (liveFile) writeFileSync(liveFile, JSON.stringify({ is_live: true, live_status: "is_live" }) + "\\n");
  process.exit(0);
}
if (process.env.LUOPIAN_TEST_MODE === "upcoming") {
  if (liveFile) writeFileSync(liveFile, JSON.stringify({ is_live: false, live_status: "is_upcoming" }) + "\\n");
  process.exit(0);
}
if (process.env.LUOPIAN_TEST_MODE === "post-live") {
  if (liveFile) writeFileSync(liveFile, JSON.stringify({ is_live: false, live_status: "post_live" }) + "\\n");
  process.exit(0);
}
if (process.env.LUOPIAN_TEST_MODE === "early-upcoming") {
  console.error("ERROR: [youtube] " + args.at(-1) + ": This live event will begin in 2 hours.");
  process.exit(1);
}
if (process.env.LUOPIAN_TEST_MODE === "early-live") {
  console.error("ERROR: [youtube] " + args.at(-1) + ": Live stream recording is not available.");
  process.exit(1);
}
if (process.env.LUOPIAN_TEST_MODE === "was-live" && liveFile) {
  writeFileSync(liveFile, JSON.stringify({ is_live: false, live_status: "was_live" }) + "\\n");
}
if (process.env.LUOPIAN_TEST_MODE === "missing-live" && liveFile) {
  writeFileSync(liveFile, "{}\\n");
}
const extension =
  args.includes("--write-thumbnail") && process.env.LUOPIAN_TEST_MODE !== "wrong-format"
    ? process.env.LUOPIAN_TEST_MODE === "jpeg-cover"
      ? "jpeg"
      : "jpg"
    : args.includes("--audio-format") && process.env.LUOPIAN_TEST_MODE !== "wrong-format"
      ? "mp3"
      : "mp4";
const output = "example." + extension;
if (process.env.LUOPIAN_TEST_MODE === "interrupted-format") {
  writeFileSync("example.f137.mp4", "finished video stream");
  process.exit(8);
}
if (process.env.LUOPIAN_TEST_MODE === "interrupted-conversion") {
  writeFileSync(output, "truncated conversion");
  writeFileSync("stream.part", "resumable bytes");
  process.exit(8);
}
if (process.env.LUOPIAN_TEST_MODE === "signal") {
  writeFileSync(output, "unfinished conversion");
  spawn(process.execPath, ["-e", [
    'process.on("SIGTERM", () => {});',
    'console.log("download process tree ready");',
    'setTimeout(() => console.log("FFmpeg survived cancellation"), 4000);',
  ].join("\\n")], { stdio: "inherit" });
} else if (process.env.LUOPIAN_TEST_MODE === "no-cover") {
  const target = printFile("after_video:") ?? printFile("after_move:");
  if (target) writeFileSync(target, "NA\\n");
} else {
  const out = process.env.LUOPIAN_TEST_MODE === "outside" ? "../outside.mp4" : output;
  if (process.env.LUOPIAN_TEST_MODE === "resume" && !existsSync("stream.part")) process.exit(12);
  if (process.env.LUOPIAN_TEST_MODE === "resume-format" && !existsSync("example.f137.mp4")) {
    process.exit(12);
  }
  if (!existsSync(out)) writeFileSync(out, "sample video bytes");
  const target = printFile("after_move:") ?? printFile("after_video:");
  if (target) writeFileSync(target, JSON.stringify(out) + "\\n");
}
`,
  );
  return {
    argsFile,
    outDir,
    env: {
      LUOPIAN_YTDLP: ytdlp,
      LUOPIAN_FFMPEG: ffmpeg,
      LUOPIAN_CURL: curl,
      LUOPIAN_TEST_ARGS: argsFile,
    },
  };
}

test("CLI saves a video from piped share text to the exact output directory", (t) => {
  const { argsFile, env, outDir } = fixture(t, piped("Saved videos | Review"));
  const result = runCli(["--quality", "1080", "-o", outDir], {
    input: `Video shared with you\n「https://youtu.be/${id}?list=PL123」\nOpen the app to watch`,
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(outDir, "example.mp4")));
  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.equal(args.at(-1), url);
  assert.ok(!args.includes(outDir));
  assert.equal(readFileSync(path.join(outDir, "example.mp4"), "utf8"), "sample video bytes");
  assert.equal(args[args.indexOf("--output") + 1], videoFilename("mp4", "hd1080"));
  assert.ok(args.includes("bv*[height<=1080]+ba/b[height<=1080]"));
});

test("CLI rejects a share message containing multiple different videos", () => {
  const result = runCli([`Watch ${url} and https://www.bilibili.com/video/BV1bK411W797`]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /one download link/i);
});

test("CLI downloads the selected Bilibili part with the requested quality", (t) => {
  const { argsFile, env, outDir } = fixture(t);
  const video = "https://www.bilibili.com/video/BV1bK411W797?p=2";
  const result = runCli(["--quality", "1080", "-o", outDir, `${video}&spm_id_from=333.1007`], {
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(outDir, "example.mp4")));
  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.deepEqual(args.slice(-2), ["--", video]);
  assert.equal(args[args.indexOf("--format") + 1], "bv*[height<=1080]+ba/b[height<=1080]");
  assert.equal(args[args.indexOf("--use-extractors") + 1], "BiliBili");
  assert.equal(args[args.indexOf("--break-match-filters") + 1], "!playlist_index");
  assert.ok(args.includes("--no-playlist"));
  assert.ok(!args.includes("--js-runtimes"));
  assert.ok(!args.includes("--remote-components"));
});

test("CLI preserves Bilibili part after Chinese title punctuation and rejects invalid parts", (t) => {
  const { argsFile, env, outDir } = fixture(t);
  const video = "https://www.bilibili.com/video/BV1bK411W797?p=2";
  for (const inputUrl of [
    "https://www.bilibili.com/video/BV1bK411W797?title=你好，世界&p=2，快看",
    "https://www.bilibili.com/video/BV1bK411W797?title=%28A)，练习&p=2",
    "https://www.bilibili.com/video/BV1bK411W797?p=2，快看#热门",
  ]) {
    const result = runCli(["-o", outDir, inputUrl], { env });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsFile, "utf8"));
    assert.deepEqual(args.slice(-2), ["--", video], inputUrl);
  }

  const youtubeHash = runCli(["-o", outDir, `${url}，快看#热搜`], { env });
  assert.equal(youtubeHash.status, 0, youtubeHash.stderr);
  assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")).slice(-2), ["--", url]);

  for (const invalid of [
    "https://www.bilibili.com/video/BV1bK411W797?title=你好，世界&p=2&p=3",
    "https://www.bilibili.com/video/BV1bK411W797?title=%28A)，练习&p=2&p=3",
    "https://www.bilibili.com/video/BV1bK411W797?title=你好，世界&p=0",
  ]) {
    const rejected = runCli(["-o", outDir, invalid], { env });
    assert.equal(rejected.status, 2, invalid);
  }
});

test("CLI selects silent MP4 and applies the requested quality", (t) => {
  const { argsFile, env, outDir } = fixture(t);
  const result = runCli(["-f", "mp4-silent", "-q", "1080", "-o", outDir, url], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(outDir, "example.mp4")));
  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  const format = args[args.indexOf("--format") + 1];
  assert.equal(format, "bv[height<=1080]/b[height<=1080]");
  assert.equal(args[args.indexOf("--remux-video") + 1], "mp4");
  assert.match(args[args.indexOf("--postprocessor-args") + 1], /^Metadata\+ffmpeg_o:.*-an/);
  assert.ok(!args.includes("--paths"));
  assert.match(args[args.indexOf("--output") + 1], /\[silent\]/);
  assert.ok(!args.includes("--extract-audio"));
  assert.deepEqual(readdirSync(outDir), ["example.mp4"]);
});

test("CLI selects MP3, ignores video quality and verifies the output extension", (t) => {
  const { argsFile, env, outDir } = fixture(t);
  const command = ["--format", "mp3", "-q", "1080", "-o", outDir, url];
  const result = runCli(command, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(outDir, "example.mp3")));
  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.equal(args[args.indexOf("--audio-format") + 1], "mp3");
  assert.ok(args.includes("--extract-audio"));
  assert.doesNotMatch(args[args.indexOf("--format") + 1], /height/);
  assert.equal(args[args.indexOf("--output") + 1], VIDEO_FILENAME);

  const invalid = runCli(command, { env: { ...env, LUOPIAN_TEST_MODE: "wrong-format" } });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /complete file in the requested format/i);
  assert.doesNotMatch(invalid.stdout, /saved to/i);
});

test("CLI fails when yt-dlp exits unsuccessfully or reports an invalid file", (t) => {
  const { env, outDir } = fixture(t);
  for (const [mode, expectedError] of [
    ["exit", /exit code 8/i],
    ["empty", /complete file in the requested format/i],
    ["outside", /complete file in the requested format/i],
  ]) {
    const result = runCli(["-p", "best", "-o", outDir, url], {
      env: { ...env, LUOPIAN_TEST_MODE: mode },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expectedError);
    assert.doesNotMatch(result.stdout, /saved to/i);
  }
});

test("CLI retains download fragments and replaces interrupted conversions for every format", (t) => {
  for (const format of ["mp4", "mp4-silent", "mp3"]) {
    const { env, outDir } = fixture(t, piped("Saved | videos"));
    const args = ["-f", format, "-o", outDir, url];
    const interrupted = runCli(args, {
      env: { ...env, LUOPIAN_TEST_MODE: "interrupted-conversion" },
    });
    assert.equal(interrupted.status, 1);
    assert.equal(readdirSync(outDir).length, 1);
    assert.match(readdirSync(outDir)[0], /^\.luopian-resume-/);
    const filename = format === "mp3" ? "example.mp3" : "example.mp4";
    writeFileSync(path.join(outDir, filename), "previous download");

    const recovered = runCli(args, { env: { ...env, LUOPIAN_TEST_MODE: "resume" } });
    assert.equal(recovered.status, 0, recovered.stderr);
    const recoveredName = filename.replace(/\.(mp3|mp4)$/, " (1).$1");
    assert.deepEqual(readdirSync(outDir).sort(), [recoveredName, filename]);
    assert.equal(readFileSync(path.join(outDir, filename), "utf8"), "previous download");
    assert.equal(readFileSync(path.join(outDir, recoveredName), "utf8"), "sample video bytes");
  }
});

test("CLI rejects a completed path that fails media validation", (t) => {
  const { env, outDir } = fixture(t);
  const result = runCli(["-f", "mp3", "-o", outDir, url], {
    env: { ...env, LUOPIAN_TEST_MODE: "corrupt" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /complete file in the requested format/i);
  assert.deepEqual(readdirSync(outDir), []);
});

test(
  "Cancelling the CLI terminates downloader subprocesses and removes silent staging files",
  // Windows has no SIGTERM for console programs. taskkill covers the tree there.
  { skip: windows ? "uses POSIX signals" : false, timeout: 10000 },
  async (t) => {
    const { env, outDir } = fixture(t);
    const child = spawn(process.execPath, [cli, "-f", "mp4-silent", "-o", outDir, url], {
      env: { ...process.env, LUOPIAN_LANG: "en", ...env, LUOPIAN_TEST_MODE: "signal" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const closed = once(child, "close");
    const [ready] = await Promise.race([once(child.stdout, "data"), closed.then(() => [""])]);
    assert.match(ready, /download process tree ready/, stderr);
    assert.ok(child.kill("SIGTERM"));

    const [exitCode, signal] = await closed;
    assert.equal(exitCode, 143, stderr);
    assert.equal(signal, null);
    assert.match(stderr, /SIGTERM/);
    assert.doesNotMatch(stdout, /FFmpeg survived cancellation|saved to/i);
    assert.deepEqual(readdirSync(outDir), []);
  },
);

test("CLI rejects removed modes and links", () => {
  const video = runCli(["--preset", "mp3", url]);
  assert.equal(video.status, 2);
  assert.match(video.stderr, /video quality/i);
  const playlist = runCli(["https://www.youtube.com/playlist?list=PL123"]);
  assert.equal(playlist.status, 2);
  assert.match(playlist.stderr, /single YouTube or Bilibili video/i);
  const image = runCli(["ftp://example.com/image.jpg"]);
  assert.equal(image.status, 2);
  assert.match(image.stderr, /single YouTube or Bilibili video/i);
});

test("CLI rejects unsupported output formats", () => {
  const result = runCli(["--format", "webm", url]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /mp4, mp4-silent, mp3 or cover/i);
});

test("CLI doctor fails when a required tool cannot run", (t) => {
  const { env, outDir } = fixture(t);
  const good = runCli(["doctor"], { env });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /yt-dlp test version/);
  const failed = runCli(["doctor"], {
    env: { ...env, LUOPIAN_YTDLP: path.join(outDir, "missing") },
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /could not run yt-dlp/i);
  const missingCurl = runCli(["doctor"], {
    env: { ...env, LUOPIAN_CURL: path.join(outDir, "missing-curl") },
  });
  assert.equal(missingCurl.status, 1);
  assert.match(missingCurl.stderr, /could not run curl/i);
  const missingAria = runCli(["doctor"], {
    env: { ...env, LUOPIAN_ARIA2: path.join(outDir, "missing-aria2") },
  });
  assert.equal(missingAria.status, 0, missingAria.stderr);
  assert.match(missingAria.stderr, /could not run aria2c/i);
});

test("CLI keeps finished format streams from an interrupted download", (t) => {
  const { env, outDir } = fixture(t);
  const args = ["-o", outDir, url];
  const interrupted = runCli(args, { env: { ...env, LUOPIAN_TEST_MODE: "interrupted-format" } });
  assert.equal(interrupted.status, 1);
  const [checkpoint] = readdirSync(outDir);
  assert.match(checkpoint, /^\.luopian-resume-/);
  assert.deepEqual(readdirSync(path.join(outDir, checkpoint)), ["example.f137.mp4"]);

  const resumed = runCli(args, { env: { ...env, LUOPIAN_TEST_MODE: "resume-format" } });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(readdirSync(outDir), ["example.mp4"]);
});

test(
  "CLI removes abandoned checkpoints by age and total size, but not live ones",
  // NTFS allocates the 12 GiB size-cap fixture instead of keeping it sparse.
  { skip: windows ? "needs sparse files" : false },
  (t) => {
    const { env, outDir } = fixture(t);
    mkdirSync(outDir, { recursive: true });
    const name = (kind, digit) => `.luopian-${kind}-${digit.repeat(24)}`;
    const checkpoint = (entry, { bytes = 1, time } = {}) => {
      const directory = path.join(outDir, entry);
      mkdirSync(directory);
      const file = path.join(directory, "transfer.part");
      writeFileSync(file, "x");
      // Sparse files keep the size-cap fixture fast.
      if (bytes > 1) truncateSync(file, bytes);
      if (time) {
        utimesSync(file, time, time);
        utimesSync(directory, time, time);
      }
    };
    const week = 8 * 24 * 60 * 60 * 1000;
    const live = `${name("work", "b")}-${process.pid}-abc123`;
    checkpoint(name("resume", "a"), { time: new Date(Date.now() - week) });
    checkpoint(live, { time: new Date(Date.now() - week) });
    checkpoint(name("resume", "c"), { bytes: 6 * 1024 ** 3, time: new Date(Date.now() - 60_000) });
    checkpoint(name("resume", "d"), { bytes: 6 * 1024 ** 3 });
    writeFileSync(path.join(outDir, "keep.mp4"), "user file");

    const result = runCli(["-o", outDir, url], { env: { ...env, LUOPIAN_TEST_MODE: "exit" } });
    assert.equal(result.status, 1);
    assert.deepEqual(readdirSync(outDir).sort(), [name("resume", "d"), live, "keep.mp4"].sort());
  },
);

test("CLI checks each format's streams and allows MP4 sources without audio", (t) => {
  const expected = {
    mp4: ["-map", "0:V:0", "-map", "0:a:0?"],
    "mp4-silent": ["-map", "0:V:0", "-map", "0:a?"],
    mp3: ["-map", "0:a:0"],
  };
  for (const [format, maps] of Object.entries(expected)) {
    const { argsFile, env, outDir } = fixture(t);
    const result = runCli(["-f", format, "-o", outDir, url], { env });
    assert.equal(result.status, 0, result.stderr);
    const args = JSON.parse(readFileSync(argsFile + ".ffmpeg", "utf8"));
    const used = args.flatMap((arg, index) => (arg === "-map" ? ["-map", args[index + 1]] : []));
    assert.deepEqual(used, maps, format);
  }
});

test("doctor names only the required tools that are missing", (t) => {
  const { env } = fixture(t);
  const result = runCli(["doctor"], {
    env: { ...env, LUOPIAN_CURL: path.join(tmpdir(), "luopian-missing-curl") },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /yt-dlp test version/);
  assert.match(result.stdout, /ffmpeg test version/);
  assert.match(result.stderr, /Install or update curl, then run luopian doctor again/);
  assert.doesNotMatch(result.stderr, /yt-dlp and ffmpeg/);
});

test("CLI reports live, upcoming and post-live streams clearly in Chinese and English", (t) => {
  for (const [mode, lang, expected] of [
    ["live", "zh", /正在进行的直播/],
    ["live", "en", /Live streams cannot be downloaded/i],
    ["upcoming", "zh", /直播尚未开播/],
    ["upcoming", "en", /not started yet/i],
    ["post-live", "zh", /回放处理中，请稍后重试/],
    ["post-live", "en", /replay is still processing/i],
  ]) {
    const { env, outDir } = fixture(t);
    const result = runCli(["-o", outDir, url], {
      env: { ...env, LUOPIAN_LANG: lang, LUOPIAN_TEST_MODE: mode },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.deepEqual(readdirSync(outDir), []);
  }
  for (const [mode, lang, expected] of [
    ["early-upcoming", "zh", /直播尚未开播/],
    ["early-upcoming", "en", /not started yet/i],
    ["early-live", "zh", /正在进行的直播/],
    ["early-live", "en", /Live streams cannot be downloaded/i],
  ]) {
    const { env, outDir } = fixture(t);
    const result = runCli(["-o", outDir, url], {
      env: { ...env, LUOPIAN_LANG: lang, LUOPIAN_TEST_MODE: mode },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /退出码|exit code/i);
    assert.deepEqual(readdirSync(outDir), []);
  }
});

test("CLI allows replays and missing live metadata, and keeps empty or Bilibili-filtered exits distinct", (t) => {
  for (const mode of ["was-live", "missing-live"]) {
    const { env, outDir } = fixture(t);
    const result = runCli(["-o", outDir, url], {
      env: { ...env, LUOPIAN_TEST_MODE: mode },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(outDir), ["example.mp4"]);
  }

  for (const [target, mode] of [
    [url, "empty"],
    ["https://www.bilibili.com/video/BV1bK411W797?p=2", "bili-filtered"],
  ]) {
    const { argsFile, env, outDir } = fixture(t);
    const result = runCli(["-o", outDir, target], {
      env: { ...env, LUOPIAN_TEST_MODE: mode },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /complete file in the requested format/i);
    assert.doesNotMatch(result.stderr, /live|started yet|replay/i);
    assert.deepEqual(readdirSync(outDir), []);
    if (mode === "bili-filtered") {
      const args = JSON.parse(readFileSync(argsFile, "utf8"));
      assert.equal(args[args.indexOf("--break-match-filters") + 1], "!playlist_index");
    }
  }
});

test("CLI saves JPG covers with -f cover, normalizes .jpeg, and rejects missing covers or live videos", (t) => {
  const { argsFile, env, outDir } = fixture(t);
  const command = ["-f", "cover", "-q", "1080", "-o", outDir, url];
  const result = runCli(command, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(path.join(outDir, "example.jpg")));
  assert.deepEqual(readdirSync(outDir), ["example.jpg"]);

  const args = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.ok(args.includes("--skip-download"));
  assert.ok(args.includes("--ignore-no-formats-error"));
  assert.ok(args.includes("--write-thumbnail"));
  assert.equal(args[args.indexOf("--convert-thumbnails") + 1], "jpg");
  assert.equal(args[args.indexOf("--output") + 1], VIDEO_FILENAME);
  assert.equal(args.includes("--format"), false);
  const printIdx = args.indexOf("--print-to-file");
  assert.match(args[printIdx + 1], /^after_video:%\(thumbnails\.-1\.filepath\)j$/);

  const ffmpegArgs = JSON.parse(readFileSync(argsFile + ".ffmpeg", "utf8"));
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-f") + 1], "jpeg_pipe");
  assert.equal(ffmpegArgs[ffmpegArgs.indexOf("-c:v") + 1], "mjpeg");

  const jpegFixture = fixture(t);
  const normalized = runCli(["-f", "cover", "-o", jpegFixture.outDir, url], {
    env: { ...jpegFixture.env, LUOPIAN_TEST_MODE: "jpeg-cover" },
  });
  assert.equal(normalized.status, 0, normalized.stderr);
  assert.deepEqual(readdirSync(jpegFixture.outDir), ["example.jpg"]);

  const missingCoverEn = runCli(command, {
    env: { ...env, LUOPIAN_LANG: "en", LUOPIAN_TEST_MODE: "no-cover" },
  });
  assert.equal(missingCoverEn.status, 1);
  assert.match(missingCoverEn.stderr, /no cover image/i);

  const missingCoverZh = runCli(command, {
    env: { ...env, LUOPIAN_LANG: "zh", LUOPIAN_TEST_MODE: "no-cover" },
  });
  assert.equal(missingCoverZh.status, 1);
  assert.match(missingCoverZh.stderr, /没有可下载的封面/);

  const wrongFormat = runCli(command, {
    env: { ...env, LUOPIAN_TEST_MODE: "wrong-format" },
  });
  assert.equal(wrongFormat.status, 1);
  assert.match(wrongFormat.stderr, /complete file in the requested format/i);

  const liveCover = runCli(command, {
    env: { ...env, LUOPIAN_TEST_MODE: "live" },
  });
  assert.equal(liveCover.status, 1);
  assert.match(liveCover.stderr, /Live streams cannot be downloaded/i);
});
