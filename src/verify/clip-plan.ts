import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOOTAGE, type FootageEvent } from "./footage.ts";
import { type Crop, cropFilters, epochBounds, type Segment } from "./mirror-video.ts";

/**
 * Plans the clips of a run from what the recording shows, not from the check times alone. A clip keeps the
 * moments where the app is on the screen and something happens. It leaves out the empty desktop, a browser
 * that still shows about:blank or its new-tab page, and the time a page stands still.
 *
 * A check can run more than once, and the last time is not always on the screen (a `curl`, a headless
 * browser). The clip then shows the last time that was.
 */

/** Frames a second the plan looks at, and their width. A checkbox on a 1920-pixel screen is still about 6 pixels. */
const FPS = 5;
const WIDTH = 320;
/** Seconds the orchestrator's window adds around the check times it saw (CLIP_LEAD and CLIP_TAIL in verify.rs). */
const WINDOW_LEAD = 4;
const WINDOW_TAIL = 3;
/** Seconds kept before a check starts and after it ends. */
const LEAD = 0.4;
const TAIL = 1;
/** Seconds a still page stays after a change: a new page has more to read than a ticked box. */
const HOLD_PAGE = 2;
const HOLD_DETAIL = 1.2;
/** Seconds a check's last picture stays at least. The browser often moves on at once: the picture is then held. */
const HOLD_RESULT = 1.5;
/** A shorter pause is not worth a cut. */
const MIN_GAP = 0.8;
/** The app must be on the screen this long for a check's time to count as shown. */
const MIN_SHOWN = 0.6;
/** Grey levels a pixel must move to count as changed: more than the encoder's noise. */
const LEVELS = 12;
/** Changed pixels that count as something happening. */
const DETAIL = 5;
/** Shares of the screen: a new page, an animation or video worth showing, and two views of the same idle screen. */
const PAGE = 0.005;
const ANIMATION = 0.015;
const SAME = 0.0015;
/** A part of the screen that changed this often in the seconds before and after is a caret, a spinner or a countdown. */
const TICKS = 3;
const TICK_SECONDS = 8;
const CELL = 16;
/** ffmpeg evaluates every cut for every frame. */
const MAX_GAPS = 60;
const BUDGET_MS = 90_000;
/** Seconds kept clear of a page's change of size at most: a recorder's clock is hardly further off. */
const MAX_MARGIN = 0.6;
/** How far into a recording its first page is looked for. */
const START_SCAN = 300;

export type Range = [from: number, to: number];
export interface Clip {
  name: string;
  /** `change`: the focus checks. `off`, `on`: the checks of that flag state. */
  pick: "change" | "off" | "on";
  /** The window from the check times, used when the footage names none. */
  start: number;
  length: number;
}
/** `gaps` and `holds` count from the clip's start. A hold keeps the picture before `at` for `seconds` more. */
export interface ClipPlan { name: string; start: number; length: number; gaps: Range[]; holds: Hold[]; chapters: Chapter[] }
/** Where a check starts in the finished clip, in seconds without the intro. */
export interface Chapter { id?: string; expect: string; at: number }
export interface Hold { at: number; seconds: number }

/** Grey frames, `FPS` a second, the first at `from` seconds of the recording. */
export interface Frames { from: number; width: number; height: number; count: number; at(i: number): Uint8Array }
export type Scan = (from: number, to: number) => Frames;

interface Browser { opened: number; page?: number; closed?: number; hidden: boolean }
interface Checked { id?: string; expect: string; state?: string; focus: boolean; times: Range[] }
/** The app's page on the screen, in shares of its width and height. */
export interface View { since?: number; from: number; to: number; x: number; y: number; w: number; h: number }
interface Footage { browsers: Browser[]; checks: Checked[]; views?: View[] }

/** A check by its ID, which it keeps when the tester rewords it. */
const keyOf = (c: { id?: string; expect: string; state?: string }) => `${c.state ?? ""}\n${c.id ?? c.expect}`;

