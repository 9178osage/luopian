import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { brewPathEnv, resolveTools } from "../cli/tools.mjs";
import {
  classifyVideoError,
  extractVideoUrls,
  isVideoScratch,
  MAX_SHARE_TEXT,
  normalizeVideoUrl,
  OUTPUTS,
  outputExtension,
  outputPrintSpec,
  outputUsesQuality,
  resolveVideoUrl,
  verifyArgs,
  VIDEO_FILENAME,
  videoArgs,
  videoFilename,
} from "../shared/video.mjs";

const bvid = "BV1bK411W797";
const direct = `https://www.bilibili.com/video/${bvid}`;
const short = "https://b23.tv/aB12x";

test("extracts ordered links from share text and drops canonical duplicates", () => {
  const text =
    `【分享】「${short}?share_source=copy_web」，${direct}?p=2&from=share。\n` +
    `(https://youtu.be/abcDEF123_9). ${short}\n` +
    `${direct}?p=3 https://www.youtube.com/watch?v=abcDEF123_9&list=PL123`;
  assert.deepEqual(extractVideoUrls(text), [
    short,
    `${direct}?p=2`,
    "https://www.youtube.com/watch?v=abcDEF123_9",
    `${direct}?p=3`,
  ]);
});

test("ignores unsupported URLs, ambiguous parts and oversized share text", () => {
  assert.deepEqual(extractVideoUrls(`${direct}?p=1&p=2 https://b23.tv.example/aB12x`), []);
  assert.deepEqual(extractVideoUrls(`${short}${" ".repeat(MAX_SHARE_TEXT)}`), []);
});

test("preserves Bilibili parts and invalid-part rejections across Chinese query punctuation", () => {
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=2，快看`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好。世界&p=2。快看`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`${direct}?title=%28A)，练习&p=2`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`${direct}?title=1)，练习&p=2`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`${direct}?p=2，快看#热门`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=2，快看#热门`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`下载（${direct}?p=2），有效期到12/31`), [`${direct}?p=2`]);
  assert.deepEqual(
    extractVideoUrls(`(${direct}?title=%28A)，练习&p=2)，提取码=TEST1234`),
    [`${direct}?p=2`],
  );
  assert.deepEqual(extractVideoUrls(`(${direct}?p=2，快看)`), [`${direct}?p=2`]);
  assert.deepEqual(extractVideoUrls(`(${direct}?p=2!)`), [`${direct}?p=2`]);
  assert.deepEqual(
    extractVideoUrls("(https://www.youtube.com/watch?v=abcDEF123_9)，提取码=TEST1234"),
    ["https://www.youtube.com/watch?v=abcDEF123_9"],
  );
  assert.deepEqual(extractVideoUrls("https://www.youtube.com/watch?v=abcDEF123_9，快看#热搜"), [
    "https://www.youtube.com/watch?v=abcDEF123_9",
  ]);
  assert.deepEqual(extractVideoUrls("https://youtu.be/abcDEF123_9，快看#热搜"), [
    "https://www.youtube.com/watch?v=abcDEF123_9",
  ]);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=2&p=3`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=%28A)，练习&p=2&p=3`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=1)，练习&p=2&p=3`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=0`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=0，快看`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=2&p=3，快看`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=2&p=3#热门`), []);
  assert.deepEqual(extractVideoUrls(`${direct}?title=你好，世界&p=0，快看#热门`), []);
  assert.deepEqual(
    extractVideoUrls("https://www.youtube.com/watch?v=abcDEF123_9&v=xYz98765432，快看"),
    [],
  );
});

test("canonicalizes Bilibili video links and preserves the selected part", () => {
  assert.equal(
    normalizeVideoUrl(`http://m.bilibili.com/video/${bvid}/?spm_id_from=abc&p=2#t=5`),
    `${direct}?p=2`,
  );
  assert.equal(
    normalizeVideoUrl("https://bilibili.com/video/AV1074402/"),
    "https://www.bilibili.com/video/av1074402",
  );
  assert.equal(normalizeVideoUrl(`${short}/?share_source=copy_web`), short);
});

test("rejects Bilibili links that do not select one ordinary video or part", () => {
  for (const url of [
    `${direct}?p=0`,
    `${direct}?p=-1`,
    `${direct}?p=1&p=2`,
    `${direct}/other`,
    "https://www.bilibili.com/bangumi/play/ss123",
    "https://space.bilibili.com/123/lists",
    "https://live.bilibili.com/1",
    "https://www.bilibili.com.evil.test/video/BV1bK411W797",
    "https://www.bilibili.com:8443/video/BV1bK411W797",
    "https://someone@b23.tv/aB12x",
    "https://b23.tv/aB12x/extra",
  ]) {
    assert.equal(normalizeVideoUrl(url), null, url);
  }
});

