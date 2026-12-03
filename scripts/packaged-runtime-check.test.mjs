import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { waitForPackagedStartup } from "./packaged-runtime-check.mjs";

test("packaged service startup clears its timeout as soon as the worker is ready", async () => {
  const child = new EventEmitter();
  const handle = { unref: () => undefined };
  let scheduled = 0;
  let cleared = 0;
  const waiting = waitForPackagedStartup(child, () => "", {
    timeoutMs: 1234,
    schedule(callback, milliseconds) {
      assert.equal(milliseconds, 1234);
      assert.equal(typeof callback, "function");
      scheduled++;
      return handle;
    },
    cancel(value) {
      assert.equal(value, handle);
      cleared++;
    },
  });

  child.emit("message", { type: "ready", port: 54321 });
  assert.deepEqual(await waiting, { type: "ready", port: 54321 });
  assert.equal(scheduled, 1);
  assert.equal(cleared, 1);
});

test("packaged service startup also clears its timeout after an early exit", async () => {
  const child = new EventEmitter();
  let cleared = 0;
  const waiting = waitForPackagedStartup(child, () => "worker stderr", {
    schedule() {
      return {};
    },
    cancel() {
      cleared++;
    },
  });

  child.emit("exit", 7, null);
  assert.deepEqual(await waiting, {
    type: "exit",
    message: "Packaged service exited before startup (7).\nworker stderr",
  });
  assert.equal(cleared, 1);
});