/** The events as seconds of the recording, whose first frame was at `epoch` (ms). */
export function readFootage(raw: string, epoch: number): Footage {
  const browsers: Browser[] = [];
  const views: View[] = [];
  const checks = new Map<string, Checked>();
  const secs = (ms: number) => (ms - epoch) / 1000;
  for (const line of raw.split("\n")) {
    let e: FootageEvent;
    try {
      e = JSON.parse(line) as FootageEvent;
    } catch {
      continue;
    }
    const last = browsers.at(-1);
    const view = views.at(-1);
    if (view?.to === Infinity && (e.kind === "browser" || e.kind === "view" || e.kind === "closed")) view.to = secs(e.at);
    if (e.kind === "view") {
      const { w, h } = e.screen;
      views.push({ ...(e.since === undefined ? {} : { since: secs(e.since) }), from: secs(e.at), to: Infinity, x: e.x / w, y: e.y / h, w: e.w / w, h: e.h / h });
    } else if (e.kind === "browser") browsers.push({ opened: secs(e.at), hidden: e.hidden === true });
    else if (e.kind === "page" && last) last.page ??= secs(e.at);
    else if (e.kind === "closed" && last) last.closed ??= secs(e.at);
    else if (e.kind === "check" && typeof e.expect === "string" && Number.isFinite(e.start) && e.end >= e.start) {
      const c = checks.get(keyOf(e)) ?? { ...(e.id ? { id: e.id } : {}), expect: e.expect, ...(e.state ? { state: e.state } : {}), focus: false, times: [] };
      c.focus = e.focus === true;
      c.expect = e.expect;
      c.times.push([secs(e.start), secs(e.end)]);
      checks.set(keyOf(e), c);
    }
  }
  return { browsers, checks: [...checks.values()], views };
}

function changed(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > LEVELS) n++;
  return n;
}

/**
 * An empty page: between the browser's bars and the desktop's dock nothing but plain areas. Long straight
 * edges are the browser window on the desktop. The mouse pointer has about 20 edge pixels, one short line of
 * text more than 50.
 */
export function isEmpty(f: Uint8Array, width: number, height: number): boolean {
  const top = Math.round(height * 0.18), bottom = Math.round(height * 0.86);
  const left = 2, right = width - 3;
  const edges: number[] = [];
  const rows = new Uint16Array(height), columns = new Uint16Array(width);
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const p = y * width + x;
      const down = Math.abs(f[p]! - f[p + width]!) > 6, along = Math.abs(f[p]! - f[p + 1]!) > 6;
      if (!down && !along) continue;
      edges.push(p);
      if (down) rows[y]!++;
      if (along) columns[x]!++;
    }
  }
  const straight = (p: number) => rows[Math.floor(p / width)]! > (right - left) * 0.4 || columns[p % width]! > (bottom - top) * 0.4;
  return edges.filter((p) => !straight(p)).length < (bottom - top) * width * 0.0008;
}

/** Whether something happens in each frame, compared with the one before: `page`, `detail` or nothing. */
export function activity(frames: Frames): ("page" | "detail" | null)[] {
  const { count, width, height } = frames;
  const size = width * height;
  const across = Math.ceil(width / CELL);
  const cells = across * Math.ceil(height / CELL);
  // Changed pixels per cell of the screen, for each frame.
  const moved: { cell: number; n: number }[][] = [[]];
  for (let i = 1; i < count; i++) {
    const a = frames.at(i - 1), b = frames.at(i);
    const per = new Uint16Array(cells);
    for (let y = 0, p = 0; y < height; y++) {
      const row = Math.floor(y / CELL) * across;
      for (let x = 0; x < width; x++, p++) if (Math.abs(a[p]! - b[p]!) > LEVELS) per[row + Math.floor(x / CELL)]!++;
    }
    const list: { cell: number; n: number }[] = [];
    per.forEach((n, cell) => { if (n) list.push({ cell, n }); });
    moved.push(list);
  }
  const reach = TICK_SECONDS * FPS;
  const before = new Uint16Array(cells), after = new Uint16Array(cells);
  const add = (list: { cell: number }[] | undefined, to: Uint16Array, by: number) => list?.forEach(({ cell }) => { to[cell]! += by; });
  for (let i = 1; i <= reach; i++) add(moved[i], after, 1);
  return moved.map((list, i) => {
    if (i > 0) {
      // `after` covers the frames i+1 to i+reach, `before` i-reach to i-1.
      add(list, after, -1);
      add(moved[i + reach], after, 1);
      add(moved[i - 1], before, 1);
      add(moved[i - 1 - reach], before, -1);
    }
    let all = 0, real = 0;
    for (const { cell, n } of list) {
      all += n;
      if (before[cell]! < TICKS || after[cell]! < TICKS) real += n;
    }
    if (all >= size * ANIMATION) return "page";
    return real >= Math.max(DETAIL, size * PAGE) ? "page" : real >= DETAIL ? "detail" : null;
  });
}

