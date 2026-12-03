import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import {
  createLocaleChoiceAllocator,
  createDesktopLocaleFlusher,
  createLocaleFlusher,
  createQuitCoordinator,
  desktopWindowUrl,
  localeSaveTimeoutMs,
  getPendingLocaleChannel,
  getWindowVisibilityChannel,
  holdCloseForLocale,
  loadAbortedByUser,
  localeChoiceChannel,
  parseUrl,
  pendingLocaleChannel,
  resolveWindowLocale,
  rotateLog,
  saveLocaleOutcome,
  saveOutcome,
  watchWindowVisibility,
  windowVisibilityChannel,
} from "../electron/runtime.mjs";
import {
  desktopWindowBridge,
  isPageHidden,
  watchPageVisibility,
} from "../src/components/downloader/window-visibility.ts";

test("malformed URLs from the window are ignored instead of throwing", () => {
  assert.equal(parseUrl("http://127.0.0.1:18080/api/jobs")?.origin, "http://127.0.0.1:18080");
  for (const value of ["http://[", "", "not a url", undefined]) assert.equal(parseUrl(value), null);
});

test("desktop first paint carries the main-process locale in the page URL", () => {
  assert.equal(
    desktopWindowUrl("http://127.0.0.1:18080", "en"),
    "http://127.0.0.1:18080/?locale=en",
  );
  assert.equal(
    desktopWindowUrl("http://127.0.0.1:18080/old", null),
    "http://127.0.0.1:18080/?locale=zh",
  );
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

// Behaves like a BrowserWindow: once destroyed, touching it or its webContents throws.
function fakeWindow() {
  const window = new EventEmitter();
  const contents = new EventEmitter();
  let destroyed = false;
  const guard = (target) => {
    for (const name of ["on", "off", "send"]) {
      const original = target[name]?.bind(target) ?? (() => undefined);
      target[name] = (...args) => {
        if (destroyed) throw new TypeError("Object has been destroyed");
        return original(...args);
      };
    }
  };
  guard(window);
  guard(contents);
  contents.isDestroyed = () => destroyed;
  Object.defineProperty(window, "webContents", {
    get() {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return contents;
    },
  });
  window.visible = true;
  window.minimized = false;
  window.closeCalls = 0;
  window.isDestroyed = () => destroyed;
  window.isVisible = () => window.visible;
  window.isMinimized = () => window.minimized;
  // close() emits "close"; unless prevented, the window is destroyed and "closed" follows.
  window.close = () => {
    if (destroyed) throw new TypeError("Object has been destroyed");
    window.closeCalls += 1;
    let prevented = false;
    window.emit("close", { preventDefault: () => (prevented = true) });
    if (prevented) return;
    destroyed = true;
    EventEmitter.prototype.emit.call(window, "closed");
  };
  return window;
}

// The same steps main.mjs takes for each window, so close, reopen and quit run here.
function openFakeWindow(flusher) {
  const window = fakeWindow();
  const sent = [];
  const stop = watchWindowVisibility(window, (visible) => sent.push(visible));
  const release = holdCloseForLocale(window, flusher);
  const state = { window, sent, open: true };
  window.once("closed", () => {
    stop();
    release();
    state.open = false;
  });
  state.release = release;
  return state;
}

test("closing, reopening and quitting never touch a destroyed window", async () => {
  const flusher = createLocaleFlusher({ put: async () => "saved" });
  const first = openFakeWindow(flusher);
  first.window.emit("show");
  assert.doesNotThrow(() => first.window.close());
  assert.equal(first.open, false);
  assert.equal(first.window.isDestroyed(), true);

  // Reopen: a new window reports normally and closes cleanly again.
  const second = openFakeWindow(flusher);
  second.window.webContents.emit("did-finish-load");
  assert.deepEqual(second.sent, [true]);
  second.window.close();
  assert.equal(second.open, false);

  // Quit with a pending choice: the flush runs, then the destroyed window is left alone.
  const third = openFakeWindow(flusher);
  flusher.set({ locale: "en", choice: 1 });
  third.window.close();
  assert.equal(third.open, true);
  await flusher.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(third.open, false);
  assert.equal(third.window.closeCalls, 2);
});

test("the main process reports when the native window is hidden or minimized", () => {
  const window = fakeWindow();
  const app = new EventEmitter();
  app.hidden = false;
  app.isHidden = () => app.hidden;
  const sent = [];
  const stop = watchWindowVisibility(window, (visible) => sent.push(visible), app);
  window.webContents.emit("did-finish-load");
  window.minimized = true;
  window.emit("minimize");
  window.minimized = false;
  window.emit("restore");
  window.visible = false;
  window.emit("hide");
  window.visible = true;
  window.emit("show");
  app.hidden = true;
  app.emit("did-resign-active");
  window.emit("show");
  window.webContents.emit("dom-ready");
  app.hidden = false;
  app.emit("did-become-active");
  app.emit("did-become-active");
  assert.deepEqual(sent, [true, false, true, false, true, false, false, true]);
  stop();
  window.emit("hide");
  app.emit("did-resign-active");
  assert.equal(sent.length, 8);
  assert.equal(
    window.listenerCount("hide") +
      window.webContents.listenerCount("did-finish-load") +
      window.webContents.listenerCount("dom-ready") +
      app.listenerCount("did-resign-active") +
      app.listenerCount("did-become-active"),
    0,
  );
});

test("the preload forwards window visibility to the page", async () => {
  const exposed = {};
  const ipc = new EventEmitter();
  const initialVisible = false;
  let carriedPending = { locale: "en", choice: 42 };
  ipc.sendSync = (name, locale) => {
    if (name === getWindowVisibilityChannel) return initialVisible;
    if (name === getPendingLocaleChannel) return carriedPending;
    assert.equal(name, localeChoiceChannel);
    assert.equal(locale, "en");
    return 41;
  };
  const source = await readFile(new URL("../electron/preload.cjs", import.meta.url), "utf8");
  vm.runInNewContext(source, {
    require: (name) => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (key, api) => (exposed[key] = api) },
        ipcRenderer: ipc,
      };
    },
  });
  const bridge = desktopWindowBridge(exposed);
  assert.ok(bridge);
  assert.equal(bridge.isWindowVisible(), false);
  assert.deepEqual(JSON.parse(JSON.stringify(bridge.getPendingLocale())), {
    locale: "en",
    choice: 42,
  });
  for (const invalid of [null, { locale: "fr", choice: 1 }, { locale: "en", choice: 0 }]) {
    carriedPending = invalid;
    assert.equal(bridge.getPendingLocale(), null);
  }
  const seen = [];
  const stop = bridge.onWindowVisibility((visible) => seen.push(visible));
  ipc.emit(windowVisibilityChannel, {}, true);
  assert.equal(bridge.isWindowVisible(), true);
  // The page treats a minimized window like a hidden tab and stops polling.
  assert.equal(isPageHidden({ visibilityState: "visible" }, bridge), false);
  ipc.emit(windowVisibilityChannel, {}, false);
  stop();
  ipc.emit(windowVisibilityChannel, {}, true);
  assert.deepEqual(seen, [true, false]);
  assert.equal(bridge.onWindowVisibility("not a function")(), undefined);

  // The unsaved language goes to the main process with the number of that choice.
  const toMain = [];
  ipc.send = (channel, value) => toMain.push([channel, value]);
  bridge.setPendingLocale("en", 5);
  bridge.setPendingLocale(null);
  bridge.setPendingLocale("en");
  bridge.setPendingLocale("fr", 6);
  // The values come from the preload's own context, so compare them as JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(toMain)), [
    [pendingLocaleChannel, { locale: "en", choice: 5 }],
    [pendingLocaleChannel, null],
  ]);
  assert.equal(bridge.nextLocaleChoice("en"), 41);
  assert.equal(bridge.nextLocaleChoice("fr"), null);
});

