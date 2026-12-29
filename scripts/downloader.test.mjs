import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { LIVE_MATCH_FILTER } from "../shared/video.mjs";
import { waitForProcessExit } from "../shared/process-lifetime.mjs";
import { guardStudioMutation, readDownloadRequest } from "../src/lib/downloader/request-guard.ts";

const exec = promisify(execFile);
const engineUrl = new URL("../src/lib/downloader/engine.server.ts", import.meta.url).href;
const good = "AbCdEf01234";
const failure = "Fail0123456";
const geoBlockedVideo = "Geo01234567";
const ambiguous = "Ambi0123456";
const hanging = "Wait0123456";
const largeVideo = "Large012345";
const diskError = "Disk0123456";
const interrupted = "Part0123456";
const audioVideo = "Aud01234567";
const silentVideo = "Sil01234567";
const coverVideo = "Cov01234567";
const jpegCoverVideo = "JpgE0123456";
const noCoverVideo = "NoCv0123456";
const badCoverVideo = "BadCv012345";
const wrongOutput = "Wrong012345";
const cutMerge = "Merge012345";
const cutOff = "CutOff01234";
const lockedScratchResume = "Lock0123456";
const liveVideo = "Live0123456";
const upcomingVideo = "Upcm0123456";
const postLiveVideo = "Post0123456";
const earlyUpcomingVideo = "EUpc0123456";
const earlyLiveVideo = "ELiv0123456";
const replayVideo = "Rply0123456";
const missingLiveVideo = "Miss0123456";
const emptyExitVideo = "Empt0123456";
const biliId = "BV1xx411c7mD";
const biliPart = `https://www.bilibili.com/video/${biliId}?p=2`;
const biliHanging = `https://www.bilibili.com/video/${biliId}?p=3`;
const biliPlaylist = `https://www.bilibili.com/video/${biliId}?p=4`;
const largeBytes = 2 * 1024 ** 3 + 1;
const ampleDisk = { bavail: 1_000_000n, bsize: 4096n };
const lowDisk = { bavail: 100_000n, bsize: 4096n };
const video = (id) => `https://www.youtube.com/watch?v=${id}`;
const input = (id) => ({ url: video(id), quality: "best", lang: "en" });
const jobManifest = ".luopian-job.json";

let engine;
let temp;
let root;
let unknownDirs;
let expired;

// One Node script stands in for yt-dlp and FFmpeg. The engine runs .mjs tools
// with Node, so the same fixture works on Windows.
const fixture = `import { existsSync } from "node:fs";
import { appendFile, open, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
const args = process.argv.slice(2);
if (args.length === 1) {
  console.log("2026.11.14");
  process.exit(0);
}
if (args[0] === "-nostdin") {
  // The finished-file check: reject files the fixture wrote as cut off,
  // and classify permission or opaque failures distinctly.
  const input = args[args.indexOf("-i") + 1];
  await appendFile(path.join(path.dirname(process.argv[1]), "verified.log"), path.basename(input) + "\\n");
  let file;
  try {
    file = await open(input);
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      process.stderr.write("Error opening input: Permission denied\\n");
      process.exit(243);
    }
    throw error;
  }
  const { buffer } = await file.read({ buffer: Buffer.alloc(7), position: 0 });
  await file.close();
  const marker = buffer.toString();
  if (marker === "cut-off") {
    process.stderr.write("Invalid data found when processing input\\n");
    process.exit(1);
  }
  if (marker === "no-perm") {
    process.stderr.write("Error opening input: Permission denied\\n");
    process.exit(243);
  }
  if (marker === "opaque-") {
    process.exit(1);
  }
  process.exit(0);
}
if (!args.includes("--ignore-config") || !args.includes("--no-playlist")) {
  console.error("ERROR: Expected a single video");
  process.exit(6);
}
if (args[args.indexOf("--match-filter") + 1] !== ${JSON.stringify(LIVE_MATCH_FILTER)}) {
  console.error("ERROR: Expected live stream filter");
  process.exit(10);
}
const dir = args[args.indexOf("-P") + 1];
const url = new URL(args.at(-1));
if (url.hostname === "www.bilibili.com" && (![${JSON.stringify(biliPart)}, ${JSON.stringify(biliHanging)}, ${JSON.stringify(biliPlaylist)}].includes(url.href) || args.includes("--remote-components"))) {
  console.error("ERROR: Expected the original Bilibili part without YouTube-specific flags");
  process.exit(7);
}
const id = url.searchParams.get("v") ?? url.pathname.split("/").at(-1);
const audioFormat = args[args.indexOf("--audio-format") + 1];
const format = args[args.indexOf("--format") + 1];
const isCover = args.includes("--write-thumbnail");
if (id === "${audioVideo}" && (!args.includes("--extract-audio") || audioFormat !== "mp3")) {
  console.error("ERROR: Expected MP3 extraction arguments");
  process.exit(8);
}
if (id === "${silentVideo}" &&
  (!format.includes("height<=1080") || !args.some((arg) => arg.includes(":-an ")))) {
  console.error("ERROR: Expected capped video with no audio");
  process.exit(9);
}
if (isCover &&
  (!args.includes("--skip-download") ||
    !args.includes("--ignore-no-formats-error") ||
    args.includes("--format") ||
    args[args.indexOf("--convert-thumbnails") + 1] !== "jpg")) {
  console.error("ERROR: Expected cover extraction arguments");
  process.exit(11);
}
const extension =
  id === "${wrongOutput}"
    ? "webm"
    : isCover
      ? id === "${jpegCoverVideo}"
        ? "jpeg"
        : "jpg"
      : audioFormat === "mp3"
        ? "mp3"
        : "mp4";
const output = path.join(dir, "片段 [" + id + "]." + extension);
if (id === "${hanging}" || url.href === "${biliHanging}") {
  await writeFile(output + ".part", "partial");
  process.on("SIGTERM", () => setTimeout(() => process.exit(1), 180));
  console.log("luopian-progress:42%|4 MiB/s|00:01");
  setInterval(() => {}, 1000);
} else if (id === "${diskError}") {
  await writeFile(output + ".part", "partial");
  console.error("Error writing trailer: No space left on device");
  console.error("ERROR: Postprocessing failed");
  process.exitCode = 1;
} else if (id === "${cutMerge}") {
  // yt-dlp reports an existing file under the final name as already downloaded.
  const stream = path.join(dir, "片段 [" + id + "].f137.mp4");
  if (existsSync(output) && args.includes("--continue")) {
    console.log("luopian-file:" + JSON.stringify(output));
  } else if (existsSync(stream)) {
    await writeFile(output, "synthetic video");
    await rm(stream);
    console.log("luopian-file:" + JSON.stringify(output));
  } else {
    await writeFile(stream, "finished stream");
    await writeFile(output, "cut-off merge");
    console.error("ERROR: Postprocessing: Conversion failed!");
    process.exitCode = 1;
  }
} else if (id === "${lockedScratchResume}") {
  const stream = path.join(dir, "片段 [" + id + "].f137.mp4");
  if (existsSync(stream) && args.includes("--continue")) {
    await writeFile(output, "synthetic video");
    console.log("luopian-file:" + JSON.stringify(output));
  } else {
    await writeFile(stream, "finished stream");
    console.error("ERROR: Postprocessing: Conversion failed!");
    process.exitCode = 1;
  }
} else if (id === "${cutOff}") {
  await writeFile(output, "cut-off video");
  console.log("luopian-file:" + JSON.stringify(output));
} else if (id === "${interrupted}") {
  const partial = output + ".part";
  const checkpoint = await readFile(partial, "utf8").catch(() => null);
  if (checkpoint === "original bytes" && args.includes("--continue")) {
    await rename(partial, output);
    console.log("luopian-file:" + JSON.stringify(output));
  } else {
    await writeFile(partial, "original bytes");
    console.error("ERROR: Connection reset by peer");
    process.exitCode = 1;
  }
} else if (id === "${liveVideo}") {
  console.log('luopian-live:{"is_live":true,"live_status":"is_live"}');
} else if (id === "${upcomingVideo}") {
  console.log('luopian-live:{"is_live":false,"live_status":"is_upcoming"}');
} else if (id === "${postLiveVideo}") {
  console.log('luopian-live:{"is_live":false,"live_status":"post_live"}');
} else if (id === "${earlyUpcomingVideo}") {
  console.error("ERROR: [youtube] ${earlyUpcomingVideo}: This live event will begin in 2 hours.");
  process.exitCode = 1;
} else if (id === "${earlyLiveVideo}") {
  console.error("ERROR: [youtube] ${earlyLiveVideo}: Live stream recording is not available.");
  process.exitCode = 1;
} else if (id === "${geoBlockedVideo}") {
  console.error("ERROR: [youtube] ${geoBlockedVideo}: This video may be deleted or geo-restricted");
  process.exitCode = 1;
} else if (id === "${emptyExitVideo}" || url.href === "${biliPlaylist}") {
  // Simulates yt-dlp exiting 0 with no output (or breaking on Bilibili playlist items).
} else {
  if (id === "${replayVideo}") {
    console.log('luopian-live:{"is_live":false,"live_status":"was_live"}');
  } else if (id === "${missingLiveVideo}") {
    console.log("luopian-live:{}");
  }
  if (isCover && id === "${noCoverVideo}") {
    console.log("luopian-file:NA");
  } else {
    await writeFile(
      output,
      id === "${badCoverVideo}" ? "cut-off cover" : isCover ? "synthetic jpg" : "synthetic video",
    );
    if (id === "${largeVideo}") await truncate(output, ${largeBytes});
    if (!isCover) console.log("luopian-progress:55%|3 MiB/s|00:01");
    console.log("luopian-file:" + JSON.stringify(output));
  }
  if (id === "${failure}") {
    console.error("ERROR: Conversion failed");
    process.exitCode = 1;
  }
  if (id === "${ambiguous}") {
    const extra = path.join(dir, "extra.mp4");
    await writeFile(extra, "unexpected second file");
    console.log("luopian-file:" + JSON.stringify(extra));
  }
}
`;

before(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "luopian-downloader-test-"));
  root = path.join(temp, "jobs");
  await mkdir(root);
  const tool = path.join(temp, "fixture.mjs");
  await writeFile(tool, fixture, { mode: 0o700 });
  Object.assign(process.env, {
    LUOPIAN_ROOT: root,
    LUOPIAN_YTDLP: tool,
    LUOPIAN_FFMPEG: tool,
    LUOPIAN_DESKTOP: "1",
  });

  const old = new Date(Date.now() - 4 * 60 * 60 * 1000);
  unknownDirs = ["Keep these files", randomUUID(), randomUUID()].map((name) =>
    path.join(root, name),
  );
  for (const dir of unknownDirs) {
    await mkdir(dir);
    await writeFile(path.join(dir, "keep.txt"), "untouched");
    await utimes(dir, old, old);
  }
  await writeFile(path.join(unknownDirs.at(-1), jobManifest), '{"schema":0}');
  await utimes(unknownDirs.at(-1), old, old);

  const id = randomUUID();
  expired = path.join(root, id);
  await mkdir(expired);
  await writeFile(
    path.join(expired, jobManifest),
    JSON.stringify({
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: old.getTime(),
      view: {
        ...input(good),
        id,
        status: "done",
        percent: 100,
        speed: null,
        eta: null,
        filename: "Old.mp4",
        bytes: 1,
        error: null,
        startedAt: old.getTime() - 1000,
      },
    }),
  );
  engine = await import(engineUrl);
});

after(async () => {
  if (engine) await engine.shutdownDownloads();
  if (temp) await rm(temp, { recursive: true, force: true });
});

// Every engine test runs on Windows too, now that the fixture is a Node script,
// except the few that depend on POSIX signals or sparse files.
const portable = test;
const windows = process.platform === "win32";

function mockDisk(t, check) {
  const mocked = t.mock.method(fs, "statfs", check);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked;
}

async function waitFor(job, predicate) {
  const until = Date.now() + 5000;
  for (;;) {
    const snapshot = await engine.getJob(job.id);
    if (snapshot && predicate(snapshot)) return snapshot;
    if (Date.now() >= until)
      throw new Error(`Job never reached expected state: ${JSON.stringify(snapshot)}`);
    await sleep(25);
  }
}

portable("only owned and expired jobs are pruned", async () => {
  assert.deepEqual(await engine.listJobs(), []);
  await assert.rejects(access(expired), { code: "ENOENT" });
  for (const dir of unknownDirs) {
    assert.equal(await readFile(path.join(dir, "keep.txt"), "utf8"), "untouched");
  }
});

portable("server holds a single download slot through startup", async () => {
  const pending = engine.startJob(input(hanging));
  await assert.rejects(engine.startJob(input(good)), { status: 409 });
  const job = await pending;
  await waitFor(job, (item) => item.percent === 42);
  await engine.cancelJob(job.id);
  await waitFor(job, (item) => item.status === "canceled");
});

for (const stage of ["yt-dlp", "ffmpeg"]) {
  portable(
    `forced service exit stops ${stage} and its helper without a shutdown hook`,
    async (t) => {
      const directory = await mkdtemp(path.join(temp, "tool-owner-"));
      const marker = path.join(directory, "pids.json");
      const tool = path.join(directory, "hold.mjs");
      await writeFile(
        tool,
        `
      import { spawn } from "node:child_process";
      if (process.argv.length === 3) {
        console.log("test version");
        process.exit(0);
      }
      const helper = spawn(process.execPath, ["-e", ${JSON.stringify(`
        process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.ppid, process.pid]));
        setTimeout(() => {}, 12000);
      `)}], { stdio: "ignore" });
      helper.on("exit", () => process.exit(1));
    `,
      );
      const owner = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `const engine = await import(${JSON.stringify(engineUrl)});
       await engine.startJob(${JSON.stringify(input(good))});`,
        ],
        {
          env: {
            ...process.env,
            LUOPIAN_ROOT: path.join(directory, "jobs"),
            [stage === "yt-dlp" ? "LUOPIAN_YTDLP" : "LUOPIAN_FFMPEG"]: tool,
          },
          stdio: "ignore",
        },
      );
      t.after(() => {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      });
      const deadline = Date.now() + 6000;
      let pids;
      while (!pids) {
        const data = await readFile(marker, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (data) pids = JSON.parse(data);
        else if (Date.now() >= deadline) assert.fail(`${stage} helper did not start`);
        else await sleep(25);
      }
      assert.equal(owner.kill("SIGKILL"), true);
      assert.deepEqual(await Promise.all(pids.map(waitForProcessExit)), [true, true]);
    },
  );
}

test(
  "server holds a single download slot while a download is canceling",
  {
    // The fixture keeps the canceling window open by delaying its exit after SIGTERM.
    // taskkill /F on Windows ends it at once, so the window cannot be held there.
    skip: windows ? "needs a POSIX SIGTERM handler to hold the canceling window" : false,
  },
  async () => {
    const job = await engine.startJob(input(hanging));
    await waitFor(job, (item) => item.percent === 42);
    assert.equal((await engine.cancelJob(job.id)).status, "canceling");
    await assert.rejects(engine.startJob(input(good)), { status: 409 });
    await waitFor(job, (item) => item.status === "canceled");
    assert.equal((await engine.openJobFile(job.id)).status, 404);
  },
);

portable("batches wait in FIFO order and queued jobs can be canceled", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const active = await engine.startJob(input(hanging));
  await waitFor(active, (item) => item.percent === 42);
  const queued = await engine.enqueueJobs({
    urls: [video(hanging), video(failure), video(good)],
    quality: "hd1080",
    output: "mp4",
    lang: "en",
  });
  assert.deepEqual(
    queued.map((job) => job.status),
    ["queued", "queued", "queued"],
  );
  const [first, removed, last] = queued;
  await assert.rejects(engine.startJob(input(good)), { status: 409 });
  assert.equal((await engine.cancelJob(removed.id)).status, "canceled");
  assert.equal((await engine.openJobFile(removed.id)).status, 404);
  assert.equal((await engine.getJob(last.id)).status, "queued");
  const canceled = await readFile(path.join(root, removed.id, jobManifest), "utf8");
  assert.equal(JSON.parse(canceled).view.status, "canceled");

  await engine.cancelJob(active.id);
  await waitFor(first, (item) => item.percent === 42);
  assert.equal((await engine.getJob(active.id)).status, "canceled");
  assert.equal((await engine.getJob(last.id)).status, "queued");
  assert.equal((await engine.getJob(removed.id)).status, "canceled");
  await engine.cancelJob(first.id);
  assert.equal((await waitFor(last, (item) => item.status === "done")).quality, "hd1080");
});

portable("an invalid input leaves the whole batch unqueued", async () => {
  await engine.listJobs();
  const entries = (await fs.readdir(root)).sort();
  const batch = { output: "mp4", lang: "en" };
  await assert.rejects(engine.enqueueJobs({ ...batch, urls: [] }), { status: 400 });
  await assert.rejects(engine.enqueueJobs({ ...batch, urls: Array(21).fill(video(good)) }), {
    status: 400,
  });
  await assert.rejects(engine.enqueueJobs({ ...batch, urls: [video(good), "invalid"] }), {
    status: 400,
  });
  assert.deepEqual((await fs.readdir(root)).sort(), entries);
});

portable("an expired short link only fails its own queued attempt", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const short = "https://b23.tv/missing";
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () =>
    attempts++ === 0
      ? new Response(null, { status: 404 })
      : new Response(null, { status: 302, headers: { Location: biliPart } }),
  );
  const [first, next] = await engine.enqueueJobs({ urls: [short, video(good)], output: "mp4" });
  const failed = await waitFor(first, (item) => item.status === "error");
  assert.equal(failed.url, short);
  await waitFor(next, (item) => item.status === "done");
  const retry = await engine.retryJob(first.id, "en");
  assert.equal(retry.url, short);
  const completed = await waitFor(retry, (item) => item.status === "done");
  assert.equal(completed.url, biliPart);
});

portable("retry enqueues a new attempt with the original settings", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob({
    ...input(failure),
    output: "mp4-silent",
    quality: "hd1080",
  });
  await waitFor(job, (item) => item.status === "error");
  const blocker = await engine.startJob(input(hanging));
  await waitFor(blocker, (item) => item.percent === 42);
  const [retry, repeated] = await Promise.all([
    engine.retryJob(job.id, "en"),
    engine.retryJob(job.id, "en"),
  ]);
  assert.equal(repeated.id, retry.id);
  assert.equal(retry.retryOf, job.id);
  assert.notEqual(retry.id, job.id);
  assert.equal(retry.url, job.url);
  assert.equal(retry.output, job.output);
  assert.equal(retry.quality, job.quality);
  assert.equal(retry.status, "queued");
  assert.equal((await engine.getJob(job.id)).status, "error");
  const manifest = JSON.parse(await readFile(path.join(root, retry.id, jobManifest), "utf8"));
  assert.equal(manifest.view.retryOf, job.id);
  await engine.cancelJob(blocker.id);
  await waitFor(retry, (item) => item.status === "error");

  const success = await engine.startJob(input(good));
  await waitFor(success, (item) => item.status === "done");
  await assert.rejects(engine.retryJob(success.id, "en"), { status: 409 });
  assert.equal(await engine.retryJob(randomUUID(), "en"), null);
});

portable("a hot reload can reuse a queue without the newer scheduling fields", async () => {
  const code = `
    import assert from "node:assert/strict";
    const state = { jobs: new Map(), pending: null, active: null, loading: null, pruning: null };
    globalThis.__luopianVideo = state;
    const engine = await import(${JSON.stringify(engineUrl)});
    const [job] = await engine.enqueueJobs({ urls: [${JSON.stringify(video(good))}], lang: "en" });
    assert.equal(globalThis.__luopianVideo, state);
    assert.ok(job.id);
    assert.equal(state.nextQueueOrder, 2);
    await engine.shutdownDownloads();
  `;
  await exec(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
    env: { ...process.env, LUOPIAN_ROOT: path.join(temp, "previous-store") },
    timeout: 10000,
  });
});