const merge = (ranges: Range[], within = 0): Range[] => {
  const out: Range[] = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a - last[1] < within) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
};

interface Screen {
  browsers: Browser[];
  /** Screens without the app: before the tester opened a browser, and after it closed one. */
  idle: Uint8Array[];
  /** How far the recording's clock may be off, in seconds. */
  slack: number;
}

/** Which frames show the app. */
function shown(frames: Frames, screen: Screen): boolean[] {
  const { count, width, height, from } = frames;
  const size = width * height;
  const index = (t: number) => Math.round((t - from) * FPS);
  // The browser went with the change of the screen next to the noted time.
  const gone = (t: number) => {
    for (let i = Math.max(1, index(t - screen.slack)); i <= Math.min(count - 1, index(t + 2)); i++) if (changed(frames.at(i - 1), frames.at(i)) >= size * PAGE) return i;
    return index(t);
  };
  const known = new Array<boolean | undefined>(count).fill(undefined);
  const set = (a: number, b: number, value: boolean) => {
    for (let i = Math.max(0, a); i < Math.min(count, b); i++) known[i] = value;
  };
  for (const b of screen.browsers) {
    if (b.hidden) set(index(b.opened), index(b.closed ?? b.opened), false);
    // Until the first page has loaded, the picture tells it from about:blank; afterwards even an empty page is
    // the app's. A browser that never said it closed was killed: what the screen shows then is anyone's guess.
    else if (b.page !== undefined && b.closed !== undefined) {
      const end = gone(b.closed);
      set(index(b.page + screen.slack), end, true);
      // The desktop comes back in a moment, not in the frame the browser closed.
      set(end, end + 1, false);
    }
  }
  return known.map((value, i) => {
    if (value !== undefined) return value;
    const f = frames.at(i);
    return !isEmpty(f, width, height) && !screen.idle.some((idle) => idle.length === f.length && changed(idle, f) <= size * SAME);
  });
}

interface Moments { keep: Range[]; seconds: number; hold: Hold | null }

/**
 * The parts of `frames` worth watching: the app is shown, and something happens or just happened. `check` is
 * the time the check ran. A window that closed before it or opened after it belongs to another check.
 */
export function moments(frames: Frames, screen: Screen, check: Range): Moments {
  const on = shown(frames, screen);
  const runs: { i: number; end: number; from: number; to: number }[] = [];
  for (let i = 0; i < on.length; i++) {
    if (!on[i]) continue;
    let end = i;
    while (end < on.length && on[end]) end++;
    // A sampled frame is up to half a step away from its time: stay clear of the screen next to it.
    const from = frames.from + (i === 0 ? 0 : i + 0.5) / FPS;
    const to = frames.from + (end === on.length ? end : end - 0.5) / FPS;
    if (to > from) runs.push({ i, end, from, to });
    i = end;
  }
  const during = runs.filter((r) => r.to > check[0] && r.from < check[1] + screen.slack);
  const acts = activity(frames);
  const found: Moments = { keep: [], seconds: 0, hold: null };
  for (const { i, end, from, to } of during.length ? during : runs) {
    found.seconds += to - from;
    if (to - from <= 1 / FPS) continue;
    const parts: Range[] = [];
    const part = (a: number, b: number) => parts.push([Math.max(from, a), Math.min(to, b)]);
    part(from, from + HOLD_PAGE);
    let last = from;
    for (let k = i + 1; k < end; k++) {
      const t = frames.from + k / FPS;
      if (!acts[k]) continue;
      last = t;
      part(t - 0.4, t + (acts[k] === "page" ? HOLD_PAGE : HOLD_DETAIL));
    }
    part(last, last + HOLD_RESULT);
    // Only pauses on the app are bridged, never the moment another screen was in between.
    found.keep.push(...merge(parts, MIN_GAP));
    // Between two frames of the same picture, so it also works where the clip ends.
    found.hold = to - last < HOLD_RESULT ? { at: to - Math.min(0.25, (to - last) / 2), seconds: HOLD_RESULT - (to - last) } : null;
  }
  return found;
}

