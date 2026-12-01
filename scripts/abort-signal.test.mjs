import assert from "node:assert/strict";
import { test } from "node:test";

import { abortSignalTimeout, anyAbortSignal } from "../src/lib/abort-signal.ts";

async function withoutStaticSignalMethods(run) {
  const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  try {
    Object.defineProperty(AbortSignal, "timeout", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      value: undefined,
    });
    await run();
  } finally {
    if (timeoutDescriptor) Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
    else delete AbortSignal.timeout;
    if (anyDescriptor) Object.defineProperty(AbortSignal, "any", anyDescriptor);
    else delete AbortSignal.any;
  }
}

test("anyAbortSignal combines cancellation without native AbortSignal.any", async () => {
  await withoutStaticSignalMethods(async () => {
    const first = new AbortController();
    const second = new AbortController();
    const combined = anyAbortSignal([first.signal, second.signal]);
    const reason = new Error("second stopped");
    second.abort(reason);
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, reason);
  });
});

test("anyAbortSignal preserves an already aborted signal", async () => {
  await withoutStaticSignalMethods(async () => {
    const first = new AbortController();
    const reason = new Error("already stopped");
    first.abort(reason);
    const combined = anyAbortSignal([first.signal, new AbortController().signal]);
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, reason);
  });
});

test("abortSignalTimeout falls back without native AbortSignal.timeout", async () => {
  await withoutStaticSignalMethods(async () => {
    const signal = abortSignalTimeout(5);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    assert.equal(signal.aborted, true);
  });
});