portable("graceful shutdown saves waiting tasks and a new process resumes in order", async () => {
  const options = {
    env: { ...process.env, LUOPIAN_ROOT: path.join(temp, "persistent-queue") },
    timeout: 15000,
  };
  const node = ["--experimental-strip-types", "--input-type=module", "-e"];
  const { stdout } = await exec(
    process.execPath,
    [
      ...node,
      `const engine = await import(${JSON.stringify(engineUrl)});
      const active = await engine.startJob(${JSON.stringify(input(hanging))});
      const waiting = await engine.enqueueJobs({
        urls: ${JSON.stringify([video(hanging), video(good)])},
        output: "mp4",
        lang: "en",
      });
      await engine.shutdownDownloads();
      console.log(JSON.stringify({ active, waiting }));`,
    ],
    options,
  );
  const { active, waiting } = JSON.parse(stdout);
  for (const job of waiting) {
    const saved = await readFile(path.join(options.env.LUOPIAN_ROOT, job.id, jobManifest), "utf8");
    assert.equal(JSON.parse(saved).view.status, "queued");
  }
  const restored = await exec(
    process.execPath,
    [
      ...node,
      `import assert from "node:assert/strict";
      import { setTimeout } from "node:timers/promises";
      const engine = await import(${JSON.stringify(engineUrl)});
      const [first, last] = ${JSON.stringify(waiting.map((job) => job.id))};
      async function waitFor(id, predicate) {
        const end = Date.now() + 5000;
        while (Date.now() < end) {
          const job = await engine.getJob(id);
          if (job && predicate(job)) return job;
          await setTimeout(25);
        }
        assert.fail("Job did not resume: " + id);
      }
      try {
        const jobs = await engine.listJobs();
        assert.equal(jobs.find((job) => job.id === "${active.id}").status, "error");
        await waitFor(first, (job) => job.percent === 42);
        assert.equal((await engine.getJob(last)).status, "queued");
        await engine.cancelJob(first);
        await waitFor(last, (job) => job.status === "done");
        console.log("resumed");
      } finally {
        await engine.shutdownDownloads();
      }`,
    ],
    options,
  );
  assert.equal(restored.stdout.trim(), "resumed");
});

portable(
  "desktop checks its staging volume for free space before starting a download",
  async (t) => {
    const entries = (await fs.readdir(root)).sort();
    const check = mockDisk(t, async () => lowDisk);
    await assert.rejects(engine.startJob(input(good)), {
      status: 507,
      message: /low on free space/,
    });
    assert.equal(check.mock.callCount(), 1);
    assert.equal(path.basename(check.mock.calls[0].arguments[0]), "files");
    assert.deepEqual((await fs.readdir(root)).sort(), entries);
  },
);

portable("desktop stops and clears a download when free space drops", async (t) => {
  const volumes = [ampleDisk, lowDisk];
  mockDisk(t, async () => volumes.shift() ?? lowDisk);
  const job = await engine.startJob(input(hanging));
  await waitFor(job, (item) => item.percent === 42);
  const failed = await waitFor(job, (item) => item.status === "error");
  assert.match(failed.error, /low on free space/);
  await assert.rejects(access(path.join(root, job.id, "files")), { code: "ENOENT" });
  assert.equal((await engine.openJobFile(job.id)).status, 404);
});

test(
  "a desktop file over 2 GiB can be saved when the volume has free space",
  {
    // NTFS does not make sparse files with truncate, so this would write 2 GiB.
    skip: windows ? "needs sparse files" : false,
  },
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const job = await engine.startJob(input(largeVideo));
    const completed = await waitFor(job, (item) => item.status !== "running");
    assert.equal(completed.status, "done");
    assert.equal(completed.bytes, largeBytes);
    const response = await engine.openJobFile(job.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(largeBytes));
    await response.body.cancel();
  },
);

portable("desktop preserves the disk write error when postprocessing also fails", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob(input(diskError));
  const failed = await waitFor(job, (item) => item.status === "error");
  assert.match(failed.error, /low on free space/);
  await assert.rejects(access(path.join(root, job.id, "files")), { code: "ENOENT" });
});

portable("an unsuccessful downloader exit never publishes a leftover file", async () => {
  const job = await engine.startJob(input(failure));
  const failed = await waitFor(job, (item) => item.status === "error");
  assert.equal(failed.error, "Conversion failed");
  assert.equal(failed.filename, null);
  assert.equal((await engine.openJobFile(job.id)).status, 404);
});

portable("ambiguous output fails even when the downloader exits successfully", async () => {
  const job = await engine.startJob(input(ambiguous));
  const failed = await waitFor(job, (item) => item.status === "error");
  assert.match(failed.error, /complete file/);
  assert.equal(failed.filename, null);
});

portable("one complete video is streamed and can be restored by a fresh process", async () => {
  const job = await engine.startJob(input(good));
  const completed = await waitFor(job, (item) => item.status === "done");
  assert.equal(completed.output, "mp4");
  assert.equal(completed.filename, `片段 [${good}].mp4`);
  assert.equal(completed.bytes, Buffer.byteLength("synthetic video"));
  const response = await engine.openJobFile(job.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.match(response.headers.get("content-disposition"), /filename\*=UTF-8''%E7%89%87/);
  assert.equal(await response.text(), "synthetic video");

  const { stdout } = await exec(process.execPath, [
    "--experimental-strip-types",
    "--input-type=module",
    "-e",
    `const { listJobs } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await listJobs()));`,
  ]);
  assert.deepEqual(
    JSON.parse(stdout).find((item) => item.id === job.id),
    completed,
  );

  await rm(path.join(root, job.id, "files", completed.filename));
  const unavailable = (await engine.listJobs()).find((item) => item.id === job.id);
  assert.equal(unavailable.status, "error");
  assert.equal(unavailable.filename, null);
  assert.match(unavailable.error, /expired or could not be read/);
  assert.equal((await engine.openJobFile(job.id)).status, 404);
});

portable(
  "MP3 extraction can be started without video quality and is served as audio",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const job = await engine.startJob({ url: video(audioVideo), output: "mp3", lang: "en" });
    const completed = await waitFor(job, (item) => item.status !== "running");
    assert.equal(completed.status, "done", completed.error);
    assert.equal(completed.output, "mp3");
    assert.match(completed.filename, /\.mp3$/);

    const response = await engine.openJobFile(job.id);
    assert.equal(response.headers.get("content-type"), "audio/mpeg");
    assert.match(response.headers.get("content-disposition"), /\.mp3/);
    assert.equal(await response.text(), "synthetic video");

    const { stdout } = await exec(process.execPath, [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `const { getJob } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await getJob(${JSON.stringify(job.id)})));`,
    ]);
    assert.deepEqual(JSON.parse(stdout), completed);
  },
);

portable("silent MP4 forwards the quality and audio removal arguments", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob({
    ...input(silentVideo),
    output: "mp4-silent",
    quality: "hd1080",
  });
  const completed = await waitFor(job, (item) => item.status !== "running");
  assert.equal(completed.status, "done", completed.error);
  assert.equal(completed.output, "mp4-silent");
  assert.equal(completed.quality, "hd1080");
  assert.match(completed.filename, /\.mp4$/);
});

portable("new jobs reject unexpected containers and invalid formats", async (t) => {
  await assert.rejects(engine.startJob({ ...input(good), output: "webm" }), { status: 400 });
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob(input(wrongOutput));
  const failed = await waitFor(job, (item) => item.status !== "running");
  assert.equal(failed.status, "error");
  assert.match(failed.error, /selected format/);
  assert.equal((await engine.openJobFile(job.id)).status, 404);
  // A file with the wrong container is rejected before FFmpeg is started on it.
  const verified = await readFile(path.join(temp, "verified.log"), "utf8").catch(() => "");
  assert.doesNotMatch(verified, new RegExp(wrongOutput));
});

portable(
  "existing WebM and MKV downloads remain available without a saved output mode",
  async () => {
    const previousRoot = path.join(temp, "previous-jobs");
    const oldJobIds = [];
    for (const extension of ["webm", "mkv"]) {
      const id = randomUUID();
      oldJobIds.push(id);
      const jobDir = path.join(previousRoot, id);
      const files = path.join(jobDir, "files");
      const filename = `Old.${extension}`;
      const now = Date.now();
      await mkdir(files, { recursive: true });
      await writeFile(path.join(files, filename), "old video");
      await writeFile(
        path.join(jobDir, jobManifest),
        JSON.stringify({
          schema: 1,
          ownerPid: process.pid,
          locale: "en",
          finishedAt: now,
          view: {
            ...input(good),
            id,
            status: "done",
            percent: 100,
            speed: null,
            eta: null,
            filename,
            bytes: 9,
            error: null,
            startedAt: now,
          },
        }),
      );
    }
    const { stdout } = await exec(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `const { openJobFile } = await import(${JSON.stringify(engineUrl)});
    for (const id of ${JSON.stringify(oldJobIds)}) {
      const response = await openJobFile(id);
      console.log(JSON.stringify([response.status, response.headers.get("content-type"), await response.text()]));
    }`,
      ],
      { env: { ...process.env, LUOPIAN_ROOT: previousRoot } },
    );
    assert.deepEqual(
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [
        [200, "video/webm", "old video"],
        [200, "video/x-matroska", "old video"],
      ],
    );
  },
);

portable("a Bilibili video keeps the selected part through download and restore", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob({ ...input(good), url: `${biliPart}&spm_id_from=sharing` });
  const completed = await waitFor(job, (item) => item.status !== "running");
  assert.equal(completed.status, "done", completed.error);
  assert.equal(completed.url, biliPart);
  const response = await engine.openJobFile(job.id);
  assert.equal(await response.text(), "synthetic video");

  const { stdout } = await exec(process.execPath, [
    "--experimental-strip-types",
    "--input-type=module",
    "-e",
    `const { getJob } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await getJob(${JSON.stringify(job.id)})));`,
  ]);
  assert.deepEqual(JSON.parse(stdout), completed);
});

portable(
  "a short link holds the download slot and the job stores the direct Bilibili URL",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const shortUrl = "https://b23.tv/fake123";
    const redirect = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", () => redirect.promise);
    const pending = engine.startJob({ ...input(good), url: shortUrl });
    try {
      await assert.rejects(engine.startJob(input(good)), { status: 409 });
    } finally {
      redirect.resolve(new Response(null, { status: 302, headers: { Location: biliPart } }));
    }
    const job = await pending;
    assert.equal(job.url, biliPart);
    const completed = await waitFor(job, (item) => item.status !== "running");
    assert.equal(completed.status, "done", completed.error);
  },
);

portable("an unresolvable short link leaves no staged files or job", async (t) => {
  await engine.listJobs();
  const entries = (await fs.readdir(root)).sort();
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await assert.rejects(engine.startJob({ ...input(good), url: "https://b23.tv/missing" }), {
    status: 422,
    message: /Bilibili short link/,
  });
  assert.deepEqual((await fs.readdir(root)).sort(), entries);
});

portable("retry resumes a video from its original working directory", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const started = await engine.startJob(input(interrupted));
  const failed = await waitFor(started, (job) => job.status === "error");
  assert.equal(failed.resumable, true);
  assert.equal((await engine.openJobFile(started.id)).status, 404);
  const retried = await engine.retryJob(started.id, "en");
  assert.equal(retried.id, started.id);
  await assert.rejects(engine.retryJob(started.id, "en"), { status: 409 });
  const done = await waitFor(retried, (job) => job.status === "done");
  assert.equal(done.resumable, undefined);
  assert.equal(await (await engine.openJobFile(done.id)).text(), "original bytes");
});

portable("restart keeps a usable checkpoint from an interrupted task", async () => {
  const { stdout: pid } = await exec(process.execPath, ["-p", "process.pid"]);
  const id = randomUUID();
  const directory = path.join(root, id);
  const files = path.join(directory, "files");
  await mkdir(files, { recursive: true });
  await writeFile(path.join(files, "partial.mp4.part"), "partial");
  await writeFile(
    path.join(directory, jobManifest),
    JSON.stringify({
      schema: 1,
      ownerPid: Number(pid),
      locale: "en",
      finishedAt: null,
      view: {
        ...input(good),
        id,
        status: "running",
        percent: 42,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now(),
      },
    }),
  );
  const { stdout } = await exec(process.execPath, [
    "--experimental-strip-types",
    "--input-type=module",
    "-e",
    `const { listJobs } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await listJobs()));`,
  ]);
  const recovered = JSON.parse(stdout).find((item) => item.id === id);
  assert.equal(recovered.status, "error");
  assert.match(recovered.error, /interrupted/);
  assert.equal(recovered.resumable, true);
  assert.equal(await readFile(path.join(files, "partial.mp4.part"), "utf8"), "partial");
  assert.equal(
    await readFile(path.join(directory, jobManifest), "utf8").then(
      (data) => JSON.parse(data).view.status,
    ),
    "error",
  );
});

test("mutations accept the same browser origin and bound JSON request bodies", async () => {
  const url = "http://127.0.0.1:8080/api/jobs?lang=en";
  const headers = { "content-type": "application/json", origin: "http://127.0.0.1:8080" };
  const request = new Request(url, { method: "POST", headers, body: '{"quality":"best"}' });
  assert.equal(guardStudioMutation(request), null);
  assert.deepEqual(await readDownloadRequest(request), { quality: "best" });

  const other = new Request(url, {
    method: "POST",
    headers: { ...headers, origin: "http://127.0.0.1:8081" },
  });
  assert.equal(guardStudioMutation(other).status, 403);

  const large = new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ url: "a".repeat(100_000) }),
  });
  assert.equal((await readDownloadRequest(large)).status, 413);
});

test("request bodies report empty, malformed and unreadable input separately", async () => {
  const url = "http://127.0.0.1:8080/api/jobs?lang=en";
  const headers = { "content-type": "application/json" };
  const read = async (body, init = {}) => {
    const response = await readDownloadRequest(
      new Request(url, { method: "POST", headers, body, ...init }),
    );
    assert.ok(response instanceof Response);
    return [response.status, (await response.json()).error];
  };
  assert.deepEqual(await read(undefined), [400, "The request body is empty."]);
  assert.deepEqual(await read("  "), [400, "The request body is empty."]);
  for (const body of ['{"url":', "[1]", "null", '"text"']) {
    assert.deepEqual(await read(body), [400, "The request body is not a valid JSON object."]);
  }
  const broken = new ReadableStream({
    pull(controller) {
      controller.error(new Error("connection reset"));
    },
  });
  assert.deepEqual(await read(broken, { duplex: "half" }), [
    400,
    "The request body could not be read. Try again.",
  ]);
});

portable("a canceled queued job never starts when its manifest cannot be saved", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const active = await engine.startJob(input(hanging));
  await waitFor(active, (item) => item.percent === 42);
  const [queued] = await engine.enqueueJobs({ urls: [video(good)], lang: "en" });
  const rename = fs.rename;
  const failing = t.mock.method(fs, "rename", async (from, to) => {
    if (to === path.join(root, queued.id, jobManifest)) {
      throw Object.assign(new Error("I/O error"), { code: "EIO" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    failing.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal((await engine.cancelJob(queued.id)).status, "canceled");
  failing.mock.restore();
  syncBuiltinESMExports();
  // A restart must not find the job queued on disk either.
  await assert.rejects(access(path.join(root, queued.id)), { code: "ENOENT" });

  await engine.cancelJob(active.id);
  await waitFor(active, (item) => item.status === "canceled");
  await sleep(300);
  assert.equal((await engine.getJob(queued.id)).status, "canceled");
  assert.ok((await engine.listJobs()).every((job) => job.status !== "running"));
});

function restoreIn(directory, script) {
  return exec(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    { env: { ...process.env, LUOPIAN_ROOT: directory }, timeout: 15000 },
  );
}

async function saveManifest(directory, id, saved) {
  await mkdir(path.join(directory, id), { recursive: true });
  await writeFile(path.join(directory, id, jobManifest), JSON.stringify(saved));
}

async function seedFinishedJobs(directory, ids, now, status = "error") {
  const done = status === "done";
  for (const id of ids) {
    await saveManifest(directory, id, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: now,
      view: {
        ...input(good),
        id,
        status,
        startedAt: now - 1000,
        error: done ? null : "Failed",
        percent: done ? 100 : null,
        speed: null,
        eta: null,
        filename: done ? "test.mp4" : null,
        bytes: done ? 4 : null,
      },
    });
    if (done) {
      await mkdir(path.join(directory, id, "files"));
      await writeFile(path.join(directory, id, "files", "test.mp4"), "test");
    }
  }
}

portable(
  "unreadable manifests retry on backoff or foreground refresh without reloading healthy jobs",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-read-"));
    const [healthy, delayed, locked] = [randomUUID(), randomUUID(), randomUUID()];
    const now = Date.now();
    await seedFinishedJobs(directory, [healthy, delayed, locked], now);
    await mkdir(path.join(directory, randomUUID()));
    await saveManifest(directory, randomUUID(), { schema: 0 });
    await restoreIn(
      directory,
      `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const [healthy, delayed, locked] = ${JSON.stringify([healthy, delayed, locked])};
    const reads = new Map();
    let now = ${now};
    Date.now = () => now;
    const read = fs.readFile;
    fs.readFile = async (file, ...args) => {
      const id = path.basename(path.dirname(file));
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      if ((id === delayed && count === 1) || (id === locked && count <= 2)) {
        throw Object.assign(new Error("I/O error"), { code: "EIO" });
      }
      return read(file, ...args);
    };
    syncBuiltinESMExports();
    const engine = await import(${JSON.stringify(engineUrl)});
    const [first, concurrent] = await Promise.all([engine.listJobsSnapshot(), engine.listJobsSnapshot()]);
    assert.deepEqual(first, concurrent);
    assert.deepEqual(first.jobs.map(job => job.id), [healthy]);
    assert.equal(first.headers["x-luopian-pending-sync"], "1");
    const poll = () => engine.listJobs({ verifyFiles: false });
    await poll();
    assert.equal(reads.get(delayed), 1);
    now += 4000;
    assert.equal((await poll()).length, 2);
    assert.equal((await engine.getJob(delayed)).id, delayed);
    now += 4000;
    await poll();
    assert.equal(reads.get(locked), 2);
    const [a, b] = await Promise.all([engine.listJobsSnapshot(), engine.listJobsSnapshot()]);
    assert.equal(a.jobs.length, 3);
    assert.deepEqual(a, b);
    assert.equal(a.headers["x-luopian-pending-sync"], undefined);
    assert.equal(reads.get(healthy), 1);
    assert.equal(reads.get(locked), 3);
  `,
    );
  },
);

portable(
  "permanently unreadable jobs stop polling but remain available to explicit requests",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-denied-"));
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const now = Date.now();
    await seedFinishedJobs(directory, ids, now, "done");
    await restoreIn(
      directory,
      `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const [lookup, file, retry, refresh] = ${JSON.stringify(ids)};
    let now = ${now};
    Date.now = () => now;
    const read = fs.readFile;
    const reads = [];
    let denied = true;
    fs.readFile = async (target, ...args) => {
      if (path.basename(target) === ${JSON.stringify(jobManifest)}) {
        reads.push(path.basename(path.dirname(target)));
        if (denied) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
      }
      return read(target, ...args);
    };
    syncBuiltinESMExports();
    const engine = await import(${JSON.stringify(engineUrl)});
    const poll = () => engine.listJobsSnapshot({ verifyFiles: false });
    const pending = "x-luopian-pending-sync";
    assert.equal((await poll()).headers[pending], "1");
    denied = false;
    reads.length = 0;
    assert.equal((await engine.getJob(lookup)).id, lookup);
    assert.deepEqual(reads, [lookup]);
    denied = true;
    for (let attempt = 0; attempt < 5; attempt++) {
      now += 60_000;
      await poll();
    }
    assert.equal(engine.hasPendingSync(), false);
    assert.equal(reads.filter(id => id === file).length, 5);
    reads.length = 0;
    now += 60_000;
    assert.equal((await poll()).headers[pending], undefined);
    assert.deepEqual(reads, []);
    assert.equal((await engine.listJobsSnapshot()).headers[pending], undefined);
    denied = false;
    reads.length = 0;
    const response = await engine.openJobFile(file);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "test");
    assert.deepEqual(reads, [file]);
    await assert.rejects(engine.retryJob(retry), { status: 409 });
    assert.deepEqual(reads, [file, retry]);
    assert.equal((await engine.listJobs()).length, 4);
    assert.deepEqual(reads, [file, retry, refresh]);
  `,
    );
  },
);

portable("foreground refresh covers jobs outside an in-flight passive manifest retry", async () => {
  const directory = await mkdtemp(path.join(temp, "restore-concurrent-"));
  const ids = [randomUUID(), randomUUID()];
  const now = Date.now();
  await seedFinishedJobs(directory, ids, now);
  await restoreIn(
    directory,
    `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const [due, later] = ${JSON.stringify(ids)};
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const reads = new Map();
    const read = fs.readFile;
    let now = ${now};
    Date.now = () => now;
    fs.readFile = async (file, ...args) => {
      const id = path.basename(path.dirname(file));
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      if (count === 1) now = ${now} + (id === later ? 1000 : 0);
      if (count === 2 && id === due) {
        started.resolve();
        await release.promise;
      }
      if (count === 1 || id === due) throw Object.assign(new Error("I/O error"), { code: "EIO" });
      return read(file, ...args);
    };
    syncBuiltinESMExports();
    const engine = await import(${JSON.stringify(engineUrl)});
    assert.deepEqual(await engine.listJobs(), []);
    now = ${now} + 4000;
    const passive = engine.listJobs({ verifyFiles: false });
    await started.promise;
    const foreground = Promise.all([engine.listJobs(), engine.listJobs()]);
    release.resolve();
    await passive;
    for (const rows of await foreground) assert.deepEqual(rows.map(job => job.id), [later]);
    assert.equal(reads.get(due), 2);
    assert.equal(reads.get(later), 2);
  `,
  );
});

portable("restoring skips manifests whose visible fields have the wrong type", async () => {
  const directory = await mkdtemp(path.join(temp, "restore-"));
  const now = Date.now();
  const valid = randomUUID();
  const damaged = {
    [randomUUID()]: { filename: { name: "x.mp4" } },
    [randomUUID()]: { error: { message: "Failed" } },
    [randomUUID()]: { percent: "50" },
    [randomUUID()]: { speed: 3 },
    [randomUUID()]: { bytes: -1 },
  };
  for (const [id, fields] of [[valid, {}], ...Object.entries(damaged)]) {
    await saveManifest(directory, id, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: now,
      view: {
        ...input(good),
        id,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: "Failed",
        startedAt: now - 1000,
        ...fields,
      },
    });
  }
  const { stdout } = await restoreIn(
    directory,
    `const { listJobs } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await listJobs()));`,
  );
  assert.deepEqual(
    JSON.parse(stdout).map((job) => job.id),
    [valid],
  );
});