test("resolves a b23.tv share link without requesting the redirect destination", async () => {
  const hops = [];
  const result = await resolveVideoUrl(short, async (url, options) => {
    hops.push(url);
    assert.equal(options.redirect, "manual");
    return new Response(null, {
      status: 302,
      headers: { location: url === short ? "/bC23y" : `${direct}/?p=2&spm_id_from=abc` },
    });
  });
  assert.equal(result, `${direct}?p=2`);
  assert.deepEqual(hops, [short, "https://b23.tv/bC23y"]);
  assert.equal(
    await resolveVideoUrl(direct, () => assert.fail("direct links make no request")),
    direct,
  );
});

test("stops short-link redirects at non-video destinations or cycles", async () => {
  for (const location of [
    "http://127.0.0.1/internal",
    "https://www.bilibili.com/bangumi/play/ss123",
    "https://www.youtube.com/watch?v=abcDEF123_9",
    short,
  ]) {
    const hops = [];
    assert.equal(
      await resolveVideoUrl(short, async (url) => {
        hops.push(url);
        return new Response(null, { status: 302, headers: { location } });
      }),
      null,
    );
    assert.deepEqual(hops, [short]);
  }
});

test("all output formats disable subtitle downloads and embedding", () => {
  for (const output of OUTPUTS) {
    const args = videoArgs({ url: direct, quality: "best", ffmpeg: null, nodeBin: null, output });
    for (const flag of ["--no-write-subs", "--no-write-auto-subs", "--no-embed-subs"]) {
      assert.ok(args.includes(flag), `${output} is missing ${flag}`);
    }
  }
});

test("recognizes resumable yt-dlp leftovers but not finished files", () => {
  for (const name of [
    "片段 [abcDEF123_9].mp4.part",
    "片段 [abcDEF123_9].mp4.part-Frag12",
    "片段 [abcDEF123_9].mp4.ytdl",
    "片段 [abcDEF123_9].f137.mp4",
    "片段 [abcDEF123_9] [1080p].f140.m4a",
    "片段 [abcDEF123_9] [720p].f140.m4a",
  ]) {
    assert.equal(isVideoScratch(name), true, name);
  }
  for (const name of ["片段 [abcDEF123_9].mp4", "Track.f1 [abcDEF123_9].mp3", "notes.txt"]) {
    assert.equal(isVideoScratch(name), false, name);
  }
});

