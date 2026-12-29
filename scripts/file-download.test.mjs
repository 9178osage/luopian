import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import fs from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brewPathEnv, resolveTools } from "../cli/tools.mjs";
import {
  downloadDirectFile,
  hasDirectCheckpoint,
  inspectDirectCheckpoint,
  safeFilename,
} from "../shared/direct-download.mjs";
import { processIsAlive } from "../shared/process-lifetime.mjs";
import { extractDownloadUrls, normalizeFileUrl, normalizeVideoUrl } from "../shared/video.mjs";

const exec = promisify(execFile);
const tools = resolveTools();
const env = brewPathEnv({ LUOPIAN_CURL: tools.curl, LUOPIAN_LANG: "en" });
const curlMissing = spawnSync(tools.curl, ["--disable", "--version"]).status !== 0;
const cli = fileURLToPath(new URL("../bin/luopian.mjs", import.meta.url));
const engineModule = new URL("../src/lib/downloader/engine.server.ts", import.meta.url).href;

async function waitForValue(check) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail("Timed out waiting for the transfer");
}

async function fixture(t, handler) {
  const server = createServer(handler);
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    t.skip("The environment does not allow loopback servers");
    return null;
  }
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-file-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, url: `http://127.0.0.1:${server.address().port}/get`, curl: tools.curl, env };
}

test("recognizes video and file URLs without treating known video playlists as files", () => {
  const file = "https://example.com/Report(2026).zip?a=1,2";
  const text =
    `「https://youtu.be/abcDEF123_9」\n${file}#fragment\n` +
    "https://www.youtube.com/playlist?list=PL123\nhttps://api.bilibili.com/playlist";
  assert.deepEqual(extractDownloadUrls(text), [
    "https://www.youtube.com/watch?v=abcDEF123_9",
    file,
  ]);
  assert.equal(normalizeFileUrl("https://name:password@example.com/file"), null);
  assert.equal(safeFilename("../aux.txt"), "_aux.txt");
  const unicode = "https://example.com/年度报告（2026）.zip";
  const nested = "https://example.com/export?source=https://example.net/one,two";
  assert.deepEqual(extractDownloadUrls(unicode), [normalizeFileUrl(unicode)]);
  assert.deepEqual(extractDownloadUrls(nested), [nested]);
  assert.deepEqual(extractDownloadUrls("下载 (https://example.com/Report(1).pdf)，试试看"), [
    "https://example.com/Report(1).pdf",
  ]);
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip。请查收"), [
    "https://example.org/a.zip",
  ]);
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip，请查收"), [
    "https://example.org/a.zip",
  ]);
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip！快看"), [
    "https://example.org/a.zip",
  ]);
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip；备用"), [
    "https://example.org/a.zip",
  ]);
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip。"), [
    "https://example.org/a.zip",
  ]);
  const cjkPath = "https://example.org/中文文件名.zip";
  assert.deepEqual(extractDownloadUrls(cjkPath), [normalizeFileUrl(cjkPath)]);
  const encodedPunct = "https://example.org/file.zip?note=%E3%80%82";
  assert.deepEqual(extractDownloadUrls(encodedPunct), [encodedPunct]);

  for (const rawUrl of [
    "https://example.org/旅行，夏天.zip",
    "https://example.org/照片：春游.jpg",
    "https://example.org/报告.pdf，修订版.pdf",
    "https://example.org/项目.v2，最终版.zip",
    "https://example.org/a.zip?name=报告，最终版&part=2",
    "https://example.org/a.zip?name=报告，最终版",
    "https://example.org/a.zip?name=2026，最终版",
    "https://example.org/a.zip?name=报告！最终版",
    "https://example.org/download?name=hello!",
    "https://example.org/a.zip?name=报告。最终版.pdf",
    "https://example.org/a.zip?name=项目.v2，最终版",
    "https://example.org/a.zip?name=%28A)，练习&part=2",
    "https://example.org/a.zip?name=(A)，练习&part=2",
    "https://example.org/a.zip?name=%28A%29，练习&part=2",
    "https://example.org/a.zip?name=1)，练习&part=2",
    // Bare commas in query strings match `?name=2026，最终版`, so they are preserved;
    // share text after query params is stripped via brackets, spaces, or `。`/`…`.
    "https://example.org/a.zip?token=123，请查收",
    "https://example.org/目录，一/文档：二.pdf",
    "https://example.org/报告！最终版.pdf",
    "https://example.org/2026，夏天.zip",
    "https://example.org/2026，春，海报.zip",
    "https://example.org/v1.2，海报.zip",
    "https://example.org/旅行%EF%BC%8C夏天.zip",
  ]) {
    assert.deepEqual(extractDownloadUrls(rawUrl), [normalizeFileUrl(rawUrl)], rawUrl);
  }
  assert.deepEqual(extractDownloadUrls("下载 https://example.org/旅行，夏天.zip"), [
    normalizeFileUrl("https://example.org/旅行，夏天.zip"),
  ]);
  for (const [shareInput, expected] of [
    ["https://example.org/旅行，夏天.zip。请查收", "https://example.org/旅行，夏天.zip"],
    ["https://example.org/2026，春，海报.zip。请查收", "https://example.org/2026，春，海报.zip"],
    ["https://example.org/报告.pdf，修订版.pdf。请查收", "https://example.org/报告.pdf，修订版.pdf"],
    ["https://example.org/项目.v2，最终版.zip，发给你了", "https://example.org/项目.v2，最终版.zip"],
    ["https://example.org/照片：春游.jpg，发给你了", "https://example.org/照片：春游.jpg"],
    ["https://example.org/a.zip?name=报告，最终版。请查收", "https://example.org/a.zip?name=报告，最终版"],
    ["https://example.org/a.zip?name=报告。最终版.pdf。请查收", "https://example.org/a.zip?name=报告。最终版.pdf"],
    ["https://example.org/a.zip?token=123。请查收", "https://example.org/a.zip?token=123"],
    ["(https://example.org/a.zip?token=123)，请查收", "https://example.org/a.zip?token=123"],
    ["(https://example.org/a.zip?token=123)，请查收#热门/话题", "https://example.org/a.zip?token=123"],
    ["(https://example.org/a.zip?name=%28A)，练习&part=2)，请查收", "https://example.org/a.zip?name=%28A)，练习&part=2"],
    ["(https://example.org/download?name=hello!)", "https://example.org/download?name=hello!"],
    ["下载（https://example.org/file.zip?name=你好！）", "https://example.org/file.zip?name=你好！"],
    ["(https://example.org/a.zip?token=ab.c.)", "https://example.org/a.zip?token=ab.c."],
    ["((https://example.org/download?name=hello!))", "https://example.org/download?name=hello!"],
    ["（见 https://example.org/a.zip。请查收", "https://example.org/a.zip"],
    ["下载（https://example.org/a.zip），有效期到12/31", "https://example.org/a.zip"],
    ["(https://example.org/b.zip?token=123)，提取码=TEST1234", "https://example.org/b.zip?token=123"],
    ["下载（https://example.org/d.zip），支持Windows/macOS", "https://example.org/d.zip"],
    ["下载（详情见 https://example.org/a.zip），有效期到12/31", "https://example.org/a.zip"],
    ["(https://example.org/a.zip?name=%28A)，练习&part=2)，提取码=TEST1234", "https://example.org/a.zip?name=%28A)，练习&part=2"],
    ["[https://example.org/a.zip?x=1]，支持Windows/macOS", "https://example.org/a.zip?x=1"],
    ["下载（旧版）https://example.org/a.zip?name=%28A)，练习&part=2", "https://example.org/a.zip?name=%28A)，练习&part=2"],
    ["(https://example.org/报告.pdf，修订版.pdf)，请查收", "https://example.org/报告.pdf，修订版.pdf"],
    ["https://example.org/a.zip。请看readme.txt", "https://example.org/a.zip"],
    ["下载 https://example.org/旅行，夏天.zip。请查收", "https://example.org/旅行，夏天.zip"],
    ["https://www.bilibili.com/video/BV1bK411W797，快看", "https://www.bilibili.com/video/BV1bK411W797"],
    ["https://www.youtube.com/watch?v=abcDEF123_9，快看", "https://www.youtube.com/watch?v=abcDEF123_9"],
  ]) {
    assert.deepEqual(
      extractDownloadUrls(shareInput),
      [normalizeVideoUrl(expected) ?? normalizeFileUrl(expected)],
      shareInput,
    );
  }
  assert.deepEqual(extractDownloadUrls("https://example.org/a.zip。请看https://example.org/b.zip"), [
    "https://example.org/a.zip",
    "https://example.org/b.zip",
  ]);
});

