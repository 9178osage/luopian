import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs, { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readSavedLocaleFile } from "../electron/runtime.mjs";
import {
  flushPreferences,
  PreferencesReadError,
  readSavedLocale,
  readSavedPreferences,
  resetPreferencesState,
  writeSavedLocale,
} from "../src/lib/preferences.server.ts";
import {
  claimLocaleRead,
  getSharedLocale,
  isSharedLocaleConfirmed,
  needsLocaleRead,
  resetSharedLocale,
  setSharedLocale,
  subscribeSharedLocale,
} from "../src/lib/locale-store.ts";
import { createLocaleChoiceAllocator, createLocaleFlusher } from "../electron/runtime.mjs";
import {
  createPreferenceSaver,
  fetchSavedLocale,
  nextChoice,
  putLocale,
  resetChoiceCounter,
  syncStartupLocale,
  takeOverLocaleRead,
  withLocaleSearch,
} from "../src/lib/preferences-sync.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workerPath = fileURLToPath(new URL("../electron/server-worker.mjs", import.meta.url));
const prefsModuleUrl = pathToFileURL(path.join(repoRoot, "src/lib/preferences.server.ts")).href;
const desktopBundle = path.join(repoRoot, "dist/desktop/server/index.mjs");
// CI sets this after building the desktop app, so a missing build fails instead of skipping.
const requireDesktopBundle = process.env.LUOPIAN_REQUIRE_DESKTOP_BUNDLE === "1";
const canDenyRead =
  process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;

function resetAllState() {
  resetPreferencesState();
  resetSharedLocale();
  resetChoiceCounter();
}

beforeEach(resetAllState);
afterEach(async () => {
  await flushPreferences();
  resetAllState();
});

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
    if (!existsSync(desktopBundle)) {
      assert.ok(!requireDesktopBundle, `The desktop build is missing: ${desktopBundle}`);
      t.skip("dist/desktop is not built; run npm run build:desktop first");
      return;
    }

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
      { locale: null, state: "missing" },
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

    // The main process's close-time save sends only the token header.
    const fromMain = await fetch(`${origin1}/api/preferences`, {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Luopian-Desktop": token },
      body: JSON.stringify({ locale: "zh" }),
    });
    assert.equal(fromMain.status, 200);
    const again = await fetch(`${origin1}/api/preferences`, {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Luopian-Desktop": token },
      body: JSON.stringify({ locale: "en" }),
    });
    assert.equal(again.status, 200);

    // Numbered choices: the main process saves the newer Chinese choice, then
    // the page's older English request arrives late and changes nothing.
    const putChoice = (locale, choice) =>
      fetch(`${origin1}/api/preferences`, {
        method: "PUT",
        headers: { "content-type": "application/json", "X-Luopian-Desktop": token },
        body: JSON.stringify({ locale, choice }),
      }).then(async (response) => [response.status, await response.json()]);
    const choice = Date.now() + 60_000;
    assert.deepEqual(await putChoice("zh", choice + 1), [200, { locale: "zh" }]);
    assert.deepEqual(await putChoice("en", choice), [200, { locale: "zh" }]);
    assert.deepEqual(
      await (
        await fetch(`${origin1}/api/preferences`, { headers: { "X-Luopian-Desktop": token } })
      ).json(),
      { locale: "zh", state: "saved" },
    );
    // A request without a number still applies, as before.
    assert.equal((await putChoice("en", undefined))[0], 200);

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
      { locale: "en", state: "saved" },
    );

    if (canDenyRead) {
      // An unreadable file is a retryable error, never "missing".
      const file = path.join(userData, "preferences.json");
      await chmod(file, 0o000);
      t.after(() => chmod(file, 0o600).catch(() => undefined));
      const denied = await fetch(`${origin2}/api/preferences`, {
        headers: { "X-Luopian-Desktop": token },
      });
      assert.equal(denied.status, 503);
      assert.equal((await denied.json()).retryable, true);
      await chmod(file, 0o600);
    }

    const exit2 = once(second.child, "exit");
    second.child.send({ type: "shutdown" });
    assert.deepEqual(await exit2, [0, null]);
  },
);