portable("expired job folders are removed without another request", async () => {
  const directory = await mkdtemp(path.join(temp, "expiry-"));
  const id = randomUUID();
  const finishedAt = Date.now() - 3 * 60 * 60 * 1000 + 1500;
  await saveManifest(directory, id, {
    schema: 1,
    ownerPid: process.pid,
    locale: "en",
    finishedAt,
    view: {
      ...input(good),
      id,
      status: "canceled",
      percent: null,
      speed: null,
      eta: null,
      filename: null,
      bytes: null,
      error: null,
      startedAt: finishedAt - 1000,
    },
  });
  const { stdout } = await restoreIn(
    directory,
    `const { access } = await import("node:fs/promises");
const { listJobs } = await import(${JSON.stringify(engineUrl)});
const listed = (await listJobs()).length;
await new Promise((resolve) => setTimeout(resolve, 4500));
const exists = await access(${JSON.stringify(path.join(directory, id))}).then(() => true, () => false);
console.log(JSON.stringify({ listed, exists }));`,
  );
  assert.deepEqual(JSON.parse(stdout), { listed: 1, exists: false });
});

portable("the job list says when its next finished job expires", async () => {
  const directory = await mkdtemp(path.join(temp, "expiry-header-"));
  const id = randomUUID();
  const finishedAt = Date.now() - 3 * 60 * 60 * 1000 + 1500;
  await saveManifest(directory, id, {
    schema: 1,
    ownerPid: process.pid,
    locale: "en",
    finishedAt,
    view: {
      ...input(good),
      id,
      status: "canceled",
      percent: null,
      speed: null,
      eta: null,
      filename: null,
      bytes: null,
      error: null,
      startedAt: finishedAt - 1000,
    },
  });
  const { stdout } = await restoreIn(
    directory,
    `const { listJobsSnapshot } = await import(${JSON.stringify(engineUrl)});
const list = async () => {
  const { jobs, headers } = await listJobsSnapshot();
  return { listed: jobs.length, headers };
};
const before = await list();
await new Promise((resolve) => setTimeout(resolve, Number(before.headers["x-luopian-expires-in"]) + 50));
const after = await list();
console.log(JSON.stringify({ before, after }));`,
  );
  const { before, after } = JSON.parse(stdout);
  assert.equal(before.listed, 1);
  const expiresIn = Number(before.headers["x-luopian-expires-in"]);
  assert.ok(expiresIn > 0 && expiresIn <= 1501, String(expiresIn));
  // At the advertised time the job has left the list, and nothing else is scheduled.
  assert.deepEqual(after, { listed: 0, headers: {} });
});

portable("a job that expires while the list is built is not sent without its expiry", async () => {
  const directory = await mkdtemp(path.join(temp, "expiry-race-"));
  const id = randomUUID();
  const keepFor = 3 * 60 * 60 * 1000;
  const finishedAt = Date.now() - keepFor + 60_000;
  await saveManifest(directory, id, {
    schema: 1,
    ownerPid: process.pid,
    locale: "en",
    finishedAt,
    view: {
      ...input(good),
      id,
      status: "done",
      percent: 100,
      speed: null,
      eta: null,
      filename: "clip.mp4",
      bytes: 5,
      error: null,
      startedAt: finishedAt - 1000,
    },
  });
  await mkdir(path.join(directory, id, "files"));
  await writeFile(path.join(directory, id, "files", "clip.mp4"), "video");
  // The clock crosses the expiry while the finished file is being checked.
  const { stdout } = await restoreIn(
    directory,
    `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const realNow = Date.now;
let clock = null;
Date.now = () => clock ?? realNow();
const realLstat = fs.lstat;
fs.lstat = async (file, ...rest) => {
  if (clock !== null && String(file).endsWith("clip.mp4")) clock = ${finishedAt + keepFor + 1};
  return realLstat(file, ...rest);
};
syncBuiltinESMExports();
const { listJobsSnapshot } = await import(${JSON.stringify(engineUrl)});
const fresh = await listJobsSnapshot();
clock = ${finishedAt + keepFor};
const crossing = await listJobsSnapshot();
console.log(JSON.stringify({ fresh: fresh.jobs.length, crossing }));`,
  );
  const { fresh, crossing } = JSON.parse(stdout);
  assert.equal(fresh, 1);
  const finishedRows = crossing.jobs.filter((job) => job.status !== "running");
  assert.ok(
    finishedRows.length === 0 || crossing.headers["x-luopian-expires-in"] !== undefined,
    JSON.stringify(crossing),
  );
  assert.deepEqual(crossing, { jobs: [], headers: {} });
});

portable("resuming a video discards a cut-off file left under its final name", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const started = await engine.startJob(input(cutMerge));
  const failed = await waitFor(started, (job) => job.status === "error");
  assert.equal(failed.resumable, true);
  const retried = await engine.retryJob(started.id, "en");
  const done = await waitFor(retried, (job) => job.status !== "queued" && job.status !== "running");
  assert.equal(done.status, "done", done.error);
  assert.equal(await (await engine.openJobFile(done.id)).text(), "synthetic video");
});

portable("a downloaded video that fails the finished-file check is not published", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const job = await engine.startJob(input(cutOff));
  const failed = await waitFor(job, (item) => item.status !== "running");
  assert.equal(failed.status, "error");
  assert.match(failed.error, /complete file/);
  assert.equal((await engine.openJobFile(job.id)).status, 404);
});

portable("a direct start waits for a queued job that began while it held the lock", async (t) => {
  mockDisk(t, async () => ampleDisk);
  const redirect = Promise.withResolvers();
  const fetched = t.mock.method(globalThis, "fetch", () => redirect.promise);
  const [queued] = await engine.enqueueJobs({ urls: ["https://b23.tv/race01"], lang: "en" });
  // The queue has taken the lock and is resolving the short link.
  for (let attempt = 0; fetched.mock.callCount() === 0 && attempt < 200; attempt++) {
    await sleep(10);
  }
  assert.equal(fetched.mock.callCount(), 1);
  const direct = engine.startJob(input(good));
  redirect.resolve(new Response(null, { status: 302, headers: { Location: biliHanging } }));
  await assert.rejects(direct, { status: 409 });
  const running = await waitFor(queued, (item) => item.percent === 42);
  assert.equal(running.url, biliHanging);
  assert.equal((await engine.listJobs()).filter((job) => job.status === "running").length, 1);
  await engine.cancelJob(queued.id);
  await waitFor(queued, (item) => item.status === "canceled");
});

portable("the single desktop instance recovers jobs whose owner PID was reused", async (t) => {
  // Any live process that is not the service stands in for a reused PID.
  const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  t.after(() => stranger.kill());
  const directory = await mkdtemp(path.join(temp, "reused-pid-"));
  const now = Date.now();
  const running = randomUUID();
  const queued = randomUUID();
  const base = {
    schema: 1,
    ownerPid: stranger.pid,
    locale: "en",
    finishedAt: null,
  };
  const view = { ...input(good), percent: null, speed: null, eta: null };
  const fields = { filename: null, bytes: null, error: null, startedAt: now };
  await saveManifest(directory, running, {
    ...base,
    view: { ...view, ...fields, id: running, status: "running" },
  });
  await saveManifest(directory, queued, {
    ...base,
    queueOrder: 1,
    view: { ...view, ...fields, id: queued, status: "queued", url: video(hanging) },
  });
  const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
console.log(JSON.stringify(jobs.map((job) => [job.id, job.status])));
await engine.shutdownDownloads();`;

  const shared = await restoreIn(directory, script);
  assert.deepEqual(JSON.parse(shared.stdout), []);

  const { stdout } = await exec(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
      timeout: 15000,
    },
  );
  const recovered = new Map(JSON.parse(stdout));
  assert.equal(recovered.get(running), "error");
  assert.ok(["queued", "running"].includes(recovered.get(queued)), stdout);
});

portable(
  "final manifest write failure keeps a verified video savable immediately, heals manifest in-service, and recovers on restart without FFmpeg",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const rename = fs.rename;
    let blockPersist = true;
    const blockedTargets = new Map();
    const failing = t.mock.method(fs, "rename", async (from, to) => {
      if (blockPersist && typeof to === "string" && path.basename(to) === jobManifest) {
        const saved = JSON.parse(await readFile(from, "utf8"));
        if (saved?.view?.status === "done") {
          blockedTargets.set(saved.view.id, to);
          throw Object.assign(new Error("I/O error"), { code: "EIO" });
        }
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      failing.mock.restore();
      syncBuiltinESMExports();
    });

    // 1. While manifest writes are still failing, immediate save succeeds and disk still says running.
    const first = await engine.startJob(input(good));
    const firstDone = await waitFor(first, (item) => item.status !== "running");
    assert.equal(firstDone.status, "done");
    const firstManifest = blockedTargets.get(firstDone.id);
    assert.ok(firstManifest, "expected final manifest write to fail");
    const immediate = await engine.openJobFile(firstDone.id);
    assert.equal(immediate.status, 200);
    assert.equal(await immediate.text(), "synthetic video");
    assert.equal(JSON.parse(await readFile(firstManifest, "utf8")).view.status, "running");

    // 2. Once storage recovers, the next save heals the manifest in-service without restarting.
    blockPersist = false;
    const healed = await engine.openJobFile(firstDone.id);
    assert.equal(healed.status, 200);
    await healed.body.cancel();
    assert.equal(JSON.parse(await readFile(firstManifest, "utf8")).view.status, "done");

    // 3. If writes stay broken until restart (even without FFmpeg), restart still recovers it.
    blockPersist = true;
    const second = await engine.startJob(input(good));
    const secondDone = await waitFor(second, (item) => item.status !== "running");
    assert.equal(secondDone.status, "done");
    const secondManifest = blockedTargets.get(secondDone.id);
    assert.ok(secondManifest, "expected second manifest write to fail");
    assert.equal(JSON.parse(await readFile(secondManifest, "utf8")).view.status, "running");

    failing.mock.restore();
    syncBuiltinESMExports();

    const checkScript = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(secondDone.id)});
const file = await engine.openJobFile(${JSON.stringify(secondDone.id)});
const body = file.status === 200 ? await file.text() : null;
console.log(JSON.stringify({ status: found?.status, filename: found?.filename, http: file.status, body }));
await engine.shutdownDownloads();`;

    const restarted = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", checkScript],
      {
        env: {
          ...process.env,
          LUOPIAN_ROOT: root,
          LUOPIAN_SINGLE_INSTANCE: "1",
          LUOPIAN_FFMPEG: path.join(temp, "missing-ffmpeg"),
        },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(restarted.stdout), {
      status: "done",
      filename: `片段 [${good}].mp4`,
      http: 200,
      body: "synthetic video",
    });

    const diskAfterRestart = JSON.parse(await readFile(secondManifest, "utf8"));
    assert.equal(diskAfterRestart.view.status, "done");
    assert.equal(diskAfterRestart.view.filename, `片段 [${good}].mp4`);
    assert.equal(typeof diskAfterRestart.finishedAt, "number");
  },
);

portable(
  "temporary I/O error reading files on restart preserves finished video without deletion and recovers on retry",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-io-"));
    const id = randomUUID();
    const filesDir = path.join(directory, id, "files");
    const filePath = path.join(filesDir, `片段 [${good}].mp4`);
    await mkdir(filesDir, { recursive: true });
    await writeFile(filePath, "synthetic video");
    await saveManifest(directory, id, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      view: {
        ...input(good),
        output: "mp4",
        id,
        status: "running",
        percent: 99,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 1000,
      },
    });

    const script = `import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const realReaddir = fs.readdir;
const realRm = fs.rm;
const deleted = [];
let blockReaddir = true;
fs.readdir = async (target, ...rest) => {
  if (blockReaddir && typeof target === "string" && target.endsWith("files")) {
    throw Object.assign(new Error("Temporary I/O error"), { code: "EIO" });
  }
  return realReaddir(target, ...rest);
};
fs.rm = async (target, ...rest) => {
  deleted.push(target);
  return realRm(target, ...rest);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const initial = (await engine.listJobs()).find((item) => item.id === ${JSON.stringify(id)});
assert.equal(initial?.status, "error");
assert.deepEqual(deleted, []);
blockReaddir = false;
const file = await engine.openJobFile(${JSON.stringify(id)});
const recovered = await engine.getJob(${JSON.stringify(id)});
console.log(JSON.stringify({
  http: file.status,
  body: file.status === 200 ? await file.text() : null,
  status: recovered?.status,
  filename: recovered?.filename,
  deletedFilesDir: deleted.some((item) => typeof item === "string" && item.includes("files")),
}));
await engine.shutdownDownloads();`;

    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      http: 200,
      body: "synthetic video",
      status: "done",
      filename: `片段 [${good}].mp4`,
      deletedFilesDir: false,
    });
    const saved = JSON.parse(await readFile(path.join(directory, id, jobManifest), "utf8"));
    assert.equal(saved.view.status, "done");
  },
);

portable(
  "unpostprocessed silent MP4 and mid-conversion MP3 in staging are never recovered as done",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-unpostprocessed-"));
    const silentId = randomUUID();
    const mp3Id = randomUUID();
    await mkdir(path.join(directory, silentId, "files"), { recursive: true });
    await mkdir(path.join(directory, silentId, "transfer"), { recursive: true });
    await writeFile(
      path.join(directory, silentId, "transfer", `片段 [${silentVideo}] [silent].mp4`),
      "pre-remux video with audio",
    );
    await saveManifest(directory, silentId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      view: {
        url: video(silentVideo),
        quality: "best",
        output: "mp4-silent",
        id: silentId,
        status: "running",
        percent: 99,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 2000,
      },
    });

    await mkdir(path.join(directory, mp3Id, "files"), { recursive: true });
    await mkdir(path.join(directory, mp3Id, "transfer"), { recursive: true });
    await writeFile(
      path.join(directory, mp3Id, "transfer", `片段 [${audioVideo}].mp3`),
      "frame-truncated mp3",
    );
    await saveManifest(directory, mp3Id, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      view: {
        url: video(audioVideo),
        quality: "best",
        output: "mp3",
        id: mp3Id,
        status: "running",
        percent: 99,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 1000,
      },
    });

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = new Map((await engine.listJobs()).map((item) => [item.id, item]));
console.log(JSON.stringify({
  silentStatus: jobs.get(${JSON.stringify(silentId)})?.status,
  silentHttp: (await engine.openJobFile(${JSON.stringify(silentId)})).status,
  mp3Status: jobs.get(${JSON.stringify(mp3Id)})?.status,
  mp3Http: (await engine.openJobFile(${JSON.stringify(mp3Id)})).status,
}));
await engine.shutdownDownloads();`;
    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      silentStatus: "error",
      silentHttp: 404,
      mp3Status: "error",
      mp3Http: 404,
    });
  },
);

portable(
  "legacy unstaged running jobs with unproved readable files preserve them without auto-publishing or deleting",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-legacy-unproved-"));
    const withFfmpegId = randomUUID();
    const withoutFfmpegId = randomUUID();
    for (const id of [withFfmpegId, withoutFfmpegId]) {
      const filesDir = path.join(directory, id, "files");
      await mkdir(filesDir, { recursive: true });
      await writeFile(path.join(filesDir, `片段 [${good}].mp3`), "readable partial mp3");
      await saveManifest(directory, id, {
        schema: 1,
        ownerPid: process.pid,
        locale: "en",
        finishedAt: null,
        view: {
          url: video(good),
          quality: "best",
          output: "mp3",
          id,
          status: "running",
          percent: 99,
          speed: null,
          eta: null,
          filename: null,
          bytes: null,
          error: null,
          startedAt: Date.now() - 1000,
        },
      });
    }

    const inspect = async (id, extraEnv = {}) => {
      const script = `const engine = await import(${JSON.stringify(engineUrl)});