/** Drops the shortest cuts until ffmpeg has few enough to evaluate. */
function toPlan(name: string, parts: Range[], holds: Hold[]): Omit<ClipPlan, "chapters"> | null {
  const keep = merge(parts);
  if (!keep.length) return null;
  const start = keep[0]![0];
  const gaps = keep.slice(1).map((k, i): Range => [keep[i]![1] - start, k[0] - start]);
  const longest = [...gaps].sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, MAX_GAPS);
  return { name, start, length: keep.at(-1)![1] - start, gaps: gaps.filter((g) => longest.includes(g)), holds: holds.map((h) => ({ ...h, at: h.at - start })) };
}

/** What progress.json says about the checks now: which are marked focus, null when it cannot say, and which are blocked. */
export interface Marks { focus: Set<string> | null; blocked: Set<string> }

/** The second of the finished clip that shows the second `t` of the recording. */
const placeOf = (plan: Omit<ClipPlan, "chapters">, t: number): number => {
  const at = t - plan.start;
  const cut = plan.gaps.reduce((s, [a, b]) => s + Math.min(Math.max(at - a, 0), b - a), 0);
  return at - cut + plan.holds.reduce((s, h) => s + (h.at <= at ? h.seconds : 0), 0);
};

export function planClips(clips: Clip[], footage: Footage, marks: Marks, duration: number, slack: number, scan: Scan, idleStart: boolean): ClipPlan[] {
  const screen: Screen = { browsers: footage.browsers, idle: [], slack };
  const glimpse = (t: number) => {
    if (t < 0 || t >= duration) return;
    const f = scan(t, Math.min(duration, t + 1 / FPS));
    if (f.count) screen.idle.push(Uint8Array.from(f.at(0)));
  };
  if (idleStart) glimpse(0);
  footage.browsers.forEach((b, i) => {
    const back = b.closed === undefined ? Infinity : b.closed + slack + 1;
    if (!b.hidden && back < (footage.browsers[i + 1]?.opened ?? Infinity) - slack) glimpse(back);
  });

  const seen = new Map<string, Moments>();
  // A clock that may be off starts the clip a little earlier rather than after the first click.
  const lead = LEAD + slack / 2;
  const all = footage.checks.flatMap((c) => c.times);
  const look = ([a, b]: Range): Moments => {
    // The moments before and after a check belong to it only as far as no other check ran then.
    const before = Math.max(...all.filter((t) => t[1] <= a).map((t) => t[1] - slack / 2));
    const after = Math.min(...all.filter((t) => t[0] >= b).map((t) => t[0] + slack / 2));
    const to = Math.min(duration, b + TAIL, after);
    // A check that only looks takes no time. Its picture then came up during the check before it.
    const from = Math.max(0, Math.min(Math.max(a - lead, before), to - MIN_SHOWN - 2 / FPS));
    if (to - from < 1 / FPS) return { keep: [], seconds: 0, hold: null };
    const key = `${a} ${b}`;
    let m = seen.get(key);
    if (!m) seen.set(key, (m = moments(scan(from, to), screen, [a, b])));
    return m;
  };
  const plan = (clip: Clip): ClipPlan[] => {
    // The copy never reached the flag state of a blocked check.
    const checks = footage.checks.filter((c) => (clip.pick === "change" ? (marks.focus ? marks.focus.has(keyOf(c)) : c.focus) : c.state === clip.pick && !marks.blocked.has(keyOf(c))));
    // Without noted times (a tester that writes progress.json itself), what the orchestrator saw is one stretch of footage.
    const from = clip.start + WINDOW_LEAD;
    const ran: { check: Checked | null; times: Range[] }[] = checks.length ? checks.map((check) => ({ check, times: check.times })) : [{ check: null, times: [[from, Math.max(from, clip.start + clip.length - WINDOW_TAIL)]] }];
    const found = ran.flatMap(({ check, times }) => {
      for (const time of [...times].reverse()) {
        const m = look(time);
        if (m.seconds >= MIN_SHOWN) return [{ check, m }];
      }
      return [];
    });
    // Checks run at the same time share one stretch of footage.
    const once = [...new Set(found.map((f) => f.m))];
    const made = toPlan(clip.name, once.flatMap((m) => m.keep), once.flatMap((m) => m.hold ?? []));
    if (!made) return [];
    const chapters = found.flatMap(({ check, m }): Chapter[] => (check && m.keep[0] ? [{ ...(check.id ? { id: check.id } : {}), expect: check.expect, at: placeOf(made, m.keep[0][0]) }] : []));
    return [{ ...made, chapters: chapters.sort((a, b) => a.at - b.at) }];
  };
  // One clip the recording cannot give does not cost the others their plan.
  return clips.flatMap((clip) => {
    try {
      return plan(clip);
    } catch (e) {
      failed(e);
      return [];
    }
  });
}