test("cover output configures thumbnail extraction and JPEG verification", () => {
  assert.ok(OUTPUTS.includes("cover"));
  assert.equal(outputUsesQuality("cover"), false);
  assert.equal(outputUsesQuality("mp3"), false);
  assert.equal(outputUsesQuality("mp4"), true);
  assert.equal(outputExtension("cover"), "jpg");
  assert.deepEqual(outputPrintSpec("cover"), {
    when: "after_video",
    template: "%(thumbnails.-1.filepath)j",
  });
  assert.equal(videoFilename("cover", "hd1080"), VIDEO_FILENAME);

  const args = videoArgs({
    url: direct,
    quality: "hd1080",
    ffmpeg: "/tools/ffmpeg",
    nodeBin: "/tools/node",
    output: "cover",
  });
  for (const flag of [
    "--skip-download",
    "--ignore-no-formats-error",
    "--write-thumbnail",
    "--convert-thumbnails",
    "--ffmpeg-location",
  ]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.equal(args[args.indexOf("--convert-thumbnails") + 1], "jpg");
  for (const flag of ["--format", "--merge-output-format", "--remux-video", "--extract-audio"]) {
    assert.equal(args.includes(flag), false, `unexpected ${flag}`);
  }

  const verify = verifyArgs("/tmp/cover %02d.jpg", "cover");
  assert.equal(verify[verify.indexOf("-err_detect") + 1], "+explode");
  assert.equal(verify[verify.indexOf("-f") + 1], "jpeg_pipe");
  assert.equal(verify[verify.indexOf("-c:v") + 1], "mjpeg");
  assert.equal(verify[verify.indexOf("-map") + 1], "0:v:0");
});

test("classifies shared video availability, sign-in, format, and live errors", () => {
  assert.equal(classifyVideoError("Private video. Sign in if you've been granted access"), "restricted");
  assert.equal(classifyVideoError("Video unavailable"), "unavailable");
  assert.equal(classifyVideoError("This video may be deleted or geo-restricted"), "unavailable");
  assert.equal(classifyVideoError("The uploader has not made this video available in your country"), "unavailable");
  assert.equal(classifyVideoError("This video is no longer available due to a copyright claim"), "unavailable");
  assert.equal(classifyVideoError("Requested format is not available"), "format");
  assert.equal(classifyVideoError("Live stream recording is not available."), "live");
  assert.equal(classifyVideoError("This live event will begin in 2 hours."), "upcoming");
  assert.equal(classifyVideoError("Some unknown extractor detail"), null);
});

const realYtdlp = (() => {
  const { ytdlp } = resolveTools();
  if (/\.[cm]?js$/i.test(ytdlp)) return null;
  const result = spawnSync(ytdlp, ["--version"], {
    env: brewPathEnv(),
    encoding: "utf8",
    timeout: 5000,
  });
  return result.status === 0 ? ytdlp : null;
})();

test("capped 1080p output template uses dynamic height instead of hardcoded 1080p", () => {
  const mp4 = videoFilename("mp4", "hd1080");
  assert.equal(mp4, VIDEO_FILENAME.replace(".%(ext)s", "%(height& [{}p]|)s.%(ext)s"));
  assert.ok(!mp4.includes("[1080p]"));
  assert.equal(
    videoFilename("mp4-silent", "hd1080"),
    VIDEO_FILENAME.replace(".%(ext)s", " [silent]%(height& [{}p]|)s.%(ext)s"),
  );
  assert.equal(videoFilename("mp4", "best"), VIDEO_FILENAME);
  assert.equal(videoFilename("mp3", "hd1080"), VIDEO_FILENAME);
  assert.equal(videoFilename("cover", "hd1080"), VIDEO_FILENAME);
});

test(
  "yt-dlp expands hd1080 output templates using actual selected stream resolution",
  { skip: !realYtdlp },
  (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "luopian-tpl-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = brewPathEnv();
    const base = {
      id: "abcDEF123_9",
      title: "Demo",
      extractor: "test",
      webpage_url: "https://example.test/v",
    };
    const cases = [
      {
        name: "merged-1080",
        info: {
          ...base,
          formats: [
            {
              format_id: "137",
              ext: "mp4",
              height: 1080,
              vcodec: "avc1",
              acodec: "none",
              url: "https://example.test/v.mp4",
            },
            {
              format_id: "140",
              ext: "m4a",
              vcodec: "none",
              acodec: "mp4a",
              url: "https://example.test/a.m4a",
            },
          ],
        },
        extra: ["-f", "bv*[height<=1080]+ba/b[height<=1080]", "--merge-output-format", "mp4"],
        template: videoFilename("mp4", "hd1080"),
        expected: "Demo [abcDEF123_9] [1080p].mp4",
      },
      {
        name: "merged-720-under-1080-cap",
        info: {
          ...base,
          formats: [
            {
              format_id: "136",
              ext: "mp4",
              height: 720,
              vcodec: "avc1",
              acodec: "none",
              url: "https://example.test/v.mp4",
            },
            {
              format_id: "140",
              ext: "m4a",
              vcodec: "none",
              acodec: "mp4a",
              url: "https://example.test/a.m4a",
            },
          ],
        },
        extra: ["-f", "bv*[height<=1080]+ba/b[height<=1080]", "--merge-output-format", "mp4"],
        template: videoFilename("mp4", "hd1080"),
        expected: "Demo [abcDEF123_9] [720p].mp4",
      },
      {
        name: "silent-720",
        info: {
          ...base,
          formats: [
            {
              format_id: "136",
              ext: "mp4",
              height: 720,
              vcodec: "avc1",
              acodec: "none",
              url: "https://example.test/v.mp4",
            },
          ],
        },
        extra: ["-f", "bv[height<=1080]/b[height<=1080]", "--merge-output-format", "mp4"],
        template: videoFilename("mp4-silent", "hd1080"),
        expected: "Demo [abcDEF123_9] [silent] [720p].mp4",
      },
      {
        name: "missing-height",
        info: {
          ...base,
          formats: [
            {
              format_id: "1",
              ext: "mp4",
              vcodec: "avc1",
              acodec: "mp4a",
              url: "https://example.test/v.mp4",
            },
          ],
        },
        extra: [],
        template: videoFilename("mp4", "hd1080"),
        expected: "Demo [abcDEF123_9].mp4",
      },
    ];

    for (const item of cases) {
      const infoPath = path.join(dir, `${item.name}.info.json`);
      writeFileSync(infoPath, JSON.stringify(item.info));
      const result = spawnSync(
        realYtdlp,
        [
          "--ignore-config",
          "--simulate",
          "--load-info-json",
          infoPath,
          ...item.extra,
          "-o",
          item.template,
          "--print",
          "filename",
        ],
        { env, encoding: "utf8", timeout: 10000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), item.expected, item.name);
    }
  },
);
