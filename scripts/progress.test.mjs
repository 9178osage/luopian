import assert from "node:assert/strict";
import { test } from "node:test";

import { applyProgressPatch, createProgressTracker } from "../src/lib/downloader/progress.ts";

function baseView() {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    quality: "best",
    output: "mp4",
    status: "running",
    percent: null,
    speed: null,
    eta: null,
    filename: null,
    bytes: null,
    error: null,
    startedAt: 1,
  };
}

test("planned multi-track computes combined progress and continues to track 2 without sticking at 99%", () => {
  const tracker = createProgressTracker();
  let view = baseView();

  const init = tracker.setTracks(
    JSON.stringify([
      { format_id: "137", vcodec: "avc1", acodec: "none", filesize: 800, filesize_approx: null },
      { format_id: "140", vcodec: "none", acodec: "mp4a", filesize: 200, filesize_approx: null },
    ]),
  );
  assert.deepEqual(init, {
    stage: "video",
    track: { current: 1, total: 2 },
    percent: null,
    speed: null,
    eta: null,
  });
  view = applyProgressPatch(view, init);

  const track1Half = tracker.onDownloadLine(
    "50.0%|4 MiB/s|00:01|downloading|137|avc1|none|400|800|NA",
    view.percent,
  );
  view = applyProgressPatch(view, track1Half);
  assert.equal(view.stage, "video");
  assert.deepEqual(view.track, { current: 1, total: 2 });
  assert.equal(view.percent, 40);
  assert.equal(view.speed, "4 MiB/s");
  assert.equal(view.eta, "00:01");

  const track1Done = tracker.onDownloadLine(
    "100%|4 MiB/s|NA|finished|137|avc1|none|800|800|NA",
    view.percent,
  );
  view = applyProgressPatch(view, track1Done);
  assert.equal(view.stage, "audio");
  assert.deepEqual(view.track, { current: 2, total: 2 });
  assert.equal(view.percent, 80);
  assert.equal(view.speed, null);
  assert.equal(view.eta, null);

  const track2Half = tracker.onDownloadLine(
    "50.0%|2 MiB/s|00:01|downloading|140|none|mp4a|100|200|NA",
    view.percent,
  );
  view = applyProgressPatch(view, track2Half);
  assert.equal(view.stage, "audio");
  assert.deepEqual(view.track, { current: 2, total: 2 });
  assert.equal(view.percent, 90);
  assert.equal(view.speed, "2 MiB/s");
  assert.equal(view.eta, "00:01");

  const track2Done = tracker.onDownloadLine(
    "100%|2 MiB/s|NA|finished|140|none|mp4a|200|200|NA",
    view.percent,
  );
  view = applyProgressPatch(view, track2Done);
  assert.equal(view.stage, "merging");
  assert.equal(view.track, undefined);
  assert.equal(view.percent, null);

  const ppStart = tracker.onPostprocessLine("started|Merger");
  view = applyProgressPatch(view, ppStart);
  assert.equal(view.stage, "merging");
  assert.equal(view.percent, null);

  const moveIgnored = tracker.onPostprocessLine("finished|MoveFiles");
  assert.equal(moveIgnored, null);

  const ppDone = tracker.onPostprocessLine("finished|Merger");
  view = applyProgressPatch(view, ppDone);
  assert.equal(view.stage, "processing");
  assert.equal(view.percent, null);
});

test("planned multi-track keeps percent indeterminate when sizes are missing or only approximate", () => {
  const tracker = createProgressTracker();
  let view = baseView();

  const init = tracker.setTracks(
    JSON.stringify([
      { format_id: "137", vcodec: "avc1", acodec: "none", filesize: null, filesize_approx: 900 },
      { format_id: "140", vcodec: "none", acodec: "mp4a", filesize: null, filesize_approx: 300 },
    ]),
  );
  view = applyProgressPatch(view, init);
  assert.equal(view.stage, "video");
  assert.deepEqual(view.track, { current: 1, total: 2 });
  assert.equal(view.percent, null);

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine(
      "~50.0%|Unknown B/s|Unknown|downloading|137|avc1|none|450|NA|900",
      view.percent,
    ),
  );
  assert.equal(view.percent, null);
  assert.equal(view.speed, null);
  assert.equal(view.eta, null);
  assert.equal(view.stage, "video");

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine("100%|3 MiB/s|NA|finished|137|avc1|none|900|NA|900", view.percent),
  );
  assert.equal(view.stage, "audio");
  assert.deepEqual(view.track, { current: 2, total: 2 });
  assert.equal(view.percent, null);

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine(
      "50.0%|1 MiB/s|00:02|downloading|140|none|mp4a|150|300|NA",
      view.percent,
    ),
  );
  assert.equal(view.stage, "audio");
  assert.deepEqual(view.track, { current: 2, total: 2 });
  // Once track 1 finished with downloaded_bytes and track 2 supplies Content-Length, total is exact.
  assert.equal(view.percent, 87.5);
});

test("unplanned multi-track clears first-track percent instead of latching at 99%", () => {
  const tracker = createProgressTracker();
  let view = baseView();

  assert.equal(tracker.setTracks("[]"), null);

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine(
      "99.0%|5 MiB/s|00:00|downloading|137|avc1|none|990|1000|NA",
      view.percent,
    ),
  );
  assert.equal(view.percent, 99);
  assert.equal(view.stage, "video");

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine("100%|5 MiB/s|NA|finished|137|avc1|none|1000|1000|NA", view.percent),
  );
  assert.equal(view.stage, "processing");
  assert.equal(view.percent, null);

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine(
      "25.0%|2 MiB/s|00:03|downloading|140|none|mp4a|100|400|NA",
      view.percent,
    ),
  );
  assert.equal(view.stage, "audio");
  assert.equal(view.percent, null);
  assert.equal(view.speed, "2 MiB/s");
  assert.equal(view.eta, "00:03");
});

test("single-track exact download never reaches 100% before postprocess and preserves legacy 3-field format", () => {
  const tracker = createProgressTracker();
  let view = baseView();

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine(
      "100%|6 MiB/s|00:00|downloading|18|avc1|mp4a|1000|1000|NA",
      view.percent,
    ),
  );
  assert.equal(view.percent, 99);
  assert.equal(view.stage, "downloading");

  view = applyProgressPatch(
    view,
    tracker.onDownloadLine("100%|6 MiB/s|NA|finished|18|avc1|mp4a|1000|1000|NA", view.percent),
  );
  assert.equal(view.percent, null);
  assert.equal(view.stage, "processing");

  const legacy = createProgressTracker();
  const patch = legacy.onDownloadLine("42%|4 MiB/s|00:01", null);
  assert.deepEqual(patch, { percent: 42, speed: "4 MiB/s", eta: "00:01" });
});