test(
  "curl resumes an interrupted transfer without replacing the existing bytes",
  { skip: curlMissing },
  async (t) => {
    const complete = Buffer.concat([Buffer.alloc(128 * 1024, 5), Buffer.alloc(128 * 1024, 65)]);
    const ranges = [];
    let hit = 0;
    const server = await fixture(t, (req, res) => {
      res.setHeader("ETag", '"same-file"');
      res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.zip");
      res.setHeader("Accept-Ranges", "bytes");
      if (hit++ === 0) {
        res.setHeader("Content-Length", complete.length);
        res.write(complete.subarray(0, 128 * 1024));
        setTimeout(() => res.destroy(), 45);
        return;
      }
      const offset = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1]);
      ranges.push([offset, req.headers["if-range"]]);
      if (!Number.isInteger(offset)) return res.writeHead(400).end();
      res.writeHead(206, {
        "Content-Range": `bytes ${offset}-${complete.length - 1}/${complete.length}`,
        "Content-Length": complete.length - offset,
      });
      res.end(complete.subarray(offset));
    });
    if (!server) return;

    await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
    assert.equal(await hasDirectCheckpoint(server.directory, server.url), true);
    // A crash during a later retry can leave bytes beyond the verified offset.
    await appendFile(path.join(server.directory, "transfer.part"), "unverified bytes");
    const result = await downloadDirectFile(server);
    assert.equal(result.filename, "测试.zip");
    assert.deepEqual(await readFile(result.part), complete);
    assert.deepEqual(ranges, [[128 * 1024, '"same-file"']]);
  },
);

