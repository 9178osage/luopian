import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTIVE_POLL_MS,
  FOCUS_REFRESH_COOLDOWN_MS,
  nextPollDelay,
  PENDING_SYNC_POLL_MS,
  shouldRefreshOnFocus,
} from "../src/components/downloader/poll-policy.ts";

test("nextPollDelay stops when hidden or idle, keeps active and #03 pending sync responsive", () => {
  assert.equal(
    nextPollDelay({
      hidden: false,
      offline: false,
      retryDelay: 1000,
      jobs: [{ status: "done" }, { status: "error" }, { status: "canceled" }],
      pendingSync: false,
    }),
    null,
  );

  assert.equal(
    nextPollDelay({
      hidden: true,
      offline: false,
      retryDelay: 1000,
      jobs: [{ status: "running" }],
      pendingSync: true,
    }),
    null,
  );

  assert.equal(
    nextPollDelay({
      hidden: false,
      offline: false,
      retryDelay: 1000,
      jobs: [{ status: "running" }],
      pendingSync: false,
    }),
    ACTIVE_POLL_MS,
  );

  assert.equal(
    nextPollDelay({
      hidden: false,
      offline: false,
      retryDelay: 1000,
      jobs: [{ status: "queued" }],
      pendingSync: false,
    }),
    ACTIVE_POLL_MS,
  );

  assert.equal(
    nextPollDelay({
      hidden: false,
      offline: false,
      retryDelay: 1000,
      jobs: [{ status: "error" }],
      pendingSync: true,
    }),
    PENDING_SYNC_POLL_MS,
  );

  assert.equal(
    nextPollDelay({
      hidden: false,
      offline: true,
      retryDelay: 2000,
      jobs: [],
      pendingSync: false,
    }),
    2000,
  );
});

test("shouldRefreshOnFocus deduplicates immediate focus events and respects visibility", () => {
  assert.equal(
    shouldRefreshOnFocus({
      hidden: false,
      inFlight: false,
      now: 5000,
      lastFreshAt: 5000 - FOCUS_REFRESH_COOLDOWN_MS,
    }),
    true,
  );

  assert.equal(
    shouldRefreshOnFocus({
      hidden: false,
      inFlight: false,
      now: 5000,
      lastFreshAt: 5000 - FOCUS_REFRESH_COOLDOWN_MS + 1,
    }),
    false,
  );

  assert.equal(
    shouldRefreshOnFocus({
      hidden: false,
      inFlight: true,
      now: 10000,
      lastFreshAt: 0,
    }),
    false,
  );

  assert.equal(
    shouldRefreshOnFocus({
      hidden: true,
      inFlight: false,
      now: 10000,
      lastFreshAt: 0,
    }),
    false,
  );
});
