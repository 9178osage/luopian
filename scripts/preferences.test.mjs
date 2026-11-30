import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readSavedLocaleFile } from "../electron/runtime.mjs";
import {
  flushPreferences,
  readSavedLocale,
  writeSavedLocale,
} from "../src/lib/preferences.server.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workerPath = fileURLToPath(new URL("../electron/server-worker.mjs", import.meta.url));
const prefsModuleUrl = pathToFileURL(path.join(repoRoot, "src/lib/preferences.server.ts")).href;
const desktopBundle = path.join(repoRoot, "dist/desktop/server/index.mjs");

async function listenFreePort(t) {
  const server = createServer((_request, response) => response.end("occupied"));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      t.skip("Loopback listening is unavailable in this environment");
      return null;
    }
    throw error;
  }
  t.after(() => server.close());
  return server;
}

function startWorker(t, bundle, port, env, execArgv = []) {
  const child = fork(workerPath, [bundle, String(port)], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    execArgv,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  return { child, getStderr: () => stderr };
}

test("readSavedLocaleFile validates schema, locale, size limit, and symlink safety", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-runtime-prefs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const file = path.join(directory, "preferences.json");
  assert.equal(await readSavedLocaleFile(file), null);

  await writeFile(file, JSON.stringify({ schema: 1, locale: "en" }));
  assert.equal(await readSavedLocaleFile(file), "en");

  await writeFile(file, JSON.stringify({ schema: 1, locale: "zh" }));
  assert.equal(await readSavedLocaleFile(file), "zh");

  await writeFile(file, JSON.stringify({ schema: 2, locale: "en" }));
  assert.equal(await readSavedLocaleFile(file), null);

  await writeFile(file, JSON.stringify({ schema: 1, locale: "fr" }));
  assert.equal(await readSavedLocaleFile(file), null);

  await writeFile(file, "{not-json");
  assert.equal(await readSavedLocaleFile(file), null);

  await writeFile(file, JSON.stringify({ schema: 1, locale: "en", padding: "x".repeat(5000) }));
  assert.equal(await readSavedLocaleFile(file), null);

  const target = path.join(directory, "real.json");
  const link = path.join(directory, "link.json");
  await writeFile(target, JSON.stringify({ schema: 1, locale: "en" }));
  try {
    await symlink(target, link);
  } catch {
    return;
  }
  assert.equal(await readSavedLocaleFile(link), null);
});

test("readSavedLocale and writeSavedLocale persist atomically, serialize rapid switches, and respect desktop gate", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const keys = ["LUOPIAN_DESKTOP", "LUOPIAN_USER_DATA", "LUOPIAN_PREFERENCES_FILE", "LUOPIAN_ROOT"];
  const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  delete process.env.LUOPIAN_PREFERENCES_FILE;
  delete process.env.LUOPIAN_ROOT;
  process.env.LUOPIAN_USER_DATA = directory;
  process.env.LUOPIAN_DESKTOP = "0";
  assert.equal(await readSavedLocale(), null);

  process.env.LUOPIAN_DESKTOP = "1";
  assert.equal(await readSavedLocale(), null);

  await Promise.all([writeSavedLocale("en"), writeSavedLocale("zh"), writeSavedLocale("en")]);
  await flushPreferences();
  assert.equal(await readSavedLocale(), "en");
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, "preferences.json"), "utf8")), {
    schema: 1,
    locale: "en",
  });

  await writeSavedLocale("zh");
  assert.equal(await readSavedLocale(), "zh");
});