test(
  "curl waits for its previous writer group and resumes from the final size",
  { skip: curlMissing },
  async (t) => {
    const ranges = [];
    const server = await fixture(t, (req, res) => {
      ranges.push(req.headers.range);
      res
        .writeHead(206, {
          ETag: '"same"',
          "Content-Range": "bytes 2-2/3",
          "Content-Length": 1,
        })
        .end("c");
    });
    if (!server) return;
    const { directory, url } = server;
    const part = path.join(directory, "transfer.part");
    const writer = 123456;
    await writeFile(part, "a");
    await writeFile(
      path.join(directory, "transfer.json"),
      JSON.stringify({
        backend: "curl",
        url,
        writer,
        bytes: null,
        meta: {
          resource: createHash("sha256").update(url).digest("hex"),
          validator: '"same"',
          length: 3,
          filename: "get",
        },
      }),
    );
    // The group leader has exited, but the writer is still flushing the last byte.
    const kill = process.kill;
    let flushing = true;
    t.mock.method(process, "kill", (pid, signal) => {
      if (Math.abs(pid) !== writer || signal !== 0) return kill(pid, signal);
      if (pid === (process.platform === "win32" ? writer : -writer) && flushing) {
        flushing = false;
        appendFileSync(part, "b");
        return true;
      }
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    const result = await downloadDirectFile(server);
    assert.deepEqual(ranges, ["bytes=2-"]);
    assert.equal(await readFile(result.part, "utf8"), "abc");
  },
);

test(
  "curl restarts when the server replaces a file during an interruption",
  { skip: curlMissing },
  async (t) => {
    const complete = Buffer.alloc(128 * 1024, 97);
    const requests = [];
    const server = await fixture(t, (req, res) => {
      requests.push(req.headers.range ?? null);
      res.setHeader("Content-Length", complete.length);
      res.setHeader("ETag", requests.length === 1 ? '"old"' : '"new"');
      if (requests.length === 1) {
        res.write(Buffer.alloc(32 * 1024, 0));
        setTimeout(() => res.destroy(), 45);
      } else {
        res.end(complete);
      }
    });
    if (!server) return;
    await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
    const result = await downloadDirectFile(server);
    assert.deepEqual(await readFile(result.part), complete);
    assert.deepEqual(requests, [null, "bytes=32768-", null]);
  },
);

test(
  "curl starts over when a redirect changes the effective URL query",
  { skip: curlMissing },
  async (t) => {
    const offset = 64 * 1024;
    const complete = Buffer.alloc(128 * 1024, 97);
    const requests = [];
    const server = await fixture(t, (req, res) => {
      if (req.url === "/get") {
        const version = requests.length ? 2 : 1;
        return res.writeHead(302, { Location: "/asset?version=" + version }).end();
      }
      requests.push([req.url, req.headers.range ?? null]);
      res.setHeader("ETag", '"same-etag"');
      if (requests.length === 1) {
        res.setHeader("Content-Length", complete.length);
        res.write(Buffer.alloc(offset, 18));
        setTimeout(() => res.destroy(), 45);
      } else if (req.headers.range) {
        res.writeHead(206, {
          "Content-Range": "bytes " + offset + "-" + (complete.length - 1) + "/" + complete.length,
          "Content-Length": complete.length - offset,
        });
        res.end(complete.subarray(offset));
      } else {
        res.end(complete);
      }
    });
    if (!server) return;
    await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
    const result = await downloadDirectFile(server);
    assert.deepEqual(requests, [
      ["/asset?version=1", null],
      ["/asset?version=2", "bytes=" + offset + "-"],
      ["/asset?version=2", null],
    ]);
    assert.deepEqual(await readFile(result.part), complete);
  },
);

test(
  "CLI saves direct files by their final name and preserves an existing copy",
  { skip: curlMissing },
  async (t) => {
    const server = await fixture(t, (req, res) => {
      if (req.url === "/get") return res.writeHead(302, { Location: "/content.zip" }).end();
      if (req.url === "/content.zip") return res.end("same ZIP bytes");
      if (req.url === "/page")
        return res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Login</h1>");
      res.writeHead(404).end();
    });
    if (!server) return;
    const command = [cli, "-o", server.directory, server.url];
    const first = await exec(process.execPath, command, { env });
    const second = await exec(process.execPath, command, { env });
    assert.match(first.stdout, /content\.zip/);
    assert.match(second.stdout, /content \(1\)\.zip/);
    assert.equal(
      await readFile(path.join(server.directory, "content.zip"), "utf8"),
      "same ZIP bytes",
    );
    await assert.rejects(
      exec(process.execPath, [cli, "-o", server.directory, new URL("/page", server.url).href], {
        env,
      }),
      { stderr: /returned a webpage/ },
    );
    assert.deepEqual((await readdir(server.directory)).sort(), ["content (1).zip", "content.zip"]);
  },
);

test(
  "aria2 uses multiple ranges for an advertised large download",
  { skip: curlMissing || !tools.aria2 },
  async (t) => {
    const complete = Buffer.alloc(14 * 1024 ** 2, 17);
    const ranges = [];
    let heads = 0;
    const server = await fixture(t, async (req, res) => {
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("ETag", '"parallel"');
      res.setHeader("Content-Disposition", "attachment; filename=archive.zip");
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Number(range[2]) + 1 : complete.length;
      if (range) {
        ranges.push(start);
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${end - 1}/${complete.length}`);
      }
      res.setHeader("Content-Length", end - start);
      if (req.method === "HEAD") {
        heads++;
        return res.end();
      }
      assert.equal(req.headers["if-match"], '"parallel"');
      for (let offset = start; offset < end && !res.destroyed; offset += 64 * 1024) {
        res.write(complete.subarray(offset, Math.min(end, offset + 64 * 1024)));
        await sleep(10);
      }
      res.end();
    });
    if (!server) return;
    const result = await downloadDirectFile({ ...server, aria2: tools.aria2 });
    assert.equal(heads, 1);
    assert(
      ranges.some((offset) => offset > 0),
      JSON.stringify(ranges),
    );
    assert.equal(result.filename, "archive.zip");
    assert.deepEqual(await readFile(result.part), complete);
  },
);

test(
  "aria2 falls back to a single transfer when file versions cannot be verified",
  { skip: curlMissing || !tools.aria2 },
  async (t) => {
    const complete = Buffer.alloc(8 * 1024 ** 2, 17);
    const requests = [];
    const server = await fixture(t, (req, res) => {
      requests.push([req.method, req.headers.range ?? null]);
      res.writeHead(200, {
        "Accept-Ranges": "bytes",
        "Content-Length": complete.length,
        ETag: 'W/"weak"',
      });
      res.end(req.method === "HEAD" ? undefined : complete);
    });
    if (!server) return;
    const result = await downloadDirectFile({ ...server, aria2: tools.aria2 });
    assert.deepEqual(requests, [
      ["HEAD", null],
      ["GET", null],
    ]);
    assert.deepEqual(await readFile(result.part), complete);
  },
);

test(
  "aria2 discards segments from a different version even if the server ignores If-Match",
  { skip: curlMissing || !tools.aria2 },
  async (t) => {
    const complete = Buffer.alloc(12 * 1024 ** 2, 44);
    const requests = [];
    const server = await fixture(t, async (req, res) => {
      res.setHeader("Accept-Ranges", "bytes");
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Number(range[2]) + 1 : complete.length;
      res.setHeader("ETag", range ? '"different"' : '"expected"');
      if (range) {
        res.statusCode = 206;
        res.setHeader("Content-Range", "bytes " + start + "-" + (end - 1) + "/" + complete.length);
      }
      res.setHeader("Content-Length", end - start);
      if (req.method === "HEAD") return res.end();
      requests.push([req.headers["if-match"] ?? null, start]);
      if (range) return res.end(Buffer.alloc(end - start, 35));
      if (!req.headers["if-match"]) return res.end(complete);
      for (let offset = 0; offset < end && !res.destroyed; offset += 64 * 1024) {
        res.write(complete.subarray(offset, Math.min(end, offset + 64 * 1024)));
        await sleep(10);
      }
      res.end();
    });
    if (!server) return;
    const result = await downloadDirectFile({ ...server, aria2: tools.aria2 });
    assert.ok(requests.some(([tag, start]) => tag === '"expected"' && start > 0));
    assert.deepEqual(requests.at(-1), [null, 0]);
    assert.deepEqual(await readFile(result.part), complete);
  },
);

for (const scenario of ["CLI", "desktop", "changed HEAD", "unverified segments"]) {
  test(
    "aria2 recovers safely after a forced exit: " + scenario,
    { skip: curlMissing || !tools.aria2 || process.platform === "win32", timeout: 22000 },
    async (t) => {
      const mib = 1024 ** 2;
      const bytes = Buffer.concat(
        Array.from({ length: 12 }, (_, index) => Buffer.alloc(mib, index)),
      );
      const replacement = Buffer.alloc(bytes.length, 75);
      const contents = scenario === "changed HEAD" ? replacement : bytes;
      const retryStarts = [];
      let retryBytes = 0;
      let firstWrite = 0;
      let restarting = false;
      const server = await fixture(t, async (req, res) => {
        const updated = restarting && scenario === "changed HEAD";
        const correctTag = updated ? '"updated"' : '"original"';
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Disposition", "attachment; filename=crash.zip");
        if (req.method === "HEAD") {
          return res.writeHead(200, { ETag: correctTag, "Content-Length": bytes.length }).end();
        }
        const unsafe = !restarting && scenario === "unverified segments";
        const data = updated || unsafe ? replacement : bytes;
        res.setHeader("ETag", unsafe ? '"unexpected"' : correctTag);
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
        const start = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Number(range[2]) + 1 : data.length;
        if (range) {
          res.statusCode = 206;
          res.setHeader("Content-Range", "bytes " + start + "-" + (end - 1) + "/" + data.length);
        }
        res.setHeader("Content-Length", end - start);
        if (!restarting) {
          res.write(data.subarray(start, Math.min(end, start + 1.5 * mib)));
          if (start === 0) firstWrite = Date.now();
          return;
        }
        assert.equal(req.headers["if-match"], correctTag);
        retryStarts.push(start);
        for (let cursor = start; cursor < end && !res.destroyed; cursor += 64 * 1024) {
          const chunk = data.subarray(cursor, Math.min(end, cursor + 64 * 1024));
          retryBytes += chunk.length;
          res.write(chunk);
          await sleep(4);
        }
        res.end();
      });
      if (!server) return;
      const desktop = scenario === "desktop";
      const workRoot = desktop ? path.join(server.directory, "jobs") : server.directory;
      const childEnv = {
        ...env,
        LUOPIAN_ARIA2: tools.aria2,
        LUOPIAN_DESKTOP: "1",
        LUOPIAN_ROOT: workRoot,
        LUOPIAN_TEST_FILE: server.url,
      };
      const evalArgs = ["--experimental-strip-types", "--input-type=module", "-e"];
      const cliArgs = [cli, "--aria2", "-o", server.directory, server.url];
      const child = spawn(
        process.execPath,
        desktop
          ? [
              ...evalArgs,
              "const engine = await import(" +
                JSON.stringify(engineModule) +
                "); await engine.startJob({ url: process.env.LUOPIAN_TEST_FILE, accelerate: true });",
            ]
          : cliArgs,
        { env: childEnv, stdio: "ignore" },
      );
      const exited = once(child, "exit");
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      const checkpoint = await waitForValue(async () => {
        if (!firstWrite) return null;
        try {
          const [job] = await readdir(workRoot);
          const directory = path.join(workRoot, job, "transfer");
          const state = JSON.parse(await readFile(path.join(directory, "transfer.json"), "utf8"));
          const control = await stat(path.join(directory, "transfer.part.aria2"));
          return state.backend === "aria2" && state.writer > 0 && control.mtimeMs > firstWrite + 200
            ? state
            : null;
        } catch {
          return null;
        }
      });
      assert.equal(child.kill("SIGKILL"), true);
      // The CLI case leaves its writer alive to exercise aria2's parent watcher.
      if (scenario !== "CLI") process.kill(checkpoint.writer, "SIGKILL");
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      restarting = true;

      if (desktop) {
        await waitForValue(() => !processIsAlive(checkpoint.writer));
        const code = `
          import assert from "node:assert/strict";
          import { createHash } from "node:crypto";
          import { setTimeout as sleep } from "node:timers/promises";
          const engine = await import(${JSON.stringify(engineModule)});
          const [job] = await engine.listJobs();
          assert.equal(job.status, "error");
          assert.equal(job.resumable, true);
          assert.equal((await engine.retryJob(job.id)).id, job.id);
          for (let attempt = 0; attempt < 240; attempt++) {
            if ((await engine.getJob(job.id)).status === "done") break;
            await sleep(25);
          }
          const saved = await engine.openJobFile(job.id);
          assert.equal(saved.status, 200);
          process.stdout.write(createHash("sha256").update(Buffer.from(await saved.arrayBuffer())).digest("hex"));
          await engine.shutdownDownloads();
        `;
        const result = await exec(process.execPath, [...evalArgs, code], {
          env: childEnv,
          timeout: 10000,
        });
        assert.equal(result.stdout, createHash("sha256").update(contents).digest("hex"));
      } else {
        await exec(process.execPath, cliArgs, { env: childEnv, timeout: 10000 });
        assert.deepEqual(await readFile(path.join(server.directory, "crash.zip")), contents);
        assert.deepEqual(await readdir(server.directory), ["crash.zip"]);
      }
      if (scenario === "CLI" || desktop) {
        t.diagnostic("Retried " + retryBytes + " of " + bytes.length + " bytes.");
        assert.ok(!retryStarts.includes(0), JSON.stringify(retryStarts));
        assert.ok(retryBytes < bytes.length, String(retryBytes));
      } else {
        assert.ok(retryStarts.includes(0), JSON.stringify(retryStarts));
        assert.ok(retryBytes >= bytes.length, String(retryBytes));
      }
    },
  );
}

test(
  "desktop resumes a direct file and serves it through the save endpoint",
  { skip: curlMissing },
  async (t) => {
    const complete = Buffer.alloc(128 * 1024, 56);
    const attempts = [];
    const server = await fixture(t, (req, res) => {
      res.setHeader("ETag", '"checkpoint"');
      res.setHeader("Content-Disposition", "attachment; filename=layout.pdf");
      attempts.push(req.headers.range ?? null);
      if (attempts.length === 1) {
        res.setHeader("Content-Length", complete.length);
        res.write(complete.subarray(0, 65536));
        setTimeout(() => res.destroy(), 45);
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes 65536-${complete.length - 1}/${complete.length}`,
        "Content-Length": 65536,
      });
      res.end(complete.subarray(65536));
    });
    if (!server) return;
    const code = `
    import assert from "node:assert/strict";
    import { setTimeout as sleep } from "node:timers/promises";
    const engine = await import(${JSON.stringify(engineModule)});
    const [job] = await engine.enqueueJobs({ urls: [process.env.LUOPIAN_TEST_FILE], output: "mp3", lang: "en" });
    const wait = async (status) => {
      for (let attempt = 0; attempt < 160; attempt++) {
        const next = await engine.getJob(job.id);
        if (next.status === status) return next;
        await sleep(20);
      }
      assert.fail(await engine.getJob(job.id));
    };
    assert.equal((await wait("error")).resumable, true);
    assert.equal((await engine.openJobFile(job.id)).status, 404);
    assert.equal((await engine.retryJob(job.id, "en")).id, job.id);
    assert.equal((await wait("done")).filename, "layout.pdf");
    const output = await engine.openJobFile(job.id);
    assert.equal(output.status, 200);
    assert.match(output.headers.get("content-disposition"), /layout\\.pdf/);
    assert.deepEqual(Buffer.from(await output.arrayBuffer()), Buffer.alloc(128 * 1024, 56));
    await engine.shutdownDownloads();
  `;
    await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", code],
      {
        env: {
          ...env,
          LUOPIAN_DESKTOP: "1",
          LUOPIAN_ROOT: path.join(server.directory, "jobs"),
          LUOPIAN_TEST_FILE: server.url,
          LUOPIAN_FFMPEG: path.join(server.directory, "no-ffmpeg"),
          LUOPIAN_YTDLP: path.join(server.directory, "no-yt-dlp"),
        },
      },
    );
    assert.deepEqual(attempts, [null, "bytes=65536-"]);
  },
);