test("pages without the desktop bridge use document visibility only", () => {
  assert.equal(desktopWindowBridge({}), null);
  assert.equal(desktopWindowBridge({ luopianDesktop: { isWindowVisible: () => true } }), null);
  assert.equal(isPageHidden({ visibilityState: "hidden" }, null), true);
  assert.equal(isPageHidden({ visibilityState: "visible" }, null), false);
});

test("the newest unsaved language is sent once, in order, with a timeout", async () => {
  const sent = [];
  let release;
  const flusher = createLocaleFlusher({
    put: (locale, choice) => {
      sent.push([locale, choice]);
      return sent.length === 1 ? new Promise((resolve) => (release = resolve)) : "saved";
    },
    timeoutMs: 1000,
  });
  for (const bad of [
    "en",
    { locale: "fr", choice: 1 },
    { locale: "en" },
    { locale: "en", choice: 0 },
  ]) {
    flusher.set(bad);
  }
  assert.equal(flusher.pending(), null);
  flusher.set({ locale: "en", choice: 1 });
  const flushing = flusher.flush();
  flusher.set({ locale: "zh", choice: 2 });
  flusher.set({ locale: "en", choice: 3 });
  assert.equal(flusher.flush(), flushing);
  await new Promise((resolve) => setImmediate(resolve));
  release("saved");
  await flushing;
  assert.deepEqual(sent, [
    ["en", 1],
    ["en", 3],
  ]);
  assert.equal(flusher.pending(), null);

  // A service that never answers does not keep the window open.
  const stuck = createLocaleFlusher({ put: () => new Promise(() => undefined), timeoutMs: 30 });
  stuck.set({ locale: "zh", choice: 1 });
  const started = Date.now();
  await stuck.flush();
  assert.ok(Date.now() - started < 1000);
});