test(
  "worker persists language preference in LUOPIAN_USER_DATA across port fallback and flushes on shutdown",
  { timeout: 10_000 },
  async (t) => {
    const firstPortBlocker = await listenFreePort(t);
    if (!firstPortBlocker) return;
    const targetPort = firstPortBlocker.address().port;
    await new Promise((resolve) => firstPortBlocker.close(resolve));

    const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-worker-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const userData = path.join(directory, "userData");
    const bundle = path.join(directory, "bundle.mjs");
    await writeFile(
      bundle,
      `import { flushPreferences, readSavedLocale, writeSavedLocale } from ${JSON.stringify(prefsModuleUrl)};
export async function middleware(request, response) {
  const url = new URL(request.url, "http://" + request.headers.host);
  if (url.pathname === "/api/preferences" && request.method === "GET") {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ locale: await readSavedLocale() }));
    return;
  }
  if (url.pathname === "/api/preferences" && request.method === "PUT") {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const data = JSON.parse(raw);
    if (data.locale !== "zh" && data.locale !== "en") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Invalid locale." }));
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ locale: await writeSavedLocale(data.locale) }));
    return;
  }
  response.writeHead(404);
  response.end();
}
void flushPreferences;
`,
    );

    const token = "prefs-worker-token";
    const first = startWorker(
      t,
      bundle,
      targetPort,
      { LUOPIAN_DESKTOP_TOKEN: token, LUOPIAN_USER_DATA: userData },
      ["--experimental-strip-types"],
    );
    const [ready1] = await once(first.child, "message");
    assert.equal(ready1.type, "ready", first.getStderr());
    const url1 = `http://127.0.0.1:${ready1.port}/api/preferences`;

    assert.equal((await fetch(url1)).status, 403);
    assert.deepEqual(
      await (await fetch(url1, { headers: { "X-Luopian-Desktop": token } })).json(),
      { locale: null },
    );

    const putRes = await fetch(url1, {
      method: "PUT",
      headers: {
        "X-Luopian-Desktop": token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ locale: "en" }),
    });
    assert.equal(putRes.status, 200);
    assert.deepEqual(await putRes.json(), { locale: "en" });

    const exit1 = once(first.child, "exit");
    first.child.send({ type: "shutdown" });
    assert.deepEqual(await exit1, [0, null]);

    // Occupy the previous port so the second worker instance must fall back to a new port.
    const occupied = await listenFreePort(t);
    if (!occupied) return;
    const occupiedPort = occupied.address().port;

    const second = startWorker(
      t,
      bundle,
      occupiedPort,
      { LUOPIAN_DESKTOP_TOKEN: token, LUOPIAN_USER_DATA: userData },
      ["--experimental-strip-types"],
    );
    const [ready2] = await once(second.child, "message");
    assert.equal(ready2.type, "ready", second.getStderr());
    assert.notEqual(ready2.port, occupiedPort);

    const url2 = `http://127.0.0.1:${ready2.port}/api/preferences`;
    assert.deepEqual(
      await (await fetch(url2, { headers: { "X-Luopian-Desktop": token } })).json(),
      { locale: "en" },
    );

    const exit2 = once(second.child, "exit");
    second.child.send({ type: "shutdown" });
    assert.deepEqual(await exit2, [0, null]);
  },
);

test(
  "desktop bundle /api/preferences validates input and survives port fallback",
  { timeout: 15_000 },
  async (t) => {
    if (!existsSync(desktopBundle)) return;

    const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-desktop-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const userData = path.join(directory, "userData");
    const jobsRoot = path.join(directory, "jobs");
    const token = "desktop-prefs-token";

    const first = startWorker(t, desktopBundle, 0, {
      LUOPIAN_DESKTOP_TOKEN: token,
      LUOPIAN_USER_DATA: userData,
      LUOPIAN_ROOT: jobsRoot,
    });
    const [ready1] = await once(first.child, "message");
    assert.equal(ready1.type, "ready", first.getStderr());

    const origin1 = `http://127.0.0.1:${ready1.port}`;
    assert.deepEqual(
      await (
        await fetch(`${origin1}/api/preferences`, { headers: { "X-Luopian-Desktop": token } })
      ).json(),
      { locale: null },
    );

    const invalid = await fetch(`${origin1}/api/preferences`, {
      method: "PUT",
      headers: {
        "X-Luopian-Desktop": token,
        origin: origin1,
        "content-type": "application/json",
      },
      body: JSON.stringify({ locale: "fr" }),
    });
    assert.equal(invalid.status, 400);

    const saved = await fetch(`${origin1}/api/preferences`, {
      method: "PUT",
      headers: {
        "X-Luopian-Desktop": token,
        origin: origin1,
        "content-type": "application/json",
      },
      body: JSON.stringify({ locale: "en" }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { locale: "en" });

    const exit1 = once(first.child, "exit");
    first.child.send({ type: "shutdown" });
    assert.deepEqual(await exit1, [0, null]);

    const occupied = await listenFreePort(t);
    if (!occupied) return;
    const occupiedPort = occupied.address().port;

    const second = startWorker(t, desktopBundle, occupiedPort, {
      LUOPIAN_DESKTOP_TOKEN: token,
      LUOPIAN_USER_DATA: userData,
      LUOPIAN_ROOT: jobsRoot,
    });
    const [ready2] = await once(second.child, "message");
    assert.equal(ready2.type, "ready", second.getStderr());
    assert.notEqual(ready2.port, occupiedPort);

    const origin2 = `http://127.0.0.1:${ready2.port}`;
    assert.deepEqual(
      await (
        await fetch(`${origin2}/api/preferences`, { headers: { "X-Luopian-Desktop": token } })
      ).json(),
      { locale: "en" },
    );

    const exit2 = once(second.child, "exit");
    second.child.send({ type: "shutdown" });
    assert.deepEqual(await exit2, [0, null]);
  },
);
