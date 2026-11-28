import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveTools } from "../cli/tools.mjs";
import { verifyArgs } from "../shared/video.mjs";

const { ffmpeg } = resolveTools();
const ffmpegMissing = spawnSync(ffmpeg, ["-version"]).status !== 0;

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
    assert.notEqual(run(verifyArgs(video, "mp3")).status, 0);

    const bytes = await readFile(withAudio);
    const truncated = path.join(directory, "truncated.mp4");
    await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    assert.notEqual(run(verifyArgs(truncated, "mp4")).status, 0);
  },
);