function mockReadFile(t, error) {
  const mocked = t.mock.method(fs, "readFile", async () => {
    throw error;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

test("only a file that does not exist counts as missing", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-states-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = ["LUOPIAN_DESKTOP", "LUOPIAN_USER_DATA", "LUOPIAN_PREFERENCES_FILE"];
  const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });
  const file = path.join(directory, "preferences.json");
  process.env.LUOPIAN_PREFERENCES_FILE = file;

  assert.deepEqual(await readSavedPreferences(), { state: "missing" });
  await writeFile(file, "{not-json");
  assert.deepEqual(await readSavedPreferences(), { state: "invalid" });
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await readSavedPreferences(), { state: "invalid" });
  await rm(file, { recursive: true });
  await writeFile(file, JSON.stringify({ schema: 1, locale: "en" }));
  assert.deepEqual(await readSavedPreferences(), { state: "saved", locale: "en" });

  // EACCES and similar errors are reported, so the cache is not migrated over the file.
  mockReadFile(t, Object.assign(new Error("permission denied"), { code: "EACCES" }));
  await assert.rejects(readSavedPreferences(), PreferencesReadError);
  await assert.rejects(readSavedLocale(), PreferencesReadError);
});

test("a missing file that appears during the read is still missing", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-race-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const saved = process.env.LUOPIAN_PREFERENCES_FILE;
  t.after(() => {
    if (saved === undefined) delete process.env.LUOPIAN_PREFERENCES_FILE;
    else process.env.LUOPIAN_PREFERENCES_FILE = saved;
  });
  const file = path.join(directory, "preferences.json");
  process.env.LUOPIAN_PREFERENCES_FILE = file;
  await writeFile(file, JSON.stringify({ schema: 1, locale: "zh" }));
  mockReadFile(t, Object.assign(new Error("gone"), { code: "ENOENT" }));
  assert.deepEqual(await readSavedPreferences(), { state: "missing" });
});

function fakeFetch(responses) {
  const calls = [];
  const fetcher = async (input, init = {}) => {
    calls.push({ input, method: init.method ?? "GET", body: init.body });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    return Response.json(next.body ?? {}, { status: next.status ?? 200 });
  };
  return { fetcher, calls };
}

async function startup(responses, cached, options = {}) {
  const { fetcher, calls } = fakeFetch(responses);
  const applied = [];
  const persisted = [];
  const kind = await syncStartupLocale({
    fetcher,
    cached,
    active: () => true,
    apply: (locale) => applied.push(locale),
    persist: (locale) => persisted.push(locale),
    retryDelayMs: 0,
    ...options,
  });
  return { kind, applied, persisted, calls };
}

test("the browser cache is migrated only when the service confirms no file", async () => {
  assert.deepEqual(await startup([{ body: { locale: "zh", state: "saved" } }], "en"), {
    kind: "saved",
    applied: ["zh"],
    persisted: [],
    calls: [{ input: "/api/preferences", method: "GET", body: undefined }],
  });
  const missing = await startup([{ body: { locale: null, state: "missing" } }], "en");
  assert.deepEqual([missing.kind, missing.applied, missing.persisted], ["missing", ["en"], ["en"]]);
  const invalid = await startup([{ body: { locale: null, state: "invalid" } }], "en");
  assert.deepEqual([invalid.kind, invalid.applied, invalid.persisted], ["unknown", ["en"], []]);
  // An older service without a state field is not proof that the file is missing.
  const legacy = await startup([{ body: { locale: null } }], "en");
  assert.deepEqual(legacy.persisted, []);
});