const found = (await engine.listJobs()).find((item) => item.id === ${JSON.stringify(id)});
const file = await engine.openJobFile(${JSON.stringify(id)});
console.log(JSON.stringify({ status: found?.status, http: file.status }));
await engine.shutdownDownloads();`;
      const { stdout } = await exec(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        {
          env: {
            ...process.env,
            LUOPIAN_ROOT: directory,
            LUOPIAN_SINGLE_INSTANCE: "1",
            ...extraEnv,
          },
          timeout: 15000,
        },
      );
      return JSON.parse(stdout);
    };

    assert.deepEqual(await inspect(withFfmpegId), { status: "error", http: 404 });
    assert.equal(
      await readFile(path.join(directory, withFfmpegId, "files", `片段 [${good}].mp3`), "utf8"),
      "readable partial mp3",
    );

    assert.deepEqual(
      await inspect(withoutFfmpegId, { LUOPIAN_FFMPEG: path.join(temp, "missing-ffmpeg") }),
      { status: "error", http: 404 },
    );
    assert.equal(
      await readFile(path.join(directory, withoutFfmpegId, "files", `片段 [${good}].mp3`), "utf8"),
      "readable partial mp3",
    );
  },
);

portable(
  "resumed download with locked .f137.mp4 leftover and final manifest write failure still recovers as done on restart",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const started = await engine.startJob(input(lockedScratchResume));
    const failed = await waitFor(started, (item) => item.status !== "running");
    assert.equal(failed.status, "error");
    assert.equal(failed.resumable, true);

    const rmReal = fs.rm;
    const renameReal = fs.rename;
    const mockRm = t.mock.method(fs, "rm", async (target, ...rest) => {
      if (typeof target === "string" && target.endsWith(".f137.mp4")) {
        throw Object.assign(new Error("Resource busy"), { code: "EBUSY" });
      }
      return rmReal(target, ...rest);
    });
    let blockedManifest = null;
    const mockRename = t.mock.method(fs, "rename", async (from, to) => {
      if (typeof to === "string" && path.basename(to) === jobManifest) {
        const saved = JSON.parse(await readFile(from, "utf8"));
        if (saved?.view?.id === started.id && saved?.view?.status === "done") {
          blockedManifest = to;
          throw Object.assign(new Error("I/O error"), { code: "EIO" });
        }
      }
      return renameReal(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockRm.mock.restore();
      mockRename.mock.restore();
      syncBuiltinESMExports();
    });

    const retried = await engine.retryJob(started.id, "en");
    const done = await waitFor(retried, (item) => item.status === "done");
    assert.ok(blockedManifest, "expected done manifest write to fail");
    assert.equal((await engine.openJobFile(done.id)).status, 200);
    assert.equal(JSON.parse(await readFile(blockedManifest, "utf8")).view.status, "running");
    // Simulate a locked .f137.mp4 also remaining alongside the finished file.
    await writeFile(
      path.join(root, done.id, "files", `片段 [${lockedScratchResume}].f137.mp4`),
      "locked stream",
    );

    mockRm.mock.restore();
    mockRename.mock.restore();
    syncBuiltinESMExports();

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const found = (await engine.listJobs()).find((item) => item.id === ${JSON.stringify(done.id)});
const file = await engine.openJobFile(${JSON.stringify(done.id)});
console.log(JSON.stringify({ status: found?.status, http: file.status, body: file.status === 200 ? await file.text() : null }));
await engine.shutdownDownloads();`;
    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: root, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      status: "done",
      http: 200,
      body: "synthetic video",
    });
    assert.equal(JSON.parse(await readFile(blockedManifest, "utf8")).view.status, "done");
  },
);

portable(
  "restart recovery keeps a playable video format stream (.f137.mp4) as a resumable fragment",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-f137-"));
    const stagedId = randomUUID();
    const legacyId = randomUUID();
    const stagedScratch = path.join(directory, stagedId, "transfer", `片段 [${good}].f137.mp4`);
    const legacyScratch = path.join(directory, legacyId, "files", `片段 [${good}].f137.mp4`);
    await mkdir(path.dirname(stagedScratch), { recursive: true });
    await mkdir(path.join(directory, stagedId, "files"), { recursive: true });
    await mkdir(path.dirname(legacyScratch), { recursive: true });
    // Content passes the mock FFmpeg check, so only scratch filtering keeps it resumable.
    await writeFile(stagedScratch, "synthetic video");
    await writeFile(legacyScratch, "synthetic video");
    await saveManifest(directory, stagedId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      view: {
        ...input(good),
        output: "mp4",
        id: stagedId,
        status: "running",
        percent: 88,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 1000,
      },
    });
    await saveManifest(directory, legacyId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      view: {
        ...input(good),
        output: "mp4",
        id: legacyId,
        status: "running",
        percent: 88,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 1000,
      },
    });

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = new Map((await engine.listJobs()).map((item) => [item.id, item]));
console.log(JSON.stringify({
  staged: {
    status: jobs.get(${JSON.stringify(stagedId)})?.status,
    resumable: jobs.get(${JSON.stringify(stagedId)})?.resumable,
    http: (await engine.openJobFile(${JSON.stringify(stagedId)})).status,
  },
  legacy: {
    status: jobs.get(${JSON.stringify(legacyId)})?.status,
    resumable: jobs.get(${JSON.stringify(legacyId)})?.resumable,
    http: (await engine.openJobFile(${JSON.stringify(legacyId)})).status,
  },
}));
await engine.shutdownDownloads();`;
    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      staged: { status: "error", resumable: true, http: 404 },
      legacy: { status: "error", resumable: true, http: 404 },
    });
    assert.equal(await readFile(stagedScratch, "utf8"), "synthetic video");
    assert.equal(await readFile(legacyScratch, "utf8"), "synthetic video");
  },
);

portable("restart recovery discards a cut-off final video that fails verification", async () => {
  const directory = await mkdtemp(path.join(temp, "restore-cutoff-"));
  const id = randomUUID();
  const filesDir = path.join(directory, id, "files");
  await mkdir(filesDir, { recursive: true });
  await writeFile(path.join(filesDir, `片段 [${good}].mp4`), "cut-off video");
  await saveManifest(directory, id, {
    schema: 1,
    ownerPid: process.pid,
    locale: "en",
    finishedAt: null,
    view: {
      ...input(good),
      output: "mp4",
      id,
      status: "running",
      percent: 95,
      speed: null,
      eta: null,
      filename: null,
      bytes: null,
      error: null,
      startedAt: Date.now() - 1000,
    },
  });

  const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(id)});
const response = await engine.openJobFile(${JSON.stringify(id)});
console.log(JSON.stringify({ status: found?.status, resumable: found?.resumable, http: response.status }));
await engine.shutdownDownloads();`;
  const { stdout } = await exec(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
      timeout: 15000,
    },
  );
  assert.deepEqual(JSON.parse(stdout), { status: "error", http: 404 });
  await assert.rejects(access(filesDir), { code: "ENOENT" });
});

portable(
  "restart recovery only restores direct files already published to the finished folder",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-direct-"));
    const publishedId = randomUUID();
    const unfinishedId = randomUUID();
    const publishedUrl = "https://example.com/archive.zip";
    const unfinishedUrl = "https://example.com/unfinished.bin";

    await mkdir(path.join(directory, publishedId, "files"), { recursive: true });
    await mkdir(path.join(directory, publishedId, "transfer"), { recursive: true });
    await writeFile(path.join(directory, publishedId, "files", "archive.zip"), "complete archive");
    await writeFile(path.join(directory, publishedId, "transfer", "transfer.part"), "leftover");
    await saveManifest(directory, publishedId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      view: {
        id: publishedId,
        url: publishedUrl,
        quality: "best",
        file: "curl",
        status: "running",
        percent: 99,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 2000,
      },
    });

    await mkdir(path.join(directory, unfinishedId, "files"), { recursive: true });
    await mkdir(path.join(directory, unfinishedId, "transfer"), { recursive: true });
    await writeFile(path.join(directory, unfinishedId, "transfer", "transfer.part"), "partial");
    await writeFile(
      path.join(directory, unfinishedId, "transfer", "transfer.json"),
      JSON.stringify({
        url: unfinishedUrl,
        backend: "curl",
        bytes: 7,
        meta: {
          resource: "a".repeat(64),
          validator: '"v1"',
          filename: "unfinished.bin",
          length: 100,
        },
      }),
    );
    await saveManifest(directory, unfinishedId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      view: {
        id: unfinishedId,
        url: unfinishedUrl,
        quality: "best",
        file: "curl",
        status: "running",
        percent: 7,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: Date.now() - 1000,
      },
    });

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const byId = new Map(jobs.map((item) => [item.id, item]));
const pubFile = await engine.openJobFile(${JSON.stringify(publishedId)});
const unfinFile = await engine.openJobFile(${JSON.stringify(unfinishedId)});
console.log(JSON.stringify({
  published: {
    status: byId.get(${JSON.stringify(publishedId)})?.status,
    filename: byId.get(${JSON.stringify(publishedId)})?.filename,
    http: pubFile.status,
    body: pubFile.status === 200 ? await pubFile.text() : null,
  },
  unfinished: {
    status: byId.get(${JSON.stringify(unfinishedId)})?.status,
    resumable: byId.get(${JSON.stringify(unfinishedId)})?.resumable,
    http: unfinFile.status,
  },
}));
await engine.shutdownDownloads();`;
    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      published: { status: "done", filename: "archive.zip", http: 200, body: "complete archive" },
      unfinished: { status: "error", resumable: true, http: 404 },
    });
    const publishedManifest = JSON.parse(
      await readFile(path.join(directory, publishedId, jobManifest), "utf8"),
    );
    assert.equal(publishedManifest.view.status, "done");
    assert.equal(publishedManifest.view.filename, "archive.zip");
    await assert.rejects(access(path.join(directory, publishedId, "transfer")), { code: "ENOENT" });
    assert.equal(
      await readFile(path.join(directory, unfinishedId, "transfer", "transfer.part"), "utf8"),
      "partial",
    );
  },
);

portable(
  "desktop rejects live, upcoming and post-live streams with specific messages",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    for (const [id, lang, expected] of [
      [liveVideo, "zh", /正在进行的直播/],
      [liveVideo, "en", /Live streams cannot be downloaded/i],
      [upcomingVideo, "zh", /直播尚未开播/],
      [upcomingVideo, "en", /not started yet/i],
      [postLiveVideo, "zh", /回放处理中，请稍后重试/],
      [postLiveVideo, "en", /replay is still processing/i],
      [earlyUpcomingVideo, "zh", /直播尚未开播/],
      [earlyUpcomingVideo, "en", /not started yet/i],
      [earlyLiveVideo, "zh", /正在进行的直播/],
      [earlyLiveVideo, "en", /Live streams cannot be downloaded/i],
    ]) {
      const started = await engine.startJob({ url: video(id), quality: "best", lang });
      const failed = await waitFor(started, (item) => item.status !== "running");
      assert.equal(failed.status, "error");
      assert.equal(failed.resumable, undefined);
      assert.match(failed.error, expected);
      assert.equal((await engine.openJobFile(failed.id)).status, 404);
    }
  },
);

portable(
  "desktop allows replays and videos without live fields, and keeps empty or Bilibili-filtered exits distinct from live errors",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    for (const id of [replayVideo, missingLiveVideo]) {
      const started = await engine.startJob(input(id));
      const completed = await waitFor(started, (item) => item.status !== "running");
      assert.equal(completed.status, "done", completed.error);
      assert.equal(await (await engine.openJobFile(completed.id)).text(), "synthetic video");
    }
    for (const url of [video(emptyExitVideo), biliPlaylist]) {
      const started = await engine.startJob({ url, quality: "best", lang: "en" });
      const failed = await waitFor(started, (item) => item.status !== "running");
      assert.equal(failed.status, "error");
      assert.match(failed.error, /complete file/);
      assert.doesNotMatch(failed.error, /live|started yet|replay/i);
    }
  },
);

portable(
  "publish EBUSY keeps the verified video, stays non-done until moved, and completes in-service and across restart",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const originalRename = fs.rename;
    let targetId = "";
    let failPublish = true;
    let blockedAttempts = 0;
    const mocked = t.mock.method(fs, "rename", async (from, to) => {
      if (
        failPublish &&
        targetId &&
        String(from).includes(targetId) &&
        path.basename(path.dirname(String(to))) === "files"
      ) {
        blockedAttempts += 1;
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });

    const started = await engine.startJob(input(good));
    targetId = started.id;
    const failed = await waitFor(started, (item) => item.status === "error");
    assert.ok(blockedAttempts >= 1);
    assert.equal(failed.status, "error");
    assert.equal(failed.recovering, true);
    await assert.rejects(engine.retryJob(started.id, "en"), { status: 409, message: /recovery/ });
    assert.equal(failed.resumable, undefined);
    assert.equal((await engine.openJobFile(started.id)).status, 404);
    const stagedName = `片段 [${good}].mp4`;
    assert.equal(
      await readFile(path.join(root, started.id, "transfer", stagedName), "utf8"),
      "synthetic video",
    );
    const pendingManifest = JSON.parse(
      await readFile(path.join(root, started.id, jobManifest), "utf8"),
    );
    assert.equal(pendingManifest.finishedAt, null);
    assert.equal(pendingManifest.view.recovering, undefined);
    assert.equal(pendingManifest.ready?.filename, stagedName);

    failPublish = false;
    const recoveredResponse = await engine.openJobFile(started.id);
    assert.equal(recoveredResponse.status, 200);
    assert.equal(await recoveredResponse.text(), "synthetic video");
    const completed = await engine.getJob(started.id);
    assert.equal(completed?.status, "done");
    assert.equal(completed.recovering, undefined);
    assert.equal(completed?.filename, stagedName);
    await assert.rejects(access(path.join(root, started.id, "transfer")), { code: "ENOENT" });
    const doneManifest = JSON.parse(
      await readFile(path.join(root, started.id, jobManifest), "utf8"),
    );
    assert.equal(doneManifest.ready, undefined);
    assert.equal(doneManifest.view.status, "done");

    // Verify recovery across restart when publish was still blocked through shutdown.
    const directory = await mkdtemp(path.join(temp, "restore-publish-busy-"));
    const firstRun = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalRename = fs.rename;
fs.rename = async (from, to) => {
  if (path.basename(path.dirname(String(to))) === "files") {
    throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
  }
  return originalRename(from, to);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(good))});
let item = await engine.getJob(started.id);
while (item && item.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  item = await engine.getJob(started.id);
}
const http = (await engine.openJobFile(started.id)).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: item?.status, http }));`;
    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstRun],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const firstResult = JSON.parse(first.stdout);
    assert.equal(firstResult.status, "error");
    assert.equal(firstResult.http, 404);
    assert.equal(
      await readFile(path.join(directory, firstResult.id, "transfer", stagedName), "utf8"),
      "synthetic video",
    );

    const secondRun = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(firstResult.id)});
const res = await engine.openJobFile(${JSON.stringify(firstResult.id)});
const body = res.status === 200 ? await res.text() : null;
await engine.shutdownDownloads();
console.log(JSON.stringify({ status: found?.status, http: res.status, body }));`;
    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", secondRun],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      status: "done",
      http: 200,
      body: "synthetic video",
    });
    await assert.rejects(access(path.join(directory, firstResult.id, "transfer")), {
      code: "ENOENT",
    });
  },
);

portable(
  "legacy restart recovery preserves permission and opaque verification failures while discarding corrupt files",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-legacy-verdict-"));
    const permId = randomUUID();
    const opaqueId = randomUUID();
    const corruptId = randomUUID();
    const filename = `片段 [${good}].mp4`;
    const seed = async (id, contents) => {
      const filesDir = path.join(directory, id, "files");
      await mkdir(filesDir, { recursive: true });
      await writeFile(path.join(filesDir, filename), contents);
      await saveManifest(directory, id, {
        schema: 1,
        ownerPid: process.pid,
        locale: "en",
        finishedAt: null,
        view: {
          ...input(good),
          output: "mp4",
          id,
          status: "running",
          percent: 95,
          speed: null,
          eta: null,
          filename: null,
          bytes: null,
          error: null,
          startedAt: Date.now() - 1000,
        },
      });
    };
    await seed(permId, "no-perm video");
    await seed(opaqueId, "opaque- video");
    await seed(corruptId, "cut-off video");

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const byId = new Map(jobs.map((item) => [item.id, item]));
const assert = await import("node:assert/strict");
assert.equal(byId.get(${JSON.stringify(opaqueId)})?.recovering, true);
await assert.rejects(engine.retryJob(${JSON.stringify(opaqueId)}, "en"), { status: 409 });
const permHttp = (await engine.openJobFile(${JSON.stringify(permId)})).status;
const opaqueHttp = (await engine.openJobFile(${JSON.stringify(opaqueId)})).status;
const corruptHttp = (await engine.openJobFile(${JSON.stringify(corruptId)})).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({
  perm: { status: byId.get(${JSON.stringify(permId)})?.status, http: permHttp },
  opaque: { status: byId.get(${JSON.stringify(opaqueId)})?.status, http: opaqueHttp },
  corrupt: { status: byId.get(${JSON.stringify(corruptId)})?.status, http: corruptHttp },
}));`;
    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      perm: { status: "error", http: 404 },
      opaque: { status: "error", http: 404 },
      corrupt: { status: "error", http: 404 },
    });
    assert.equal(
      await readFile(path.join(directory, permId, "files", filename), "utf8"),
      "no-perm video",
    );
    assert.equal(
      await readFile(path.join(directory, opaqueId, "files", filename), "utf8"),
      "opaque- video",
    );
    await assert.rejects(access(path.join(directory, corruptId, "files")), { code: "ENOENT" });
    assert.equal(
      JSON.parse(await readFile(path.join(directory, permId, jobManifest), "utf8")).view.status,
      "running",
    );

    // Once the permission issue clears on restart, legacy unverified protection keeps the file.
    await writeFile(path.join(directory, permId, "files", filename), "synthetic video");
    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.equal(JSON.parse(second.stdout).perm.status, "error");
    assert.equal(
      await readFile(path.join(directory, permId, "files", filename), "utf8"),
      "synthetic video",
    );
  },
);

portable(
  "shutdownDownloads overlaps atomic publish cleanly without deleting finished files",
  async () => {
    const directory = await mkdtemp(path.join(temp, "shutdown-publish-"));
    const script = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalRename = fs.rename;
let signalRename;
const renameStarted = new Promise((resolve) => { signalRename = resolve; });
fs.rename = async (from, to) => {
  if (path.basename(path.dirname(String(to))) === "files") {
    signalRename();
    await new Promise((r) => setTimeout(r, 150));
  }
  return originalRename(from, to);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(good))});
await renameStarted;
await engine.shutdownDownloads();
const res = await engine.openJobFile(started.id);
console.log(JSON.stringify({ id: started.id, http: res.status, body: res.status === 200 ? await res.text() : null }));`;
    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const result = JSON.parse(first.stdout);
    assert.equal(result.http, 200);
    assert.equal(result.body, "synthetic video");

    const verifyRestart = `const engine = await import(${JSON.stringify(engineUrl)});
