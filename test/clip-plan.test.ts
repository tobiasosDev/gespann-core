import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Clip, editFilter, type Frames, firstShown, isEmpty, type Marks, planClips, readFootage, type Scan, saved, viewFilter } from "../src/verify/clip-plan.ts";
import { FOOTAGE, type FootageEvent } from "../src/verify/footage.ts";
import { writeProgress } from "../src/verify/timings.ts";

const W = 320, H = 180, FPS = 5;
type Paint = (f: Uint8Array, t: number) => void;

const box = (f: Uint8Array, x: number, y: number, w: number, h: number, level: number) => {
  for (let r = y; r < y + h; r++) f.fill(level, r * W + x, r * W + x + w);
};
/** A page of the app: lines of text that differ from page to page. */
const page = (n: number): Paint => (f) => {
  box(f, 0, 0, W, 20, 200);
  for (let i = 0; i < 8; i++) box(f, 20 + n * 9, 50 + i * 12, 90 + ((i * 37 + n * 53) % 120), 5, 40);
};
const desktop: Paint = (f) => box(f, 120, 165, 80, 10, 20);
const blank: Paint = (f) => box(f, 0, 0, W, 20, 200);

/** A recording from what is on the screen from each time on. */
function recording(scenes: [from: number, paint: Paint][]): Scan {
  return (from, to): Frames => ({
    from, width: W, height: H, count: Math.floor((to - from) * FPS + 1e-6),
    at: (i) => {
      const t = from + i / FPS;
      const f = new Uint8Array(W * H).fill(250);
      scenes.filter(([s]) => s <= t + 1e-6).at(-1)?.[1](f, t);
      return f;
    },
  });
}

const events = (...list: FootageEvent[]) => readFootage(list.map((e) => JSON.stringify(e)).join("\n"), 0);
const check = (expect: string, start: number, end: number, more: object = {}): FootageEvent => ({ kind: "check", expect, focus: true, start: start * 1000, end: end * 1000, ...more });
const at = (kind: "browser" | "page" | "closed", t: number, more: object = {}) => ({ kind, at: t * 1000, ...more }) as FootageEvent;
const none: Marks = { focus: null, blocked: new Set() };
const change: Clip = { name: "change.mp4", pick: "change", start: 5, length: 40 };
const near = (a: number | undefined, b: number, within: number, what: string) => assert.ok(a !== undefined && Math.abs(a - b) <= within, `${what}: ${a}, not ${b}`);

test("the clip starts on the app's first page and ends before the desktop comes back", () => {
  const scan = recording([[0, desktop], [10, blank], [13, page(1)], [16, page(2)], [18, desktop]]);
  const footage = events(at("browser", 9.5), check("opens", 10.2, 17.5), at("page", 13.4), at("closed", 17.9));
  const [plan] = planClips([change], footage, none, 40, 0.2, scan, true);
  near(plan?.start, 13, 0.3, "start");
  near(plan!.start + plan!.length, 18, 0.3, "end");
  assert.ok(plan!.start >= 13, "not one frame of the empty tab");
  assert.ok(plan!.start + plan!.length <= 18, "nor of the desktop");
});