for (const mode of ["CLI", "desktop"]) {
  test(
    mode + " recovers a version-checked direct file after a forced exit",
    { skip: curlMissing || process.platform === "win32", timeout: 18000 },
    async (t) => {
      const offset = 128 * 1024;
      const complete = Buffer.concat([Buffer.alloc(offset, 53), Buffer.alloc(offset, 89)]);
      const ranges = [];
      let activeResponse;
      const server = await fixture(t, (req, res) => {
        if (req.url === "/get") return res.writeHead(302, { Location: "/bundle?v=1" }).end();
        const range = req.headers.range ?? null;
        ranges.push(range);
        res.setHeader("ETag", '"crash-safe"');
        res.setHeader("Content-Disposition", "attachment; filename=bundle.zip");
        if (range) {
          assert.equal(req.headers["if-range"], '"crash-safe"');
          res.writeHead(206, {
            "Content-Range":
              "bytes " + offset + "-" + (complete.length - 1) + "/" + complete.length,
            "Content-Length": complete.length - offset,
          });
          return res.end(complete.subarray(offset));
        }
        activeResponse = res;
        res.writeHead(200, { "Content-Length": complete.length });
        res.write(complete.subarray(0, offset));
      });
      if (!server) return;
      const desktop = mode === "desktop";
      const workRoot = desktop ? path.join(server.directory, "jobs") : server.directory;
      const childEnv = {
        ...env,
        LUOPIAN_DESKTOP: "1",
        LUOPIAN_ROOT: workRoot,
        LUOPIAN_TEST_FILE: server.url,
      };
      const evalArgs = ["--experimental-strip-types", "--input-type=module", "-e"];
      const cliArgs = [cli, "-o", server.directory, server.url];
      const child = spawn(
        process.execPath,
        desktop
          ? [
              ...evalArgs,
              "const engine = await import(" +
                JSON.stringify(engineModule) +
                "); await engine.startJob({ url: process.env.LUOPIAN_TEST_FILE });",
            ]
          : cliArgs,
        { env: childEnv, stdio: "ignore" },
      );
      const exited = once(child, "exit");
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      });
      const checkpoint = await waitForValue(async () => {
        try {
          const [job] = await readdir(workRoot);
          const transfer = path.join(workRoot, job, "transfer");
          const saved = JSON.parse(await readFile(path.join(transfer, "transfer.json"), "utf8"));
          const partial = await stat(path.join(transfer, "transfer.part"));
          return saved.bytes === null && partial.size === offset ? saved : null;
        } catch {
          return null;
        }
      });
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
      // Leave the response open: the owner disappearing must stop curl itself.
      await waitForValue(() => activeResponse.destroyed && !processIsAlive(-checkpoint.writer));

      if (desktop) {
        const code = `
          import assert from "node:assert/strict";
          import { setTimeout as sleep } from "node:timers/promises";
          const engine = await import(${JSON.stringify(engineModule)});
          const [job] = await engine.listJobs();
          assert.equal(job.status, "error");
          assert.equal(job.resumable, true);
          assert.equal((await engine.retryJob(job.id)).id, job.id);
          for (let attempt = 0; attempt < 240; attempt++) {
            if ((await engine.getJob(job.id)).status === "done") break;
            await sleep(25);
          }
          const saved = await engine.openJobFile(job.id);
          assert.equal(saved.status, 200);
          assert.deepEqual(
            Buffer.from(await saved.arrayBuffer()),
            Buffer.concat([Buffer.alloc(${offset}, 53), Buffer.alloc(${offset}, 89)]),
          );
          await engine.shutdownDownloads();
        `;
        await exec(process.execPath, [...evalArgs, code], { env: childEnv, timeout: 8000 });
      } else {
        await exec(process.execPath, cliArgs, { env: childEnv, timeout: 8000 });
        assert.deepEqual(await readFile(path.join(server.directory, "bundle.zip")), complete);
        assert.deepEqual(await readdir(server.directory), ["bundle.zip"]);
      }
      assert.deepEqual(ranges, [null, "bytes=" + offset + "-"]);
    },
  );
}

test(
  "a checkpoint that cannot be saved fails the transfer as a write error",
  { skip: curlMissing, timeout: 8000 },
  async (t) => {
    const server = await fixture(t, (_req, res) => {
      res.writeHead(200, { ETag: '"unsaved"', "Content-Length": 4 });
      // Keep curl running until the failed checkpoint explicitly stops it.
      res.write("da");
    });
    if (!server) return;
    // A directory in the temporary file's place makes the checkpoint write fail.
    await mkdir(path.join(server.directory, "transfer.json.tmp"));
    await assert.rejects(downloadDirectFile(server), { kind: "write" });
    assert.equal(await hasDirectCheckpoint(server.directory, server.url), false);
    assert.deepEqual((await readdir(server.directory)).sort(), ["transfer.json.tmp"]);
  },
);

test("shortened file names are checked again for reserved and staging names", () => {
  const spaces = " ".repeat(200);
  assert.equal(safeFilename(`CON${spaces}.txt`), "_CON.txt");
  assert.equal(safeFilename(`transfer${spaces}.part`), "download");
  assert.equal(safeFilename(`.${spaces}.txt`), "download.txt");
  for (const name of [`CON${spaces}.txt`, `aux${"　".repeat(80)}.zip`, "a".repeat(300) + ".zip"]) {
    const safe = safeFilename(name);
    assert.ok(Buffer.byteLength(safe) <= 180, safe);
    assert.equal(safeFilename(safe), safe);
  }
});