const job = await engine.getJob(${JSON.stringify(result.id)});
const res = await engine.openJobFile(${JSON.stringify(result.id)});
const body = res.status === 200 ? await res.text() : null;
await engine.shutdownDownloads();
console.log(JSON.stringify({ status: job?.status, http: res.status, body }));`;
    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", verifyRestart],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      status: "done",
      http: 200,
      body: "synthetic video",
    });
  },
);

portable(
  "transient EIO reading transfer and EBUSY migrating legacy .f137.mp4 preserve checkpoints and resume",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const originalReaddir = fs.readdir;
    let targetId = "";
    let injectedEio = false;
    const mockedReaddir = t.mock.method(fs, "readdir", async (dir, options) => {
      if (
        !injectedEio &&
        targetId &&
        String(dir).includes(targetId) &&
        path.basename(String(dir)) === "transfer"
      ) {
        injectedEio = true;
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return originalReaddir(dir, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedReaddir.mock.restore();
      syncBuiltinESMExports();
    });

    const started = await engine.startJob(input(lockedScratchResume));
    targetId = started.id;
    const failed = await waitFor(started, (item) => item.status === "error");
    assert.equal(injectedEio, true);
    assert.equal(failed.resumable, true);
    const scratchName = `片段 [${lockedScratchResume}].f137.mp4`;
    assert.equal(
      await readFile(path.join(root, started.id, "transfer", scratchName), "utf8"),
      "finished stream",
    );
    const retried = await engine.retryJob(started.id);
    assert.equal(retried?.id, started.id);
    const done = await waitFor(retried, (item) => item.status === "done");
    assert.equal(await (await engine.openJobFile(done.id)).text(), "synthetic video");

    // Even across a restart after persistent EIO on finishJob, retryJob recovers and resumes transfer/.
    const eioDir = await mkdtemp(path.join(temp, "eio-restart-"));
    const eioScript1 = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalReaddir = fs.readdir;
let target = "";
fs.readdir = async (dir, options) => {
  if (target && String(dir).includes(target) && path.basename(String(dir)) === "transfer") {
    throw Object.assign(new Error("input/output error"), { code: "EIO" });
  }
  return originalReaddir(dir, options);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(lockedScratchResume))});
target = started.id;
let item = await engine.getJob(started.id);
while (item && item.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  item = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: item?.status }));`;
    const eioFirst = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", eioScript1],
      {
        env: { ...process.env, LUOPIAN_ROOT: eioDir, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const eioId = JSON.parse(eioFirst.stdout).id;
    assert.equal(
      await readFile(path.join(eioDir, eioId, "transfer", scratchName), "utf8"),
      "finished stream",
    );
    const eioScript2 = `const engine = await import(${JSON.stringify(engineUrl)});
const resumed = await engine.retryJob(${JSON.stringify(eioId)});
let item = await engine.getJob(resumed.id);
while (item && (item.status === "queued" || item.status === "running")) {
  await new Promise((r) => setTimeout(r, 25));
  item = await engine.getJob(resumed.id);
}
const res = await engine.openJobFile(resumed.id);
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: resumed?.id, status: item?.status, http: res.status, body: res.status === 200 ? await res.text() : null }));`;
    const eioSecond = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", eioScript2],
      {
        env: { ...process.env, LUOPIAN_ROOT: eioDir, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(eioSecond.stdout), {
      id: eioId,
      status: "done",
      http: 200,
      body: "synthetic video",
    });

    // Legacy .f137.mp4 migration failure (EBUSY) aborts prepareFiles cleanly without rm().
    const legacyDir = await mkdtemp(path.join(temp, "legacy-migrate-busy-"));
    const legacyId = randomUUID();
    await mkdir(path.join(legacyDir, legacyId, "files"), { recursive: true });
    await writeFile(path.join(legacyDir, legacyId, "files", scratchName), "finished stream");
    await saveManifest(legacyDir, legacyId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: Date.now() - 1000,
      view: {
        ...input(lockedScratchResume),
        output: "mp4",
        id: legacyId,
        status: "error",
        percent: 90,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        resumable: true,
        error: "Interrupted",
        startedAt: Date.now() - 2000,
      },
    });
    const migrateScript = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalRename = fs.rename;
let failMigrate = true;
fs.rename = async (from, to) => {
  if (
    failMigrate &&
    path.basename(path.dirname(String(from))) === "files" &&
    path.basename(path.dirname(String(to))) === "transfer"
  ) {
    throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
  }
  return originalRename(from, to);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const firstTry = await engine.retryJob(${JSON.stringify(legacyId)});
let firstDone = await engine.getJob(firstTry.id);
while (firstDone && (firstDone.status === "queued" || firstDone.status === "running")) {
  await new Promise((r) => setTimeout(r, 25));
  firstDone = await engine.getJob(firstTry.id);
}
const keptDuringBusy = await fs.readFile(${JSON.stringify(path.join(legacyDir, legacyId, "files", scratchName))}, "utf8");
failMigrate = false;
const secondTry = await engine.retryJob(${JSON.stringify(legacyId)});
let secondDone = await engine.getJob(secondTry.id);
while (secondDone && (secondDone.status === "queued" || secondDone.status === "running")) {
  await new Promise((r) => setTimeout(r, 25));
  secondDone = await engine.getJob(secondTry.id);
}
const res = await engine.openJobFile(${JSON.stringify(legacyId)});
await engine.shutdownDownloads();
console.log(JSON.stringify({
  firstStatus: firstDone?.status,
  firstResumable: firstDone?.resumable,
  keptDuringBusy,
  secondStatus: secondDone?.status,
  http: res.status,
  body: res.status === 200 ? await res.text() : null,
}));`;
    const migrate = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", migrateScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: legacyDir, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(migrate.stdout), {
      firstStatus: "error",
      firstResumable: true,
      keptDuringBusy: "finished stream",
      secondStatus: "done",
      http: 200,
      body: "synthetic video",
    });
  },
);

portable(
  "polling listJobs during a delayed pending-manifest write does not drop the finished file",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const originalRename = fs.rename;
    let targetId = "";
    let failMove = true;
    let delayedPendingWrite = false;
    let signalManifestStarted;
    let releaseManifestWrite;
    const manifestStarted = new Promise((resolve) => {
      signalManifestStarted = resolve;
    });
    const manifestGate = new Promise((resolve) => {
      releaseManifestWrite = resolve;
    });
    const mocked = t.mock.method(fs, "rename", async (from, to) => {
      const fromStr = String(from);
      const toStr = String(to);
      if (
        failMove &&
        targetId &&
        fromStr.includes(targetId) &&
        path.basename(path.dirname(toStr)) === "files"
      ) {
        failMove = false;
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      if (
        !delayedPendingWrite &&
        targetId &&
        toStr.includes(targetId) &&
        path.basename(toStr) === jobManifest
      ) {
        const saved = JSON.parse(await readFile(fromStr, "utf8").catch(() => "null"));
        if (saved?.ready && saved?.view?.id === targetId) {
          delayedPendingWrite = true;
          signalManifestStarted();
          await manifestGate;
        }
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      releaseManifestWrite?.();
      mocked.mock.restore();
      syncBuiltinESMExports();
    });

    const started = await engine.startJob(input(good));
    targetId = started.id;
    await manifestStarted;

    // Poll listJobs while finishJob is suspended in writing the pending manifest.
    const pollPromise = engine.listJobs();
    await sleep(40);
    releaseManifestWrite();

    const jobs = await pollPromise;
    assert.equal(jobs.find((item) => item.id === started.id)?.status, "done");

    const firstSave = await engine.openJobFile(started.id);
    assert.equal(firstSave.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await firstSave.text())
        .digest("hex"),
      expectedHash,
    );

    const settledView = await engine.getJob(started.id);
    assert.equal(settledView?.status, "done");
    const secondSave = await engine.openJobFile(started.id);
    assert.equal(secondSave.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await secondSave.text())
        .digest("hex"),
      expectedHash,
    );
    await assert.rejects(access(path.join(root, started.id, "transfer")), { code: "ENOENT" });
    const manifestData = JSON.parse(
      await readFile(path.join(root, started.id, jobManifest), "utf8"),
    );
    assert.equal(manifestData.view.status, "done");
    assert.equal(manifestData.ready, undefined);
  },
);

portable(
  "EIO reading transfer directory after FFmpeg verification preserves output and publishes on retry",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const originalReaddir = fs.readdir;
    let targetId = "";
    let failInspectReaddir = true;
    let injectedEio = 0;
    const mocked = t.mock.method(fs, "readdir", async (dir, options) => {
      if (
        failInspectReaddir &&
        targetId &&
        path.resolve(String(dir)) === path.join(root, targetId, "transfer")
      ) {
        injectedEio += 1;
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return originalReaddir(dir, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });

    const started = await engine.startJob(input(good));
    targetId = started.id;
    const failed = await waitFor(started, (item) => item.status === "error");
    assert.ok(injectedEio >= 1);
    assert.doesNotMatch(failed.error, /complete file/i);
    assert.equal((await engine.openJobFile(started.id)).status, 404);
    const stagedName = `片段 [${good}].mp4`;
    assert.equal(
      await readFile(path.join(root, started.id, "transfer", stagedName), "utf8"),
      "synthetic video",
    );

    failInspectReaddir = false;
    const response = await engine.openJobFile(started.id);
    assert.equal(response.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await response.text())
        .digest("hex"),
      expectedHash,
    );
    const done = await engine.getJob(started.id);
    assert.equal(done?.status, "done");
    assert.equal(done?.filename, stagedName);
    await assert.rejects(access(path.join(root, started.id, "transfer")), { code: "ENOENT" });
  },
);

portable(
  "simultaneous publish and manifest EACCES preserves candidate across restart after permissions are restored",
  async (t) => {
    const directory = await mkdtemp(path.join(temp, "restore-eacces-both-"));
    const usePosixChmod = !windows && process.getuid?.() !== 0;
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    let lockedJobDir = "";
    let lockedFilesDir = "";
    t.after(async () => {
      if (usePosixChmod) {
        if (lockedFilesDir) await chmod(lockedFilesDir, 0o700).catch(() => undefined);
        if (lockedJobDir) await chmod(lockedJobDir, 0o700).catch(() => undefined);
      }
    });

    const firstScript = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const usePosixChmod = ${JSON.stringify(usePosixChmod)};
const originalMkdir = fs.mkdir;
const originalChmod = fs.chmod;
const originalRename = fs.rename;
const originalWriteFile = fs.writeFile;
let targetId = "";
let locked = false;
fs.mkdir = async (dir, options) => {
  const result = await originalMkdir(dir, options);
  if (!locked && targetId && path.resolve(String(dir)) === path.join(${JSON.stringify(directory)}, targetId, "files")) {
    locked = true;
    if (usePosixChmod) {
      await originalChmod(dir, 0o500);
      await originalChmod(path.dirname(dir), 0o500);
    }
  }
  return result;
};
if (!usePosixChmod) {
  fs.rename = async (from, to) => {
    if (locked && targetId && path.basename(path.dirname(String(to))) === "files") {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return originalRename(from, to);
  };
  fs.writeFile = async (file, data, options) => {
    if (locked && targetId && String(file).includes(targetId) && path.basename(String(file)).startsWith(".luopian-job.json")) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return originalWriteFile(file, data, options);
  };
}
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(good))});
targetId = started.id;
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: view?.status }));`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const { id } = JSON.parse(first.stdout);
    lockedJobDir = path.join(directory, id);
    lockedFilesDir = path.join(lockedJobDir, "files");
    const stagedFile = path.join(lockedJobDir, "transfer", `片段 [${good}].mp4`);

    assert.equal(await readFile(stagedFile, "utf8"), "synthetic video");
    assert.equal(
      JSON.parse(await readFile(path.join(lockedJobDir, jobManifest), "utf8")).view.status,
      "running",
    );

    if (usePosixChmod) {
      await chmod(lockedFilesDir, 0o700);
      await chmod(lockedJobDir, 0o700);
    }

    const secondScript = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(id)});
const saveRes = await engine.openJobFile(${JSON.stringify(id)});
const retried = await engine.retryJob(${JSON.stringify(id)});
let retryDone = await engine.getJob(retried.id);
while (retryDone && (retryDone.status === "queued" || retryDone.status === "running")) {
  await new Promise((r) => setTimeout(r, 25));
  retryDone = await engine.getJob(retried.id);
}
const retriedRes = await engine.openJobFile(retried.id);
await engine.shutdownDownloads();
console.log(JSON.stringify({
  recoveredStatus: found?.status,
  recoveredResumable: found?.resumable,
  recoveredHttp: saveRes.status,
  retriedIdDiffers: retried.id !== ${JSON.stringify(id)},
  retriedStatus: retryDone?.status,
  retriedHttp: retriedRes.status,
}));`;

    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", secondScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      recoveredStatus: "error",
      recoveredHttp: 404,
      retriedIdDiffers: true,
      retriedStatus: "done",
      retriedHttp: 200,
    });
    assert.equal(
      createHash("sha256")
        .update(await readFile(stagedFile))
        .digest("hex"),
      expectedHash,
    );
    assert.equal(
      JSON.parse(await readFile(path.join(lockedJobDir, jobManifest), "utf8")).unverified,
      true,
    );
  },
);

portable(
  "ready restart recovery preserves published MP4 and cleans leftover .f137.mp4 instead of deleting",
  async () => {
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const directory = await mkdtemp(path.join(temp, "restore-ready-leftover-"));
    const stagedName = `片段 [${good}].mp4`;
    const scratchName = `片段 [${good}].f137.mp4`;

    // Flow A: live EIO during inspectOutput records ready.bytes; even with leftover .f137.mp4 after rename, restart finishes done.
    const firstScript = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalReaddir = fs.readdir;
let targetId = "";
fs.readdir = async (dir, options) => {
  if (targetId && path.resolve(String(dir)) === path.join(${JSON.stringify(directory)}, targetId, "transfer")) {
    throw Object.assign(new Error("input/output error"), { code: "EIO" });
  }
  return originalReaddir(dir, options);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(good))});
targetId = started.id;
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: view?.status }));`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const { id: flowAId } = JSON.parse(first.stdout);
    const flowAManifest = JSON.parse(
      await readFile(path.join(directory, flowAId, jobManifest), "utf8"),
    );
    assert.equal(flowAManifest.ready?.filename, stagedName);
    assert.equal(flowAManifest.ready?.bytes, 15);

    // Move verified output into files/ while leaving a resumable .f137.mp4 in transfer/ before final manifest commit.
    await mkdir(path.join(directory, flowAId, "files"), { recursive: true });
    await rename(
      path.join(directory, flowAId, "transfer", stagedName),
      path.join(directory, flowAId, "files", stagedName),
    );
    await writeFile(path.join(directory, flowAId, "transfer", scratchName), "resumable stream");

    // Flow B: pending manifest without ready.bytes + leftover .f137.mp4 + valid files/ preserves files/ as unverified.
    const flowBId = randomUUID();
    await mkdir(path.join(directory, flowBId, "files"), { recursive: true });
    await mkdir(path.join(directory, flowBId, "transfer"), { recursive: true });
    await writeFile(path.join(directory, flowBId, "files", stagedName), "synthetic video");
    await writeFile(path.join(directory, flowBId, "transfer", scratchName), "resumable stream");
    await saveManifest(directory, flowBId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      ready: { filename: stagedName },
      view: {
        ...input(good),
        output: "mp4",
        id: flowBId,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: "Storage error",
        startedAt: Date.now() - 1000,
      },
    });

    const restartScript = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const byId = new Map(jobs.map((item) => [item.id, item]));
const resA = await engine.openJobFile(${JSON.stringify(flowAId)});
const resB = await engine.openJobFile(${JSON.stringify(flowBId)});
await engine.shutdownDownloads();
console.log(JSON.stringify({
  a: { status: byId.get(${JSON.stringify(flowAId)})?.status, http: resA.status, body: resA.status === 200 ? await resA.text() : null },
  b: { status: byId.get(${JSON.stringify(flowBId)})?.status, http: resB.status },
}));`;

    const restarted = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", restartScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(restarted.stdout), {
      a: { status: "done", http: 200, body: "synthetic video" },
      b: { status: "error", http: 404 },
    });
    await assert.rejects(access(path.join(directory, flowAId, "transfer")), { code: "ENOENT" });
    assert.equal(
      createHash("sha256")
        .update(await readFile(path.join(directory, flowAId, "files", stagedName)))
        .digest("hex"),
      expectedHash,
    );
    assert.equal(
      createHash("sha256")
        .update(await readFile(path.join(directory, flowBId, "files", stagedName)))
        .digest("hex"),
      expectedHash,
    );
    assert.equal(
      JSON.parse(await readFile(path.join(directory, flowBId, jobManifest), "utf8")).unverified,
      true,
    );
  },
);

portable(
  "pending publish never completes a truncated staged file even when ready.bytes is absent",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const originalReaddir = fs.readdir;
    let targetId = "";
    let failInspectReaddir = true;
    const mocked = t.mock.method(fs, "readdir", async (dir, options) => {
      if (
        failInspectReaddir &&
        targetId &&
        path.resolve(String(dir)) === path.join(root, targetId, "transfer")
      ) {
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return originalReaddir(dir, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mocked.mock.restore();
      syncBuiltinESMExports();
    });

    // Case A: trusted bytes saved at verifyOutput; truncating staged file to 3 bytes rejects completion.
    const started = await engine.startJob(input(good));
    targetId = started.id;
    await waitFor(started, (item) => item.status === "error");
    const stagedName = `片段 [${good}].mp4`;
    const stagedPath = path.join(root, started.id, "transfer", stagedName);
    const pendingManifest = JSON.parse(
      await readFile(path.join(root, started.id, jobManifest), "utf8"),
    );
    assert.equal(pendingManifest.ready?.bytes, 15);
    await truncate(stagedPath, 3);
    failInspectReaddir = false;

    assert.equal((await engine.openJobFile(started.id)).status, 404);
    const rejectedView = await engine.getJob(started.id);
    assert.equal(rejectedView?.status, "error");
    assert.match(rejectedView?.error ?? "", /complete file/);

    // Case B: ready manifest lacking bytes never auto-publishes a corrupt MP4 or unproved MP3 as done.
    const directory = await mkdtemp(path.join(temp, "restore-ready-truncated-"));
    const corruptId = randomUUID();
    const mp3Id = randomUUID();
    const mp3Name = `片段 [${audioVideo}].mp3`;

    await mkdir(path.join(directory, corruptId, "files"), { recursive: true });
    await mkdir(path.join(directory, corruptId, "transfer"), { recursive: true });
    await writeFile(path.join(directory, corruptId, "transfer", stagedName), "cut-off truncated");
    await saveManifest(directory, corruptId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      ready: { filename: stagedName },
      view: {
        ...input(good),
        output: "mp4",
        id: corruptId,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: "Storage error",
        startedAt: Date.now() - 2000,
      },
    });

    await mkdir(path.join(directory, mp3Id, "files"), { recursive: true });
    await mkdir(path.join(directory, mp3Id, "transfer"), { recursive: true });
    await writeFile(path.join(directory, mp3Id, "transfer", mp3Name), "frame-truncated mp3");
    await saveManifest(directory, mp3Id, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      ready: { filename: mp3Name },
      view: {
        url: video(audioVideo),
        quality: "best",
        output: "mp3",
        id: mp3Id,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: "Storage error",
        startedAt: Date.now() - 1000,
      },
    });

    const script = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = new Map((await engine.listJobs()).map((item) => [item.id, item]));
const corruptHttp = (await engine.openJobFile(${JSON.stringify(corruptId)})).status;
const mp3Http = (await engine.openJobFile(${JSON.stringify(mp3Id)})).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({
  corruptStatus: jobs.get(${JSON.stringify(corruptId)})?.status,
  corruptHttp,
  mp3Status: jobs.get(${JSON.stringify(mp3Id)})?.status,
  mp3Http,
}));`;

    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(stdout), {
      corruptStatus: "error",
      corruptHttp: 404,
      mp3Status: "error",
      mp3Http: 404,
    });
    await assert.rejects(access(path.join(directory, corruptId, "transfer")), { code: "ENOENT" });
    assert.equal(
      await readFile(path.join(directory, mp3Id, "transfer", mp3Name), "utf8"),
      "frame-truncated mp3",
    );
    assert.equal(
      JSON.parse(await readFile(path.join(directory, mp3Id, jobManifest), "utf8")).unverified,
      true,
    );
  },
);

