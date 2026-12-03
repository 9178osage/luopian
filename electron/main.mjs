import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createLocaleChoiceAllocator,
  createLocaleFlusher,
  createQuitCoordinator,
  desktopWindowUrl,
  getWindowVisibilityChannel,
  getPendingLocaleChannel,
  holdCloseForLocale,
  loadAbortedByUser,
  localeSaveTimeoutMs,
  localeChoiceChannel,
  parseUrl,
  pendingLocaleChannel,
  readSavedLocaleFile,
  resolveWindowLocale,
  rotateLog,
  saveLocaleOutcome,
  watchWindowVisibility,
  windowIsVisible,
  windowVisibilityChannel,
} from "./runtime.mjs";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const runtimeDir = app.isPackaged
  ? path.join(process.resourcesPath, "luopian")
  : path.resolve(appDir, "../dist/desktop");
const loopback = "127.0.0.1";
const logLimit = 5 * 1024 ** 2;

let worker = null;
let mainWindow = null;
let mainContents = null;
let opening = false;
let quitting = false;
let failed = false;
let mainCloseGate = null;

function showFailure(error) {
  if (failed || quitting) return;
  failed = true;
  const message = error instanceof Error ? error.message : String(error);
  console.error("[落片]", error);
  const zh = app.getLocale().toLowerCase().startsWith("zh");
  dialog.showErrorBox(zh ? "落片无法打开" : "Luopian could not open", message);
  app.quit();
}

async function openWorkerLog() {
  try {
    const logDir = path.join(app.getPath("userData"), "logs");
    await mkdir(logDir, { recursive: true });
    const logFile = path.join(logDir, "server.log");
    // Keep one previous log, so a long-lived install does not grow it without bound.
    await rotateLog(logFile, logLimit);
    const stream = createWriteStream(logFile, { flags: "a" });
    stream.on("error", (error) => console.error("[落片]", error.message));
    return stream;
  } catch (error) {
    console.error("[落片]", error.message);
    return null;
  }
}

function waitForWorker(child) {
  return new Promise((resolve, reject) => {
    function settle(error, port) {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve(port);
    }
    function onMessage(message) {
      if (
        message?.type === "ready" &&
        Number.isInteger(message.port) &&
        message.port > 0 &&
        message.port < 65536
      ) {
        settle(null, message.port);
      } else if (message?.type === "failed") {
        settle(new Error(message.message));
      }
    }
    function onExit(code, signal) {
      settle(
        new Error(`下载服务提前退出 / Download service exited before startup (${signal ?? code}).`),
      );
    }
    function onError(error) {
      settle(error);
    }
    const timeout = setTimeout(() => {
      settle(new Error("下载服务启动超时。/ The download service timed out."));
    }, 30_000);
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function configureSession(origin, token) {
  const desktopSession = session.fromPartition("persist:luopian");
  desktopSession.webRequest.onBeforeSendHeaders(
    { urls: [`http://${loopback}/*`] },
    (details, callback) => {
      if (parseUrl(details.url)?.origin === origin) {
        callback({ requestHeaders: { ...details.requestHeaders, "X-Luopian-Desktop": token } });
      } else {
        callback({ requestHeaders: details.requestHeaders });
      }
    },
  );
  desktopSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    return permission === "clipboard-read" && requestingOrigin === origin && details.isMainFrame;
  });
  desktopSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(
      permission === "clipboard-read" &&
        details.isMainFrame &&
        Boolean(details.requestingUrl?.startsWith(`${origin}/`)),
    );
  });
  desktopSession.on("will-download", (_event, item) => {
    const url = parseUrl(item.getURL());
    if (url?.origin === origin && /^\/api\/jobs\/[0-9a-f-]+\/file$/.test(url.pathname)) {
      item.setSaveDialogOptions({
        defaultPath: path.join(app.getPath("downloads"), path.basename(item.getFilename())),
      });
    }
  });
  return desktopSession;
}

async function startWorker() {
  const bundle = path.join(runtimeDir, "server", "index.mjs");
  try {
    await access(bundle);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error(
      app.isPackaged
        ? "安装文件不完整，请重新安装落片。/ Luopian is missing its download service. Reinstall the app."
        : "缺少桌面构建产物。/ Build the desktop app with npm run build:desktop.",
    );
  }
  const log = await openWorkerLog();
  if (quitting) {
    log?.end();
    return;
  }
  const token = randomBytes(32).toString("hex");
  log?.write(`\n---- ${new Date().toISOString()} start ----\n`);
  const child = spawn(
    process.execPath,
    [path.join(appDir, "server-worker.mjs"), bundle, process.env.LUOPIAN_PORT ?? "18080"],
    {
      cwd: runtimeDir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        LUOPIAN_DESKTOP: "1",
        LUOPIAN_DESKTOP_TOKEN: token,
        // Persist UI preferences in userData so port changes keep the chosen language.
        LUOPIAN_USER_DATA: process.env.LUOPIAN_USER_DATA || app.getPath("userData"),
        // requestSingleInstanceLock below guarantees no other service owns saved jobs.
        LUOPIAN_SINGLE_INSTANCE: "1",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  const current = { child, origin: null, desktopSession: null, stopped: false, token };
  worker = current;
  if (log) {
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.once("close", (code, signal) => log.end(`---- exit ${signal ?? code} ----\n`));
  } else {
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
  }
  child.on("error", (error) => {
    if (current.origin) showFailure(error);
  });
  child.once("close", () => {
    current.stopped = true;
  });
  child.once("exit", (code, signal) => {
    if (current.origin) {
      showFailure(new Error(`下载服务已停止。/ The download service stopped (${signal ?? code}).`));
    }
  });

  const port = await waitForWorker(child);
  if (quitting) return;
  current.origin = `http://${loopback}:${port}`;
  current.desktopSession = configureSession(current.origin, token);
}

function stopWorker() {
  if (!worker || worker.stopped) return Promise.resolve();
  const { child } = worker;
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, 8000);
    child.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
    if (child.connected) child.send({ type: "shutdown" }, () => {});
    else child.kill();
  });
}