test(
  "a response header cannot replace the URL that scopes a curl checkpoint",
  { skip: curlMissing },
  async (t) => {
    for (const forged of ["https://attacker.example/other", "http://["]) {
      const complete = Buffer.concat([Buffer.alloc(64 * 1024, 7), Buffer.alloc(64 * 1024, 8)]);
      const ranges = [];
      let hit = 0;
      const server = await fixture(t, (req, res) => {
        res.setHeader("luopian-url", forged);
        res.setHeader("ETag", '"scoped"');
        if (hit++ === 0) {
          res.setHeader("Content-Length", complete.length);
          res.write(complete.subarray(0, 64 * 1024));
          setTimeout(() => res.destroy(), 45);
          return;
        }
        const offset = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1]);
        ranges.push(offset);
        res.writeHead(206, {
          "Content-Range": `bytes ${offset}-${complete.length - 1}/${complete.length}`,
          "Content-Length": complete.length - offset,
        });
        res.end(complete.subarray(offset));
      });
      if (!server) return;
      await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
      const result = await downloadDirectFile(server);
      assert.deepEqual(await readFile(result.part), complete);
      assert.deepEqual(ranges, [64 * 1024], forged);
    }
  },
);

test(
  "curl stops a resumed response from a different version before downloading it",
  { skip: curlMissing },
  async (t) => {
    const offset = 64 * 1024;
    const complete = Buffer.alloc(512 * 1024, 66);
    const requests = [];
    let changedFinished = null;
    const server = await fixture(t, async (req, res) => {
      requests.push(req.headers.range ?? null);
      res.setHeader("ETag", requests.length === 1 ? '"old"' : '"new"');
      if (requests.length === 1) {
        res.setHeader("Content-Length", complete.length);
        res.write(Buffer.alloc(offset, 1));
        setTimeout(() => res.destroy(), 45);
        return;
      }
      if (req.headers.range) {
        // This server ignores If-Range and keeps sending the new file's remainder.
        res.on("close", () => (changedFinished = res.writableFinished));
        res.writeHead(206, {
          "Content-Range": `bytes ${offset}-${complete.length - 1}/${complete.length}`,
          "Content-Length": complete.length - offset,
        });
        for (let start = offset; start < complete.length && !res.destroyed; start += 16 * 1024) {
          res.write(complete.subarray(start, start + 16 * 1024));
          await sleep(25);
        }
        res.end();
        return;
      }
      res.setHeader("Content-Length", complete.length);
      res.end(complete);
    });
    if (!server) return;
    await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
    const result = await downloadDirectFile(server);
    assert.deepEqual(await readFile(result.part), complete);
    assert.deepEqual(requests, [null, `bytes=${offset}-`, null]);
    assert.equal(changedFinished, false);
  },
);

test(
  "a malformed redirect location fails the transfer instead of throwing",
  { skip: curlMissing },
  async (t) => {
    const server = await fixture(t, (_req, res) => {
      res.writeHead(302, { Location: "http://[" }).end();
    });
    if (!server) return;
    await assert.rejects(downloadDirectFile(server), { kind: "transfer" });
    assert.equal(await hasDirectCheckpoint(server.directory, server.url), false);
  },
);

test("a fresh accelerated download uses GET when HEAD reports a missing file", { skip: curlMissing }, async (t) => {
  const requests = [];
  const server = await fixture(t, (req, res) => {
    requests.push(req.method);
    if (req.method === "HEAD") return res.writeHead(404).end();
    res.end("available");
  });
  if (!server) return;
  const result = await downloadDirectFile({ ...server, aria2: "unused" });
  assert.equal(await readFile(result.part, "utf8"), "available");
  assert.deepEqual(requests, ["HEAD", "GET"]);
});

async function seedAriaSegments({ directory, url }) {
  await writeFile(
    path.join(directory, "transfer.json"),
    JSON.stringify({
      backend: "aria2",
      url,
      meta: { resource: "a".repeat(64), validator: '"old"', length: 8, filename: "get" },
    }),
  );
  await writeFile(path.join(directory, "transfer.part"), "old");
  await writeFile(path.join(directory, "transfer.part.aria2"), "segments");
}

test("HEAD 410 preserves aria2 segments until GET confirms availability or deletion", { skip: curlMissing }, async (t) => {
  let status = 503;
  const ranges = [];
  const server = await fixture(t, (req, res) => {
    if (req.method === "HEAD") return res.writeHead(410).end();
    ranges.push(req.headers.range);
    if (status === 206 && req.headers.range) {
      return res.writeHead(206, { "Content-Range": "bytes 0-0/3" }).end("n");
    }
    if (status >= 400) return res.writeHead(status).end();
    res.writeHead(200, { "Content-Length": 3 }).end("new");
  });
  if (!server) return;
  const { directory, url } = server;
  const options = { ...server, aria2: "unused" };
  await seedAriaSegments(server);
  await assert.rejects(downloadDirectFile(options), { kind: "http", status: 503 });
  assert.equal(await hasDirectCheckpoint(directory, url), true);
  assert.equal(await readFile(path.join(directory, "transfer.part"), "utf8"), "old");
  for (status of [206, 200]) {
    const result = await downloadDirectFile(options);
    assert.equal(await readFile(result.part, "utf8"), "new");
    assert.equal(await hasDirectCheckpoint(directory, url), false);
    await seedAriaSegments(server);
  }
  status = 404;
  await assert.rejects(downloadDirectFile(options), { kind: "http", status: 404 });
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(ranges, ["bytes=0-0", "bytes=0-0", undefined, "bytes=0-0", undefined, "bytes=0-0"]);
});

test(
  "HEAD 404 and Range 416 confirm an empty replacement without losing segments on a transient GET",
  { skip: curlMissing },
  async (t) => {
    let available = false;
    const requests = [];
    const server = await fixture(t, (req, res) => {
      requests.push(req.headers.range ?? req.method);
      if (req.method === "HEAD") return res.writeHead(404).end();
      if (req.headers.range) return res.writeHead(416, { "Content-Range": "bytes */0" }).end();
      if (!available) return res.writeHead(503).end();
      res
        .writeHead(200, {
          "Content-Length": 0,
          "Content-Disposition": "attachment; filename=empty.bin",
        })
        .end();
    });
    if (!server) return;
    const options = { ...server, aria2: "unused" };
    await seedAriaSegments(server);
    await assert.rejects(downloadDirectFile(options), { kind: "http", status: 503 });
    assert.equal(await hasDirectCheckpoint(server.directory, server.url), true);
    available = true;
    const result = await downloadDirectFile(options);
    assert.equal(result.bytes, 0);
    assert.equal(result.filename, "empty.bin");
    assert.equal((await stat(result.part)).size, 0);
    assert.deepEqual(await readdir(server.directory), ["transfer.part"]);
    assert.deepEqual(requests, ["HEAD", "bytes=0-0", "GET", "HEAD", "bytes=0-0", "GET"]);
  },
);

test(
  "a redirected chunked GET ignoring Range is stopped at the headers before downloading afresh",
  { skip: curlMissing, timeout: 8000 },
  async (t) => {
    let probe;
    const server = await fixture(t, (req, res) => {
      if (req.method === "HEAD") return res.writeHead(404).end();
      if (req.url === "/get") return res.writeHead(302, { Location: "/target" }).end();
      if (req.headers.range) {
        probe = res;
        res.writeHead(200, { "Transfer-Encoding": "chunked" });
        res.flushHeaders();
        return;
      }
      res.end("new");
    });
    if (!server) return;
    await seedAriaSegments(server);
    const result = await downloadDirectFile({ ...server, aria2: "unused" });
    assert.equal(await readFile(result.part, "utf8"), "new");
    assert.equal(probe.destroyed, true);
    assert.equal(probe.writableFinished, false);
  },
);

