import assert from "node:assert/strict";
import { test } from "node:test";

import { extractVideoUrls } from "../shared/video.mjs";
import {
  applySubmitReplay,
  nextPartUrlsAfterSourceChange,
  partitionReplayedJobs,
  partUrlsForPasteSelection,
  postIdempotentJobs,
  resolveQueueUrls,
  resolveTextareaPasteChange,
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

test("mixed-batch replay resets stale partUrls when refilling expired URLs so resubmission keeps the expired part", () => {
  const part1 = "https://www.bilibili.com/video/BV1xx411c7mD?p=1";
  const part2 = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  const part3 = "https://www.bilibili.com/video/BV1xx411c7mD?p=3";

  // User pasted p=1 and p=2, then preview-selected p=1 -> p=2 and p=2 -> p=3.
  let partUrls = {
    [part1]: part2,
    [part2]: part3,
  };
  assert.deepEqual(resolveQueueUrls([part1, part2], partUrls), [part2, part3]);

  // Manual editing retains part selections for untouched links.
  partUrls = nextPartUrlsAfterSourceChange(partUrls, [part1, part2]);
  assert.deepEqual(partUrls, { [part1]: part2, [part2]: part3 });

  // Mixed batch replay: part2 expired, part3 is still running.
  const expiredPart2 = {
    ...sampleJob("00000000-0000-4000-8000-000000000021"),
    url: part2,
    status: "error",
    expired: true,
    error: "This job expired or could not be recovered.",
  };
  const runningPart3 = {
    ...sampleJob("00000000-0000-4000-8000-000000000022"),
    url: part3,
    status: "running",
  };
  const replay = applySubmitReplay({
    created: [expiredPart2, runningPart3],
    fallbackError: "fallback error",
    unchangedSinceSubmit: true,
  });
  assert.deepEqual(replay, {
    active: [runningPart3],
    expiredError: "This job expired or could not be recovered.",
    sourceUpdate: { value: part2, resetParts: true },
  });

  // Resetting parts clears `[part2]: part3` so resubmitting queues part2, not part3.
  partUrls = nextPartUrlsAfterSourceChange(partUrls, [part2], replay.sourceUpdate.resetParts);
  assert.deepEqual(partUrls, {});
  assert.deepEqual(resolveQueueUrls([part2], partUrls), [part2]);

  // Full-batch expiry keeps source & part selection intact; editing in flight skips overwriting input.
  assert.deepEqual(
    applySubmitReplay({
      created: [expiredPart2],
      fallbackError: "fallback error",
      unchangedSinceSubmit: true,
    }),
    {
      active: [],
      expiredError: "This job expired or could not be recovered.",
      sourceUpdate: null,
    },
  );
  assert.deepEqual(
    applySubmitReplay({
      created: [expiredPart2, runningPart3],
      fallbackError: "fallback error",
      unchangedSinceSubmit: false,
    }),
    {
      active: [runningPart3],
      expiredError: "This job expired or could not be recovered.",
      sourceUpdate: null,
    },
  );
});

test("partUrlsForPasteSelection resets stale part mappings on select-all or replaced lines while preserving untouched edits", () => {
  const part1 = "https://www.bilibili.com/video/BV1xx411c7mD?p=1";
  const part2 = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  const part3 = "https://www.bilibili.com/video/BV1xx411c7mD?p=3";
  const part4 = "https://www.bilibili.com/video/BV1xx411c7mD?p=4";
  const previousValue = `${part1}\n${part2}`;
  const current = { [part1]: part4, [part2]: part3 };

  // Select-all paste clears every prior part mapping, even if pasted URL matches an old key.
  assert.deepEqual(
    partUrlsForPasteSelection(
      current,
      { previousValue, selectionStart: 0, selectionEnd: previousValue.length },
      extractVideoUrls,
    ),
    {},
  );

  // Appending at the end leaves untouched links' part selections intact.
  assert.deepEqual(
    partUrlsForPasteSelection(
      current,
      {
        previousValue,
        selectionStart: previousValue.length,
        selectionEnd: previousValue.length,
      },
      extractVideoUrls,
    ),
    current,
  );

  // Replacing only the second line clears `[part2]: part3` while preserving `[part1]: part4`.
  assert.deepEqual(
    partUrlsForPasteSelection(
      current,
      { previousValue, selectionStart: part1.length + 1, selectionEnd: previousValue.length },
      extractVideoUrls,
    ),
    { [part1]: part4 },
  );
});

test("resolveTextareaPasteChange handles same-text pastes and ignores non-paste inputs", () => {
  const part1 = "https://www.bilibili.com/video/BV1xx411c7mD?p=1";
  const part2 = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  const part3 = "https://www.bilibili.com/video/BV1xx411c7mD?p=3";
  const part4 = "https://www.bilibili.com/video/BV1xx411c7mD?p=4";
  const sameText = `${part1}\n${part2}`;
  const current = { [part1]: part4, [part2]: part3 };

  // Same-text select-all paste with recorded selection resets all part mappings.
  const fullPaste = resolveTextareaPasteChange({
    previousValue: sameText,
    nextValue: sameText,
    nativeEvent: { inputType: "insertFromPaste", data: sameText },
    pasteSelection: { previousValue: sameText, selectionStart: 0, selectionEnd: sameText.length },
  });
  assert.deepEqual(
    fullPaste?.pasteSelection
      ? partUrlsForPasteSelection(current, fullPaste.pasteSelection, extractVideoUrls)
      : null,
    {},
  );

  // Same-text synthetic insertFromPaste without prior selection resets all mappings.
  assert.deepEqual(
    resolveTextareaPasteChange({
      previousValue: sameText,
      nextValue: sameText,
      nativeEvent: { inputType: "insertFromPaste", data: sameText },
      pasteSelection: null,
    }),
    { resetParts: true },
  );

  // Partial same-text replacement on line 2 clears only line 2's mapping.
  const line2Paste = resolveTextareaPasteChange({
    previousValue: sameText,
    nextValue: sameText,
    nativeEvent: { inputType: "insertFromPaste", data: part2 },
    pasteSelection: {
      previousValue: sameText,
      selectionStart: part1.length + 1,
      selectionEnd: sameText.length,
    },
  });
  assert.deepEqual(
    line2Paste?.pasteSelection
      ? partUrlsForPasteSelection(current, line2Paste.pasteSelection, extractVideoUrls)
      : null,
    { [part1]: part4 },
  );

  // Non-paste input ignores any stale paste selection.
  assert.equal(
    resolveTextareaPasteChange({
      previousValue: sameText,
      nextValue: `${sameText} `,
      nativeEvent: { inputType: "insertText", data: " " },
      pasteSelection: { previousValue: sameText, selectionStart: 0, selectionEnd: sameText.length },
    }),
    null,
  );
});