test("a close-time save that fails with 500 keeps the choice and retries before the deadline", async () => {
  const outcomes = ["retry", "boom", "saved"];
  const sent = [];
  const flusher = createLocaleFlusher({
    put: (locale) => {
      sent.push(locale);
      const outcome = outcomes.shift();
      if (outcome === "boom") throw new Error("network down");
      return outcome;
    },
    timeoutMs: 2000,
    retryDelayMs: 5,
  });
  const state = openFakeWindow(flusher);
  flusher.set({ locale: "en", choice: 7 });
  state.window.close();
  assert.equal(state.open, true);
  await flusher.flush();
  // 500, then a network error, then saved: the choice is only cleared after the save.
  assert.deepEqual(sent, ["en", "en", "en"]);
  assert.equal(flusher.pending(), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.open, false);

  // When it never succeeds, the window still closes at the deadline and the
  // choice stays pending for the quit-time flush.
  const failing = createLocaleFlusher({ put: () => "retry", timeoutMs: 60, retryDelayMs: 5 });
  const stuck = openFakeWindow(failing);
  failing.set({ locale: "en", choice: 8 });
  stuck.window.close();
  await failing.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stuck.open, false);
  assert.deepEqual(failing.pending(), { locale: "en", choice: 8 });

  // An outright rejection (e.g. 400) is not retried.
  let rejected = 0;
  const refusing = createLocaleFlusher({ put: () => (rejected++, "rejected"), retryDelayMs: 5 });
  refusing.set({ locale: "zh", choice: 9 });
  await refusing.flush();
  assert.equal(rejected, 1);
});

test("HTTP responses map to saved, retry or rejected", () => {
  assert.equal(saveOutcome({ ok: true, status: 200 }), "saved");
  for (const status of [500, 503, 408, 429]) {
    assert.equal(saveOutcome({ ok: false, status }), "retry");
  }
  for (const status of [400, 403, 413])
    assert.equal(saveOutcome({ ok: false, status }), "rejected");
});

test("the close deadline is fixed once and shared by later choices and retries", async () => {
  const sent = [];
  let flusher;
  flusher = createLocaleFlusher({
    put: (locale) => {
      sent.push(locale);
      // The user picks again while the first save is in flight.
      if (sent.length === 1) flusher.set({ locale: "zh", choice: 2 });
      return new Promise((resolve) => setTimeout(() => resolve("saved"), 200));
    },
    timeoutMs: 300,
  });
  flusher.set({ locale: "en", choice: 1 });
  const started = Date.now();
  await flusher.flush();
  const elapsed = Date.now() - started;
  assert.deepEqual(sent, ["en", "zh"]);
  // Two 200 ms saves, but one 300 ms budget: the second gets only what is left.
  assert.ok(elapsed < 380, `took ${elapsed} ms`);
});