test("a check repeated where nobody sees it is shown from the time before", () => {
  const scan = recording([[0, desktop], [10, page(1)], [12, page(2)], [14, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("opens", 10.5, 13.5), at("closed", 14), check("opens", 30, 34), at("browser", 36, { hidden: true }), at("page", 37), check("opens", 37, 39), at("closed", 39));
  const [plan] = planClips([change], footage, none, 40, 0.2, scan, true);
  assert.ok(plan!.start >= 10 && plan!.start + plan!.length <= 14.1, JSON.stringify(plan));
});

test("a check repeated on the screen is shown from its last time only", () => {
  const scan = recording([[0, desktop], [10, page(1)], [20, page(2)], [22, page(3)], [25, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("opens", 11, 13), check("opens", 20.5, 24), at("closed", 25));
  const [plan] = planClips([change], footage, none, 40, 0.2, scan, true);
  assert.ok(plan!.start >= 19.5, JSON.stringify(plan));
});

test("waiting is cut, also behind a countdown, and every change stays", () => {
  const countdown: Paint = (f, t) => { page(2)(f, t); box(f, 260, 60, 12, 8, Math.floor(t) % 2 ? 30 : 220); };
  const ticked: Paint = (f, t) => { page(2)(f, t); box(f, 200, 60, 3, 3, 30); };
  const scan = recording([[0, desktop], [10, page(1)], [20, countdown], [50, ticked], [60, page(3)], [63, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("waits", 11, 62), at("closed", 63));
  const [plan] = planClips([change], footage, none, 70, 0.2, scan, true);
  const kept = plan!.length - plan!.gaps.reduce((s, [a, b]) => s + b - a, 0);
  assert.ok(kept < 22, `${kept} s of 51 stay`);
  const shows = (t: number) => t >= plan!.start && t <= plan!.start + plan!.length && !plan!.gaps.some(([a, b]) => t - plan!.start > a && t - plan!.start < b);
  for (const t of [20, 20.5, 50, 50.5, 60, 60.5]) assert.ok(shows(t), `${t} s is in the clip: ${JSON.stringify(plan)}`);
  for (const t of [16, 35, 56]) assert.ok(!shows(t), `${t} s is not`);
});

test("without noted times the given window is searched, and the browser's new tab left out", () => {
  const scan = recording([[0, page(9)], [12, blank], [14, page(1)], [17, page(9)]]);
  const [plan] = planClips([{ ...change, start: 8, length: 20 }], { browsers: [], checks: [] }, none, 40, 1, scan, true);
  assert.ok(plan!.start >= 14 && plan!.start + plan!.length <= 17.1, JSON.stringify(plan));
  // The simulator shows the app from the first frame: that screen is not an idle one.
  const [ios] = planClips([{ ...change, start: 0, length: 10 }], { browsers: [], checks: [] }, none, 40, 1, scan, false);
  assert.ok(ios!.length > 1);
});

test("a clip of which the recording shows nothing keeps its window", () => {
  const scan = recording([[0, desktop]]);
  assert.deepEqual(planClips([change], events(check("curl", 10, 12)), none, 40, 0.2, scan, true), []);
});

test("each flag state is cut from its own checks, the change from those marked focus last", () => {
  const scan = recording([[0, desktop], [10, page(1)], [20, page(2)], [30, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("old", 11, 13, { state: "off" }), check("new", 20.5, 23, { state: "on", focus: false }), at("closed", 30));
  const clips: Clip[] = [change, { ...change, name: "change-flag-off.mp4", pick: "off" }, { ...change, name: "change-flag-on.mp4", pick: "on" }];
  const plans = planClips(clips, footage, { focus: new Set(["on\nnew"]), blocked: new Set() }, 40, 0.2, scan, true);
  assert.deepEqual(plans.map((p) => p.name), clips.map((c) => c.name));
  assert.ok(plans[0]!.start > 19 && plans[2]!.start > 19 && plans[1]!.start < 12);
});

test("the whole test starts on the app's first page", () => {
  const scan = recording([[0, desktop], [10, blank], [13, page(1)], [30, page(2)]]);
  near(firstShown(events(at("browser", 9.5), at("page", 13.4)), 60, 0.2, scan, true) ?? undefined, 13, 0.3, "with the browser's times");
  near(firstShown({ browsers: [], checks: [] }, 60, 1, scan, true) ?? undefined, 13, 0.3, "from the picture alone");
  assert.equal(firstShown({ browsers: [], checks: [] }, 60, 1, recording([[0, page(1)]]), false), null, "already on the app");
});

test("the clip leaves out the check that follows, and holds the result it hides", () => {
  const scan = recording([[0, desktop], [10, page(1)], [13, page(2)], [13.6, page(3)], [18, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("refund", 11, 13.6), check("next", 13.6, 16, { focus: false }), at("closed", 18));
  const [plan] = planClips([change], footage, none, 40, 0.2, scan, true);
  assert.ok(plan!.start + plan!.length <= 13.8, JSON.stringify(plan));
  assert.equal(plan!.holds.length, 1);
  near(13.6 - 13 + plan!.holds[0]!.seconds, 1.5, 0.3, "the result stays");
});

/** Little on a white page: one short line of text, or a sign-in form. */
const lean = (words: number): Paint => (f) => { box(f, 0, 0, W, 20, 200); for (let i = 0; i < words; i++) for (let k = 0; k < 8; k++) box(f, 20 + i * 24 + k * 2, 60, 1, 4, 60); };

test("a page with little on it is not an empty tab, a browser window on the desktop is", () => {
  const at = (paint: Paint) => { const f = new Uint8Array(W * H).fill(250); paint(f, 0); return f; };
  assert.equal(isEmpty(at(blank), W, H), true);
  assert.equal(isEmpty(at((f) => { blank(f, 0); box(f, 0, 20, 240, 130, 235); box(f, 240, 20, 1, 130, 90); box(f, 120, 90, 2, 4, 0); }), W, H), true, "the window's edges and the mouse pointer");
  assert.equal(isEmpty(at(lean(2)), W, H), false);
});

test("a lean first page starts the clip, not the empty tab before it", () => {
  const scan = recording([[0, desktop], [10, blank], [12, lean(2)], [16, desktop]]);
  const footage = events(at("browser", 9.5), check("signs in", 9.8, 15), at("page", 12.4), at("closed", 16));
  near(planClips([change], footage, none, 40, 0.2, scan, true)[0]?.start, 12, 0.3, "the clip");
  near(firstShown(footage, 40, 0.2, scan, true) ?? undefined, 12, 0.3, "the whole test");
});

test("the page before a check's first click stays, also when the clock is off by a second", () => {
  const scan = recording([[0, desktop], [10, page(1)], [10.8, page(2)], [14, page(3)], [18, desktop]]);
  const footage = events(at("browser", 9), at("page", 10.4), check("opens the dialog", 10.4, 13), check("next", 14, 17), at("closed", 18));
  for (const slack of [0.2, 1.2]) {
    const [plan] = planClips([change], footage, none, 40, slack, scan, true);
    assert.ok(plan!.start < 10.5, `slack ${slack}: ${plan!.start}`);
  }
});

test("a page with little text stays without the browser's times", () => {
  const scan = recording([[0, desktop], [5, page(1)], [13, lean(3)], [18, desktop]]);
  const [plan] = planClips([change], events(check("shows the empty state", 9, 17)), none, 40, 0.2, scan, true);
  assert.ok(plan!.start + plan!.length > 14, JSON.stringify(plan));
});

test("a check that takes no time is shown, and its latest time wins", () => {
  const scan = recording([[0, desktop], [10, page(1)], [15, page(2)], [30, page(3)], [40, desktop]]);
  const browser = [at("browser", 8), at("page", 10)];
  const [quick] = planClips([change], events(...browser, check("before", 14, 16, { focus: false }), check("names the order", 16, 16), check("after", 16, 20, { focus: false }), at("closed", 40)), none, 50, 0.2, scan, true);
  assert.ok(quick!.start >= 15 && quick!.start <= 16, JSON.stringify(quick));
  const [again] = planClips([change], events(...browser, check("passes", 11, 13), check("before", 28, 33, { focus: false }), check("passes", 33, 33.1), check("after", 33.1, 36, { focus: false }), at("closed", 40)), none, 50, 0.2, scan, true);
  assert.ok(again!.start > 30, JSON.stringify(again));
});

test("a blocked check stays out of its flag state's clip", () => {
  const scan = recording([[0, desktop], [10, page(1)], [20, page(2)], [30, desktop]]);
  const footage = events(at("browser", 8), at("page", 10), check("cannot switch", 11, 14, { state: "on" }), check("new", 20.5, 23, { state: "on" }), at("closed", 30));
  const [plan] = planClips([{ ...change, name: "change-flag-on.mp4", pick: "on" }], footage, { focus: null, blocked: new Set(["on\ncannot switch"]) }, 40, 0.2, scan, true);
  assert.ok(plan!.start > 19, JSON.stringify(plan));
});

test("checks run at the same time hold their picture once", () => {
  const scan = recording([[0, desktop], [10, page(1)], [18.6, page(2)], [30, desktop]]);
  const footage = (n: number) => events(at("browser", 8), at("page", 10), ...Array.from({ length: n }, (_, i) => check(`size ${i}`, 12, 19)), check("next", 19, 20, { focus: false }), at("closed", 30));
  const [one, four] = [1, 4].map((n) => planClips([change], footage(n), none, 40, 0.2, scan, true)[0]);
  assert.equal(one!.holds.length, 1);
  assert.deepEqual({ ...four, chapters: [] }, { ...one, chapters: [] });
  assert.deepEqual(four!.chapters.map((c) => c.at), [0, 0, 0, 0]);
});

test("another screen between two moments is never bridged, nor one that closed before the check", () => {
  const scan = recording([[0, desktop], [5, page(9)], [10, desktop], [10.4, blank], [11, page(1)], [13, blank], [13.4, page(2)], [17, desktop], [17.4, page(8)]]);
  const [plan] = planClips([change], events(check("opens twice", 10.2, 17)), none, 40, 0.2, scan, true);
  assert.ok(plan!.start >= 11, `the page before the check stays out: ${JSON.stringify(plan)}`);
  assert.ok(plan!.gaps.some(([a, b]) => plan!.start + a <= 13 && plan!.start + b >= 13.4), `the empty tab is cut: ${JSON.stringify(plan)}`);
  assert.ok(plan!.start + plan!.length <= 17, JSON.stringify(plan));
});

test("each check of the change has its place in the finished clip", () => {
  const scan = recording([[0, desktop], [10, page(1)], [30, page(2)], [36, page(3)], [40, desktop]]);
  const footage = events(at("browser", 9), at("page", 10), { ...check("Lists the orders", 11, 20), id: "a" } as FootageEvent, check("refunds one", 30, 35), check("smoke", 35, 38, { focus: false }), at("closed", 40));
  const [plan] = planClips([change], footage, none, 60, 0.2, scan, true);
  assert.deepEqual(plan!.chapters.map((c) => [c.id, c.expect]), [["a", "Lists the orders"], [undefined, "refunds one"]]);
  assert.equal(plan!.chapters[0]!.at, 0);
  // The second starts where the first one's part ends, not 19 s later as in the recording.
  const first = plan!.gaps[0]![0] + plan!.holds.filter((h) => h.at <= plan!.gaps[0]![0]).reduce((s, h) => s + h.seconds, 0);
  near(plan!.chapters[1]!.at, first, 0.01, "the second");
});

test("a page that stands still is shown long enough to read", () => {
  const scan = recording([[0, desktop], [10, page(1)], [18, desktop]]);
  const [plan] = planClips([change], events(check("shows it", 9.8, 18)), none, 40, 0.2, scan, true);
  assert.ok(plan!.length >= 1.9, JSON.stringify(plan));
});

test("without noted times, the seconds the orchestrator adds around a check are not searched", () => {
  const scan = recording([[0, page(7)], [9.5, desktop], [11, page(1)], [16, desktop], [17.6, page(2)]]);
  // Seen running at 12 s and passed at 16.5 s: 12 less 4 and a poll of 2 s, 16.5 plus 3 s.
  const [plan] = planClips([{ name: "change-flag-off.mp4", pick: "off", start: 6, length: 13.5 }], { browsers: [], checks: [] }, none, 40, 0.2, scan, true);
  assert.ok(plan!.start >= 10.9 && plan!.start + plan!.length <= 16.1, JSON.stringify(plan));
});

test("the first page is found when the tester starts late", () => {
  const scan = recording([[0, desktop], [396, blank], [400, page(1)]]);
  near(firstShown(events(at("browser", 395), at("page", 400.3)), 430, 0.2, scan, true) ?? undefined, 400, 0.3, "start");
});

test("the filters drop the gaps, close them up and hold a picture", () => {
  assert.equal(editFilter({ gaps: [], holds: [] }), "");
  const plan = { gaps: [[3, 8], [10, 11.5]] as [number, number][], holds: [{ at: 8, seconds: 1 }] };
  assert.equal(editFilter(plan), "select='not(gte(t,3.000)*lt(t,8.000)+gte(t,10.000)*lt(t,11.500))',setpts='PTS+(0-5.000*gte(PTS*TB,8.000)-1.500*gte(PTS*TB,11.500)+1.000*gte(PTS*TB,8.000))/TB',");
  assert.equal(saved(plan), 5.5);
});

test("every time a check ran is noted, not only the last", (t) => {
  const work = mkdtempSync(join(tmpdir(), "gespann-footage-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const save = (result: string | null, when: number) => writeProgress(work, JSON.stringify({ checks: [{ expect: "opens", focus: true, result }] }), when);
  for (const [result, when] of [[null, 1000], ["running", 2000], ["fail", 3000], ["fail", 3000], ["fail", 3500], ["running", 8000], ["pass", 9000]] as const) save(result, when);
  writeFileSync(join(work, FOOTAGE), `${readFileSync(join(work, FOOTAGE), "utf8")}not json\n`);
  assert.deepEqual(readFootage(readFileSync(join(work, FOOTAGE), "utf8"), 0).checks, [{ expect: "opens", focus: true, times: [[2, 3], [8, 9]] }]);
});

test("a check never set running, and one reworded, are noted too", (t) => {
  const work = mkdtempSync(join(tmpdir(), "gespann-footage-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const save = (when: number, a: [string, string | null], b: string | null) => writeProgress(work, JSON.stringify({ checks: [{ id: "a", expect: a[0], result: a[1] }, { id: "b", expect: "B", result: b }] }), when);
  save(1000, ["A", null], null);
  save(2000, ["A", "running"], null);
  save(4000, ["A, reworded", "pass"], null);
  save(9000, ["A, reworded", "pass"], "pass");
  assert.deepEqual(readFootage(readFileSync(join(work, FOOTAGE), "utf8"), 0).checks.map((c) => [c.id, c.times]), [["a", [[2, 4]]], ["b", [[4, 9]]]]);
});

test("the command plans a recording whose recorder writes a frame only on a change", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "requires ffmpeg" }, (t) => {
  const work = mkdtempSync(join(tmpdir(), "gespann-plan-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const raw = join(work, "raw.mp4");
  // Black, then a picture, then its negative; four frames in 30 s.
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=10:d=30", "-vf",
    "drawbox=c=black:t=fill:enable='lt(t,8)',negate=enable='gte(t,20)',select='eq(n,0)+eq(n,80)+eq(n,200)+eq(n,299)'", "-fps_mode", "vfr", "-pix_fmt", "yuv420p", raw], { timeout: 60_000 });
  writeFileSync(join(work, "start"), "1000");
  writeFileSync(join(work, FOOTAGE), JSON.stringify({ kind: "check", expect: "switches", focus: true, start: 1_018_000, end: 1_022_000 }));
  const planFile = join(work, "plan");
  const run = spawnSync(process.execPath, ["src/bin.ts", "clip-plan", work, raw, join(work, "start"), planFile, "30", "640", "360", "change.mp4:change:12:13", "--whole"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const lines = readFileSync(planFile, "utf8").trim().split("\n").map((l) => l.split(" "));
  assert.deepEqual(lines.map((l) => l[0]), ["change.mp4", "chapter", "recording.mp4"], run.stderr);
  assert.equal(lines[1]!.slice(2).join(" "), '{"expect":"switches"}');
  const [start, length] = [Number(lines[0]![1]), Number(lines[0]![2])];
  assert.ok(start < 20 && start + length > 20.5, `the change at 20 s is in the clip: ${lines[0]!.join(" ")}`);
  near(Number(lines[2]![1]), 8, 0.4, "the whole test starts with the first picture");
});

/** A desktop in green with the app's page in red on it, then in blue at a phone's size. */
test("the videos show the app's page alone, also after it changes its size", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "requires ffmpeg" }, () => {
  const screen = { w: 640, h: 360 };
  const view = (t: number, w: number, h: number): FootageEvent => ({ kind: "view", at: t * 1000, since: (t - 0.3) * 1000, x: 20, y: 40, w, h, screen });
  const { views } = events(at("browser", 1), view(2, 480, 300), at("page", 2.5), view(6, 100, 200), at("closed", 9));
  const shot = (parts: [number, number][], from: number, seek = 0) => {
    const v = viewFilter(views!, parts, 0.2, 640, 360)!;
    const rgb = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=0x00ff00:s=640x360:r=10:d=12", "-vf",
      `drawbox=20:40:480:300:red:fill:enable='lt(t,6)',drawbox=20:40:100:200:blue:fill:enable='gte(t,6)',format=yuv444p,trim=start=${seek},${v.filters},trim=start=${from},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "-"]);
    assert.equal(rgb.length, v.w * v.h * 3);
    const px = (x: number, y: number) => [...rgb.subarray((y * v.w + x) * 3, (y * v.w + x) * 3 + 3)].map((c) => (c > 128 ? 1 : 0)).join("");
    return { size: [v.w, v.h], px };
  };
  const wide = shot([[3, 8]], 4);
  assert.deepEqual(wide.size, [480, 300]);
  assert.deepEqual([wide.px(4, 4), wide.px(475, 295)], ["100", "100"], "no desktop at the edges");
  // The page changes its size at 6 s; until 6.2 s nobody can tell which it has.
  assert.deepEqual([shot([[3, 8]], 6.1).px(4, 4), shot([[3, 8]], 6.1).px(240, 150)], ["000", "001"], "the next picture is the whole phone");
  const phone = shot([[3, 8]], 7);
  assert.deepEqual([phone.px(240, 150), phone.px(10, 150), phone.px(470, 150)], ["001", "000", "000"], "the phone's page stands in the middle");
  const opening = shot([[6, 8]], 0, 6);
  assert.deepEqual([opening.size, opening.px(4, 4), opening.px(240, 150)], [[480, 300], "000", "001"], "a clip that starts right then opens with it too");
  assert.deepEqual(shot([[6.5, 8]], 7).size, [100, 200], "a clip of the phone alone has its size");
  assert.equal(viewFilter(views!, [[11, 12]], 0.2, 640, 360), null, "no page is known there");
});