/** The reason goes to the job log (scripts.rs). */
const failed = (e: unknown) => void process.stderr.write(`clip plan: ${(e as Error).message}\n`);

/** When the app is first on the screen: the whole recording starts there. */
export function firstShown(footage: Footage, duration: number, slack: number, scan: Scan, idleStart: boolean): number | null {
  const idle = idleStart ? scan(0, Math.min(duration, 1 / FPS)) : null;
  const screen: Screen = { browsers: footage.browsers, idle: idle?.count ? [Uint8Array.from(idle.at(0))] : [], slack };
  const steady = Math.ceil(MIN_SHOWN * FPS);
  const within = (from: number, to: number): number | null => {
    const frames = scan(from, Math.min(duration, to));
    const on = shown(frames, screen);
    const i = on.findIndex((_, k) => k + steady <= on.length && on.slice(k, k + steady).every(Boolean));
    return i < 0 ? null : i === 0 ? from : from + (i + 0.5) / FPS;
  };
  const page = footage.browsers.find((b) => !b.hidden && b.page !== undefined)?.page;
  const until = page === undefined ? Infinity : page + slack + 1;
  if (until <= 0) return null;
  // The tester can read and plan for longer than the scan reaches; the noted time says where to look then.
  return within(0, Math.min(START_SCAN, until)) || (page !== undefined && until > START_SCAN ? within(Math.max(0, page - slack - 6), until) : null);
}

/** The ffmpeg filters that drop a plan's gaps and hold its pictures; empty without any. */
export function editFilter({ gaps, holds }: Pick<ClipPlan, "gaps" | "holds">): string {
  const n = (x: number) => x.toFixed(3);
  const drop = gaps.map(([a, b]) => `gte(t,${n(a)})*lt(t,${n(b)})`).join("+");
  const back = gaps.map(([a, b]) => `-${n(b - a)}*gte(PTS*TB,${n(b)})`).join("");
  const on = holds.map((h) => `+${n(h.seconds)}*gte(PTS*TB,${n(h.at)})`).join("");
  return `${drop && `select='not(${drop})',`}${back || on ? `setpts='PTS+(0${back}${on})/TB',` : ""}`;
}