for (const headStatus of [503, 302, 404, 405]) {
  test(
    `aria2 handles a HEAD ${headStatus} after an interrupted download`,
    { skip: curlMissing || !tools.aria2 || process.platform === "win32", timeout: 20000 },
    async (t) => {
      const mib = 1024 ** 2;
      const complete = Buffer.alloc(12 * mib, 29);
      const ranges = [];
      let phase = "stall";
      let firstWrite = 0;
      const server = await fixture(t, async (req, res) => {
        if (phase === "checking" && headStatus === 302) {
          // The redirect target drops the connection, so the check never finishes.
          if (req.url === "/moved") return req.socket.destroy();
          return res.writeHead(302, { Location: "/moved" }).end();
        }
        if (phase === "checking" && req.method === "HEAD") return res.writeHead(headStatus).end();
        if (phase === "checking" && headStatus !== 405) return res.writeHead(headStatus).end();
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("ETag", '"steady"');
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
        const start = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Number(range[2]) + 1 : complete.length;
        if (range) {
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end - 1}/${complete.length}`);
        }
        res.setHeader("Content-Length", end - start);
        if (req.method === "HEAD") return res.end();
        if (phase === "stall") {
          // Send part of each range and then hang, like a connection that stopped moving.
          res.write(complete.subarray(start, Math.min(end, start + 1.5 * mib)));
          if (!firstWrite) firstWrite = Date.now();
          return;
        }
        ranges.push(start);
        for (let offset = start; offset < end && !res.destroyed; offset += 64 * 1024) {
          res.write(complete.subarray(offset, Math.min(end, offset + 64 * 1024)));
          await sleep(2);
        }
        res.end();
      });
      if (!server) return;
      let writer;
      const first = downloadDirectFile({
        ...server,
        aria2: tools.aria2,
        onProcess: (child) => {
          if (child && /aria2/.test(child.spawnfile)) writer = child;
        },
      });
      const settled = first.then(
        () => assert.fail("The interrupted download should not finish"),
        (error) => error,
      );
      await waitForValue(async () => {
        if (!writer || !firstWrite) return false;
        const control = await stat(path.join(server.directory, "transfer.part.aria2")).catch(
          () => null,
        );
        return control !== null && control.mtimeMs > firstWrite + 200;
      });
      writer.kill("SIGTERM");
      await settled;
      assert.equal(await hasDirectCheckpoint(server.directory, server.url), true);

      phase = "checking";
      if (headStatus === 405) {
        // A server that refuses HEAD but serves GET is downloaded again with curl.
        const result = await downloadDirectFile({ ...server, aria2: tools.aria2 });
        assert.deepEqual(await readFile(result.part), complete);
        assert.deepEqual(ranges, [0]);
        return;
      }
      await assert.rejects(
        downloadDirectFile({ ...server, aria2: tools.aria2 }),
        headStatus === 404
          ? { kind: "http", status: 404 }
          : { kind: "transfer", status: headStatus === 503 ? 503 : undefined },
      );
      if (headStatus === 404) {
        // A deleted file can never be completed, so its segments are discarded.
        assert.equal(await hasDirectCheckpoint(server.directory, server.url), false);
        assert.deepEqual(await readdir(server.directory), []);
        return;
      }
      assert.equal(await hasDirectCheckpoint(server.directory, server.url), true);

      phase = "serve";
      const result = await downloadDirectFile({ ...server, aria2: tools.aria2 });
      assert.deepEqual(await readFile(result.part), complete);
      assert.ok(ranges.length > 0 && ranges.every((start) => start > 0), JSON.stringify(ranges));
    },
  );
}

test("inspectDirectCheckpoint returns unknown when transfer.json hits EIO and none on bad JSON", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-direct-inspect-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = "https://example.com/archive.bin";
  assert.equal(await inspectDirectCheckpoint(directory, url), "none");

  const metaPath = path.join(directory, "transfer.json");
  await writeFile(metaPath, "{bad json");
  assert.equal(await inspectDirectCheckpoint(directory, url), "none");

  await writeFile(
    metaPath,
    JSON.stringify({
      url,
      backend: "curl",
      bytes: 131072,
      meta: {
        resource: "a".repeat(64),
        validator: '"v1"',
        filename: "archive.bin",
        length: 262144,
      },
    }),
  );
  await writeFile(path.join(directory, "transfer.part"), Buffer.alloc(131072, 1));
  assert.equal(await inspectDirectCheckpoint(directory, url), "present");

  const originalReadFile = fs.readFile;
  const mocked = t.mock.method(fs, "readFile", async (target, ...rest) => {
    if (path.resolve(String(target)) === metaPath) {
      throw Object.assign(new Error("input/output error"), { code: "EIO" });
    }
    return originalReadFile(target, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  assert.equal(await inspectDirectCheckpoint(directory, url), "unknown");
  assert.equal(await hasDirectCheckpoint(directory, url), false);
});

test(
  "transient EIO reading curl checkpoint metadata preserves 128 KiB progress and resumes from Range offset",
  { skip: curlMissing },
  async (t) => {
    const firstHalf = Buffer.alloc(128 * 1024, 0x41);
    const secondHalf = Buffer.alloc(128 * 1024, 0x42);
    const complete = Buffer.concat([firstHalf, secondHalf]);
    const expectedHash = createHash("sha256").update(complete).digest("hex");
    const ranges = [];
    const server = await fixture(t, (req, res) => {
      res.setHeader("ETag", '"range-eio"');
      res.setHeader("Content-Disposition", "attachment; filename=big.bin");
      ranges.push(req.headers.range ?? null);
      if (!req.headers.range) {
        res.setHeader("Content-Length", complete.length);
        res.write(firstHalf, () => setTimeout(() => res.destroy(), 60));
        return;
      }
      const match = /^bytes=(\d+)-$/.exec(req.headers.range);
      assert.ok(match, `Unexpected range header: ${req.headers.range}`);
      const start = Number(match[1]);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${complete.length - 1}/${complete.length}`,
        "Content-Length": complete.length - start,
      });
      res.end(complete.subarray(start));
    });
    if (!server) return;

    const workRoot = await mkdtemp(path.join(os.tmpdir(), "luopian-direct-eio-"));
    t.after(() => rm(workRoot, { recursive: true, force: true }));
    const childEnv = {
      ...env,
      LUOPIAN_DESKTOP: "1",
      LUOPIAN_ROOT: workRoot,
      LUOPIAN_SINGLE_INSTANCE: "1",
      LUOPIAN_TEST_FILE: server.url,
    };

    const firstScript = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalReadFile = fs.readFile;
let injected = 0;
fs.readFile = async (target, ...rest) => {
  if (path.basename(String(target)) === "transfer.json") {
    injected += 1;
    throw Object.assign(new Error("input/output error"), { code: "EIO" });
  }
  return originalReadFile(target, ...rest);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineModule)});
const started = await engine.startJob({ url: process.env.LUOPIAN_TEST_FILE });
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id, status: view?.status, injected }));`;

    const first = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", firstScript],
      { env: childEnv, timeout: 15000 },
    );
    const { id, status, injected } = JSON.parse(first.stdout);
    assert.equal(status, "error");
    assert.ok(injected >= 1);

    const transferDir = path.join(workRoot, id, "transfer");
    assert.equal((await stat(path.join(transferDir, "transfer.part"))).size, 131072);
    const savedMeta = JSON.parse(await readFile(path.join(transferDir, "transfer.json"), "utf8"));
    assert.equal(savedMeta.bytes, 131072);

    const secondScript = `const engine = await import(${JSON.stringify(engineModule)});