// The newest language the page has not confirmed saving. It is sent through the
// local service before the window closes or the app quits.
const localeFlusher = createLocaleFlusher({
  put: async (locale, choice, timeoutMs) => {
    if (!worker?.origin || worker.stopped) return "rejected";
    const response = await fetch(`${worker.origin}/api/preferences`, {
      method: "PUT",
      headers: { "content-type": "application/json", "X-Luopian-Desktop": worker.token },
      // The same choice number as the page's own request, so a late older one loses.
      body: JSON.stringify({ locale, choice }),
      signal: AbortSignal.timeout(localeSaveTimeoutMs(timeoutMs)),
    });
    return saveLocaleOutcome(response, locale);
  },
});
const nextLocaleChoice = createLocaleChoiceAllocator();

ipcMain.on(pendingLocaleChannel, (event, value) => {
  if (mainContents && event.sender === mainContents) localeFlusher.set(value);
});
ipcMain.on(getPendingLocaleChannel, (event) => {
  event.returnValue =
    mainContents && event.sender === mainContents ? localeFlusher.pending() : null;
});
ipcMain.on(getWindowVisibilityChannel, (event) => {
  event.returnValue =
    mainContents && event.sender === mainContents ? windowIsVisible(mainWindow, app) : false;
});
ipcMain.on(localeChoiceChannel, (event, locale) => {
  if (!mainContents || event.sender !== mainContents || (locale !== "zh" && locale !== "en")) {
    event.returnValue = 0;
    return;
  }
  const choice = nextLocaleChoice();
  localeFlusher.set({ locale, choice });
  event.returnValue = choice;
});

function openExternal(url) {
  const protocol = parseUrl(url)?.protocol;
  if (protocol === "https:" || protocol === "http:") {
    void shell.openExternal(url).catch((error) => console.error("[落片]", error.message));
  }
}

async function openWindow() {
  if (quitting || opening) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  opening = true;
  let window = null;
  let closeGate = null;
  try {
    if (!worker) await startWorker();
    if (quitting || !worker?.origin) return;
    const { origin, desktopSession } = worker;
    const { locale: savedLocale } = await resolveWindowLocale(localeFlusher, () =>
      readSavedLocaleFile(
        path.join(process.env.LUOPIAN_USER_DATA || app.getPath("userData"), "preferences.json"),
      ),
    );
    if (quitting || !worker?.origin) return;
    window = new BrowserWindow({
      width: 1100,
      height: 780,
      minWidth: 460,
      minHeight: 520,
      title: savedLocale === "en" ? "Luopian" : "落片",
      // Matches --color-bg in src/styles.css, so the window does not flash a different shade.
      backgroundColor: "#11131a",
      webPreferences: {
        session: desktopSession,
        // Only forwards window visibility to the page; see preload.cjs.
        preload: path.join(appDir, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
      show: false,
    });
    mainWindow = window;
    const contents = window.webContents;
    mainContents = contents;
    const unwatch = watchWindowVisibility(
      window,
      (visible) => {
        if (!contents.isDestroyed()) contents.send(windowVisibilityChannel, visible);
      },
      app,
    );
    closeGate = holdCloseForLocale(window, localeFlusher);
    mainCloseGate = closeGate;
    window.once("closed", () => {
      unwatch();
      closeGate?.();
      if (mainCloseGate === closeGate) mainCloseGate = null;
      if (mainWindow === window) mainWindow = null;
      if (mainContents === contents) mainContents = null;
    });
    window.once("ready-to-show", () => window.show());
    contents.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: "deny" };
    });
    for (const eventName of ["will-navigate", "will-redirect"]) {
      contents.on(eventName, (event) => {
        if (parseUrl(event.url)?.origin === origin) return;
        event.preventDefault();
        if (eventName === "will-navigate") openExternal(event.url);
      });
    }
    await window.loadURL(desktopWindowUrl(origin, savedLocale));
  } catch (error) {
    // Closing the window or quitting while the page loads aborts the load.
    // Service start, bundle and window creation errors still show the failure.
    if (
      loadAbortedByUser({
        quitting,
        window,
        current: mainWindow,
        closeApproved: closeGate?.isCloseApproved(),
      })
    ) {
      return;
    }
    showFailure(error);
  } finally {
    opening = false;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (app.isReady()) void openWindow();
  });
  app.on("activate", () => {
    if (app.isReady()) void openWindow();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  const quitCoordinator = createQuitCoordinator({
    flush: () => localeFlusher.flush(),
    stop: stopWorker,
    allowClose: () => mainCloseGate?.allowClose(),
    quit: () => app.quit(),
    onStart: () => {
      quitting = true;
    },
    onError: (error) => console.error("[落片]", error),
  });
  app.on("before-quit", (event) => quitCoordinator.beforeQuit(event));
  void app.whenReady().then(openWindow, showFailure);
}
