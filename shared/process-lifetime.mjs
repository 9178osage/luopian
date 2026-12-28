import { fork } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: NodeJS.ProcessEnv, cwd?: string, stdout?: "pipe" | "inherit" | "ignore", stderr?: "pipe" | "inherit" }} options
 */
export function spawnTool(command, args, { env, cwd, stdout = "pipe", stderr = "pipe" }) {
  // Nitro bundles this module away from the Electron app. Its worker supplies
  // the packaged path, while the CLI runs directly from the source tree.
  const runner =
    /** @type {Record<symbol, string>} */ (globalThis)[Symbol.for("luopian.toolRunner")] ??
    fileURLToPath(new URL("../electron/tool-runner.mjs", import.meta.url));
  const needsNodeMode = process.versions.electron && !env.ELECTRON_RUN_AS_NODE;
  const child = fork(runner, [needsNodeMode ? "clear" : "keep", command, ...args], {
    cwd,
    env: needsNodeMode ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    execArgv: [],
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["ignore", stdout, stderr, "ipc"],
  });
  child.once("message", (failure) => {
    if (
      typeof failure === "object" &&
      failure &&
      "message" in failure &&
      typeof failure.message === "string"
    ) {
      child.emit("error", Object.assign(new Error(failure.message), failure));
    }
  });
  return child;
}

/** @param {number} pid Process ID, or a negative process group ID on Unix. */
export function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH";
  }
}
/** @param {number} pid Process ID, or a negative process group ID on Unix. */
export async function waitForProcessExit(pid) {
  const deadline = performance.now() + 3000;
  while (processIsAlive(pid)) {
    if (performance.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}