test("a read error shows the cached language, retries, and never writes it back", async () => {
  const unreadable = {
    status: 503,
    body: { error: "Could not read preferences.", retryable: true },
  };
  const failed = await startup([unreadable, new TypeError("network"), unreadable], "en");
  assert.equal(failed.kind, "retryable");
  assert.deepEqual(failed.persisted, []);
  assert.equal(failed.calls.length, 3);
  assert.ok(failed.applied.every((locale) => locale === "en"));

  const recovered = await startup([unreadable, { body: { locale: "zh", state: "saved" } }], "en");
  assert.deepEqual(
    [recovered.kind, recovered.applied, recovered.persisted],
    ["saved", ["en", "zh"], []],
  );

  // Once the user picks a language, later answers no longer change it.
  let active = true;
  const picked = await startup([unreadable, { body: { locale: "zh", state: "saved" } }], "en", {
    apply: () => {
      active = false;
    },
    active: () => active,
  });
  assert.equal(picked.calls.length, 1);
  assert.deepEqual(await fetchSavedLocale(fakeFetch([{ status: 403 }]).fetcher), {
    kind: "unknown",
  });
});

test("a language choice the service did not save can be retried", async () => {
  const { fetcher, calls } = fakeFetch([
    { status: 500 },
    new TypeError("offline"),
    { body: { locale: "zh" } },
  ]);
  assert.equal(await putLocale(fetcher, "en"), false);
  assert.equal(await putLocale(fetcher, "en"), false);
  assert.equal(await putLocale(fetcher, "zh", 42), true);
  assert.deepEqual(
    calls.map((call) => [call.method, call.body]),
    [
      ["PUT", '{"locale":"en"}'],
      ["PUT", '{"locale":"en"}'],
      ["PUT", '{"locale":"zh","choice":42}'],
    ],
  );

  const results = [];
  const outcomes = [];
  const saver = createPreferenceSaver(
    (locale) => new Promise((resolve) => outcomes.push({ locale, resolve })),
    (unsaved) => results.push(unsaved),
  );
  const first = saver.choose("en");
  saver.choose("zh");
  saver.choose("en");
  // Only one request is in flight; the newer choices wait.
  assert.deepEqual(
    outcomes.map((outcome) => outcome.locale),
    ["en"],
  );
  outcomes[0].resolve(false);
  await new Promise((resolve) => setImmediate(resolve));
  // The failed older request shows nothing; only the newest waiting choice is sent.
  assert.deepEqual(
    outcomes.map((outcome) => outcome.locale),
    ["en", "en"],
  );
  assert.deepEqual(results, [null, null, null]);
  outcomes[1].resolve(false);
  assert.equal(await first, false);
  assert.deepEqual(results, [null, null, null, "en"]);
  // Retry sends the latest choice again and clears the notice when it is saved.
  const retried = saver.retry();
  assert.equal(outcomes[2].locale, "en");
  outcomes[2].resolve(true);
  assert.equal(await retried, true);
  assert.deepEqual(results, [null, null, null, "en", null, null]);
});

test("a 200 response does not clear a choice the service did not echo", async () => {
  const { fetcher } = fakeFetch([{ body: { locale: "en" } }]);
  assert.equal(await putLocale(fetcher, "zh", 7), false);
});

function withPreferencesFile(t, file) {
  const saved = process.env.LUOPIAN_PREFERENCES_FILE;
  process.env.LUOPIAN_PREFERENCES_FILE = file;
  t.after(() => {
    if (saved === undefined) delete process.env.LUOPIAN_PREFERENCES_FILE;
    else process.env.LUOPIAN_PREFERENCES_FILE = saved;
  });
}