/**
 * The size and ffmpeg filters of a video that shows only the app's page: no desktop, no browser bars. `parts` are
 * the seconds of the recording the video keeps, and the filters count in the recording's seconds too. Null when no
 * page is known in them. A stretch without a known page (a browser the tester opened by hand) shows the screen.
 */
export function viewFilter(views: View[], parts: Range[], slack: number, width: number, height: number): { w: number; h: number; filters: string } | null {
  // A page takes a moment to change its size, and the clock may be off: until then the last picture stays.
  const margin = Math.min(slack, MAX_MARGIN);
  const still: Range[] = [];
  const crops = views.flatMap((v, i): { from: number; to: number; crop: Crop }[] => {
    const even = (n: number) => 2 * Math.floor(Math.round(n) / 2);
    const w = even(v.w * width), h = even(v.h * height);
    if (![v.x, v.y, w, h].every(Number.isFinite) || v.x < 0 || v.y < 0 || w < 16 || h < 16) return [];
    const crop: Crop = [w, h, Math.min(Math.round(v.x * width), width - w), Math.min(Math.round(v.y * height), height - h)];
    if (crop[2] < 0 || crop[3] < 0) return [];
    // The clock may be off, and a closing browser stays a moment. A page that changes its size does both at once.
    const before = views[i - 1], after = views[i + 1];
    if (before?.to === v.from) still.push([(v.since ?? v.from) - margin, v.from + margin]);
    const from = before?.to === v.from ? v.from + margin : Math.max(v.from - slack, before ? (before.to + v.from) / 2 : 0);
    const to = after?.from === v.to ? v.to + margin : Math.min(v.to + slack + 1, after ? (v.to + after.from) / 2 : Infinity);
    return [{ from, to, crop }];
  });
  const seen = crops.filter((c) => parts.some(([a, b]) => c.from < b && c.to > a));
  if (!seen.length) return null;
  const w = Math.max(...seen.map((c) => c.crop[0])), h = Math.max(...seen.map((c) => c.crop[1]));
  const track: Segment[] = [];
  const add = (at: number, crop: Crop | null) => {
    if (track.at(-1)?.at === at) track.pop();
    if (!track.length || track.at(-1)!.crop?.join() !== crop?.join()) track.push({ at, crop });
  };
  add(0, null);
  for (const c of crops) {
    add(Math.max(0, c.from), c.crop);
    if (c.to < Infinity) add(c.to, null);
  }
  // Some recorders write a frame only when the screen changes: the first one after a pause is repeated until then.
  const pause = still.length ? `fps=10,select='isnan(prev_selected_t)+not(${still.map(([a, b]) => `gte(t,${a.toFixed(3)})*lt(t,${b.toFixed(3)})`).join("+")})',` : "";
  return { w, h, filters: pause + cropFilters({ id: "view", w, h }, track, width, height, true) };
}

/** The seconds a clip is shorter than its window. */
export const saved = ({ gaps, holds }: Pick<ClipPlan, "gaps" | "holds">): number => gaps.reduce((s, [a, b]) => s + b - a, 0) - holds.reduce((s, h) => s + h.seconds, 0);

function ffmpegScan(raw: string, width: number, height: number): Scan {
  const deadline = Date.now() + BUDGET_MS;
  const h = Math.max(2, 2 * Math.round((WIDTH * height) / width / 2));
  const size = WIDTH * h;
  return (from, to) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("the recording took too long to read");
    // A recorder may write a frame only when the screen changes: begin with the picture already on the screen
    // (the seek keeps the frames before `from`), and count frames to the end: `-t` would start with the earliest.
    const frames = Math.max(1, Math.round((to - from) * FPS));
    const r = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-noaccurate_seek", "-ss", from.toFixed(3), "-i", raw, "-an", "-frames:v", String(frames), "-vf", `fps=${FPS}:start_time=0,scale=${WIDTH}:${h}:flags=area,format=gray`, "-f", "rawvideo", "-"], {
      maxBuffer: size * (frames + 1),
      timeout: left,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.status !== 0) throw new Error("ffmpeg could not read the recording");
    return { from, width: WIDTH, height: h, count: Math.floor(r.stdout.length / size), at: (i) => r.stdout.subarray(i * size, (i + 1) * size) };
  };
}