portable(
  "first FFmpeg verification hitting temporary Permission denied preserves output and publishes after permissions are restored",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const usePosixChmod =
      process.env.LUOPIAN_TEST_PERMISSION_MARKER !== "1" && !windows && process.getuid?.() !== 0;
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const stagedName = `片段 [${good}].mp4`;
    const originalLstat = fs.lstat;
    const originalChmod = fs.chmod;
    const originalWriteFile = fs.writeFile;
    let lockedOnce = false;
    let lockedPath = "";
    t.after(async () => {
      if (usePosixChmod && lockedPath) await chmod(lockedPath, 0o600).catch(() => undefined);
    });

    const mockedLstat = t.mock.method(fs, "lstat", async (target, ...rest) => {
      const stats = await originalLstat(target, ...rest);
      if (
        !lockedOnce &&
        path.basename(String(target)) === stagedName &&
        path.basename(path.dirname(String(target))) === "transfer" &&
        stats.isFile() &&
        stats.size > 0
      ) {
        lockedOnce = true;
        lockedPath = String(target);
        if (usePosixChmod) await originalChmod(lockedPath, 0o000);
        else await originalWriteFile(lockedPath, "no-perm video!!");
      }
      return stats;
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedLstat.mock.restore();
      syncBuiltinESMExports();
    });

    // Subcase A: in-service recovery once read permission is restored.
    const started = await engine.startJob(input(good));
    const failed = await waitFor(started, (item) => item.status === "error");
    assert.equal(lockedOnce, true);
    assert.doesNotMatch(failed.error, /complete file/i);
    assert.equal((await engine.openJobFile(started.id)).status, 404);
    const pendingManifest = JSON.parse(
      await readFile(path.join(root, started.id, jobManifest), "utf8"),
    );
    assert.equal(pendingManifest.finishedAt, null);
    assert.deepEqual(pendingManifest.ready, { filename: stagedName, bytes: 15, verify: true });

    if (usePosixChmod) await chmod(lockedPath, 0o600);
    else await writeFile(lockedPath, "synthetic video");

    const response = await engine.openJobFile(started.id);
    assert.equal(response.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await response.text())
        .digest("hex"),
      expectedHash,
    );
    const done = await engine.getJob(started.id);
    assert.equal(done?.status, "done");
    assert.equal(done?.filename, stagedName);
    await assert.rejects(access(path.join(root, started.id, "transfer")), { code: "ENOENT" });

    // Subcase B: across restart when shutdown happens before permissions are restored.
    mockedLstat.mock.restore();
    syncBuiltinESMExports();
    const directory = await mkdtemp(path.join(temp, "restore-verify-eacces-"));
    let restartFile = "";
    t.after(async () => {
      if (usePosixChmod && restartFile) await chmod(restartFile, 0o600).catch(() => undefined);
    });

    const firstScript = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const usePosixChmod = ${JSON.stringify(usePosixChmod)};
const originalLstat = fs.lstat;
const originalChmod = fs.chmod;
const originalWriteFile = fs.writeFile;
let lockedOnce = false;
fs.lstat = async (target, ...rest) => {
  const stats = await originalLstat(target, ...rest);
  if (
    !lockedOnce &&
    path.basename(String(target)) === ${JSON.stringify(stagedName)} &&
    path.basename(path.dirname(String(target))) === "transfer" &&
    stats.isFile() &&
    stats.size > 0
  ) {
    lockedOnce = true;
    if (usePosixChmod) await originalChmod(target, 0o000);
    else await originalWriteFile(target, "no-perm video!!");
  }
  return stats;
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(input(good))});
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
const http = (await engine.openJobFile(started.id)).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: view?.status, http, lockedOnce }));`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const firstResult = JSON.parse(first.stdout);
    assert.equal(firstResult.lockedOnce, true);
    assert.equal(firstResult.status, "error");
    assert.equal(firstResult.http, 404);
    restartFile = path.join(directory, firstResult.id, "transfer", stagedName);
    const persisted = JSON.parse(
      await readFile(path.join(directory, firstResult.id, jobManifest), "utf8"),
    );
    assert.deepEqual(persisted.ready, { filename: stagedName, bytes: 15, verify: true });

    if (usePosixChmod) await chmod(restartFile, 0o600);
    else await writeFile(restartFile, "synthetic video");

    const secondScript = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(firstResult.id)});
const res = await engine.openJobFile(${JSON.stringify(firstResult.id)});
const body = res.status === 200 ? await res.text() : null;
await engine.shutdownDownloads();
console.log(JSON.stringify({ status: found?.status, http: res.status, body }));`;

    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", secondScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      status: "done",
      http: 200,
      body: "synthetic video",
    });
    await assert.rejects(access(path.join(directory, firstResult.id, "transfer")), {
      code: "ENOENT",
    });
  },
);

portable(
  "pre-verify lstat EIO followed by truncation never publishes the truncated file as done, while intact files still recover",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const stagedName = `片段 [${good}].mp4`;
    const originalLstat = fs.lstat;
    const originalOpen = fs.open;
    const originalRename = fs.rename;
    const originalWriteFile = fs.writeFile;

    let failLstatCalls = new Set();
    let failOpenCalls = new Set();
    let lstatCalls = 0;
    let openCalls = 0;
    let overwriteOnPendingCommit = null;
    let observedPendingManifest = null;
    let targetId = "";

    const mockedLstat = t.mock.method(fs, "lstat", async (target, ...rest) => {
      if (
        targetId &&
        path.resolve(String(target)) === path.join(root, targetId, "transfer", stagedName)
      ) {
        lstatCalls += 1;
        if (failLstatCalls.has(lstatCalls)) {
          throw Object.assign(new Error("input/output error"), { code: "EIO" });
        }
      }
      return originalLstat(target, ...rest);
    });
    const mockedOpen = t.mock.method(fs, "open", async (target, ...rest) => {
      if (
        targetId &&
        path.resolve(String(target)) === path.join(root, targetId, "transfer", stagedName)
      ) {
        openCalls += 1;
        if (failOpenCalls.has(openCalls)) {
          throw Object.assign(new Error("input/output error"), { code: "EIO" });
        }
      }
      return originalOpen(target, ...rest);
    });
    const mockedRename = t.mock.method(fs, "rename", async (from, to) => {
      if (targetId && String(to).includes(targetId) && path.basename(String(to)) === jobManifest) {
        const saved = JSON.parse(await readFile(String(from), "utf8").catch(() => "null"));
        if (saved?.ready?.verify === true && saved?.view?.id === targetId) {
          observedPendingManifest = saved;
          if (overwriteOnPendingCommit !== null) {
            await originalWriteFile(
              path.join(root, targetId, "transfer", stagedName),
              overwriteOnPendingCommit,
            );
          }
        }
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedLstat.mock.restore();
      mockedOpen.mock.restore();
      mockedRename.mock.restore();
      syncBuiltinESMExports();
    });

    const resetCase = (lstatSet, openSet, overwrite = null) => {
      failLstatCalls = new Set(lstatSet);
      failOpenCalls = new Set(openSet);
      lstatCalls = 0;
      openCalls = 0;
      overwriteOnPendingCommit = overwrite;
      observedPendingManifest = null;
      targetId = "";
    };

    // Subcase A: pre-verify lstat #1 throws EIO alone; open + handle.stat() recovers byte size and publishes as done.
    resetCase([1], []);
    const handleRecovered = await engine.startJob(input(good));
    targetId = handleRecovered.id;
    const doneHandle = await waitFor(handleRecovered, (item) => item.status === "done");
    assert.equal(observedPendingManifest, null);
    assert.equal(doneHandle.filename, stagedName);
    const handleRes = await engine.openJobFile(handleRecovered.id);
    assert.equal(handleRes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await handleRes.text())
        .digest("hex"),
      expectedHash,
    );

    // Subcase B: pre-verify lstat #1 + post-verify lstat #2 throw EIO while open captures beforeSize = 15.
    resetCase([1, 2], [], "synthet");
    const truncatedHybrid = await engine.startJob(input(good));
    targetId = truncatedHybrid.id;
    const failedHybrid = await waitFor(
      truncatedHybrid,
      (item) => item.status === "error" && /complete file/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: stagedName,
      bytes: 15,
      verify: true,
    });
    assert.equal(failedHybrid.status, "error");
    assert.equal((await engine.openJobFile(truncatedHybrid.id)).status, 404);

    resetCase([1, 2], []);
    const intactHybrid = await engine.startJob(input(good));
    targetId = intactHybrid.id;
    const doneHybrid = await waitFor(intactHybrid, (item) => item.status === "done");
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: stagedName,
      bytes: 15,
      verify: true,
    });
    assert.equal(doneHybrid.filename, stagedName);
    const hybridRes = await engine.openJobFile(intactHybrid.id);
    assert.equal(hybridRes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(await hybridRes.text())
        .digest("hex"),
      expectedHash,
    );

    // Subcase C1: both lstat #1 and open #1 fail EIO (size unknown), then overwritten with corrupt data -> failClean.
    resetCase([1], [1], "cut-off");
    const corruptUnknown = await engine.startJob(input(good));
    targetId = corruptUnknown.id;
    const failedCorruptUnknown = await waitFor(
      corruptUnknown,
      (item) => item.status === "error" && /complete file/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, { filename: stagedName, verify: true });
    assert.equal(observedPendingManifest?.ready?.bytes, undefined);
    assert.equal(failedCorruptUnknown.status, "error");
    assert.equal((await engine.openJobFile(corruptUnknown.id)).status, 404);

    // Subcase C2: both lstat #1 and open #1 fail EIO, then truncated to playable bytes -> unverified error, 404, preserved.
    resetCase([1], [1], "synthet");
    const playableUnknown = await engine.startJob(input(good));
    targetId = playableUnknown.id;
    const unverifiedPlayable = await waitFor(
      playableUnknown,
      (item) => item.status === "error" && /interrupted/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, { filename: stagedName, verify: true });
    assert.equal(unverifiedPlayable.status, "error");
    assert.equal((await engine.openJobFile(playableUnknown.id)).status, 404);
    const playableManifest = JSON.parse(
      await readFile(path.join(root, playableUnknown.id, jobManifest), "utf8"),
    );
    assert.equal(playableManifest.unverified, true);
    assert.equal(playableManifest.ready, undefined);
    assert.equal(
      await readFile(path.join(root, playableUnknown.id, "transfer", stagedName), "utf8"),
      "synthet",
    );

    // Subcase C3: both lstat #1 and open #1 fail EIO, file stays intact -> unverified error, 404, intact file preserved.
    resetCase([1], [1]);
    const intactUnknown = await engine.startJob(input(good));
    targetId = intactUnknown.id;
    const unverifiedIntact = await waitFor(
      intactUnknown,
      (item) => item.status === "error" && /interrupted/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, { filename: stagedName, verify: true });
    assert.equal(unverifiedIntact.status, "error");
    assert.equal((await engine.openJobFile(intactUnknown.id)).status, 404);
    const intactManifest = JSON.parse(
      await readFile(path.join(root, intactUnknown.id, jobManifest), "utf8"),
    );
    assert.equal(intactManifest.unverified, true);
    assert.equal(intactManifest.ready, undefined);
    assert.equal(
      await readFile(path.join(root, intactUnknown.id, "transfer", stagedName), "utf8"),
      "synthetic video",
    );

    // Subcase D: post-verify (after) lstat #2 throws EIO, then file is truncated -> must fail, never done.
    resetCase([2], [], "cut-off");
    const truncatedPost = await engine.startJob(input(good));
    targetId = truncatedPost.id;
    const failedPost = await waitFor(
      truncatedPost,
      (item) => item.status === "error" && /complete file/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: stagedName,
      bytes: 15,
      verify: true,
    });
    assert.equal(failedPost.status, "error");
    assert.equal((await engine.openJobFile(truncatedPost.id)).status, 404);
  },
);

portable(
  "re-verified output whose final manifest write hits EACCES stays savable in-service and across restart, and legacy ready.verify without bytes preserves files/",
  async (t) => {
    const directory = await mkdtemp(path.join(temp, "reverify-eacces-restart-"));
    const usePosixChmod =
      process.env.LUOPIAN_TEST_PERMISSION_MARKER !== "1" && !windows && process.getuid?.() !== 0;
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const stagedName = `片段 [${good}].mp4`;
    let lockedJobDir = "";
    let lockedStagedFile = "";
    t.after(async () => {
      if (usePosixChmod) {
        if (lockedStagedFile) await chmod(lockedStagedFile, 0o600).catch(() => undefined);
        if (lockedJobDir) await chmod(lockedJobDir, 0o700).catch(() => undefined);
      }
    });

    // Subcase A: re-verification succeeds and publishes to files/, then final manifest persist hits EACCES.
    const firstScript = `import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const usePosixChmod = ${JSON.stringify(usePosixChmod)};
const rootDir = ${JSON.stringify(directory)};
const stagedName = ${JSON.stringify(stagedName)};
const originalLstat = fs.lstat;
const originalChmod = fs.chmod;
const originalMkdir = fs.mkdir;
const originalWriteFile = fs.writeFile;
const originalReadFile = fs.readFile;
let targetId = "";
let lockedOnce = false;
let lockedPath = "";
let lockManifestWrites = false;
fs.lstat = async (target, ...rest) => {
  const stats = await originalLstat(target, ...rest);
  if (
    !lockedOnce &&
    path.basename(String(target)) === stagedName &&
    path.basename(path.dirname(String(target))) === "transfer" &&
    stats.isFile() &&
    stats.size > 0
  ) {
    lockedOnce = true;
    lockedPath = String(target);
    if (usePosixChmod) await originalChmod(lockedPath, 0o000);
    else await originalWriteFile(lockedPath, "no-perm video!!");
  }
  return stats;
};
if (!usePosixChmod) {
  fs.writeFile = async (file, data, options) => {
    if (
      lockManifestWrites &&
      targetId &&
      String(file).includes(targetId) &&
      path.basename(String(file)).startsWith(".luopian-job.json")
    ) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return originalWriteFile(file, data, options);
  };
}
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
try {
  const started = await engine.startJob(${JSON.stringify(input(good))});
  targetId = started.id;
  let view = await engine.getJob(started.id);
  while (view && view.status === "running") {
    await new Promise((r) => setTimeout(r, 25));
    view = await engine.getJob(started.id);
  }
  const jobDir = path.join(rootDir, started.id);
  const pendingManifest = JSON.parse(await originalReadFile(path.join(jobDir, ${JSON.stringify(jobManifest)}), "utf8"));
  if (usePosixChmod) await originalChmod(lockedPath, 0o600);
  else await originalWriteFile(lockedPath, "synthetic video");
  await originalMkdir(path.join(jobDir, "files"), { mode: 0o700, recursive: true });
  lockManifestWrites = true;
  if (usePosixChmod) await originalChmod(jobDir, 0o500);

  const firstSave = await engine.openJobFile(started.id);
  const secondSave = await engine.openJobFile(started.id);
  const firstHash = firstSave.status === 200
    ? createHash("sha256").update(Buffer.from(await firstSave.arrayBuffer())).digest("hex")
    : null;
  const secondHash = secondSave.status === 200
    ? createHash("sha256").update(Buffer.from(await secondSave.arrayBuffer())).digest("hex")
    : null;
  const staleManifest = JSON.parse(await originalReadFile(path.join(jobDir, ${JSON.stringify(jobManifest)}), "utf8"));
  await engine.shutdownDownloads();
  console.log(JSON.stringify({
    id: started.id,
    lockedOnce,
    pendingReady: pendingManifest.ready,
    firstHttp: firstSave.status,
    secondHttp: secondSave.status,
    firstHash,
    secondHash,
    staleFinishedAt: staleManifest.finishedAt,
    staleReady: staleManifest.ready,
  }));
} catch (error) {
  if (usePosixChmod && targetId) await originalChmod(path.join(rootDir, targetId), 0o700).catch(() => undefined);
  if (usePosixChmod && lockedPath) await originalChmod(lockedPath, 0o600).catch(() => undefined);
  throw error;
}`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const firstResult = JSON.parse(first.stdout);
    lockedJobDir = path.join(directory, firstResult.id);
    lockedStagedFile = path.join(lockedJobDir, "transfer", stagedName);
    const publishedFile = path.join(lockedJobDir, "files", stagedName);

    assert.equal(firstResult.lockedOnce, true);
    assert.deepEqual(firstResult.pendingReady, { filename: stagedName, bytes: 15, verify: true });
    assert.equal(firstResult.firstHttp, 200);
    assert.equal(firstResult.secondHttp, 200);
    assert.equal(firstResult.firstHash, expectedHash);
    assert.equal(firstResult.secondHash, expectedHash);
    assert.equal(firstResult.staleFinishedAt, null);
    assert.deepEqual(firstResult.staleReady, { filename: stagedName, bytes: 15, verify: true });
    assert.equal(await readFile(publishedFile, "utf8"), "synthetic video");

    if (usePosixChmod) {
      await chmod(lockedJobDir, 0o700);
    }

    const secondScript = `import { createHash } from "node:crypto";
const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(firstResult.id)});
const saveRes = await engine.openJobFile(${JSON.stringify(firstResult.id)});
const hash = saveRes.status === 200
  ? createHash("sha256").update(Buffer.from(await saveRes.arrayBuffer())).digest("hex")
  : null;
await engine.shutdownDownloads();
console.log(JSON.stringify({
  status: found?.status,
  bytes: found?.bytes,
  filename: found?.filename,
  http: saveRes.status,
  hash,
}));`;

    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", secondScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      status: "done",
      bytes: 15,
      filename: stagedName,
      http: 200,
      hash: expectedHash,
    });
    await assert.rejects(() => access(path.join(lockedJobDir, "transfer")), { code: "ENOENT" });
    assert.equal(await readFile(publishedFile, "utf8"), "synthetic video");
    const finalManifest = JSON.parse(await readFile(path.join(lockedJobDir, jobManifest), "utf8"));
    assert.equal(finalManifest.view.status, "done");
    assert.equal(typeof finalManifest.finishedAt, "number");
    assert.equal(finalManifest.ready, undefined);

    // Subcase B: ready.verify without bytes (legacy or unknown pre-size) preserves published files/ rather than deleting.
    const legacyDir = await mkdtemp(path.join(temp, "reverify-nobytes-dest-"));
    const legacyId = randomUUID();
    const legacyPublished = path.join(legacyDir, legacyId, "files", stagedName);
    await mkdir(path.dirname(legacyPublished), { recursive: true });
    await writeFile(legacyPublished, "synthetic video");
    await saveManifest(legacyDir, legacyId, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      staged: true,
      ready: { filename: stagedName, verify: true },
      view: {
        ...input(good),
        output: "mp4",
        id: legacyId,
        status: "error",
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: "Storage error",
        startedAt: Date.now() - 1000,
      },
    });
    const legacyRestartScript = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(legacyId)});