test("a slow first save cannot overwrite the newest language on disk", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-order-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);

  // Each PUT reaches the server's writer; the first one is held up in transit.
  let releaseFirst;
  const firstHeld = new Promise((resolve) => (releaseFirst = resolve));
  let requests = 0;
  const sent = [];
  const saver = createPreferenceSaver(
    async (locale) => {
      sent.push(locale);
      if (requests++ === 0) await firstHeld;
      await writeSavedLocale(locale);
      return true;
    },
    () => undefined,
  );
  const done = saver.choose("en");
  saver.choose("zh");
  saver.choose("en");
  saver.choose("zh");
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseFirst();
  assert.equal(await done, true);
  await flushPreferences();
  assert.deepEqual(sent, ["en", "zh"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema: 1, locale: "zh" });
});

test("the server writes only the newest of several waiting saves", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-coalesce-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);
  const realRename = fs.rename;
  const renamed = [];
  const mocked = t.mock.method(fs, "rename", async (from, to) => {
    renamed.push(JSON.parse(await readFile(from, "utf8")).locale);
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const results = await Promise.all(["en", "zh", "en", "zh"].map((l) => writeSavedLocale(l)));
  assert.deepEqual(results, ["zh", "zh", "zh", "zh"]);
  assert.deepEqual(renamed, ["zh"]);
  assert.equal(await readSavedLocale(), "zh");
});

test("a failed migration save shows the notice, and a manual choice wins", async () => {
  const unsaved = [];
  const outcomes = [];
  const saver = createPreferenceSaver(
    (locale) => new Promise((resolve) => outcomes.push({ locale, resolve })),
    (locale) => unsaved.push(locale),
  );
  const { fetcher } = fakeFetch([{ body: { locale: null, state: "missing" } }]);
  const startupDone = syncStartupLocale({
    fetcher,
    cached: "en",
    active: () => true,
    apply: () => undefined,
    persist: (locale) => saver.choose(locale),
    retryDelayMs: 0,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    outcomes.map((outcome) => outcome.locale),
    ["en"],
  );
  outcomes[0].resolve(false);
  assert.equal(await startupDone, "missing");
  assert.equal(unsaved.at(-1), "en");

  // Retry goes through the same queue; a manual choice made meanwhile is sent last.
  const retried = saver.retry();
  saver.choose("zh");
  outcomes[1].resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outcomes[2].locale, "zh");
  outcomes[2].resolve(true);
  assert.equal(await retried, true);
  assert.equal(unsaved.at(-1), null);
});

test("the error page follows the shared language and takes over an abandoned read", async () => {
  assert.equal(getSharedLocale(), "zh");
  assert.equal(needsLocaleRead(), true);
  const seen = [];
  const stop = subscribeSharedLocale(() => seen.push(getSharedLocale()));

  // LocaleProvider shows the cached language while its read retries.
  const releaseProvider = claimLocaleRead();
  setSharedLocale("en", { confirmed: false });
  assert.equal(isSharedLocaleConfirmed(), false);
  assert.equal(needsLocaleRead(), false);

  const unreadable = { status: 503, body: { retryable: true } };
  const { fetcher, calls } = fakeFetch([unreadable, { body: { locale: "zh", state: "saved" } }]);
  const stopErrorPage = takeOverLocaleRead({ fetcher, cached: () => "en", retryDelayMs: 0 });
  assert.equal(calls.length, 0);

  // The provider unmounts mid-retry: the error page reads instead, and never writes.
  releaseProvider();
  for (const until = Date.now() + 2000; !isSharedLocaleConfirmed() && Date.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(isSharedLocaleConfirmed(), true);
  assert.equal(getSharedLocale(), "zh");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET", "GET"],
  );
  assert.equal(needsLocaleRead(), false);
  stopErrorPage();
  stop();
  assert.equal(seen.includes("en") && seen.at(-1) === "zh", true, JSON.stringify(seen));
});

