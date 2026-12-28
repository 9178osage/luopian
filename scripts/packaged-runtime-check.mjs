#!/usr/bin/env node
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listPackage } from "@electron/asar";

const requiredAsarFiles = [
  "/main.mjs",
  "/package.json",
  "/preload.cjs",
  "/runtime.mjs",
  "/server-worker.mjs",
  "/tool-runner.mjs",
];

export async function waitForPackagedStartup(
  child,
  readStderr,
  { timeoutMs = 30_000, schedule = setTimeout, cancel = clearTimeout } = {},
) {
  let timer;
  try {
    const [message] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(([code, signal]) => [
        {
          type: "exit",
          message: `Packaged service exited before startup (${signal ?? code}).\n${readStderr()}`,
        },
      ]),
      new Promise((resolve) => {
        timer = schedule(
          () => resolve([{ type: "timeout", message: "Packaged service timed out." }]),
          timeoutMs,
        );
        timer?.unref?.();
      }),
    ]);
    return message;
  } finally {
    if (timer !== undefined) cancel(timer);
  }
}

export function normalizeAsarEntries(entries) {
  return entries.map((entry) => `/${String(entry).replaceAll("\\", "/").replace(/^\/+/, "")}`);
}

async function executableIn(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const executables = files.filter((entry) =>
    process.platform === "win32"
      ? entry.name.toLowerCase().endsWith(".exe")
      : entry.name === "落片",
  );
  if (executables.length !== 1) {
    throw new Error(
      `Expected one packaged executable in ${directory}, found ${executables.length}.`,
    );
  }
  return path.join(directory, executables[0].name);
}

export async function resolvePackagedLayout(packagePath) {
  const appPath = path.resolve(packagePath);
  const details = await stat(appPath);
  if (!details.isDirectory()) throw new Error(`The packaged app is not a directory: ${appPath}`);
  if (path.extname(appPath).toLowerCase() === ".app") {
    return {
      executable: await executableIn(path.join(appPath, "Contents", "MacOS")),
      resources: path.join(appPath, "Contents", "Resources"),
    };
  }
  return {
    executable: await executableIn(appPath),
    resources: path.join(appPath, "resources"),
  };
}

async function requireFile(file) {
  const details = await stat(file);
  if (!details.isFile()) throw new Error(`Missing packaged file: ${file}`);
}

async function requireRuntimeFiles(resources) {
  const runtime = path.join(resources, "luopian");
  await requireFile(path.join(resources, "app.asar"));
  await requireFile(path.join(runtime, "nitro.json"));
  await requireFile(path.join(runtime, "server", "index.mjs"));
  await requireFile(path.join(runtime, "public", "favicon.svg"));
  const assets = await readdir(path.join(runtime, "public", "assets"));
  if (!assets.some((name) => name.endsWith(".js"))) {
    throw new Error("The packaged runtime has no JavaScript asset.");
  }
  if (!assets.some((name) => name.endsWith(".css"))) {
    throw new Error("The packaged runtime has no stylesheet asset.");
  }
  return runtime;
}

async function startPackagedService(executable, resources, runtime) {
  const token = randomBytes(24).toString("hex");
  const worker = path.join(resources, "app.asar", "server-worker.mjs");
  const bundle = path.join(runtime, "server", "index.mjs");
  const child = fork(worker, [bundle, "0"], {
    cwd: runtime,
    execPath: executable,
    execArgv: [],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      LUOPIAN_DESKTOP: "1",
      LUOPIAN_DESKTOP_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8000);
  });
  try {
    const message = await waitForPackagedStartup(child, () => stderr);
    if (message?.type !== "ready") throw new Error(message?.message ?? "Packaged service failed.");
    const origin = `http://127.0.0.1:${message.port}`;
    const response = await fetch(`${origin}/?locale=en`, {
      headers: { "X-Luopian-Desktop": token },
      signal: AbortSignal.timeout(15_000),
    });
    const html = await response.text();
    if (response.status !== 200)
      throw new Error(`Packaged service returned HTTP ${response.status}.`);
    if (!response.headers.get("content-security-policy")) {
      throw new Error("Packaged service returned no content security policy.");
    }
    if (!/<html\b[^>]*\blang=["']en["']/i.test(html) || !/<title>Luopian<\/title>/i.test(html)) {
      throw new Error("Packaged service returned the wrong first-paint locale.");
    }
    return origin;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      if (child.connected) child.send({ type: "shutdown" });
      else child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 8000).unref())]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
}

export async function checkPackagedRuntime(packagePath) {
  const { executable, resources } = await resolvePackagedLayout(packagePath);
  await requireFile(executable);
  const asar = path.join(resources, "app.asar");
  const entries = new Set(normalizeAsarEntries(await listPackage(asar)));
  for (const file of requiredAsarFiles) {
    if (!entries.has(file)) throw new Error(`The packaged ASAR is missing ${file}.`);
  }
  const runtime = await requireRuntimeFiles(resources);
  const origin = await startPackagedService(executable, resources, runtime);
  return { executable, resources, runtime, origin };
}

async function main() {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node scripts/packaged-runtime-check.mjs <packaged-app>");
    process.exit(2);
  }
  const result = await checkPackagedRuntime(target);
  console.log(`Packaged runtime check passed: ${result.executable} (${result.origin})`);
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exit(1);
  }
}
