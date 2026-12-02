import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
});

test("packaged ASAR entries normalize the Windows path separator", () => {
  assert.deepEqual(normalizeAsarEntries(["\\main.mjs", "server-worker.mjs", "/preload.cjs"]), [
    "/main.mjs",
    "/server-worker.mjs",
    "/preload.cjs",
  ]);
});
