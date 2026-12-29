import assert from "node:assert/strict";
import { test } from "node:test";

import {
  partitionReplayedJobs,
  postIdempotentJobs,
} from "../src/components/downloader/job-request.ts";

function sampleJob(id = "00000000-0000-4000-8000-000000000001") {
  return {
    id,
    url: "https://example.org/file.zip",
    quality: "best",
    status: "queued",
    percent: null,
    speed: null,
    eta: null,
    filename: null,
    bytes: null,
    error: null,
    startedAt: 1000,
  };
}

test("postIdempotentJobs retains requestId when a 201 JSON body is truncated or fails mid-stream", async () => {
  const slot = { current: null };
  const sentIds = [];
  let seq = 0;
  let attempt = 0;

  await assert.rejects(() =>
    postIdempotentJobs({
      slot,
      key: "submit-1",
      payload: { urls: ["https://example.org/file.zip"] },
      fallbackError: "failed",
      makeId: () => `req-${++seq}-12345678`,
      fetchImpl: async (_url, init) => {
        sentIds.push(JSON.parse(String(init?.body)).requestId);
        attempt += 1;
        if (attempt === 1) {
          return new Response('[{"id":"1"', {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify([sampleJob()]), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    }),
  );

  assert.deepEqual(slot.current, { key: "submit-1", id: "req-1-12345678" });

  const jobs = await postIdempotentJobs({
    slot,
    key: "submit-1",
    payload: { urls: ["https://example.org/file.zip"] },
    fallbackError: "failed",
    makeId: () => `req-${++seq}-12345678`,
    fetchImpl: async (_url, init) => {
      sentIds.push(JSON.parse(String(init?.body)).requestId);
      return new Response(JSON.stringify([sampleJob()]), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.equal(jobs.length, 1);
  assert.deepEqual(sentIds, ["req-1-12345678", "req-1-12345678"]);
  assert.equal(slot.current, null);

  await assert.rejects(
    () =>
      postIdempotentJobs({
        slot,
        key: "submit-1",
        payload: { urls: ["https://example.org/file.zip"] },
        fallbackError: "failed",
        makeId: () => `req-${++seq}-12345678`,
        fetchImpl: async (_url, init) => {
          sentIds.push(JSON.parse(String(init?.body)).requestId);
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("[{"));
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            },
          });
          return new Response(stream, { status: 201 });
        },
      }),
    { name: "AbortError" },
  );

  assert.deepEqual(slot.current, { key: "submit-1", id: "req-2-12345678" });
});

test("postIdempotentJobs keeps requestId on 201 non-array, 5xx, 408, 429, and network errors, but clears on 4xx", async () => {
  const slot = { current: null };
  let seq = 0;

  await assert.rejects(
    () =>
      postIdempotentJobs({
        slot,
        key: "cover-1",
        payload: { urls: ["https://youtu.be/abc"], output: "cover" },
        fallbackError: "fallback error",
        makeId: () => `req-${++seq}-12345678`,
        fetchImpl: async () => new Response("{}", { status: 201 }),
      }),
    { message: "fallback error" },
  );
  assert.equal(slot.current?.id, "req-1-12345678");

  for (const status of [503, 408, 429]) {
    await assert.rejects(
      () =>
        postIdempotentJobs({
          slot,
          key: "cover-1",
          payload: { urls: ["https://youtu.be/abc"], output: "cover" },
          fallbackError: "fallback error",
          makeId: () => `req-${++seq}-12345678`,
          fetchImpl: async () => Response.json({ error: `HTTP ${status}` }, { status }),
        }),
      { message: `HTTP ${status}` },
    );
    assert.equal(slot.current?.id, "req-1-12345678");
  }

  await assert.rejects(
    () =>
      postIdempotentJobs({
        slot,
        key: "cover-1",
        payload: { urls: ["https://youtu.be/abc"], output: "cover" },
        fallbackError: "fallback error",
        makeId: () => `req-${++seq}-12345678`,
        fetchImpl: async () => {
          throw new DOMException("Timed out", "TimeoutError");
        },
      }),
    { name: "TimeoutError" },
  );
  assert.equal(slot.current?.id, "req-1-12345678");

  // Changing the key rotates the requestId cleanly.
  await assert.rejects(
    () =>
      postIdempotentJobs({
        slot,
        key: "cover-2",
        payload: { urls: ["https://youtu.be/def"], output: "cover" },
        fallbackError: "fallback error",
        makeId: () => `req-${++seq}-12345678`,
        fetchImpl: async () => Response.json({ error: "Bad request" }, { status: 400 }),
      }),
    { message: "Bad request" },
  );
  assert.equal(slot.current, null);

  // Terminal 409 also clears the slot.
  await assert.rejects(
    () =>
      postIdempotentJobs({
        slot,
        key: "redownload-1",
        payload: { urls: ["https://youtu.be/ghi"] },
        fallbackError: "fallback error",
        makeId: () => `req-${++seq}-12345678`,
        fetchImpl: async () => Response.json({ error: "Queue full" }, { status: 409 }),
      }),
    { message: "Queue full" },
  );
  assert.equal(slot.current, null);
});

test("partitionReplayedJobs separates expired replays so lists are not polluted and errors stay visible", () => {
  const normal = sampleJob("00000000-0000-4000-8000-000000000010");
  assert.deepEqual(partitionReplayedJobs([normal], "fallback error"), {
    active: [normal],
    expired: [],
    expiredError: null,
  });

  const expiredWithMessage = {
    ...sampleJob("00000000-0000-4000-8000-000000000011"),
    status: "error",
    expired: true,
    error: "This job expired or could not be recovered.",
  };
  assert.deepEqual(partitionReplayedJobs([expiredWithMessage], "fallback error"), {
    active: [],
    expired: [expiredWithMessage],
    expiredError: "This job expired or could not be recovered.",
  });

  const expiredMixed = {
    ...sampleJob("00000000-0000-4000-8000-000000000012"),
    url: "https://example.org/second.zip",
    status: "error",
    expired: true,
    error: null,
  };
  assert.deepEqual(partitionReplayedJobs([normal, expiredMixed], "fallback error"), {
    active: [normal],
    expired: [expiredMixed],
    expiredError: "fallback error",
  });
});
