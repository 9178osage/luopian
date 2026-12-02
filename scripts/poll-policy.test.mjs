import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTIVE_POLL_MS,
  createPollGate,
  RESTORE_DEDUPE_MS,
  EXPIRY_REFRESH_MARGIN_MS,
  FOCUS_REFRESH_COOLDOWN_MS,
  nextPollDelay,
  PENDING_SYNC_POLL_MS,
  readExpiresIn,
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

test("an idle list refreshes once when its next finished job expires", () => {
  const idle = { hidden: false, offline: false, retryDelay: 1000, jobs: [{ status: "done" }] };
  // No expiry known: no requests at all while idle.
  assert.equal(nextPollDelay({ ...idle, pendingSync: false, expiresIn: null }), null);
  assert.equal(
    nextPollDelay({ ...idle, pendingSync: false, expiresIn: 60_000 }),
    60_000 + EXPIRY_REFRESH_MARGIN_MS,
  );
  // Long waits are capped to what setTimeout can hold.
  assert.equal(nextPollDelay({ ...idle, pendingSync: false, expiresIn: 2 ** 40 }), 2 ** 31 - 1);
  // Sooner reasons to poll still win.
  assert.equal(
    nextPollDelay({ ...idle, pendingSync: true, expiresIn: 60_000 }),
    PENDING_SYNC_POLL_MS,
  );
  assert.equal(
    nextPollDelay({ ...idle, pendingSync: true, expiresIn: 0 }),
    EXPIRY_REFRESH_MARGIN_MS,
  );
  assert.equal(
    nextPollDelay({ ...idle, jobs: [{ status: "running" }], pendingSync: false, expiresIn: 10 }),
    ACTIVE_POLL_MS,
  );
  assert.equal(nextPollDelay({ ...idle, hidden: true, pendingSync: false, expiresIn: 10 }), null);
});

test("readExpiresIn accepts only a whole number of milliseconds", () => {
  const headers = (value) => new Headers(value === null ? {} : { "x-luopian-expires-in": value });
  assert.equal(readExpiresIn(headers("1500")), 1500);
  assert.equal(readExpiresIn(headers("0")), 0);
  for (const value of [null, "", "-1", "1.5", "soon", "99999999999999999999"]) {
    assert.equal(readExpiresIn(headers(value)), null, String(value));
  }
});

function gateHarness() {
  const state = { hidden: false, now: 10_000, started: [], timers: new Map(), nextTimer: 1 };
  const gate = createPollGate({
    isHidden: () => state.hidden,
    start: (passive) => state.started.push(passive),
    now: () => state.now,
    schedule: (run, ms) => {
      const id = state.nextTimer++;
      state.timers.set(id, { run, at: state.now + ms });
      return id;
    },
    cancel: (id) => state.timers.delete(id),
  });
  // Moves the clock on and runs the timers that are due.
  state.advance = (ms) => {
    state.now += ms;
    for (const [id, timer] of [...state.timers]) {
      if (timer.at <= state.now && state.timers.delete(id)) timer.run();
    }
  };
  return { state, gate };
}

test("no jobs request is sent while the window is minimized", () => {
  const { state, gate } = gateHarness();
  state.hidden = true;
  // A locale change rebuilds the poller and asks for a fresh list, and a timer fires.
  assert.equal(gate.request(false), false);
  assert.equal(gate.request(true), false);
  assert.deepEqual(state.started, []);
  assert.equal(gate.deferred(), true);
  // Visibility, window-restore and focus signals arrive together on restore: one request.
  state.hidden = false;
  assert.equal(gate.restore(), true);
  assert.equal(gate.restore(), false);
  state.now += 100;
  assert.equal(gate.restore(), false);
  assert.deepEqual(state.started, [false]);
  assert.equal(gate.deferred(), false);
});

test("a later restore refreshes again, and visible requests go straight through", () => {
  const { state, gate } = gateHarness();
  assert.equal(gate.request(false), true);
  state.now += RESTORE_DEDUPE_MS;
  assert.equal(gate.restore(), true);
  assert.equal(gate.request(true), true);
  assert.deepEqual(state.started, [false, false, true]);
  state.hidden = true;
  state.now += 10_000;
  assert.equal(gate.restore(), false);
  assert.equal(state.started.length, 3);
});