function read(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The tester may set the focus mark, or call a check blocked, after it ran. */
function readMarks(progress: string): Marks {
  try {
    const { checks } = JSON.parse(progress) as { checks: { id?: string; expect: string; state?: string; focus?: boolean; result?: string | null }[] };
    const focus = checks.filter((c) => c.focus === true).map(keyOf);
    return { focus: focus.length ? new Set(focus) : null, blocked: new Set(checks.filter((c) => c.result === "blocked").map(keyOf)) };
  } catch {
    return { focus: null, blocked: new Set() };
  }
}

/**
 * `gespann clip-plan`: writes one line per clip to `planFile`, `<name> <start> <length> <saved> <filters>`,
 * and `recording.mp4 <start>` for the whole test. videos_script (orchestrator/src/sandbox/scripts.rs) reads
 * them; a clip without a line keeps the window of the check times. `chapter <seconds> <check>` says where a
 * check starts in the clip of the change. `<planFile>.<name>.view` has the size of a video that shows only the
 * app's page, and on its second line the filters for it.
 */
export function writeClipPlan(o: { work: string; raw: string; clock: string; planFile: string; duration: number; width: number; height: number; clips: Clip[]; whole: boolean }): void {
  const scan = ffmpegScan(o.raw, o.width, o.height);
  // Without a clock the noted times mean nothing; the pictures in the given windows still do.
  const bounds = epochBounds(o.clock, o.work, o.duration);
  const spread = bounds ? bounds[1] - bounds[0] : 1000;
  const slack = Math.min(1.2, 0.2 + spread / 1000);
  // Between the bounds: a recorder starts within a moment, while it may take seconds to stop.
  const footage = bounds ? readFootage(read(join(o.work, FOOTAGE)), bounds[0] + Math.min(500, spread / 2)) : { browsers: [], checks: [], views: [] };
  // The iOS Simulator already shows the app when the recording starts.
  const idleStart = !/"url"\s*:\s*"ios-simulator:/.test(read(join(o.work, "prepared.json")));
  const plans = planClips(o.clips, footage, readMarks(read(join(o.work, "progress.json"))), o.duration, slack, scan, idleStart);
  const lines = plans.map((p) => [p.name, p.start.toFixed(3), p.length.toFixed(3), saved(p).toFixed(3), editFilter(p)].join(" "));
  const change = o.clips.find((c) => c.pick === "change")?.name;
  // One line each, and no longer than the orchestrator keeps a check's text (MAX_TEXT in verify.rs).
  for (const { at, id, expect } of plans.find((p) => p.name === change)?.chapters ?? []) lines.push(`chapter ${at.toFixed(3)} ${JSON.stringify({ ...(id ? { id } : {}), expect: expect.slice(0, 300) })}`);
  const showPage = (name: string, parts: Range[]) => {
    const view = viewFilter(footage.views ?? [], parts, slack, o.width, o.height);
    if (view) writeFileSync(`${o.planFile}.${name}.view`, `${view.w} ${view.h}\n${view.filters}\n`);
  };
  for (const c of o.clips) {
    const p = plans.find((plan) => plan.name === c.name);
    if (!p) showPage(c.name, [[c.start, c.start + c.length]]);
    else {
      const starts = [0, ...p.gaps.map((g) => g[1])], ends = [...p.gaps.map((g) => g[0]), p.length];
      showPage(c.name, starts.map((a, i): Range => [p.start + a, p.start + ends[i]!]));
    }
  }
  if (o.whole) showPage("recording.mp4", [[0, o.duration]]);
  try {
    const start = o.whole ? firstShown(footage, o.duration, slack, scan, idleStart) : null;
    if (start !== null) lines.push(`recording.mp4 ${start.toFixed(3)}`);
  } catch (e) {
    failed(e);
  }
  writeFileSync(o.planFile, lines.map((l) => `${l}\n`).join(""));
}
