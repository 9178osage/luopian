import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveTools } from "../cli/tools.mjs";
import {
  classifyVerifyFailure,
  isVideoScratch,
  LIVE_MATCH_FILTER,
  LIVE_PRINT_TEMPLATE,
  parseLiveState,
  verifyArgs,
} from "../shared/video.mjs";

const { ffmpeg, ytdlp } = resolveTools();
const ffmpegMissing = spawnSync(ffmpeg, ["-version"]).status !== 0;
const ytdlpMissing =
  spawnSync(ytdlp, ["--ignore-config", "--no-plugin-dirs", "--version"]).status !== 0;

function run(args) {
  return spawnSync(ffmpeg, args, { encoding: "utf8", timeout: 20000 });
}

test(
  "the finished-file check accepts silent MP4 and rejects a cut-off file",
  { skip: ffmpegMissing ? "ffmpeg is not installed" : false },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-verify-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const video = path.join(directory, "video only.mp4");
    const withAudio = path.join(directory, "with audio.mp4");
    const source = ["-f", "lavfi", "-i", "testsrc=duration=1:size=64x64:rate=10"];
    const tone = ["-f", "lavfi", "-i", "sine=duration=1"];
    const encode = ["-c:v", "mpeg4", "-pix_fmt", "yuv420p"];
    assert.equal(run(["-v", "error", "-y", ...source, ...encode, video]).status, 0);
    assert.equal(
      run(["-v", "error", "-y", ...source, ...tone, ...encode, "-c:a", "aac", withAudio]).status,
      0,
    );

    // A video uploaded without sound is still a complete MP4 with audio requested.
    assert.equal(run(verifyArgs(video, "mp4")).status, 0);
    assert.equal(run(verifyArgs(video, "mp4-silent")).status, 0);
    assert.equal(run(verifyArgs(withAudio, "mp4")).status, 0);
    const unexpectedAudio = run(verifyArgs(withAudio, "mp4-silent"));
    assert.notEqual(unexpectedAudio.status, 0);
    assert.equal(classifyVerifyFailure(unexpectedAudio.stderr), "corrupt");
    assert.notEqual(run(verifyArgs(video, "mp3")).status, 0);

    // An unmerged format stream also passes FFmpeg, so recovery relies on scratch naming.
    const stream = path.join(directory, "clip [id].f137.mp4");
    await copyFile(video, stream);
    assert.equal(run(verifyArgs(stream, "mp4")).status, 0);
    assert.equal(isVideoScratch(path.basename(stream)), true);

    const bytes = await readFile(withAudio);
    const truncated = path.join(directory, "truncated.mp4");
    await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const truncatedResult = run(verifyArgs(truncated, "mp4"));
    assert.notEqual(truncatedResult.status, 0);
    assert.equal(classifyVerifyFailure(truncatedResult.stderr), "corrupt");

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const unreadable = path.join(directory, "unreadable.mp4");
      await copyFile(withAudio, unreadable);
      await chmod(unreadable, 0o000);
      t.after(() => chmod(unreadable, 0o600).catch(() => undefined));
      const permissionResult = run(verifyArgs(unreadable, "mp4"));
      assert.notEqual(permissionResult.status, 0);
      assert.equal(classifyVerifyFailure(permissionResult.stderr), "unavailable");
    }

    // An MP3 cut on a frame boundary passes raw decoding, so atomic publish is required.
    const fullMp3 = path.join(directory, "full.mp3");
    if (run(["-v", "error", "-y", ...tone, "-c:a", "libmp3lame", fullMp3]).status === 0) {
      const mp3Bytes = await readFile(fullMp3);
      const truncatedMp3 = path.join(directory, "truncated.mp3");
      await writeFile(truncatedMp3, mp3Bytes.subarray(0, Math.floor(mp3Bytes.length / 2)));
      assert.equal(run(verifyArgs(truncatedMp3, "mp3")).status, 0);
    }

    const cover = path.join(directory, "cover.jpg");
    const literalPercentCover = path.join(directory, "cover %02d.jpg");
    assert.equal(
      run(["-v", "error", "-y", ...source, "-frames:v", "1", "-f", "image2", cover]).status,
      0,
    );
    await copyFile(cover, literalPercentCover);
    assert.equal(run(verifyArgs(cover, "cover")).status, 0);
    assert.equal(run(verifyArgs(literalPercentCover, "cover")).status, 0);

    const jpgBytes = await readFile(cover);
    const truncatedCover = path.join(directory, "truncated.jpg");
    await writeFile(truncatedCover, jpgBytes.subarray(0, Math.floor(jpgBytes.length / 2)));
    const truncatedCoverResult = run(verifyArgs(truncatedCover, "cover"));
    assert.notEqual(truncatedCoverResult.status, 0);
    assert.equal(classifyVerifyFailure(truncatedCoverResult.stderr), "corrupt");

    const pngAsCover = path.join(directory, "disguised-png.png");
    const misnamedCover = path.join(directory, "misnamed.jpg");
    assert.equal(run(["-v", "error", "-y", ...source, "-frames:v", "1", pngAsCover]).status, 0);
    await copyFile(pngAsCover, misnamedCover);
    const misnamedResult = run(verifyArgs(misnamedCover, "cover"));
    assert.notEqual(misnamedResult.status, 0);
    assert.equal(classifyVerifyFailure(misnamedResult.stderr), "corrupt");
  },
);

test(
  "yt-dlp filters live, upcoming and post-live streams while keeping replays and entries without live fields",
  { skip: ytdlpMissing ? "yt-dlp is not installed" : false },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-live-filter-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const cases = [
      ["live", { is_live: true, live_status: "is_live" }, "live"],
      ["live-flag-only", { is_live: true }, "live"],
      ["upcoming", { is_live: false, live_status: "is_upcoming" }, "upcoming"],
      ["post-live", { is_live: false, live_status: "post_live" }, "post_live"],
      ["was-live", { is_live: false, live_status: "was_live" }, null],
      ["not-live", { is_live: false, live_status: "not_live" }, null],
      ["missing-live-fields", {}, null],
    ];
    for (const [name, fields, expectedState] of cases) {
      const infoPath = path.join(directory, `${name}.info.json`);
      await writeFile(
        infoPath,
        JSON.stringify({
          id: name,
          title: name,
          ext: "mp4",
          url: "https://example.com/video.mp4",
          ...fields,
        }),
      );
      const result = spawnSync(
        ytdlp,
        [
          "--ignore-config",
          "--no-plugin-dirs",
          "--simulate",
          "--match-filter",
          LIVE_MATCH_FILTER,
          "--print",
          `pre_process:luopian-live:${LIVE_PRINT_TEMPLATE}`,
          "--print",
          "video:passed:%(id)s",
          "--load-info-json",
          infoPath,
        ],
        { encoding: "utf8", timeout: 15000 },
      );
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
      const liveLine = lines.find((line) => line.startsWith("luopian-live:"));
      assert.ok(liveLine, `${name}: missing pre_process line in ${result.stdout}`);
      assert.equal(parseLiveState(liveLine.slice("luopian-live:".length)), expectedState, name);
      assert.equal(lines.includes(`passed:${name}`), expectedState === null, name);
    }
  },
);