const http = (await engine.openJobFile(${JSON.stringify(legacyId)})).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({ status: found?.status, http }));`;
    const legacyRestart = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", legacyRestartScript],
      {
        env: { ...process.env, LUOPIAN_ROOT: legacyDir, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(legacyRestart.stdout), { status: "error", http: 404 });
    assert.equal(await readFile(legacyPublished, "utf8"), "synthetic video");
    const legacyManifest = JSON.parse(
      await readFile(path.join(legacyDir, legacyId, jobManifest), "utf8"),
    );
    assert.equal(legacyManifest.unverified, true);
    assert.equal(legacyManifest.ready, undefined);
    assert.equal(legacyManifest.view.status, "error");
  },
);

portable(
  "post-verify lstat EIO preserves original bytes on ready.verify so a frame-truncated playable MP3 is rejected",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const mp3Name = `片段 [${audioVideo}].mp3`;
    const mp3Input = { url: video(audioVideo), quality: "best", output: "mp3", lang: "en" };
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const originalLstat = fs.lstat;
    const originalRename = fs.rename;
    const originalWriteFile = fs.writeFile;

    let targetId = "";
    let lstatCount = 0;
    let truncateOnPendingCommit = false;
    let observedPendingManifest = null;

    const mockedLstat = t.mock.method(fs, "lstat", async (target, ...rest) => {
      if (
        targetId &&
        path.resolve(String(target)) === path.join(root, targetId, "transfer", mp3Name)
      ) {
        lstatCount += 1;
        if (lstatCount === 2) {
          throw Object.assign(new Error("io error"), { code: "EIO" });
        }
      }
      return originalLstat(target, ...rest);
    });
    const mockedRename = t.mock.method(fs, "rename", async (from, to) => {
      if (targetId && String(to).includes(targetId) && path.basename(String(to)) === jobManifest) {
        const saved = JSON.parse(await readFile(String(from), "utf8").catch(() => "null"));
        if (saved?.ready?.verify === true && saved?.view?.id === targetId) {
          observedPendingManifest = saved;
          if (truncateOnPendingCommit) {
            await originalWriteFile(path.join(root, targetId, "transfer", mp3Name), "synthet");
          }
        }
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedLstat.mock.restore();
      mockedRename.mock.restore();
      syncBuiltinESMExports();
    });

    // Subcase A: post-verify lstat hits EIO, then MP3 is truncated to a shorter playable frame sequence.
    lstatCount = 0;
    truncateOnPendingCommit = true;
    observedPendingManifest = null;
    const truncated = await engine.startJob(mp3Input);
    targetId = truncated.id;
    const failedTruncated = await waitFor(
      truncated,
      (item) => item.status === "error" && item.error !== "Storage error",
    );
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: mp3Name,
      bytes: 15,
      verify: true,
    });
    assert.equal(failedTruncated.status, "error");
    assert.match(failedTruncated.error ?? "", /complete file/);
    assert.equal((await engine.openJobFile(truncated.id)).status, 404);

    // Subcase B: control with the same post-verify lstat EIO and an intact 15-byte MP3 recovers cleanly.
    lstatCount = 0;
    truncateOnPendingCommit = false;
    observedPendingManifest = null;
    targetId = "";
    const intact = await engine.startJob(mp3Input);
    targetId = intact.id;
    const doneIntact = await waitFor(intact, (item) => item.status === "done");
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: mp3Name,
      bytes: 15,
      verify: true,
    });
    assert.equal(doneIntact.filename, mp3Name);

    const intactRes = await engine.openJobFile(intact.id);
    assert.equal(intactRes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(await intactRes.arrayBuffer()))
        .digest("hex"),
      expectedHash,
    );
  },
);

portable(
  "pre-verify lstat EIO on MP3 recovers intact audio via file-handle fallback and never publishes frame-truncated MP3 in-service or across restart",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const mp3Name = `片段 [${audioVideo}].mp3`;
    const mp3Input = { url: video(audioVideo), quality: "best", output: "mp3", lang: "en" };
    const expectedHash = createHash("sha256").update("synthetic video").digest("hex");
    const originalLstat = fs.lstat;
    const originalOpen = fs.open;
    const originalRename = fs.rename;
    const originalWriteFile = fs.writeFile;

    let failLstatCalls = new Set();
    let failOpenCalls = new Set();
    let lstatCalls = 0;
    let openCalls = 0;
    let overwriteOnPendingCommit = null;
    let observedPendingManifest = null;
    let targetId = "";

    const mockedLstat = t.mock.method(fs, "lstat", async (target, ...rest) => {
      if (
        targetId &&
        path.resolve(String(target)) === path.join(root, targetId, "transfer", mp3Name)
      ) {
        lstatCalls += 1;
        if (failLstatCalls.has(lstatCalls)) {
          throw Object.assign(new Error("io error"), { code: "EIO" });
        }
      }
      return originalLstat(target, ...rest);
    });
    const mockedOpen = t.mock.method(fs, "open", async (target, ...rest) => {
      if (
        targetId &&
        path.resolve(String(target)) === path.join(root, targetId, "transfer", mp3Name)
      ) {
        openCalls += 1;
        if (failOpenCalls.has(openCalls)) {
          throw Object.assign(new Error("io error"), { code: "EIO" });
        }
      }
      return originalOpen(target, ...rest);
    });
    const mockedRename = t.mock.method(fs, "rename", async (from, to) => {
      if (targetId && String(to).includes(targetId) && path.basename(String(to)) === jobManifest) {
        const saved = JSON.parse(await readFile(String(from), "utf8").catch(() => "null"));
        if (saved?.ready?.verify === true && saved?.view?.id === targetId) {
          observedPendingManifest = saved;
          if (overwriteOnPendingCommit !== null) {
            await originalWriteFile(
              path.join(root, targetId, "transfer", mp3Name),
              overwriteOnPendingCommit,
            );
          }
        }
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedLstat.mock.restore();
      mockedOpen.mock.restore();
      mockedRename.mock.restore();
      syncBuiltinESMExports();
    });

    const resetCase = (lstatSet, openSet, overwrite = null) => {
      failLstatCalls = new Set(lstatSet);
      failOpenCalls = new Set(openSet);
      lstatCalls = 0;
      openCalls = 0;
      overwriteOnPendingCommit = overwrite;
      observedPendingManifest = null;
      targetId = "";
    };

    // Subcase A: pre-verify lstat #1 throws EIO on MP3, open + handle.stat() recovers -> done / 200.
    resetCase([1], []);
    const handleMp3 = await engine.startJob(mp3Input);
    targetId = handleMp3.id;
    const doneHandle = await waitFor(handleMp3, (item) => item.status === "done");
    assert.equal(doneHandle.filename, mp3Name);
    const handleRes = await engine.openJobFile(handleMp3.id);
    assert.equal(handleRes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(await handleRes.arrayBuffer()))
        .digest("hex"),
      expectedHash,
    );

    // Subcase B: pre-verify lstat #1 + post-verify lstat #2 hit EIO while open captures 15 bytes.
    resetCase([1, 2], [], "synthet");
    const truncatedHybridMp3 = await engine.startJob(mp3Input);
    targetId = truncatedHybridMp3.id;
    const failedHybridMp3 = await waitFor(
      truncatedHybridMp3,
      (item) => item.status === "error" && /complete file/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: mp3Name,
      bytes: 15,
      verify: true,
    });
    assert.equal(failedHybridMp3.status, "error");
    assert.equal((await engine.openJobFile(truncatedHybridMp3.id)).status, 404);

    resetCase([1, 2], []);
    const intactHybridMp3 = await engine.startJob(mp3Input);
    targetId = intactHybridMp3.id;
    const doneHybridMp3 = await waitFor(intactHybridMp3, (item) => item.status === "done");
    assert.deepEqual(observedPendingManifest?.ready, {
      filename: mp3Name,
      bytes: 15,
      verify: true,
    });
    assert.equal(doneHybridMp3.filename, mp3Name);
    const intactHybridRes = await engine.openJobFile(intactHybridMp3.id);
    assert.equal(intactHybridRes.status, 200);
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(await intactHybridRes.arrayBuffer()))
        .digest("hex"),
      expectedHash,
    );

    // Subcase C: both pre-verify lstat #1 and open #1 fail EIO on MP3, frame-truncated playable "synthet" in-service.
    resetCase([1], [1], "synthet");
    const unknownInService = await engine.startJob(mp3Input);
    targetId = unknownInService.id;
    const unverifiedInService = await waitFor(
      unknownInService,
      (item) => item.status === "error" && /interrupted/.test(item.error ?? ""),
    );
    assert.deepEqual(observedPendingManifest?.ready, { filename: mp3Name, verify: true });
    assert.equal(observedPendingManifest?.ready?.bytes, undefined);
    assert.equal(unverifiedInService.status, "error");
    assert.equal((await engine.openJobFile(unknownInService.id)).status, 404);
    const inServiceManifest = JSON.parse(
      await readFile(path.join(root, unknownInService.id, jobManifest), "utf8"),
    );
    assert.equal(inServiceManifest.unverified, true);
    assert.equal(inServiceManifest.ready, undefined);

    // Subcase D: both pre-verify lstat #1 and open #1 fail EIO on MP3, truncated before restart.
    const directory = await mkdtemp(path.join(temp, "mp3-preverify-restart-"));
    const childScript1 = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const rootDir = ${JSON.stringify(directory)};
const mp3Name = ${JSON.stringify(mp3Name)};
const originalLstat = fs.lstat;
const originalOpen = fs.open;
const originalRename = fs.rename;
const originalReadFile = fs.readFile;
let targetId = "";
let lstatCount = 0;
let openCount = 0;
fs.lstat = async (target, ...rest) => {
  if (targetId && path.resolve(String(target)) === path.join(rootDir, targetId, "transfer", mp3Name)) {
    lstatCount += 1;
    if (lstatCount === 1) throw Object.assign(new Error("io error"), { code: "EIO" });
  }
  return originalLstat(target, ...rest);
};
fs.open = async (target, ...rest) => {
  if (targetId && path.resolve(String(target)) === path.join(rootDir, targetId, "transfer", mp3Name)) {
    openCount += 1;
    if (openCount === 1) throw Object.assign(new Error("io error"), { code: "EIO" });
  }
  return originalOpen(target, ...rest);
};
fs.rename = async (from, to) => {
  const result = await originalRename(from, to);
  if (targetId && String(to).includes(targetId) && path.basename(String(to)) === ${JSON.stringify(jobManifest)}) {
    const saved = JSON.parse(await originalReadFile(String(to), "utf8").catch(() => "null"));
    if (saved?.ready?.verify === true && saved?.view?.id === targetId) {
      console.log(JSON.stringify({ id: targetId, ready: saved.ready }));
      process.exit(0);
    }
  }
  return result;
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const started = await engine.startJob(${JSON.stringify(mp3Input)});
targetId = started.id;
setInterval(() => {}, 1000);`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", childScript1],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const { id: restartId, ready: committedReady } = JSON.parse(first.stdout);
    assert.deepEqual(committedReady, { filename: mp3Name, verify: true });
    assert.equal(committedReady.bytes, undefined);

    const restartStaged = path.join(directory, restartId, "transfer", mp3Name);
    await writeFile(restartStaged, "synthet");

    const childScript2 = `const engine = await import(${JSON.stringify(engineUrl)});
const jobs = await engine.listJobs();
const found = jobs.find((item) => item.id === ${JSON.stringify(restartId)});
const http = (await engine.openJobFile(${JSON.stringify(restartId)})).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({ status: found?.status, http }));`;

    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", childScript2],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(second.stdout), { status: "error", http: 404 });
    const restartManifest = JSON.parse(
      await readFile(path.join(directory, restartId, jobManifest), "utf8"),
    );
    assert.equal(restartManifest.unverified, true);
    assert.equal(restartManifest.ready, undefined);
    assert.equal(restartManifest.view.status, "error");
    assert.equal(await readFile(restartStaged, "utf8"), "synthet");
  },
);

portable(
  "multi-track video+audio reports second track, merge, and verify stages before reaching 100%",
  async () => {
    const runScenario = async (knownSizes) => {
      const directory = await mkdtemp(path.join(temp, "multitrack-"));
      const stateDir = path.join(directory, "gates");
      const rootDir = path.join(directory, "jobs");
      await mkdir(stateDir, { recursive: true });
      await mkdir(rootDir, { recursive: true });

      const toolPath = path.join(directory, "multitrack-tool.mjs");
      const toolSource = `import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const stateDir = ${JSON.stringify(stateDir)};
const knownSizes = ${JSON.stringify(knownSizes)};
const waitGate = async (name) => {
  await writeFile(path.join(stateDir, name + ".entered"), "1");
  while (!existsSync(path.join(stateDir, name + ".release"))) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

if (args.length === 1) {
  console.log("2026.11.14");
  process.exit(0);
}
if (args[0] === "-nostdin") {
  await waitGate("verify");
  process.exit(0);
}

const dir = args[args.indexOf("-P") + 1];
const output = path.join(dir, "片段 [" + ${JSON.stringify(good)} + "].mp4");
const tracks = knownSizes
  ? [
      { format_id: "137", vcodec: "avc1", acodec: "none", filesize: 800, filesize_approx: null },
      { format_id: "140", vcodec: "none", acodec: "mp4a", filesize: 200, filesize_approx: null },
    ]
  : [
      { format_id: "137", vcodec: "avc1", acodec: "none", filesize: null, filesize_approx: 800 },
      { format_id: "140", vcodec: "none", acodec: "mp4a", filesize: null, filesize_approx: 200 },
    ];
console.log("luopian-tracks:" + JSON.stringify(tracks));
console.log(
  knownSizes
    ? "luopian-progress:50.0%|4 MiB/s|00:01|downloading|137|avc1|none|400|800|NA"
    : "luopian-progress:~50.0%|Unknown B/s|Unknown|downloading|137|avc1|none|400|NA|800"
);
await waitGate("track1");
console.log(
  knownSizes
    ? "luopian-progress:100%|4 MiB/s|NA|finished|137|avc1|none|800|800|NA"
    : "luopian-progress:100%|4 MiB/s|NA|finished|137|avc1|none|NA|NA|800"
);
console.log(
  knownSizes
    ? "luopian-progress:50.0%|2 MiB/s|00:01|downloading|140|none|mp4a|100|200|NA"
    : "luopian-progress:~50.0%|1 MiB/s|00:01|downloading|140|none|mp4a|100|NA|200"
);
await waitGate("track2");
console.log(
  knownSizes
    ? "luopian-progress:100%|2 MiB/s|NA|finished|140|none|mp4a|200|200|NA"
    : "luopian-progress:100%|2 MiB/s|NA|finished|140|none|mp4a|NA|NA|200"
);
console.log("luopian-postprocess:started|Merger");
await writeFile(output, "synthetic merged mp4");
await waitGate("merge");
console.log("luopian-postprocess:finished|Merger");
console.log("luopian-file:" + JSON.stringify(output));
`;
      await writeFile(toolPath, toolSource, { mode: 0o700 });

      const script = `import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const engine = await import(${JSON.stringify(engineUrl)});
const stateDir = ${JSON.stringify(stateDir)};
const waitFile = async (file) => {
  while (!existsSync(path.join(stateDir, file))) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};
const advance = async (name) => {
  await writeFile(path.join(stateDir, name + ".release"), "1");
};

const started = await engine.startJob(${JSON.stringify(input(good))});
await waitFile("track1.entered");
const atTrack1 = await engine.getJob(started.id);
await advance("track1");

await waitFile("track2.entered");
const atTrack2 = await engine.getJob(started.id);
await advance("track2");

await waitFile("merge.entered");
const atMerge = await engine.getJob(started.id);
await advance("merge");

await waitFile("verify.entered");
const atVerify = await engine.getJob(started.id);
await advance("verify");

let atDone = await engine.getJob(started.id);
while (atDone && atDone.status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 15));
  atDone = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ atTrack1, atTrack2, atMerge, atVerify, atDone }));`;

      const { stdout } = await exec(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", script],
        {
          env: {
            ...process.env,
            LUOPIAN_ROOT: rootDir,
            LUOPIAN_YTDLP: toolPath,
            LUOPIAN_FFMPEG: toolPath,
          },
          timeout: 15000,
        },
      );
      return JSON.parse(stdout);
    };

    const exact = await runScenario(true);
    assert.equal(exact.atTrack1.status, "running");
    assert.equal(exact.atTrack1.stage, "video");
    assert.deepEqual(exact.atTrack1.track, { current: 1, total: 2 });
    assert.equal(exact.atTrack1.percent, 40);

    assert.equal(exact.atTrack2.status, "running");
    assert.equal(exact.atTrack2.stage, "audio");
    assert.deepEqual(exact.atTrack2.track, { current: 2, total: 2 });
    assert.equal(exact.atTrack2.percent, 90);

    assert.equal(exact.atMerge.status, "running");
    assert.equal(exact.atMerge.stage, "merging");
    assert.equal(exact.atMerge.track, undefined);
    assert.equal(exact.atMerge.percent, null);

    assert.equal(exact.atVerify.status, "running");
    assert.equal(exact.atVerify.stage, "verifying");
    assert.equal(exact.atVerify.track, undefined);
    assert.equal(exact.atVerify.percent, null);

    assert.equal(exact.atDone.status, "done");
    assert.equal(exact.atDone.percent, 100);
    assert.equal(exact.atDone.stage, undefined);
    assert.equal(exact.atDone.track, undefined);

    const unknown = await runScenario(false);
    assert.equal(unknown.atTrack1.stage, "video");
    assert.deepEqual(unknown.atTrack1.track, { current: 1, total: 2 });
    assert.equal(unknown.atTrack1.percent, null);

    assert.equal(unknown.atTrack2.stage, "audio");
    assert.deepEqual(unknown.atTrack2.track, { current: 2, total: 2 });
    assert.equal(unknown.atTrack2.percent, null);

    assert.equal(unknown.atMerge.stage, "merging");
    assert.equal(unknown.atMerge.percent, null);

    assert.equal(unknown.atVerify.stage, "verifying");
    assert.equal(unknown.atVerify.percent, null);

    assert.equal(unknown.atDone.status, "done");
    assert.equal(unknown.atDone.percent, 100);
  },
);

portable(
  "restoring accepts valid stage/track manifests and skips malformed stage/track values",
  async () => {
    const directory = await mkdtemp(path.join(temp, "restore-stage-"));
    const now = Date.now();
    const validWithStage = randomUUID();
    const abandonedWithStage = randomUUID();
    const damaged = {
      [randomUUID()]: { stage: "unknown" },
      [randomUUID()]: { track: { current: 2, total: 1 } },
      [randomUUID()]: { track: { current: 1, total: 1 } },
      [randomUUID()]: { track: "1/2" },
    };
    for (const [id, fields] of [
      [validWithStage, { stage: "audio", track: { current: 2, total: 2 } }],
      ...Object.entries(damaged),
    ]) {
      await saveManifest(directory, id, {
        schema: 1,
        ownerPid: process.pid,
        locale: "en",
        finishedAt: now,
        view: {
          ...input(good),
          id,
          status: "error",
          percent: null,
          speed: null,
          eta: null,
          filename: null,
          bytes: null,
          error: "Failed",
          startedAt: now - 1000,
          ...fields,
        },
      });
    }
    await saveManifest(directory, abandonedWithStage, {
      schema: 1,
      ownerPid: process.pid,
      locale: "en",
      finishedAt: null,
      view: {
        ...input(good),
        id: abandonedWithStage,
        status: "running",
        stage: "audio",
        track: { current: 2, total: 2 },
        percent: null,
        speed: null,
        eta: null,
        filename: null,
        bytes: null,
        error: null,
        startedAt: now - 1000,
      },
    });
    const { stdout } = await exec(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `const { listJobs } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await listJobs()));`,
      ],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const loaded = JSON.parse(stdout);
    assert.deepEqual(
      loaded.map((job) => job.id).sort(),
      [validWithStage, abandonedWithStage].sort(),
    );
    const restored = loaded.find((job) => job.id === validWithStage);
    assert.equal(restored.stage, "audio");
    assert.deepEqual(restored.track, { current: 2, total: 2 });
    const recovered = loaded.find((job) => job.id === abandonedWithStage);
    assert.equal(recovered.status, "error");
    assert.equal(recovered.stage, undefined);
    assert.equal(recovered.track, undefined);
  },
);

