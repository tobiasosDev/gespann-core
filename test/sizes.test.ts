import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { sizeVideoNotices } from "../src/server/size-video-notices.ts";
import { MARKER, mirrorPage, parseLayout, startMirror } from "../src/verify/mirror.ts";
import { cropsOf, findMarker, sizeFile, sizeOfFile, streamSize } from "../src/verify/sizes.ts";
import { judge } from "../src/verify/verdict.ts";
import { viewportsOf } from "../src/verify/viewports.ts";

test("a cut-out is named after its screenshot or video and its size", () => {
  assert.equal(sizeFile("checkout.png", "phone-s"), "checkout.size-phone-s.png");
  assert.equal(sizeFile("change.mp4", "desktop-l"), "change.size-desktop-l.mp4");
  assert.deepEqual(sizeOfFile("checkout.size-phone-s.png"), { from: "checkout.png", id: "phone-s" });
  assert.equal(sizeOfFile("checkout.png"), null);
});

test("the mirror's marker is found on the screen, and each frame is placed from it", () => {
  const [w, h] = [200, 120];
  const rgb = new Uint8Array(w * h * 3).fill(30);
  // A pixel like the marker's first one alone is not the marker.
  rgb.set(MARKER[0] as readonly number[], (5 * w + 5) * 3);
  assert.equal(findMarker(rgb, w, h), null);
  MARKER.forEach((c, k) => rgb.set(c, (40 * w + 10 + k) * 3));
  // Compression or colour handling may move a channel by a step or two.
  rgb[(40 * w + 11) * 3] = 3;
  const at = findMarker(rgb, w, h);
  assert.deepEqual(at, { x: 10, y: 40 });

  const layout = { dpr: 1, frames: [{ id: "phone-s", x: 16, y: 136, w: 37.5, h: 66.7 }, { id: "desktop", x: 60, y: 10, w: 144, h: 90 }, { id: "tablet", x: 300, y: 0, w: 76, h: 100 }, { id: "left", x: -20, y: 0, w: 30, h: 20 }, { id: "fit", x: 60, y: 10, w: 130, h: 70 }] };
  // Frames off the screen or clipped at either edge do not supply per-size proof.
  assert.deepEqual(cropsOf(layout, at as { x: number; y: number }, { w, h }), [{ id: "fit", x: 70, y: 50, w: 130, h: 70 }]);
  assert.deepEqual(cropsOf({ ...layout, dpr: 2, frames: [{ id: "phone-s", x: 5, y: 5, w: 20, h: 20 }] }, { x: 0, y: 0 }, { w, h }), [{ id: "phone-s", x: 10, y: 10, w: 40, h: 40 }], "device pixels at a zoom of 2");
});

test("the screen's size is read from ffmpeg's log", () => {
  assert.deepEqual(streamSize("Input #0, x11grab, from ':9':\n  Stream #0:0: Video: rawvideo (BGR[0] / 0x524742), bgr0, 2667x1296, 1658787 kb/s, 29.97 fps"), { w: 2667, h: 1296 });
  assert.equal(streamSize("nothing"), null);
});

