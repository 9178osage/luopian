import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseUrl, rotateLog } from "../electron/runtime.mjs";

test("malformed URLs from the window are ignored instead of throwing", () => {
  assert.equal(parseUrl("http://127.0.0.1:18080/api/jobs")?.origin, "http://127.0.0.1:18080");
  for (const value of ["http://[", "", "not a url", undefined]) assert.equal(parseUrl(value), null);
});

test("the service log keeps one previous file once it grows past the limit", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-log-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = path.join(directory, "server.log");
  assert.equal(await rotateLog(log, 10), false);
  await writeFile(log, "small");
  assert.equal(await rotateLog(log, 10), false);
  await writeFile(log, "first long log");
  await writeFile(`${log}.1`, "older log");
  assert.equal(await rotateLog(log, 10), true);
  assert.equal(await readFile(`${log}.1`, "utf8"), "first long log");
  await assert.rejects(readFile(log), { code: "ENOENT" });
});
