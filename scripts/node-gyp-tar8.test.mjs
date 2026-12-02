import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { create } from "tar";

const exec = promisify(execFile);
const nodeGyp = new URL("../node_modules/node-gyp/bin/node-gyp.js", import.meta.url);
const nodeGypInstall = new URL("../node_modules/node-gyp/lib/install.js", import.meta.url);
const nodeGypPackage = new URL("../node_modules/node-gyp/package.json", import.meta.url);

async function listen(server, t) {
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (error.code === "EACCES" || error.code === "EPERM") {
      t.skip("The environment does not allow loopback servers");
      return null;
    }
    throw error;
  }
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

async function leftovers(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.name.startsWith("node-gyp-tmp-"))
    .map((entry) => entry.name);
}

test(
  "node-gyp tar 8 pipeline cleans an interrupted header install and retries with a valid checksum",
  { timeout: 15_000 },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "luopian-node-gyp-tar8-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fixture = path.join(root, "fixture");
    const target = "99.0.0";
    const sourceRoot = `node-v${target}`;
    const include = path.join(fixture, sourceRoot, "include", "node");
    await mkdir(include, { recursive: true });
    const nodeHeader = randomBytes(128 * 1024);
    await writeFile(path.join(include, "node.h"), nodeHeader);
    await writeFile(path.join(include, "common.gypi"), "{}\n");
    await writeFile(path.join(include, "config.gypi"), "{}\n");

    const archivePath = path.join(root, `node-v${target}-headers.tar.gz`);
    await create({ cwd: fixture, file: archivePath, gzip: true, portable: true }, [sourceRoot]);
    const archive = await readFile(archivePath);
    const archiveHash = createHash("sha256").update(archive).digest("hex");
    const archiveName = `node-v${target}-headers.tar.gz`;
    const libName = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "ia32";
    const libPath = `win-${libName}/node.lib`;
    const nodeLib = randomBytes(8192);
    const libHash = createHash("sha256").update(nodeLib).digest("hex");
    const shasums = [`${archiveHash}  ${archiveName}`, `${libHash}  ${libPath}`].join("\n");

    let headerRequests = 0;
    let checksumRequests = 0;
    let interruptedResponses = 0;
    const server = createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === `/v${target}/${archiveName}`) {
        headerRequests++;
        response.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": archive.length,
        });
        if (headerRequests === 1) {
          interruptedResponses++;
          response.write(archive.subarray(0, Math.max(1, Math.floor(archive.length / 2))));
          setTimeout(() => response.destroy(), 20).unref();
        } else {
          response.end(archive);
        }
        return;
      }
      if (url.pathname === `/v${target}/SHASUMS256.txt`) {
        checksumRequests++;
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(shasums);
        return;
      }
      if (url.pathname === `/v${target}/${libPath}`) {
        response.writeHead(200, { "content-length": nodeLib.length });
        response.end(nodeLib);
        return;
      }
      response.writeHead(404).end();
    });
    const origin = await listen(server, t);
    if (!origin) return;

    const installSource = await readFile(nodeGypInstall, "utf8");
    assert.match(
      installSource,
      /await pipeline\([\s\S]{0,600}async \(input\) => \{\s*await tar\.extract\(\{\s*input,/,
    );

    const devDir = path.join(root, "dev");
    const runtimeTemp = path.join(root, "tmp");
    await mkdir(runtimeTemp, { recursive: true });
    const env = { ...process.env };
    for (const name of [
      "http_proxy",
      "HTTP_PROXY",
      "https_proxy",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "all_proxy",
    ]) {
      delete env[name];
    }
    env.TMPDIR = runtimeTemp;
    env.TEMP = runtimeTemp;
    env.TMP = runtimeTemp;
    const args = [
      fileURLToPath(nodeGyp),
      "install",
      `--target=${target}`,
      `--dist-url=${origin}`,
      `--devdir=${devDir}`,
      "--ensure",
      "--verbose",
    ];

    let firstError;
    try {
      await exec(process.execPath, args, {
        env,
        maxBuffer: 4 * 1024 ** 2,
        windowsHide: true,
      });
    } catch (error) {
      firstError = error;
    }
    assert.ok(firstError, "the truncated archive must fail the first install");
    await assert.rejects(access(path.join(devDir, target)), { code: "ENOENT" });
    assert.deepEqual(await leftovers(runtimeTemp), []);

    const second = await exec(process.execPath, args, {
      env,
      maxBuffer: 4 * 1024 ** 2,
      windowsHide: true,
    });
    const output = `${second.stdout}\n${second.stderr}`;
    assert.match(output, /validating download checksum/);
    assert.match(output, /gyp info ok/);
    assert.deepEqual(
      await readFile(path.join(devDir, target, "include", "node", "node.h")),
      nodeHeader,
    );
    const installed = JSON.parse(await readFile(nodeGypPackage, "utf8"));
    assert.equal(
      await readFile(path.join(devDir, target, "installVersion"), "utf8"),
      `${installed.installVersion}\n`,
    );
    if (process.platform === "win32") {
      assert.deepEqual(await readFile(path.join(devDir, target, libName, "node.lib")), nodeLib);
    }
    assert.equal(interruptedResponses, 1);
    assert.ok(headerRequests >= 2);
    assert.equal(checksumRequests, 1);
    assert.deepEqual(await leftovers(runtimeTemp), []);
  },
);