const retried = await engine.retryJob(${JSON.stringify(id)}, "en");
let view = await engine.getJob(retried.id);
while (view && (view.status === "queued" || view.status === "running")) {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(retried.id);
}
const res = await engine.openJobFile(${JSON.stringify(id)});
const bytes = res.status === 200 ? Buffer.from(await res.arrayBuffer()) : null;
await engine.shutdownDownloads();
console.log(JSON.stringify({
  sameId: retried.id === ${JSON.stringify(id)},
  status: view?.status,
  http: res.status,
  size: bytes?.length ?? null,
}));`;

    const second = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", secondScript],
      { env: childEnv, timeout: 15000 },
    );
    assert.deepEqual(JSON.parse(second.stdout), {
      sameId: true,
      status: "done",
      http: 200,
      size: 262144,
    });
    assert.deepEqual(ranges, [null, "bytes=131072-"]);
    const published = await readFile(path.join(workRoot, id, "files", "big.bin"));
    assert.equal(createHash("sha256").update(published).digest("hex"), expectedHash);
  },
);

test(
  "restart recovery with transient EIO on transfer.json preserves both completed 256 KiB and partial 128 KiB curl files",
  { skip: curlMissing },
  async (t) => {
    const firstHalf = Buffer.alloc(128 * 1024, 0x41);
    const secondHalf = Buffer.alloc(128 * 1024, 0x42);
    const complete = Buffer.concat([firstHalf, secondHalf]);
    const expectedHash = createHash("sha256").update(complete).digest("hex");
    let mode = "complete";
    const partialRanges = [];
    const server = await fixture(t, (req, res) => {
      res.setHeader("ETag", '"eio-restart"');
      res.setHeader("Content-Disposition", "attachment; filename=bundle.bin");
      if (mode === "complete") {
        res.writeHead(200, { "Content-Length": complete.length });
        res.end(complete);
        return;
      }
      partialRanges.push(req.headers.range ?? null);
      if (!req.headers.range) {
        res.setHeader("Content-Length", complete.length);
        res.write(firstHalf, () => setTimeout(() => res.destroy(), 60));
        return;
      }
      const match = /^bytes=(\d+)-$/.exec(req.headers.range);
      assert.ok(match, `Unexpected range header: ${req.headers.range}`);
      const start = Number(match[1]);
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${complete.length - 1}/${complete.length}`,
        "Content-Length": complete.length - start,
      });
      res.end(complete.subarray(start));
    });
    if (!server) return;

    // Subcase A: all 256 KiB downloaded with transfer.json on disk, interrupted before publish, then restarted with 1-shot EIO.
    const completeDir = await mkdtemp(path.join(os.tmpdir(), "luopian-eio-complete-"));
    t.after(() => rm(completeDir, { recursive: true, force: true }));
    const baseEnv = {
      ...env,
      LUOPIAN_DESKTOP: "1",
      LUOPIAN_SINGLE_INSTANCE: "1",
      LUOPIAN_TEST_FILE: server.url,
    };

    const completePrep = `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalRename = fs.rename;
fs.rename = async (from, to) => {
  if (path.basename(path.dirname(String(to))) === "files") {
    process.exit(0);
  }
  return originalRename(from, to);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineModule)});
const started = await engine.startJob({ url: process.env.LUOPIAN_TEST_FILE });
console.error(started.id);
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
throw new Error("Unexpected terminal status before publish: " + JSON.stringify(view));`;

    const prepComplete = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", completePrep],
      { env: { ...baseEnv, LUOPIAN_ROOT: completeDir }, timeout: 15000 },
    );
    const completeId = prepComplete.stderr.trim();
    const completeTransfer = path.join(completeDir, completeId, "transfer");
    assert.equal((await stat(path.join(completeTransfer, "transfer.part"))).size, 262144);
    assert.ok((await stat(path.join(completeTransfer, "transfer.json"))).isFile());
    const completeManifestPath = path.join(completeDir, completeId, ".luopian-job.json");
    assert.equal(JSON.parse(await readFile(completeManifestPath, "utf8")).view.status, "running");

    const oneShotEioRestart = (jobId, expectRetry) => `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const originalReadFile = fs.readFile;
let failedOnce = false;
fs.readFile = async (target, ...rest) => {
  if (!failedOnce && path.basename(String(target)) === "transfer.json") {
    failedOnce = true;
    throw Object.assign(new Error("input/output error"), { code: "EIO" });
  }
  return originalReadFile(target, ...rest);
};
syncBuiltinESMExports();
const engine = await import(${JSON.stringify(engineModule)});
const firstPoll = await engine.listJobs();
const firstView = firstPoll.find((item) => item.id === ${JSON.stringify(jobId)});
const secondPoll = await engine.listJobs();
const secondView = secondPoll.find((item) => item.id === ${JSON.stringify(jobId)});
let retried = null;
let retriedHttp = null;
if (${JSON.stringify(expectRetry)}) {
  retried = await engine.retryJob(${JSON.stringify(jobId)}, "en");
  let doneView = await engine.getJob(retried.id);
  while (doneView && (doneView.status === "queued" || doneView.status === "running")) {
    await new Promise((r) => setTimeout(r, 25));
    doneView = await engine.getJob(retried.id);
  }
  const fileRes = await engine.openJobFile(${JSON.stringify(jobId)});
  retriedHttp = fileRes.status;
  retried = { sameId: retried.id === ${JSON.stringify(jobId)}, status: doneView?.status };
}
const saveHttp = ${JSON.stringify(expectRetry)} ? retriedHttp : (await engine.openJobFile(${JSON.stringify(jobId)})).status;
await engine.shutdownDownloads();
console.log(JSON.stringify({
  failedOnce,
  firstStatus: firstView?.status,
  secondStatus: secondView?.status,
  secondResumable: Boolean(secondView?.resumable),
  saveHttp,
  retried,
}));`;

    const restartComplete = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", oneShotEioRestart(completeId, false)],
      { env: { ...baseEnv, LUOPIAN_ROOT: completeDir }, timeout: 15000 },
    );
    assert.deepEqual(JSON.parse(restartComplete.stdout), {
      failedOnce: true,
      firstStatus: "error",
      secondStatus: "error",
      secondResumable: false,
      saveHttp: 404,
      retried: null,
    });
    const preservedComplete = await readFile(path.join(completeTransfer, "transfer.part"));
    assert.equal(preservedComplete.length, 262144);
    assert.equal(createHash("sha256").update(preservedComplete).digest("hex"), expectedHash);
    assert.ok((await stat(path.join(completeTransfer, "transfer.json"))).isFile());
    assert.equal(JSON.parse(await readFile(completeManifestPath, "utf8")).unverified, true);

    // Subcase B: half-downloaded 128 KiB with running manifest restarted under 1-shot EIO resumes from Range offset.
    mode = "partial";
    const partialDir = await mkdtemp(path.join(os.tmpdir(), "luopian-eio-partial-"));
    t.after(() => rm(partialDir, { recursive: true, force: true }));
    const partialPrep = `const engine = await import(${JSON.stringify(engineModule)});
const started = await engine.startJob({ url: process.env.LUOPIAN_TEST_FILE });
let view = await engine.getJob(started.id);
while (view && view.status === "running") {
  await new Promise((r) => setTimeout(r, 25));
  view = await engine.getJob(started.id);
}
await engine.shutdownDownloads();
console.log(JSON.stringify({ id: started.id }));`;
    const prepPartial = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", partialPrep],
      { env: { ...baseEnv, LUOPIAN_ROOT: partialDir }, timeout: 15000 },
    );
    const partialId = JSON.parse(prepPartial.stdout).id;
    // Simulate crash recovery state ("running") so restart inspects transfer.json directly.
    const partialManifestPath = path.join(partialDir, partialId, ".luopian-job.json");
    const partialManifest = JSON.parse(await readFile(partialManifestPath, "utf8"));
    partialManifest.finishedAt = null;
    partialManifest.view.status = "running";
    delete partialManifest.view.resumable;
    partialManifest.view.error = null;
    await writeFile(partialManifestPath, JSON.stringify(partialManifest));

    const restartPartial = await exec(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", oneShotEioRestart(partialId, true)],
      { env: { ...baseEnv, LUOPIAN_ROOT: partialDir }, timeout: 15000 },
    );
    assert.deepEqual(JSON.parse(restartPartial.stdout), {
      failedOnce: true,
      firstStatus: "error",
      secondStatus: "error",
      secondResumable: true,
      saveHttp: 200,
      retried: { sameId: true, status: "done" },
    });
    assert.deepEqual(partialRanges, [null, "bytes=131072-"]);
    const publishedPartial = await readFile(path.join(partialDir, partialId, "files", "bundle.bin"));
    assert.equal(createHash("sha256").update(publishedPartial).digest("hex"), expectedHash);
  },
);