test("a choice still waiting when the window closes reaches the disk", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-close-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);

  // The main process sends the newest unsaved choice through the service.
  const flusher = createLocaleFlusher({
    put: (locale, choice) => writeSavedLocale(locale, choice).then(() => "saved"),
  });
  const saver = createPreferenceSaver(
    // The page's first PUT never finishes: the window closes while it is in flight.
    () => new Promise(() => undefined),
    () => undefined,
    (unsaved, choice) => flusher.set(unsaved === null ? null : { locale: unsaved, choice }),
  );
  void saver.choose("en");
  void saver.choose("zh");
  assert.equal(flusher.pending()?.locale, "zh");
  await flusher.flush();
  await flushPreferences();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema: 1, locale: "zh" });
});

test("a saved choice leaves nothing for the window close to send", async () => {
  const pending = [];
  const saver = createPreferenceSaver(
    async () => true,
    () => undefined,
    (unsaved) => pending.push(unsaved),
  );
  assert.equal(await saver.choose("en"), true);
  assert.deepEqual(pending, ["en", null]);
  const failing = createPreferenceSaver(
    async () => false,
    () => undefined,
    (unsaved) => pending.push(unsaved),
  );
  assert.equal(await failing.choose("zh"), false);
  // A failed save stays pending, so the close still tries it.
  assert.deepEqual(pending.slice(2), ["zh", "zh"]);
});

test("an older choice that reaches the service after the close-time save is ignored", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-stale-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);

  const flusher = createLocaleFlusher({
    put: (locale, choice) => writeSavedLocale(locale, choice).then(() => "saved"),
  });
  // The page's English request is delayed in transit (850 ms in the real repro).
  // The window is gone by the time it lands, so the page sends nothing after it.
  let deliverEnglish;
  const delivered = new Promise((resolve) => (deliverEnglish = resolve));
  let landed;
  const englishLanded = new Promise((resolve) => (landed = resolve));
  let requests = 0;
  const saver = createPreferenceSaver(
    async (locale, choice) => {
      if (requests++ > 0) return new Promise(() => undefined);
      await delivered;
      const result = await writeSavedLocale(locale, choice);
      landed(result);
      return result === locale;
    },
    () => undefined,
    (unsaved, choice) => flusher.set(unsaved === null ? null : { locale: unsaved, choice }),
  );
  void saver.choose("en");
  saver.choose("zh");
  // The window closes: the main process saves Chinese first.
  await flusher.flush();
  await flushPreferences();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema: 1, locale: "zh" });
  // Then the old English request lands. It must not win, and it is told the newest language.
  deliverEnglish();
  assert.equal(await englishLanded, "zh");
  await flushPreferences();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { schema: 1, locale: "zh" });
  assert.equal(await readSavedLocale(), "zh");
});

test("choice numbers keep increasing even within one millisecond", () => {
  const first = nextChoice(1000);
  const second = nextChoice(1000);
  const third = nextChoice(999);
  assert.ok(first < second && second < third);
});

test("a main-process allocator survives renderer recreation and wall-clock rollback", async () => {
  let wall = 10_000;
  const allocate = createLocaleChoiceAllocator(() => wall);
  const seen = [];
  const save = async (locale, choice) => {
    seen.push([locale, choice]);
    return true;
  };
  const firstWindow = createPreferenceSaver(
    save,
    () => undefined,
    () => undefined,
    allocate,
  );
  assert.equal(await firstWindow.choose("en"), true);
  wall = 9000;
  const reopenedWindow = createPreferenceSaver(
    save,
    () => undefined,
    () => undefined,
    allocate,
  );
  assert.equal(await reopenedWindow.choose("zh"), true);
  assert.deepEqual(seen, [
    ["en", 10_000],
    ["zh", 10_001],
  ]);
});

