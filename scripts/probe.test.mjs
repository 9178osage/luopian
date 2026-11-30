import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const privateVideo = "Priv0123456";
const slowVideo = "Slow0123456";
const stubbornVideo = "Stub0123456";
const liveVideo = "Live0123456";
const upcomingVideo = "Upcm0123456";
const postLiveVideo = "Post0123456";
const earlyUpcomingVideo = "EUpc0123456";
const earlyLiveVideo = "ELiv0123456";
const replayVideo = "Rply0123456";
const emptyVideo = "Empt0123456";
let root;
let marker;
let stubbornMarker;
let probeVideo;

// A Node script stands in for yt-dlp. The engine runs .mjs tools with Node,
// so this fixture also works on Windows.
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "luopian-probe-"));
  marker = path.join(root, "helper-survived");
  stubbornMarker = path.join(root, "stubborn-helper-survived");
  const tool = path.join(root, "fixture.mjs");
  await writeFile(
    tool,
    `import assert from "node:assert/strict";
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
if (args.length === 1) {
  console.log("2026.11.14");
  process.exit(0);
}
assert(args.includes("--simulate"));
assert(args.includes("--no-playlist"));
const url = new URL(args.at(-1));
const isBilibili = url.hostname === "www.bilibili.com";
assert.equal(args.includes("--remote-components"), !isBilibili);
if (url.searchParams.get("v") === "${privateVideo}") {
  console.error("WARNING: something else");
  console.error("ERROR: [youtube] ${privateVideo}: Private video. Sign in if you've been granted access");
  process.exit(1);
}
if (url.searchParams.get("v") === "${slowVideo}") {
  // yt-dlp starts helpers of its own. They must stop with the preview.
  spawn(process.execPath, ["-e", ${JSON.stringify(
    `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 1500)`,
  )}], { stdio: "ignore" });
  setInterval(() => {}, 1000);
} else if (url.searchParams.get("v") === "${stubbornVideo}") {
  // yt-dlp itself stops at once, but its helper ignores SIGTERM.
  spawn(process.execPath, ["-e", ${JSON.stringify(
    `process.on("SIGTERM", () => {}); setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(stubbornMarker)}, "x"), 1500)`,
  )}], { stdio: "ignore" });
  setInterval(() => {}, 1000);
} else if (url.searchParams.get("v") === "${liveVideo}") {
  console.log(JSON.stringify({ is_live: true, live_status: "is_live" }));
} else if (url.searchParams.get("v") === "${upcomingVideo}") {
  console.log(JSON.stringify({ is_live: false, live_status: "is_upcoming" }));
} else if (url.searchParams.get("v") === "${postLiveVideo}") {
  console.log(JSON.stringify({ is_live: false, live_status: "post_live" }));
} else if (url.searchParams.get("v") === "${earlyUpcomingVideo}") {
  console.error("ERROR: [youtube] ${earlyUpcomingVideo}: This live event will begin in 2 hours.");
  process.exit(1);
} else if (url.searchParams.get("v") === "${earlyLiveVideo}") {
  console.error("ERROR: [youtube] ${earlyLiveVideo}: Live stream recording is not available.");
  process.exit(1);
} else if (url.searchParams.get("v") === "${emptyVideo}") {
  // Simulates yt-dlp exiting 0 without printing anything.
} else {
  console.log(JSON.stringify(
    url.searchParams.get("v") === "${replayVideo}"
      ? { is_live: false, live_status: "was_live" }
      : {},
  ));
  console.log(JSON.stringify({
    title: "Preview title",
    thumbnail: isBilibili ? "http://i1.hdslb.com/cover.jpg" : "http://127.0.0.1/secret.jpg",
    duration: 61.25,
    height: 1080,
    vcodec: "avc1",
  }));
  console.log(JSON.stringify([
    {height: 720, vcodec: "avc1"},
    {height: 1080, vcodec: "avc1"},
    {height: 2160, vcodec: "none"},
    {height: 1500, vcodec: "mjpeg", protocol: "mhtml"},
  ]));
}
`,
  );
  Object.assign(process.env, { LUOPIAN_YTDLP: tool, LUOPIAN_FFMPEG: tool, LUOPIAN_DESKTOP: "1" });
  ({ probeVideo } = await import("../src/lib/downloader/probe.server.ts"));
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("previews metadata without downloading media and preserves the selected Bilibili part", async (t) => {
  const direct = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  const fetched = t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.hostname === "b23.tv") {
      assert.equal(options.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: direct } });
    }
    assert.equal(url.href, "https://api.bilibili.com/x/player/pagelist?bvid=BV1xx411c7mD");
    assert.equal(options.redirect, "error");
    return Response.json({
      code: 0,
      data: [{ page: 2, part: "Second" }, { page: 0 }, { page: 1, part: "First" }],
    });
  });
  assert.deepEqual(await probeVideo("https://b23.tv/part2", "en"), {
    url: direct,
    title: "Preview title",
    thumbnail: "https://i1.hdslb.com/cover.jpg",
    duration: 61.25,
    maxHeight: 1080,
    heights: [1080, 720],
    parts: [
      { number: 1, title: "First" },
      { number: 2, title: "Second" },
    ],
    selectedPart: 2,
  });
  const youtube = await probeVideo("https://youtu.be/jNQXAC9IVRw", "en");
  assert.equal(youtube.thumbnail, null);
  assert.equal(youtube.selectedPart, null);
  assert.deepEqual(youtube.parts, []);
  await assert.rejects(probeVideo("http://127.0.0.1/private", "en"), { status: 400 });
  assert.equal(fetched.mock.callCount(), 2);
});

test("a failed preview explains the downloader's error", async () => {
  await assert.rejects(probeVideo(`https://youtu.be/${privateVideo}`, "en"), {
    status: 502,
    message: /requires sign-in or verification/,
  });
  await assert.rejects(probeVideo(`https://youtu.be/${privateVideo}`, "zh"), {
    message: /需要登录或验证/,
  });
});

test("closing a preview stops the helpers yt-dlp started", { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const pending = probeVideo(`https://youtu.be/${slowVideo}`, "en", controller.signal);
  await sleep(400);
  controller.abort();
  await assert.rejects(pending, { status: 504 });
  await sleep(2000);
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("a helper that ignores SIGTERM is killed after yt-dlp exits", { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const pending = probeVideo(`https://youtu.be/${stubbornVideo}`, "en", controller.signal);
  await sleep(400);
  controller.abort();
  await assert.rejects(pending, { status: 504 });
  await sleep(2000);
  await assert.rejects(access(stubbornMarker), { code: "ENOENT" });
});

test("preview rejects live states with specific messages while allowing replays", async () => {
  for (const [id, lang, expected] of [
    [liveVideo, "zh", /正在进行的直播/],
    [upcomingVideo, "en", /not started yet/i],
    [postLiveVideo, "zh", /回放处理中，请稍后重试/],
    [earlyUpcomingVideo, "zh", /直播尚未开播/],
    [earlyLiveVideo, "en", /Live streams cannot be downloaded/i],
  ]) {
    await assert.rejects(probeVideo(`https://youtu.be/${id}`, lang), {
      status: 422,
      message: expected,
    });
  }
  const replay = await probeVideo(`https://youtu.be/${replayVideo}`, "en");
  assert.equal(replay.title, "Preview title");
  await assert.rejects(probeVideo(`https://youtu.be/${emptyVideo}`, "en"), {
    status: 502,
    message: /Couldn’t preview this video/,
  });
});
