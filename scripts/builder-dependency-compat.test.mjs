import assert from "node:assert/strict";
import { closeSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkFileInArchive } from "app-builder-lib/out/asar/asarFileChecker.js";
import { normalizeAsarEntries } from "./packaged-runtime-check.mjs";

test("Electron Builder overrides keep the APIs used for universal apps and file matching", async () => {
  const universalEntry = fileURLToPath(import.meta.resolve("@electron/universal"));
  const universalPackage = JSON.parse(
    await readFile(path.join(path.dirname(universalEntry), "..", "package.json"), "utf8"),
  );
  const universal = await import("@electron/universal");
  assert.equal(universalPackage.version, "3.0.6");
  assert.equal(typeof universal.makeUniversalApp, "function");
  assert.equal(universal.makeUniversalApp.length, 1);

  const appBuilderRequire = createRequire(import.meta.resolve("app-builder-lib/package.json"));
  const minimatchPackage = appBuilderRequire("minimatch/package.json");
  const { Minimatch, minimatch } = appBuilderRequire("minimatch");
  assert.equal(minimatchPackage.version, "11.0.10");
  assert.equal(typeof Minimatch, "function");
  assert.equal(typeof minimatch, "function");
  assert.equal(
    new Minimatch("**/*.asar", { dot: true }).match("Contents/Resources/app.asar"),
    true,
  );
  assert.equal(minimatch("Contents/Resources/app.asar", "**/*.asar", { matchBase: true }), true);

  const semverPackage = appBuilderRequire("semver/package.json");
  const semver = appBuilderRequire("semver");
  assert.equal(semverPackage.version, "7.8.6");
  assert.equal(semver.valid("45.5.0"), "45.5.0");
  assert.equal(semver.major(semver.coerce("45.5.0")), 45);
  assert.equal(semver.satisfies("45.5.0", "^45.0.0"), true);
  assert.equal(semver.gte("26.18.1", "26.0.0"), true);
});

test("packaged ASAR entries normalize the Windows path separator", () => {
  assert.deepEqual(normalizeAsarEntries(["\\main.mjs", "server-worker.mjs", "/preload.cjs"]), [
    "/main.mjs",
    "/server-worker.mjs",
    "/preload.cjs",
  ]);
});

test("Electron Builder and electron-winstaller share @electron/asar 4.3.4 across ESM and CJS callers", async (t) => {
  const appBuilderRequire = createRequire(import.meta.resolve("app-builder-lib/package.json"));
  const winstallerRequire = createRequire(import.meta.resolve("electron-winstaller/package.json"));
  const readAsarPackage = async (resolve) =>
    JSON.parse(
      await readFile(path.join(path.dirname(resolve("@electron/asar")), "..", "package.json"), "utf8"),
    );
  assert.equal((await readAsarPackage(appBuilderRequire.resolve)).version, "4.3.4");
  assert.equal((await readAsarPackage(winstallerRequire.resolve)).version, "4.3.4");

  const cjsAsar = winstallerRequire("@electron/asar");
  for (const exportName of [
    "createPackageFromStreams",
    "extractFile",
    "listPackage",
    "statFile",
  ]) {
    assert.equal(typeof cjsAsar[exportName], "function");
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "luopian-asar-compat-"));
  const asarPath = path.join(root, "app.asar");
  t.after(async () => {
    cjsAsar.uncache?.(asarPath);
    await rm(root, { recursive: true, force: true });
  });

  const pkgContent = Buffer.from(JSON.stringify({ name: "luopian", version: "1.0.0" }), "utf8");
  const mainContent = Buffer.from("export const ok = true;\n", "utf8");
  await cjsAsar.createPackageFromStreams(asarPath, [
    { type: "directory", path: "nested", unpacked: false },
    {
      type: "file",
      path: "package.json",
      unpacked: false,
      stat: { mode: 0o644, size: pkgContent.length },
      streamGenerator: () => Readable.from([pkgContent]),
    },
    {
      type: "file",
      path: path.join("nested", "main.mjs"),
      unpacked: false,
      stat: { mode: 0o644, size: mainContent.length },
      streamGenerator: () => Readable.from([mainContent]),
    },
  ]);

  const entries = normalizeAsarEntries(cjsAsar.listPackage(asarPath));
  assert.ok(entries.includes("/package.json"));
  assert.ok(entries.includes("/nested/main.mjs"));

  const stat = await checkFileInArchive(asarPath, "package.json", "Entry");
  assert.equal(stat.size, pkgContent.length);
  await assert.rejects(
    checkFileInArchive(asarPath, "missing.mjs", "Entry"),
    /does not exist|corrupted/,
  );

  assert.deepEqual(cjsAsar.extractFile(asarPath, "package.json"), pkgContent);
});

test("temp 0.9.4 resolves rimraf 6.1.5 and cleans tracked files and non-empty directories", async (t) => {
  const winstallerRequire = createRequire(import.meta.resolve("electron-winstaller/package.json"));
  const tempPkgPath = winstallerRequire.resolve("temp/package.json");
  const tempRequire = createRequire(tempPkgPath);
  assert.equal(winstallerRequire("temp/package.json").version, "0.9.4");
  assert.equal(tempRequire("rimraf/package.json").version, "6.1.5");

  const temp = winstallerRequire("temp");
  const { createTempDir } = winstallerRequire("./lib/temp-utils");
  const root = await mkdtemp(path.join(os.tmpdir(), "luopian-temp-compat-"));
  t.after(async () => {
    temp.track(false);
    await rm(root, { recursive: true, force: true });
  });

  // Exercise async Promise cleanup on a non-empty tracked directory and file.
  temp.track(true);
  const asyncDir = await temp.mkdir({ dir: root, prefix: "async-dir-" });
  await writeFile(path.join(asyncDir, "payload.txt"), "ok\n", "utf8");
  const asyncFile = await temp.open({ dir: root, prefix: "async-file-" });
  closeSync(asyncFile.fd);
  const asyncResult = await temp.cleanup();
  assert.deepEqual(asyncResult, { files: 1, dirs: 1 });
  await assert.rejects(access(asyncDir), { code: "ENOENT" });
  await assert.rejects(access(asyncFile.path), { code: "ENOENT" });

  // Exercise callback cleanup plus electron-winstaller createTempDir.
  const cbDir = await createTempDir({ dir: root, prefix: "si-" });
  await writeFile(path.join(cbDir, "app.nuspec"), "<package/>\n", "utf8");
  const cbResult = await new Promise((resolve, reject) => {
    temp.cleanup((err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
  });
  assert.deepEqual(cbResult, { files: 0, dirs: 1 });
  await assert.rejects(access(cbDir), { code: "ENOENT" });

  // Exercise sync cleanup on a non-empty tracked directory and file.
  const syncDir = temp.mkdirSync({ dir: root, prefix: "sync-dir-" });
  await writeFile(path.join(syncDir, "nested.txt"), "sync\n", "utf8");
  const syncFile = temp.openSync({ dir: root, prefix: "sync-file-" });
  closeSync(syncFile.fd);
  const syncResult = temp.cleanupSync();
  assert.deepEqual(syncResult, { files: 1, dirs: 1 });
  await assert.rejects(access(syncDir), { code: "ENOENT" });
  await assert.rejects(access(syncFile.path), { code: "ENOENT" });
});