test(
  "CLI preserves Chinese punctuation inside file URLs and query parameters end-to-end",
  { skip: curlMissing },
  async (t) => {
    const requested = [];
    const routes = new Map([
      ["/%E6%97%85%E8%A1%8C%EF%BC%8C%E5%A4%8F%E5%A4%A9.zip", "summer-zip-bytes"],
      [
        "/a.zip?name=%E6%8A%A5%E5%91%8A%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88&part=2",
        "final-report-bytes",
      ],
      ["/a.zip?name=2026%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88", "query-2026-final-bytes"],
      ["/a.zip?name=%E6%8A%A5%E5%91%8A%EF%BC%81%E6%9C%80%E7%BB%88%E7%89%88", "query-excl-final-bytes"],
      ["/2026%EF%BC%8C%E6%98%A5%EF%BC%8C%E6%B5%B7%E6%8A%A5.zip", "spring-poster-zip-bytes"],
      [
        "/%E6%8A%A5%E5%91%8A.pdf%EF%BC%8C%E4%BF%AE%E8%AE%A2%E7%89%88.pdf",
        "revised-report-pdf-bytes",
      ],
      [
        "/%E9%A1%B9%E7%9B%AE.v2%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88.zip",
        "project-v2-final-zip-bytes",
      ],
      [
        "/a.zip?name=%E6%8A%A5%E5%91%8A%E3%80%82%E6%9C%80%E7%BB%88%E7%89%88.pdf",
        "query-period-final-pdf-bytes",
      ],
      [
        "/a.zip?name=%28A)%EF%BC%8C%E7%BB%83%E4%B9%A0&part=2",
        "query-encoded-paren-bytes",
      ],
      ["/a.zip", "clean-a-zip-bytes"],
      ["/b.zip?token=123", "clean-b-zip-bytes"],
      ["/d.zip", "clean-d-zip-bytes"],
      ["/download?name=hello!", "clean-hello-excl-bytes"],
      ["/file.zip?name=%E4%BD%A0%E5%A5%BD%EF%BC%81", "clean-cjk-excl-bytes"],
      ["/a.zip?token=ab.c.", "clean-trailing-dot-bytes"],
      // Decoy 200 responses on truncated targets prove nothing gets trimmed prematurely.
      ["/2026", "DECOY-TRUNCATED-2026"],
      ["/a.zip?name=2026", "DECOY-TRUNCATED-NAME-2026"],
      ["/a.zip?name=%E6%8A%A5%E5%91%8A", "DECOY-TRUNCATED-REPORT"],
      ["/%E6%8A%A5%E5%91%8A.pdf", "DECOY-TRUNCATED-REPORT-PDF"],
      ["/%E9%A1%B9%E7%9B%AE.v2", "DECOY-TRUNCATED-PROJECT-V2"],
      ["/a.zip?name=%28A)", "DECOY-TRUNCATED-ENCODED-PAREN"],
      ["/a.zip?name=(A)", "DECOY-TRUNCATED-LITERAL-PAREN"],
      ["/download?name=hello", "DECOY-TRUNCATED-HELLO"],
      ["/file.zip?name=%E4%BD%A0%E5%A5%BD", "DECOY-TRUNCATED-CJK-EXCL"],
      ["/a.zip?token=ab.c", "DECOY-TRUNCATED-DOT"],
    ]);
    const server = await fixture(t, (req, res) => {
      requested.push(req.url);
      const body = routes.get(req.url);
      if (body) return res.end(body);
      res.writeHead(404).end();
    });
    if (!server) return;
    const base = new URL(server.url).origin;
    const sub1 = path.join(server.directory, "q1");
    const sub2 = path.join(server.directory, "q2");
    const sub3 = path.join(server.directory, "q3");
    const sub4 = path.join(server.directory, "q4");
    const sub5 = path.join(server.directory, "q5");
    const sub6 = path.join(server.directory, "q6");
    const sub7 = path.join(server.directory, "q7");
    const sub8 = path.join(server.directory, "q8");
    const sub9 = path.join(server.directory, "q9");
    const sub10 = path.join(server.directory, "q10");
    await exec(process.execPath, [cli, "-o", server.directory, `${base}/旅行，夏天.zip`], { env });
    await exec(
      process.execPath,
      [cli, "-o", server.directory, `${base}/a.zip?name=报告，最终版&part=2`],
      { env },
    );
    await exec(process.execPath, [cli, "-o", sub1, `${base}/a.zip?name=2026，最终版`], { env });
    await exec(process.execPath, [cli, "-o", sub2, `${base}/a.zip?name=报告！最终版`], { env });
    await exec(process.execPath, [cli, "-o", server.directory, `${base}/2026，春，海报.zip`], { env });
    await exec(process.execPath, [cli, "-o", server.directory, `${base}/报告.pdf，修订版.pdf`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", server.directory, `${base}/项目.v2，最终版.zip`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", sub3, `${base}/a.zip?name=报告。最终版.pdf`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", sub4, `${base}/a.zip?name=%28A)，练习&part=2`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", sub5, `下载（${base}/a.zip），有效期到12/31`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", sub6, `(${base}/b.zip?token=123)，提取码=TEST1234`], {
      env,
    });
    await exec(
      process.execPath,
      [cli, "-o", sub7, `下载（${base}/d.zip），支持Windows/macOS`],
      { env },
    );
    await exec(process.execPath, [cli, "-o", sub8, `(${base}/download?name=hello!)`], { env });
    await exec(process.execPath, [cli, "-o", sub9, `下载（${base}/file.zip?name=你好！）`], {
      env,
    });
    await exec(process.execPath, [cli, "-o", sub10, `(${base}/a.zip?token=ab.c.)`], { env });
    assert.deepEqual(requested, [
      "/%E6%97%85%E8%A1%8C%EF%BC%8C%E5%A4%8F%E5%A4%A9.zip",
      "/a.zip?name=%E6%8A%A5%E5%91%8A%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88&part=2",
      "/a.zip?name=2026%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88",
      "/a.zip?name=%E6%8A%A5%E5%91%8A%EF%BC%81%E6%9C%80%E7%BB%88%E7%89%88",
      "/2026%EF%BC%8C%E6%98%A5%EF%BC%8C%E6%B5%B7%E6%8A%A5.zip",
      "/%E6%8A%A5%E5%91%8A.pdf%EF%BC%8C%E4%BF%AE%E8%AE%A2%E7%89%88.pdf",
      "/%E9%A1%B9%E7%9B%AE.v2%EF%BC%8C%E6%9C%80%E7%BB%88%E7%89%88.zip",
      "/a.zip?name=%E6%8A%A5%E5%91%8A%E3%80%82%E6%9C%80%E7%BB%88%E7%89%88.pdf",
      "/a.zip?name=%28A)%EF%BC%8C%E7%BB%83%E4%B9%A0&part=2",
      "/a.zip",
      "/b.zip?token=123",
      "/d.zip",
      "/download?name=hello!",
      "/file.zip?name=%E4%BD%A0%E5%A5%BD%EF%BC%81",
      "/a.zip?token=ab.c.",
    ]);
    assert.equal(
      await readFile(path.join(server.directory, "旅行，夏天.zip"), "utf8"),
      "summer-zip-bytes",
    );
    assert.equal(
      await readFile(path.join(server.directory, "a.zip"), "utf8"),
      "final-report-bytes",
    );
    assert.equal(await readFile(path.join(sub1, "a.zip"), "utf8"), "query-2026-final-bytes");
    assert.equal(await readFile(path.join(sub2, "a.zip"), "utf8"), "query-excl-final-bytes");
    assert.equal(
      await readFile(path.join(server.directory, "2026，春，海报.zip"), "utf8"),
      "spring-poster-zip-bytes",
    );
    assert.equal(
      await readFile(path.join(server.directory, "报告.pdf，修订版.pdf"), "utf8"),
      "revised-report-pdf-bytes",
    );
    assert.equal(
      await readFile(path.join(server.directory, "项目.v2，最终版.zip"), "utf8"),
      "project-v2-final-zip-bytes",
    );
    assert.equal(await readFile(path.join(sub3, "a.zip"), "utf8"), "query-period-final-pdf-bytes");
    assert.equal(await readFile(path.join(sub4, "a.zip"), "utf8"), "query-encoded-paren-bytes");
    assert.equal(await readFile(path.join(sub5, "a.zip"), "utf8"), "clean-a-zip-bytes");
    assert.equal(await readFile(path.join(sub6, "b.zip"), "utf8"), "clean-b-zip-bytes");
    assert.equal(await readFile(path.join(sub7, "d.zip"), "utf8"), "clean-d-zip-bytes");
    assert.equal(await readFile(path.join(sub8, "download"), "utf8"), "clean-hello-excl-bytes");
    assert.equal(await readFile(path.join(sub9, "file.zip"), "utf8"), "clean-cjk-excl-bytes");
    assert.equal(await readFile(path.join(sub10, "a.zip"), "utf8"), "clean-trailing-dot-bytes");
  },
);