test("a fractional close-save retry receives an integer request timeout", async () => {
  let now = 0;
  const timeouts = [];
  let attempts = 0;
  const flusher = createLocaleFlusher({
    now: () => now,
    timeoutMs: 3000,
    retryDelayMs: 0,
    put: async (_locale, _choice, remaining) => {
      const timeout = localeSaveTimeoutMs(remaining);
      timeouts.push(timeout);
      assert.doesNotThrow(() => AbortSignal.timeout(timeout));
      attempts++;
      if (attempts === 1) {
        now += 650.07;
        return "retry";
      }
      return "saved";
    },
  });
  flusher.set({ locale: "en", choice: 1 });
  await flusher.flush();
  assert.equal(attempts, 2);
  assert.deepEqual(timeouts, [2500, 2350]);
  assert.equal(localeSaveTimeoutMs(2129.07), 2130);
  assert.equal(flusher.pending(), null);
});

test(
  "the main close path retries a fractional save budget and writes the preference",
  { timeout: 5000 },
  async (t) => {
    const mainSource = await readFile(new URL("../electron/main.mjs", import.meta.url), "utf8");
    assert.match(mainSource, /createDesktopLocaleFlusher\(\{\s*getWorker: \(\) => worker/);
    assert.doesNotMatch(mainSource, /AbortSignal\.timeout\(Math\.max\(/);

    const directory = await mkdtemp(path.join(os.tmpdir(), "luopian-main-close-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const preferenceFile = path.join(directory, "preferences.json");
    await writeFile(preferenceFile, JSON.stringify({ schema: 1, locale: "zh" }));
    const received = [];
    const server = createServer(async (request, response) => {
      assert.equal(request.headers["x-luopian-desktop"], "test-close-token");
      let body = "";
      for await (const chunk of request) body += chunk;
      received.push(JSON.parse(body));
      if (received.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 650));
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "retry" }));
        return;
      }
      await writeFile(
        preferenceFile,
        JSON.stringify({ schema: 1, locale: received.at(-1).locale }),
      );
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ locale: received.at(-1).locale }));
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM") {
        t.skip("The environment does not allow loopback servers");
        return;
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
    const origin = `http://127.0.0.1:${server.address().port}`;
    const flusher = createDesktopLocaleFlusher({
      getWorker: () => ({
        origin,
        stopped: false,
        token: "test-close-token",
      }),
      timeoutMs: 3000,
      retryDelayMs: 5,
    });
    const state = openFakeWindow(flusher);
    flusher.set({ locale: "en", choice: 42 });
    const started = performance.now();
    state.window.close();
    await flusher.flush();
    await new Promise((resolve) => setImmediate(resolve));
    const elapsed = performance.now() - started;
    assert.deepEqual(received, [
      { locale: "en", choice: 42 },
      { locale: "en", choice: 42 },
    ]);
    assert.ok(elapsed >= 650, `retried too early after ${elapsed}ms`);
    assert.ok(elapsed < 3000, `retry missed the close deadline after ${elapsed}ms`);
    assert.equal(flusher.pending(), null);
    assert.deepEqual(JSON.parse(await readFile(preferenceFile, "utf8")), {
      schema: 1,
      locale: "en",
    });
    assert.equal(state.open, false);
    assert.equal(state.window.closeCalls, 2);
  },
);

