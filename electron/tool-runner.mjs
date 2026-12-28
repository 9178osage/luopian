import { spawn, spawnSync } from "node:child_process";

// The service or CLI owns the other end of this IPC pipe. Even SIGKILL closes it.
if (!process.connected) throw new Error("Missing tool owner");
const [, , nodeMode, command, ...args] = process.argv;
if (nodeMode === "clear") delete process.env.ELECTRON_RUN_AS_NODE;
const tool = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });

function stopTree() {
  if (process.platform !== "win32") {
    // This runner is the group leader. No stored or potentially recycled PID is needed.
    process.kill(-process.pid, "SIGKILL");
    return;
  }
  if (!tool.pid || tool.exitCode !== null || tool.signalCode !== null) return;
  const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(tool.pid)], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 2000,
  });
  if (result.status !== 0) tool.kill();
}

function onMessage(message) {
  if (message === "stop") stopTree();
}

process.once("disconnect", stopTree);
process.on("message", onMessage);
// Normal cancellation signals the entire group. Keep the runner alive until
// the writer has stopped so checkpoint readers cannot race it.
const waitForTool = () => {};
process.on("SIGTERM", waitForTool);
process.on("SIGINT", waitForTool);
tool.once("error", (error) => {
  if (process.connected) process.send({ code: error.code, message: error.message });
});
tool.once("close", (code, signal) => {
  process.off("disconnect", stopTree);
  process.off("message", onMessage);
  process.off("SIGTERM", waitForTool);
  process.off("SIGINT", waitForTool);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