test("a quick hide and restore that stopped polling still refreshes, once", () => {
  const { state, gate } = gateHarness();
  assert.equal(gate.request(true), true);
  // Hidden 50 ms later: the in-flight request (or its timer) is dropped.
  state.advance(50);
  state.hidden = true;
  gate.hide(true);
  // Restored 84 ms later, inside the dedupe window.
  state.advance(84);
  state.hidden = false;
  // Show, visibilitychange and focus of the same restore share one refresh.
  assert.equal(gate.restore(), false);
  assert.equal(gate.restore(), false);
  assert.equal(gate.restore(), false);
  assert.equal(state.timers.size, 1);
  assert.deepEqual(state.started, [true]);
  // It runs when the dedupe window after the last request ends.
  state.advance(RESTORE_DEDUPE_MS - 134 - 1);
  assert.deepEqual(state.started, [true]);
  state.advance(1);
  assert.deepEqual(state.started, [true, false]);
  assert.equal(gate.deferred(), false);
  assert.equal(state.timers.size, 0);
});

test("hiding again cancels a pending restore, and a later restore refreshes", () => {
  const { state, gate } = gateHarness();
  gate.request(false);
  state.hidden = true;
  gate.hide(true);
  state.advance(10);
  state.hidden = false;
  gate.restore();
  assert.equal(state.timers.size, 1);
  state.hidden = true;
  gate.hide(false);
  assert.equal(state.timers.size, 0);
  // Still owed: the first hide dropped the poll.
  state.advance(RESTORE_DEDUPE_MS);
  state.hidden = false;
  assert.equal(gate.restore(), true);
  assert.deepEqual(state.started, [false, false]);
  gate.dispose();
});

test("a restore right after a request that kept running sends nothing extra", () => {
  const { state, gate } = gateHarness();
  gate.request(false);
  state.hidden = true;
  // Nothing was dropped (no timer, nothing in flight).
  gate.hide(false);
  state.advance(84);
  state.hidden = false;
  assert.equal(gate.restore(), false);
  assert.equal(state.timers.size, 0);
  state.advance(RESTORE_DEDUPE_MS);
  assert.deepEqual(state.started, [false]);
});

test("restore dedupe uses a monotonic clock when the wall clock rolls back", async (t) => {
  let calls = 0;
  t.mock.method(Date, "now", () => (++calls === 1 ? 10_000 : 7000));
  const started = [];
  let hidden = false;
  const gate = createPollGate({
    isHidden: () => hidden,
    start: (passive) => started.push(passive),
  });
  t.after(() => gate.dispose());
  assert.equal(gate.request(true), true);
  hidden = true;
  gate.hide(true);
  hidden = false;
  assert.equal(gate.restore(), false);
  await new Promise((resolve) => setTimeout(resolve, RESTORE_DEDUPE_MS + 80));
  assert.deepEqual(started, [true, false]);
});

test("a poll finishing while already hidden owes a follow-up refresh when polling would continue", () => {
  const { state, gate } = gateHarness();
  assert.equal(gate.request(false), true);
  assert.deepEqual(state.started, [false]);

  // The window hides mid-flight after response arrival, so nextPollDelay uses hidden: false.
  state.advance(10);
  state.hidden = true;
  const delay = nextPollDelay({
    hidden: false,
    offline: false,
    retryDelay: 1000,
    jobs: [{ status: "running" }],
    pendingSync: false,
  });
  assert.equal(delay, ACTIVE_POLL_MS);
  assert.equal(gate.onComplete(true), false);
  assert.equal(gate.deferred(), true);

  // Restoring quickly within the dedupe window still runs the owed refresh after the window ends.
  state.advance(50);
  state.hidden = false;
  assert.equal(gate.restore(), false);
  assert.equal(state.timers.size, 1);
  state.advance(RESTORE_DEDUPE_MS - 60);
  assert.deepEqual(state.started, [false, false]);
  assert.equal(gate.deferred(), false);

  // When nothing would continue polling, onComplete(false) leaves an un-owed state clean.
  state.hidden = true;
  assert.equal(gate.onComplete(false), false);
  assert.equal(gate.deferred(), false);
  gate.dispose();
});
