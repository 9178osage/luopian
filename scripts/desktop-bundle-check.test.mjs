import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { checkDesktopBundle, externalScripts, isMainModule } from "./desktop-bundle-check.mjs";

const run = promisify(execFile);

test("finds scripts served from another origin", () => {
  const origin = "http://127.0.0.1:18080";
  const html = [
    '<script type="module" src="/assets/index.js"></script>',
    "<script nonce=abc>window.x = 1</script>",
    `<script src='${origin}/assets/other.js'></script>`,
    '<script async src="https://grok.com/grok-app-builder/extensions.js"></script>',
    "<SCRIPT SRC=//cdn.example.com/a.js></SCRIPT>",
  ].join("");
  assert.deepEqual(externalScripts(html, origin), [
    "https://grok.com/grok-app-builder/extensions.js",
    "//cdn.example.com/a.js",
  ]);
});

async function bundle(t, page, englishPage = page) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-bundle-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, "server"));
  await writeFile(
    path.join(directory, "server", "index.mjs"),
    `export async function middleware(request, response) {
  response.setHeader("content-type", "text/html");
  const url = new URL(request.url, "http://" + request.headers.host);
  response.end(url.searchParams.get("locale") === "en" ? ${JSON.stringify(englishPage)} : ${JSON.stringify(page)});
}
`,
  );
  return directory;
}

test(
  "passes a runtime that serves local scripts under the worker CSP",
  { timeout: 20000 },
  async (t) => {
    const directory = await bundle(
      t,
      '<html><script type="module" src="/assets/app.js"></script></html>',
      '<html lang="en"><head><title>Luopian</title></head><script type="module" src="/assets/app.js"></script></html>',
    );
    assert.deepEqual(await checkDesktopBundle(directory), []);
    // Run from the command line, as CI does, so a skipped check cannot pass silently.
    const { stdout } = await run(process.execPath, [
      fileURLToPath(new URL("./desktop-bundle-check.mjs", import.meta.url)),
      directory,
    ]);
    assert.match(stdout, /^Desktop bundle check passed: /m);
  },
);

test("rejects a runtime that loads a remote script", { timeout: 20000 }, async (t) => {
  const directory = await bundle(
    t,
    '<html><script src="https://grok.com/grok-app-builder/extensions.js"></script></html>',
    '<html lang="en"><head><title>Luopian</title></head><script src="https://grok.com/grok-app-builder/extensions.js"></script></html>',
  );
  const problems = await checkDesktopBundle(directory);
  assert.ok(
    problems.some((problem) => problem.includes("external script")),
    problems.join("\n"),
  );
});

test("rejects an external script only on the English start page", { timeout: 20000 }, async (t) => {
  const directory = await bundle(
    t,
    '<html><script type="module" src="/assets/app.js"></script></html>',
    '<html lang="en"><head><title>Luopian</title></head><script src="https://cdn.example.com/en.js"></script></html>',
  );
  const problems = await checkDesktopBundle(directory);
  assert.ok(
    problems.some((problem) => problem.includes("English start") && problem.includes("external")),
    problems.join("\n"),
  );
});

test("recognizes the command-line entry through symlinks and Windows drive case", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-bundle-entry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, "check.mjs");
  await writeFile(script, "");
  assert.equal(isMainModule(script, script), true);
  assert.equal(isMainModule(undefined, script), false);
  assert.equal(isMainModule(path.join(directory, "other.mjs"), script), false);
  assert.equal(isMainModule("C:\\Repo\\check.mjs", "c:\\repo\\check.mjs", "win32"), true);
  const link = path.join(directory, "link.mjs");
  try {
    await symlink(script, link);
  } catch {
    return; // Windows without symlink rights.
  }
  assert.equal(isMainModule(link, script), true);
});