test("repeated quit requests share one flush and stop even when preference writes still fail", async () => {
  const flusher = createLocaleFlusher({
    put: () => "retry",
    timeoutMs: 20,
    retryDelayMs: 2,
  });
  flusher.set({ locale: "zh", choice: 9 });
  const steps = [];
  const coordinator = createQuitCoordinator({
    flush: () => flusher.flush(),
    stop: async () => {
      steps.push("stop");
    },
    allowClose: () => {
      steps.push("allow-close");
    },
    quit: () => {
      steps.push("quit");
    },
  });
  const events = [{ prevented: false }, { prevented: false }];
  const first = coordinator.beforeQuit({
    preventDefault: () => (events[0].prevented = true),
  });
  const repeated = coordinator.beforeQuit({
    preventDefault: () => (events[1].prevented = true),
  });
  assert.equal(first, repeated);
  assert.deepEqual(events, [{ prevented: true }, { prevented: true }]);
  await first;
  assert.deepEqual(steps, ["stop", "allow-close", "quit"]);
  assert.deepEqual(flusher.pending(), { locale: "zh", choice: 9 });
  assert.equal(coordinator.started(), true);
  assert.equal(coordinator.ready(), true);

  let finalPrevented = false;
  assert.equal(
    coordinator.beforeQuit({ preventDefault: () => (finalPrevented = true) }),
    undefined,
  );
  assert.equal(finalPrevented, false);
});

test("repeated window-close requests wait for the same save before closing", async () => {
  let complete;
  let puts = 0;
  const flusher = createLocaleFlusher({
    put: () => {
      puts++;
      return new Promise((resolve) => (complete = resolve));
    },
  });
  const state = openFakeWindow(flusher);
  flusher.set({ locale: "zh", choice: 2 });
  state.window.close();
  state.window.close();
  assert.equal(state.open, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(puts, 1);
  assert.equal(state.release.isCloseApproved(), false);
  complete("saved");
  await flusher.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.open, false);
});

test("only an approved close suppresses load failure while webContents still exist", async () => {
  let complete;
  const flusher = createLocaleFlusher({
    put: () => new Promise((resolve) => (complete = resolve)),
  });
  const state = openFakeWindow(flusher);
  flusher.set({ locale: "en", choice: 1 });
  state.window.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.window.isDestroyed(), false);
  assert.equal(
    loadAbortedByUser({
      quitting: false,
      window: state.window,
      current: state.window,
      closeApproved: state.release.isCloseApproved(),
    }),
    false,
  );
  state.release.allowClose();
  assert.equal(
    loadAbortedByUser({
      quitting: false,
      window: state.window,
      current: state.window,
      closeApproved: state.release.isCloseApproved(),
    }),
    true,
  );
  complete("saved");
  await flusher.flush();
  await new Promise((resolve) => setImmediate(resolve));
});

test("the close budget does not grow when the wall clock rolls back", async (t) => {
  let wall = 10_000;
  t.mock.method(Date, "now", () => wall);
  let attempts = 0;
  const flusher = createLocaleFlusher({
    put: () => (++attempts >= 80 ? "saved" : "retry"),
    timeoutMs: 30,
    retryDelayMs: 4,
  });
  flusher.set({ locale: "zh", choice: 1 });
  const started = performance.now();
  const flushing = flusher.flush();
  wall = 7000;
  await flushing;
  assert.ok(performance.now() - started < 150);
  assert.ok(attempts < 20);
  assert.deepEqual(flusher.pending(), { locale: "zh", choice: 1 });
});

test("main-process choice allocation remains increasing across windows and clock rollback", () => {
  let wall = 10_000;
  const allocate = createLocaleChoiceAllocator(() => wall);
  assert.equal(allocate(), 10_000);
  wall = 9000;
  assert.equal(allocate(), 10_001);
  assert.equal(allocate(), 10_002);
});

test("a language save confirms the locale echoed by the service and stops retrying when superseded", async () => {
  assert.equal(await saveLocaleOutcome(Response.json({ locale: "en" }), "en"), "saved");
  assert.equal(await saveLocaleOutcome(Response.json({ locale: "zh" }), "en"), "rejected");
  assert.equal(await saveLocaleOutcome(Response.json({}), "en"), "retry");
  assert.equal(await saveLocaleOutcome(new Response("missing", { status: 503 }), "en"), "retry");

  let attempts = 0;
  const flusher = createLocaleFlusher({
    put: async (locale) => {
      attempts++;
      return saveLocaleOutcome(Response.json({ locale: "zh" }), locale);
    },
    timeoutMs: 100,
    retryDelayMs: 1,
  });
  flusher.set({ locale: "en", choice: 1 });
  await flusher.flush();
  assert.equal(attempts, 1);
  assert.equal(flusher.pending(), null);
});