test("the mirror page carries the marker and reports its frames; the proxy keeps the latest layout", async () => {
  const page = mirrorPage({ viewports: viewportsOf("phone-s,desktop"), path: "/", note: "/n", report: "/__gespann/layout" });
  for (const [r, g, b] of MARKER) assert.ok(page.includes(`background:rgb(${r},${g},${b})`));
  assert.match(page, /"report":"\/__gespann\/layout"/);
  assert.match(page, /getBoundingClientRect/);

  assert.equal(parseLayout('{"dpr":1,"frames":[{"id":"../x","x":0,"y":0,"w":1,"h":1}]}'), null, "an id that could leave the directory");
  assert.equal(parseLayout('{"dpr":1,"frames":[{"id":"phone-s","x":"0","y":0,"w":1,"h":1}]}'), null);
  assert.equal(parseLayout("{"), null);

  const layout = join(realpathSync(mkdtempSync(join(tmpdir(), "gespann-sizes-"))), "layout.json");
  const m = await startMirror({ target: "http://127.0.0.1:9", viewports: viewportsOf("phone-s,desktop"), layout });
  try {
    const at = new URL(m.url).origin;
    const sent = { dpr: 1, frames: [{ id: "phone-s", x: 16, y: 136, w: 375, h: 667 }, { id: "desktop", x: 407, y: 136, w: 1440, h: 900 }] };
    assert.equal((await fetch(`${at}/__gespann/layout`, { method: "POST", body: JSON.stringify(sent) })).status, 204);
    assert.deepEqual(JSON.parse(readFileSync(layout, "utf8")), sent);
    await fetch(`${at}/__gespann/layout`, { method: "POST", body: "not json" });
    assert.deepEqual(JSON.parse(readFileSync(layout, "utf8")), sent, "a broken report keeps the last layout");
  } finally {
    await m.close();
  }
});

test("the PR comment shows each screenshot of the mirror cut to its sizes, and links each size's video", () => {
  const verdict = { verdict: "PASS", summary: "Works at every size.", checks: [{ expect: "Order a plan", observed: "ordered", result: "pass", proof: ["order.png"] }, { expect: "Sign in", observed: "in", result: "pass", proof: ["login.png"] }], proof: ["order.png", "login.png"] };
  const j = judge(JSON.stringify(verdict), () => true);
  const files = ["change.mp4", "change.size-phone-s.mp4", "change.size-desktop.mp4", "recording.mp4", "order.png", "order.size-phone-s.png", "order.size-desktop.png", "login.png"];
  const body = renderComment({ outcome: j.outcome, judged: j, files, fileUrl: (f) => `/p/${f}`, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /<a href="\/p\/change\.mp4"><picture>/);
  assert.match(body, /\*\*More videos:\*\* \[whole test\]\(\/p\/recording\.mp4\)/, "the whole test is the recording, not a cut-out");
  assert.match(body, /\*\*Each screen size on its own:\*\* \[Small phone\]\(\/p\/change\.size-phone-s\.mp4\) · \[Desktop\]\(\/p\/change\.size-desktop\.mp4\)/);
  assert.match(body, /<summary>1 screenshot at 2 screen sizes, each size on its own/);
  assert.match(body, /<b>Order a plan<\/b> · <a href="\/p\/order\.png">all sizes<\/a>/);
  // Same height for both: the phone gets the narrow share of the row.
  assert.match(body, /<td width="26%" valign="top"><a href="\/p\/order\.size-phone-s\.png">.*<sub>Small phone 375x667<\/sub><\/td><td width="74%" valign="top"><a href="\/p\/order\.size-desktop\.png">/);
  assert.match(body, /<summary>1 other screenshot<\/summary>/);
  assert.doesNotMatch(body, /<img src="\/p\/order\.png"/, "the screenshot with every size is linked, not shown again");
});


test("the PR comment explains size videos that used the overview or could not be saved", () => {
  const files = ["change.mp4", "change.size-phone-s.mp4"];
  const log = [
    "12:34:56 size video phone-s expected",
    "12:34:56 size video laptop expected",
    "12:34:56 size video desktop-l expected",
    "12:34:57 size video change.size-phone-s.mp4 overview",
    "12:34:57 size video change.size-desktop-l.mp4 encode-failed",
  ].join("\n");
  const notices = sizeVideoNotices(log, files);
  assert.deepEqual(notices, [
    "Small phone: The video shows the full screen where the pane could not be cropped.",
    "Laptop: The video could not be saved with the run.",
    "Large desktop: FFmpeg could not encode the video.",
  ]);
  const body = renderComment({
    outcome: "FAIL", judged: null, files, fileUrl: (f) => `/p/${f}`,
    runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main", sizeVideoNotices: notices,
  });
  assert.match(body, /\[Small phone\]\(\/p\/change.size-phone-s.mp4\)/);
  for (const notice of notices) assert.ok(body.includes(notice));
});