test("coalesced writes wait for disk rename, share write failures, and never commit failed choices", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);

  const baseChoice = Date.now() + 1_000_000;
  assert.equal(await writeSavedLocale("zh", baseChoice), "zh");

  const realRename = fs.rename;
  let releaseFirst;
  const firstPaused = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let renameCount = 0;
  const mocked = t.mock.method(fs, "rename", async (from, to) => {
    renameCount++;
    if (renameCount === 1) {
      await firstPaused;
      return realRename(from, to);
    }
    throw Object.assign(new Error("disk failed"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  const p1 = writeSavedLocale("zh", baseChoice + 1);
  await new Promise((resolve) => setImmediate(resolve));
  const p2 = writeSavedLocale("en", baseChoice + 2);
  const p3 = writeSavedLocale("en", baseChoice + 3);
  releaseFirst();

  assert.equal(await p1, "zh");
  const [r2, r3] = await Promise.allSettled([p2, p3]);
  assert.equal(r2.status, "rejected", "coalesced write must reject when disk write fails");
  assert.equal(r2.reason?.code, "EIO");
  assert.equal(r3.status, "rejected");
  assert.equal(r3.reason?.code, "EIO");

  // The failed baseChoice+3 rename must not advance the watermark past the
  // successful baseChoice+1 write. A choice between them must still win.
  mocked.mock.restore();
  syncBuiltinESMExports();
  assert.equal(await writeSavedLocale("en", baseChoice + 2), "en");
  assert.equal(await readSavedLocale(), "en");
});

test("fresh install and invalid server state confirm default zh without cache so error page skips reading", async () => {
  for (const response of [
    { body: { locale: null, state: "missing" } },
    { body: { locale: null, state: "invalid" } },
    { status: 403 },
  ]) {
    const { fetcher } = fakeFetch([response]);
    const applied = [];
    const persisted = [];
    await syncStartupLocale({
      fetcher,
      cached: null,
      active: () => true,
      apply: (locale, confirmed) => applied.push([locale, confirmed]),
      persist: (locale) => persisted.push(locale),
      retryDelayMs: 0,
    });
    assert.deepEqual(applied, [["zh", true]]);
    assert.deepEqual(persisted, []);
  }

  setSharedLocale("zh", { confirmed: false });
  const release = claimLocaleRead();
  const { fetcher, calls } = fakeFetch([{ body: { locale: null, state: "missing" } }]);
  await syncStartupLocale({
    fetcher,
    cached: null,
    active: () => true,
    apply: (locale, confirmed) => setSharedLocale(locale, { confirmed }),
    persist: () => undefined,
    retryDelayMs: 0,
  });
  release();
  assert.equal(isSharedLocaleConfirmed(), true);
  assert.equal(needsLocaleRead(), false);
  assert.equal(calls.length, 1);
});

test("an unnumbered PUT does not raise the committed choice watermark", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-prefs-unnumbered-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "preferences.json");
  withPreferencesFile(t, file);

  const future = Date.now() + 50_000_000;
  assert.equal(await writeSavedLocale("zh", future - 1000), "zh");
  t.mock.method(Date, "now", () => future + 5000);
  assert.equal(await writeSavedLocale("en"), "en");
  assert.equal(await writeSavedLocale("zh", future), "zh");
  assert.equal(await readSavedLocale(), "zh");
});

test("a reopened window with carried unsaved locale shows notice without saving silently and retries explicitly", async () => {
  const failures = [];
  const pending = [];
  const saved = [];
  const saver = createPreferenceSaver(
    async (locale) => {
      saved.push(locale);
      return true;
    },
    (unsaved) => failures.push(unsaved),
    (unsaved, choice) => pending.push([unsaved, choice]),
  );

  saver.seedUnsaved("en");
  assert.deepEqual(failures, ["en"]);
  assert.deepEqual(saved, []);
  assert.deepEqual(pending, []);

  assert.equal(await saver.retry(), true);
  assert.deepEqual(saved, ["en"]);
  assert.deepEqual(failures.at(-1), null);
  assert.deepEqual(pending.at(-1), [null, undefined]);
});

test("language changes replace only the locale root search value", () => {
  assert.deepEqual(withLocaleSearch({ locale: "en", source: "dock" }, "zh"), {
    locale: "zh",
    source: "dock",
  });
});