test("only a load stopped by closing the window is ignored at startup", () => {
  const open = { isDestroyed: () => false };
  const closed = { isDestroyed: () => true };
  // No window yet: service start, bundle and window creation errors are real.
  assert.equal(loadAbortedByUser({ quitting: false, window: null, current: null }), false);
  // The window is still open and current: a failed load is a real error.
  assert.equal(loadAbortedByUser({ quitting: false, window: open, current: open }), false);
  // The user closed it, or another window replaced it, or the app is quitting.
  assert.equal(loadAbortedByUser({ quitting: false, window: closed, current: null }), true);
  assert.equal(loadAbortedByUser({ quitting: false, window: open, current: null }), true);
  assert.equal(loadAbortedByUser({ quitting: true, window: null, current: null }), true);
  assert.equal(
    loadAbortedByUser({
      quitting: false,
      window: open,
      current: open,
      closeApproved: true,
    }),
    true,
  );
});

test("a window closes at once when nothing is unsaved", () => {
  const flusher = createLocaleFlusher({ put: () => assert.fail("nothing to save") });
  const { window } = openFakeWindow(flusher);
  window.close();
  assert.equal(window.isDestroyed(), true);
  assert.equal(window.closeCalls, 1);
});

test("watchPageVisibility shares one transition state across document and window events", () => {
  let docHidden = false;
  let winVisible = true;
  const docListeners = new Set();
  const winListeners = new Set();
  const transitions = [];
  const stop = watchPageVisibility({
    isHidden: () => docHidden || !winVisible,
    subscribeDocument: (listener) => {
      docListeners.add(listener);
      return () => docListeners.delete(listener);
    },
    subscribeWindow: (listener) => {
      winListeners.add(listener);
      return () => winListeners.delete(listener);
    },
    onChange: (hidden) => transitions.push(hidden),
  });
  const emitDoc = () => {
    for (const listener of docListeners) listener();
  };
  const emitWin = () => {
    for (const listener of winListeners) listener();
  };

  docHidden = true;
  emitDoc();
  winVisible = false;
  emitWin();
  // Window becomes visible while doc is still hidden: still hidden overall.
  winVisible = true;
  emitWin();
  // Document restores, then a duplicate native show event arrives: no second restore.
  docHidden = false;
  emitDoc();
  winVisible = true;
  emitWin();
  assert.deepEqual(transitions, [true, false]);

  stop();
  docHidden = true;
  emitDoc();
  assert.deepEqual(transitions, [true, false]);
  assert.equal(docListeners.size + winListeners.size, 0);
});

test("reopening a window flushes pending locale before reading disk and preserves failed choices", async () => {
  let diskLocale = "zh";
  let shouldSave = true;
  const events = [];
  const flusher = createLocaleFlusher({
    put: async (locale) => {
      events.push(["flush", locale]);
      if (!shouldSave) return "retry";
      diskLocale = locale;
      return "saved";
    },
    timeoutMs: 30,
    retryDelayMs: 5,
  });
  const readSaved = async () => {
    events.push(["read", diskLocale]);
    return diskLocale;
  };

  // Pending choice succeeds on reopen: flushed before disk read, resolved cleanly.
  flusher.set({ locale: "en", choice: 7 });
  assert.deepEqual(await resolveWindowLocale(flusher, readSaved), { locale: "en", pending: null });
  assert.deepEqual(events, [
    ["flush", "en"],
    ["read", "en"],
  ]);
  assert.equal(flusher.pending(), null);

  // Pending choice still fails on reopen: preserved as pending so stale disk zh is ignored.
  diskLocale = "zh";
  shouldSave = false;
  events.length = 0;
  flusher.set({ locale: "en", choice: 8 });
  assert.deepEqual(await resolveWindowLocale(flusher, readSaved), {
    locale: "en",
    pending: { locale: "en", choice: 8 },
  });
  assert.deepEqual(flusher.pending(), { locale: "en", choice: 8 });
  assert.equal(
    events.some(([kind]) => kind === "read"),
    false,
  );
});