portable(
  "passive polls skip redundant lstat checks on settled done jobs while save and foreground refresh still check disk",
  async () => {
    const directory = await mkdtemp(path.join(temp, "idle-lstat-"));
    const filename = `片段 [${good}].mp4`;
    const ids = [];
    const now = Date.now();
    for (let index = 0; index < 5; index++) {
      const id = randomUUID();
      ids.push(id);
      await mkdir(path.join(directory, id, "files"), { recursive: true });
      await writeFile(path.join(directory, id, "files", filename), "synthetic video");
      await saveManifest(directory, id, {
        schema: 1,
        ownerPid: process.pid,
        locale: "en",
        finishedAt: now,
        staged: true,
        view: {
          ...input(good),
          id,
          status: "done",
          percent: 100,
          speed: null,
          eta: null,
          filename,
          bytes: 15,
          error: null,
          startedAt: now - 1000,
        },
      });
    }

    const script = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const rootDir = ${JSON.stringify(directory)};
const ids = ${JSON.stringify(ids)};
const filename = ${JSON.stringify(filename)};
let lstatCount = 0;
const originalLstat = fs.lstat;
fs.lstat = async (target, ...rest) => {
  if (String(target).startsWith(rootDir)) lstatCount += 1;
  return originalLstat(target, ...rest);
};
syncBuiltinESMExports();

const engine = await import(${JSON.stringify(engineUrl)});
await engine.listJobs();
const initialLstats = lstatCount;

lstatCount = 0;
for (let poll = 0; poll < 10; poll++) {
  await engine.listJobs({ verifyFiles: false });
}
const passivePollLstats = lstatCount;

lstatCount = 0;
await engine.listJobs();
const foregroundLstats = lstatCount;

await fs.rm(path.join(rootDir, ids[0], "files", filename));
const saveStatusAfterDelete = (await engine.openJobFile(ids[0])).status;
const passiveAfterSaveMiss = (await engine.listJobs({ verifyFiles: false })).find(
  (item) => item.id === ids[0],
);

await fs.rm(path.join(rootDir, ids[1], "files", filename));
const foregroundAfterSecondDelete = (await engine.listJobs()).find((item) => item.id === ids[1]);
const saveStatusSecondDelete = (await engine.openJobFile(ids[1])).status;

await engine.shutdownDownloads();
console.log(
  JSON.stringify({
    initialLstats,
    passivePollLstats,
    foregroundLstats,
    saveStatusAfterDelete,
    passiveAfterSaveMissStatus: passiveAfterSaveMiss?.status,
    foregroundAfterSecondDeleteStatus: foregroundAfterSecondDelete?.status,
    saveStatusSecondDelete,
  }),
);`;

    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const result = JSON.parse(stdout);
    assert.equal(result.passivePollLstats, 0);
    assert.equal(result.foregroundLstats, 15);
    assert.ok(result.initialLstats >= 15);
    assert.equal(result.saveStatusAfterDelete, 404);
    assert.equal(result.passiveAfterSaveMissStatus, "error");
    assert.equal(result.foregroundAfterSecondDeleteStatus, "error");
    assert.equal(result.saveStatusSecondDelete, 404);
  },
);

portable(
  "passive polls preserve #03 pending sync recovery and hasPendingSync signal",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    let failInspectReaddir = false;
    let targetId = "";
    const originalReaddir = fs.readdir;
    const mockedReaddir = t.mock.method(fs, "readdir", async (dir, options) => {
      if (
        failInspectReaddir &&
        targetId &&
        path.resolve(String(dir)) === path.join(root, targetId, "transfer")
      ) {
        throw Object.assign(new Error("input/output error"), { code: "EIO" });
      }
      return originalReaddir(dir, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedReaddir.mock.restore();
      syncBuiltinESMExports();
    });

    failInspectReaddir = true;
    const job = await engine.startJob(input(good));
    targetId = job.id;
    const pending = await waitFor(job, (item) => item.status === "error");
    assert.equal(pending.status, "error");
    assert.equal(engine.hasPendingSync(), true);

    failInspectReaddir = false;
    const recovered = (await engine.listJobs({ verifyFiles: false })).find(
      (item) => item.id === job.id,
    );
    assert.equal(recovered?.status, "done");
    assert.equal(engine.hasPendingSync(), false);
    const res = await engine.openJobFile(job.id);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "synthetic video");
  },
);

portable(
  "cover download extracts JPG without quality, normalizes .jpeg, persists across restart, and handles missing/corrupt covers",
  async (t) => {
    mockDisk(t, async () => ampleDisk);

    const job = await engine.startJob({ url: video(coverVideo), output: "cover", lang: "en" });
    const completed = await waitFor(job, (item) => item.status !== "running");
    assert.equal(completed.status, "done", completed.error);
    assert.equal(completed.output, "cover");
    assert.equal(completed.quality, "best");
    assert.match(completed.filename, /\.jpg$/);

    const response = await engine.openJobFile(job.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.match(response.headers.get("content-disposition"), /\.jpg/);
    assert.equal(await response.text(), "synthetic jpg");

    const { stdout } = await exec(process.execPath, [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `const { getJob } = await import(${JSON.stringify(engineUrl)}); console.log(JSON.stringify(await getJob(${JSON.stringify(job.id)})));`,
    ]);
    assert.deepEqual(JSON.parse(stdout), completed);

    const jpegJob = await engine.startJob({ url: video(jpegCoverVideo), output: "cover", lang: "en" });
    const jpegDone = await waitFor(jpegJob, (item) => item.status !== "running");
    assert.equal(jpegDone.status, "done", jpegDone.error);
    assert.match(jpegDone.filename, /\.jpg$/);
    const jpegRes = await engine.openJobFile(jpegJob.id);
    assert.equal(jpegRes.status, 200);
    assert.equal(jpegRes.headers.get("content-type"), "image/jpeg");

    const missingJob = await engine.startJob({
      url: video(noCoverVideo),
      output: "cover",
      lang: "zh",
    });
    const missingDone = await waitFor(missingJob, (item) => item.status !== "running");
    assert.equal(missingDone.status, "error");
    assert.match(missingDone.error, /没有可下载的封面/);

    const badJob = await engine.startJob({
      url: video(badCoverVideo),
      output: "cover",
      lang: "en",
    });
    const badDone = await waitFor(badJob, (item) => item.status !== "running");
    assert.equal(badDone.status, "error");
    assert.equal((await engine.openJobFile(badJob.id)).status, 404);

    const liveJob = await engine.startJob({
      url: video(liveVideo),
      output: "cover",
      lang: "en",
    });
    const liveDone = await waitFor(liveJob, (item) => item.status !== "running");
    assert.equal(liveDone.status, "error");
    assert.match(liveDone.error, /Live streams cannot be downloaded/i);
  },
);

portable(
  "startup recovers jobs even when the new process reuses the previous owner PID",
  async (t) => {
    const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    t.after(() => stranger.kill());
    const singleDir = await mkdtemp(path.join(temp, "same-pid-single-"));
    const sharedDir = await mkdtemp(path.join(temp, "same-pid-shared-"));
    const samePidLegacy = randomUUID();
    const samePidOldInstance = randomUUID();
    const samePidQueued = randomUUID();
    const sharedSamePid = randomUUID();
    const sharedLiveStranger = randomUUID();

    const makeView = (id, status, url = video(good)) => ({
      ...input(good),
      url,
      id,
      status,
      percent: null,
      speed: null,
      eta: null,
      filename: null,
      bytes: null,
      error: null,
      startedAt: Date.now() - 1000,
    });

    const script = `import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
const rootDir = process.env.LUOPIAN_ROOT;
const jobs = JSON.parse(process.env.SEED_JOBS);
for (const entry of jobs) {
  await mkdir(path.join(rootDir, entry.id), { recursive: true });
  await writeFile(path.join(rootDir, entry.id, ${JSON.stringify(jobManifest)}), JSON.stringify({
    schema: 1,
    ownerPid: entry.useSelfPid ? process.pid : entry.ownerPid,
    ...(entry.ownerInstance ? { ownerInstance: entry.ownerInstance } : {}),
    locale: "en",
    finishedAt: null,
    ...(entry.queueOrder !== undefined ? { queueOrder: entry.queueOrder } : {}),
    view: entry.view,
  }));
}
const engine = await import(${JSON.stringify(engineUrl)});
const loaded = await engine.listJobs();
const byId = new Map(loaded.map((job) => [job.id, job]));
const manifests = {};
for (const entry of jobs) {
  if (byId.has(entry.id)) {
    manifests[entry.id] = JSON.parse(await readFile(path.join(rootDir, entry.id, ${JSON.stringify(jobManifest)}), "utf8"));
  }
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ loaded: loaded.map((j) => [j.id, j.status]), manifests }));`;

    const { stdout: singleOut } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          LUOPIAN_ROOT: singleDir,
          LUOPIAN_SINGLE_INSTANCE: "1",
          SEED_JOBS: JSON.stringify([
            {
              id: samePidLegacy,
              useSelfPid: true,
              view: makeView(samePidLegacy, "running"),
            },
            {
              id: samePidOldInstance,
              useSelfPid: true,
              ownerInstance: randomUUID(),
              view: makeView(samePidOldInstance, "running"),
            },
            {
              id: samePidQueued,
              useSelfPid: true,
              ownerInstance: randomUUID(),
              queueOrder: 1,
              view: makeView(samePidQueued, "queued", video(hanging)),
            },
          ]),
        },
        timeout: 15000,
      },
    );
    const singleParsed = JSON.parse(singleOut);
    const singleById = new Map(singleParsed.loaded);
    assert.equal(singleById.get(samePidLegacy), "error");
    assert.equal(singleById.get(samePidOldInstance), "error");
    assert.ok(["queued", "running"].includes(singleById.get(samePidQueued)));
    assert.match(singleParsed.manifests[samePidQueued].ownerInstance ?? "", /^[0-9a-f-]{36}$/);

    const { stdout: sharedOut } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          LUOPIAN_ROOT: sharedDir,
          LUOPIAN_SINGLE_INSTANCE: "0",
          SEED_JOBS: JSON.stringify([
            {
              id: sharedSamePid,
              useSelfPid: true,
              ownerInstance: randomUUID(),
              view: makeView(sharedSamePid, "running"),
            },
            {
              id: sharedLiveStranger,
              useSelfPid: false,
              ownerPid: stranger.pid,
              ownerInstance: randomUUID(),
              view: makeView(sharedLiveStranger, "running"),
            },
          ]),
        },
        timeout: 15000,
      },
    );
    const sharedById = new Map(JSON.parse(sharedOut).loaded);
    assert.equal(sharedById.get(sharedSamePid), "error");
    assert.equal(sharedById.has(sharedLiveStranger), false);
  },
);

portable(
  "blocks retrying an old failed job once a retry has succeeded until the output disappears",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const short = "https://b23.tv/retriedOnce";
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () =>
      attempts++ === 0
        ? new Response(null, { status: 404 })
        : new Response(null, { status: 302, headers: { Location: biliPart } }),
    );
    const [failed] = await engine.enqueueJobs({ urls: [short], quality: "best", lang: "en" });
    await waitFor(failed, (item) => item.status === "error");

    const retried = await engine.retryJob(failed.id, "en");
    const completed = await waitFor(retried, (item) => item.status === "done");
    assert.equal(completed.retryOf, failed.id);

    await assert.rejects(engine.retryJob(failed.id, "en"), {
      status: 409,
      message: /already succeeded/i,
    });
    await assert.rejects(engine.retryJob(failed.id, "zh"), {
      status: 409,
      message: /已重试成功/,
    });

    await rm(path.join(root, completed.id, "files", completed.filename));
    const reRetried = await engine.retryJob(failed.id, "en");
    assert.equal(reRetried.retryOf, failed.id);
    assert.notEqual(reRetried.id, completed.id);
    await waitFor(reRetried, (item) => item.status === "done");
  },
);

portable(
  "enqueueJobs and startJob deduplicate matching requestId retries and reject mismatched reuse",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const batchId = `batch-${randomUUID()}`;
    const [first, duplicate] = await Promise.all([
      engine.enqueueJobs({ urls: [video(good)], output: "mp4", requestId: batchId, lang: "en" }),
      engine.enqueueJobs({ urls: [video(good)], output: "mp4", requestId: batchId, lang: "en" }),
    ]);
    assert.deepEqual(
      duplicate.map((item) => item.id),
      first.map((item) => item.id),
    );
    const replayed = await engine.enqueueJobs({
      urls: [video(good)],
      output: "mp4",
      requestId: batchId,
      lang: "zh",
    });
    assert.equal(replayed[0].id, first[0].id);

    await assert.rejects(
      engine.enqueueJobs({ urls: [video(failure)], output: "mp4", requestId: batchId, lang: "en" }),
      { status: 409 },
    );
    await waitFor(first[0], (item) => item.status === "done");

    await assert.rejects(
      engine.enqueueJobs({ urls: [video(good)], output: "mp4", requestId: "bad", lang: "en" }),
      { status: 400 },
    );

    const blocker = await engine.startJob(input(hanging));
    await waitFor(blocker, (item) => item.percent === 42);
    const blockedReq = `blocked-${randomUUID()}`;
    await assert.rejects(
      engine.startJob({ url: video(good), quality: "best", requestId: blockedReq, lang: "en" }),
      { status: 409 },
    );
    await engine.cancelJob(blocker.id);
    await waitFor(blocker, (item) => item.status === "canceled");

    const started = await engine.startJob({
      url: video(good),
      quality: "best",
      requestId: blockedReq,
      lang: "en",
    });
    const sameStart = await engine.startJob({
      url: video(good),
      quality: "best",
      requestId: blockedReq,
      lang: "en",
    });
    assert.equal(sameStart.id, started.id);
    await waitFor(started, (item) => item.status === "done");
    const afterDone = await engine.startJob({
      url: video(good),
      quality: "best",
      requestId: blockedReq,
      lang: "en",
    });
    assert.equal(afterDone.id, started.id);
    assert.equal(afterDone.status, "done");
  },
);

portable(
  "single and batch job creation apply identical quality defaults and validation",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const single = await engine.startJob({ url: video(good), lang: "en" });
    assert.equal(single.quality, "best");
    await waitFor(single, (item) => item.status === "done");

    const [batch] = await engine.enqueueJobs({ urls: [video(good)], lang: "en" });
    assert.equal(batch.quality, "best");
    await waitFor(batch, (item) => item.status === "done");

    for (const invalid of ["4k", null, ""]) {
      await assert.rejects(
        engine.startJob({ url: video(good), quality: invalid, lang: "en" }),
        { status: 400 },
      );
      await assert.rejects(
        engine.enqueueJobs({ urls: [video(good)], quality: invalid, lang: "en" }),
        { status: 400 },
      );
    }
  },
);

portable(
  "desktop classifies deleted and geo-restricted download errors consistently across locales",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const enJob = await engine.startJob({ url: video(geoBlockedVideo), quality: "best", lang: "en" });
    const enDone = await waitFor(enJob, (item) => item.status === "error");
    assert.match(enDone.error, /unavailable/i);

    const zhJob = await engine.startJob({ url: video(geoBlockedVideo), quality: "best", lang: "zh" });
    const zhDone = await waitFor(zhJob, (item) => item.status === "error");
    assert.match(zhDone.error, /地区限制/);
  },
);

portable(
  "replaying a requestId verifies current output availability instead of returning stale done state",
  async (t) => {
    mockDisk(t, async () => ampleDisk);
    const batchReq = `replay-batch-${randomUUID()}`;
    const [batchJob] = await engine.enqueueJobs({
      urls: [video(good)],
      output: "mp4",
      requestId: batchReq,
      lang: "en",
    });
    const batchDone = await waitFor(batchJob, (item) => item.status === "done");
    await rm(path.join(root, batchDone.id, "files", batchDone.filename));

    const [replayedBatch] = await engine.enqueueJobs({
      urls: [video(good)],
      output: "mp4",
      requestId: batchReq,
      lang: "en",
    });
    assert.equal(replayedBatch.id, batchDone.id);
    assert.equal(replayedBatch.status, "error");
    assert.match(replayedBatch.error, /expired or could not be read/i);
    assert.equal((await engine.getJob(batchDone.id)).status, "error");
    assert.equal((await engine.openJobFile(batchDone.id, "en")).status, 404);

    const singleReq = `replay-single-${randomUUID()}`;
    const singleJob = await engine.startJob({
      url: video(good),
      quality: "best",
      requestId: singleReq,
      lang: "en",
    });
    const singleDone = await waitFor(singleJob, (item) => item.status === "done");
    await rm(path.join(root, singleDone.id, "files", singleDone.filename));

    const replayedSingle = await engine.startJob({
      url: video(good),
      quality: "best",
      requestId: singleReq,
      lang: "en",
    });
    assert.equal(replayedSingle.id, singleDone.id);
    assert.equal(replayedSingle.status, "error");
    assert.match(replayedSingle.error, /expired or could not be read/i);
    assert.equal((await engine.getJob(singleDone.id)).status, "error");
    assert.equal((await engine.openJobFile(singleDone.id, "en")).status, 404);
  },
);

portable(
  "replaying a pruned requestId returns an explicit expired error without restarting the job",
  async () => {
    const directory = await mkdtemp(path.join(temp, "pruned-replay-"));
    const future = Date.now() + 60_000;
    for (let index = 0; index < 100; index++) {
      const id = randomUUID();
      await saveManifest(directory, id, {
        schema: 1,
        ownerPid: process.pid,
        locale: "en",
        finishedAt: future + index,
        view: {
          ...input(good),
          id,
          status: "canceled",
          percent: null,
          speed: null,
          eta: null,
          filename: null,
          bytes: null,
          error: null,
          startedAt: future - 1000 + index,
        },
      });
    }

    const script = `import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
fs.statfs = async () => ({ bavail: 1_000_000n, bsize: 4096n });
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineUrl)});
const batchReq = "pruned-batch-" + randomUUID();
const [batchJob] = await engine.enqueueJobs({
  urls: [${JSON.stringify(video(good))}],
  output: "mp4",
  requestId: batchReq,
  lang: "en",
});
while ((await engine.getJob(batchJob.id)) !== null) await sleep(25);
assert.equal((await engine.openJobFile(batchJob.id, "en")).status, 404);

const singleReq = "pruned-single-" + randomUUID();
const singleJob = await engine.startJob({
  url: ${JSON.stringify(video(good))},
  quality: "best",
  requestId: singleReq,
  lang: "en",
});
while ((await engine.getJob(singleJob.id)) !== null) await sleep(25);
assert.equal((await engine.openJobFile(singleJob.id, "en")).status, 404);

const [replayedBatchEn] = await engine.enqueueJobs({
  urls: [${JSON.stringify(video(good))}],
  output: "mp4",
  requestId: batchReq,
  lang: "en",
});
const [replayedBatchZh] = await engine.enqueueJobs({
  urls: [${JSON.stringify(video(good))}],
  output: "mp4",
  requestId: batchReq,
  lang: "zh",
});
const replayedSingleEn = await engine.startJob({
  url: ${JSON.stringify(video(good))},
  quality: "best",
  requestId: singleReq,
  lang: "en",
});
const replayedSingleZh = await engine.startJob({
  url: ${JSON.stringify(video(good))},
  quality: "best",
  requestId: singleReq,
  lang: "zh",
});
const listed = await engine.listJobs();
await engine.shutdownDownloads();
console.log(JSON.stringify({
  batchId: batchJob.id,
  singleId: singleJob.id,
  replayedBatchEn,
  replayedBatchZh,
  replayedSingleEn,
  replayedSingleZh,
  listedCount: listed.length,
}));`;

    const { stdout } = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", script],
      {
        env: { ...process.env, LUOPIAN_ROOT: directory, LUOPIAN_SINGLE_INSTANCE: "1" },
        timeout: 15000,
      },
    );
    const result = JSON.parse(stdout);
    assert.equal(result.listedCount, 100);
    assert.equal(result.replayedBatchEn.id, result.batchId);
    assert.equal(result.replayedBatchEn.status, "error");
    assert.equal(result.replayedBatchEn.expired, true);
    assert.equal(result.replayedBatchEn.percent, null);
    assert.equal(result.replayedBatchEn.filename, null);
    assert.equal(result.replayedBatchEn.bytes, null);
    assert.match(result.replayedBatchEn.error, /expired or could not be recovered/i);
    assert.equal(result.replayedBatchZh.expired, true);
    assert.match(result.replayedBatchZh.error, /任务已过期或无法恢复/);
    assert.equal(result.replayedSingleEn.id, result.singleId);
    assert.equal(result.replayedSingleEn.status, "error");
    assert.equal(result.replayedSingleEn.expired, true);
    assert.equal(result.replayedSingleEn.percent, null);
    assert.equal(result.replayedSingleEn.filename, null);
    assert.equal(result.replayedSingleEn.bytes, null);
    assert.match(result.replayedSingleEn.error, /expired or could not be recovered/i);
    assert.equal(result.replayedSingleZh.expired, true);
    assert.match(result.replayedSingleZh.error, /任务已过期或无法恢复/);
  },
);
