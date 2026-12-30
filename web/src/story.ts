// The top of a finished run's page: what the PR is about, what of it works, and where in the video to see it.
// No React or DOM here, so tests import it directly. See web/DESIGN.md, "The run page".
//
// The tester writes the words (`headline`, `lead`, `changes` in the verdict). How each change went is never its
// word: it follows from the checks the change names, so the list cannot say more than gespann judged.

import type { Change, Check, Goal, Reference, RunDetail } from "./api.ts";
import { cutsOf, proofCut, type Size, sizeOfFile, sizesNamed } from "./sizes.ts";

/** How a change went: it works, it does not, the copy could not show it, it is as broken on the base, nobody tested it. */
export type StoryState = "works" | "broken" | "blocked" | "base" | "untested";

export interface StoryRow {
  key: string;
  title: string;
  detail: string | null;
  state: StoryState;
  /** Seconds into the clip of the change, from `Story.start`; null when the video has no moment for it. */
  at: number | null;
  /** The card or row of its first check that did not pass, else of its first check: the link when there is no moment. */
  item: string | null;
}

export interface Story {
  /** The tester's headline; null on runs from before testers wrote one, whose page leads with the PR's title. */
  headline: string | null;
  lead: string | null;
  rows: StoryRow[];
  /** The screen sizes the first change that does not work names: the page shows that size first. */
  sizes: Size[];
  /** Seconds of the clip of the change before its first check (the logo, a browser that opens): the page never plays them. */
  start: number;
}

/** The screenshot a video opens with, and the part of it to close in on. */
export interface Picture {
  file: string;
  area: Check["area"] | null;
  alt: string;
}

/** The parts of the video's bar, in the order they play. Two changes can share a moment: it wears the worse state of the two. */
export function momentsOf(rows: StoryRow[]): { at: number; rows: StoryRow[]; state: StoryState }[] {
  const times = [...new Set(rows.flatMap((x) => (x.at === null ? [] : [x.at])))].sort((a, b) => a - b);
  return times.map((at) => {
    const own = rows.filter((x) => x.at === at);
    return { at, rows: own, state: worst(own.map((x) => x.state)) };
  });
}

/** The clip of the change and the clips per flag state (orchestrator/src/jobs/run.rs). */
export const CLIP = "change.mp4";
const FLAG_CLIP = { off: "change-flag-off.mp4", on: "change-flag-on.mp4" } as const;
const CLIPS = new Set<string>([CLIP, ...Object.values(FLAG_CLIP)]);

/** A row for each focus check on runs without changes: more than this and the list is no overview. */
const ROWS_MAX = 6;

const same = (text: string) => text.replace(/^\s*\[[^\]]*\]\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();

const stateOf = (c: Check): StoryState | null => (c.result === "fail" ? (c.pre_existing ? "base" : "broken") : c.result === "blocked" ? "blocked" : c.result === "pass" ? "works" : null);
/** The state a change takes from its checks: the worst of them. */
const WORST: StoryState[] = ["broken", "blocked", "base", "works"];
const worst = (states: (StoryState | null)[]): StoryState => WORST.find((s) => states.includes(s)) ?? "untested";

export function storyOf(r: Pick<RunDetail, "verdict" | "files" | "progress">): Story {
  const v = r.verdict?.verdict;
  const checks = v?.checks ?? [];
  const chapters = r.files.includes(CLIP) ? (r.progress?.chapters ?? []) : [];
  // Nothing is skipped when a check may be on the screen before the first chapter: one whose start nobody saw has no
  // chapter, and after a second test the clip can be the first one's, whose checks are gone.
  const live = r.progress?.checks ?? [];
  const seen = live.flatMap((c) => (c.focus && c.result && c.started ? [c.started] : [])).sort()[0] ?? "";
  const hidden = live.some((c) => c.focus && c.result && !c.started && (c.at ?? "") <= seen);
  const older = (live.length > 0 || (r.progress?.attempt ?? 1) > 1) && !live.some((c) => c.result && chapters.some((x) => same(x.expect) === same(c.expect)));
  const start = chapters.length && !hidden && !older ? Math.min(...chapters.map((x) => x.ms)) : 0;
  /**
   * The clip may come from either test of the run, and both number their checks on their own: the text decides, and
   * the ID only where no other check has the chapter's text (the tester reworded this one).
   */
  const momentOf = (c: Check) =>
    (chapters.find((x) => same(x.expect) === same(c.expect) && (!x.id || !c.id || x.id === c.id)) ??
      chapters.find((x) => same(x.expect) === same(c.expect)) ??
      chapters.find((x) => x.id && x.id === c.id && !checks.some((o) => same(o.expect) === same(x.expect))))?.ms ?? null;

  const rowOf = (key: string, title: string, detail: string | null, own: number[]): StoryRow => {
    const state = worst(own.map((i) => stateOf(checks[i] as Check)));
    // A change that does not work leads to the check that says so; one that works starts where it is first shown.
    const lead = state === "works" || state === "untested" ? own : own.filter((i) => stateOf(checks[i] as Check) === state);
    const moments = lead.map((i) => momentOf(checks[i] as Check)).filter((ms): ms is number => ms !== null);
    return { key, title, detail, state, at: moments.length ? (Math.min(...moments) - start) / 1000 : null, item: lead[0] === undefined ? null : `check-${lead[0] + 1}` };
  };

  // Lines of runs from before changes named their checks say nothing about how they went: the focus checks do.
  const written = (v?.changes ?? []).filter((c): c is Change => typeof c === "object" && c !== null && typeof c.title === "string");
  const named = written.map((c) => (c.checks ?? []).map((id) => checks.findIndex((x) => x.id === id)).filter((i) => i >= 0));
  const told = named.some((own) => own.length > 0);
  const rows: StoryRow[] = [];
  const covered = new Set(named.flat());
  if (!told) {
    const focus = checks.flatMap((c, i) => (c.focus && stateOf(c) ? [i] : []));
    if (focus.length <= ROWS_MAX) {
      for (const i of focus) {
        covered.add(i);
        rows.push(rowOf(`check-row-${i + 1}`, (checks[i] as Check).expect, null, [i]));
      }
    }
  }
  // A change the tester says no check shows always has its line: nobody may take it for tested.
  written.forEach((c, i) => {
    if (told || c.checks?.length === 0) rows.push(rowOf(`change-${i + 1}`, c.title, c.detail ?? null, named[i] ?? []));
  });
  if (rows.length) {
    // What did not pass is never left out because it stands under no change: the list never looks better than the verdict.
    checks.forEach((c, i) => {
      if (!covered.has(i) && (stateOf(c) === "broken" || stateOf(c) === "blocked")) rows.push(rowOf(`check-row-${i + 1}`, c.expect, null, [i]));
    });
    const missed = (x: Goal | Reference): StoryState | null => (x.result === "missed" ? "broken" : x.result === "blocked" ? "blocked" : null);
    (v?.goals ?? []).forEach((g, i) => {
      const state = missed(g);
      if (state) rows.push({ key: `goal-row-${i + 1}`, title: g.goal, detail: null, state, at: null, item: `goal-${i + 1}` });
    });
    (v?.references ?? []).filter((x) => x.target).forEach((x, i) => {
      const state = missed(x);
      if (state) rows.push({ key: `target-row-${i + 1}`, title: "Looks like the target image", detail: null, state, at: null, item: `target-${i + 1}` });
    });
  }

  const broken = rows.find((x) => x.state === "broken" && x.item?.startsWith("check-"));
  const first = broken && checks[Number(broken.item?.slice(6)) - 1];
  return { headline: v?.headline?.trim() || null, lead: v?.lead?.trim() || null, rows, sizes: first ? sizesNamed(first.expect, first.observed) : [], start: start / 1000 };
}

/**
 * What a video opens with: a screenshot of what matters most, the first change that does not work, else the first
 * one, else any proof there is. In the video's own state and size: a clip with the flag off never opens with the
 * change on screen, a phone's never with the desktop.
 */
export function pictureOf(r: Pick<RunDetail, "verdict" | "files">, rows: StoryRow[], source: Source): Picture | null {
  const checks = r.verdict?.verdict?.checks ?? [];
  const isImage = (f: string) => /\.(png|jpe?g|webp)$/i.test(f) && r.files.includes(f);
  const order = [...rows].sort((a, b) => Number(b.state === "broken") - Number(a.state === "broken"));
  const own = order.flatMap((row) => (row.item?.startsWith("check-") ? [Number(row.item.slice(6)) - 1] : []));
  for (const i of [...own, ...checks.keys()]) {
    const c = checks[i];
    const file = c?.proof?.find(isImage);
    if (!c || !file || (source.state && c.state !== source.state)) continue;
    if (cutsOf(r.files, file).length) {
      // One size alone is the app and nothing around it; its pixels are not those the area counts in.
      const cut = source.size ? cutsOf(r.files, file).find((x) => x.size.id === source.size?.id)?.file : file;
      if (cut) return { file: cut, area: null, alt: c.expect };
      continue;
    }
    return { file: proofCut(r.files, file).file, area: file === c.proof?.[0] ? (c.area ?? null) : null, alt: c.expect };
  }
  return null;
}

/** A video the page can put on its stage. */
export interface Source {
  id: string;
  label: string;
  file: string;
  size: Size | null;
  /** Cut from the clip of the change, so its chapters fit. */
  chapters: boolean;
  /** The feature flag's state it shows, when it shows only one. */
  state?: "off" | "on";
}

/** Every video of the run, the one that shows the change best first; of its sizes, one of `sizes` (where it breaks). */
export function sourcesOf(files: string[], baseRef: string, sizes: Size[] = []): Source[] {
  const videos = files.filter((f) => /\.(mp4|webm)$/i.test(f));
  const has = (f: string) => videos.includes(f);
  const whole = videos.find((f) => !CLIPS.has(f) && !sizeOfFile(f));
  const out: Source[] = [];
  /** A video of the mirror: each size on its own, largest first, then all of them together. */
  const bySize = (file: string, label: string, chapters: boolean) => {
    const broken = (s: Size) => sizes.some((x) => x.id === s.id);
    const cuts = [...cutsOf(files, file)].reverse().sort((a, b) => Number(broken(b.size)) - Number(broken(a.size)));
    for (const c of cuts) out.push({ id: c.file, label: c.size.name, file: c.file, size: c.size, chapters });
    out.push({ id: file, label: cuts.length ? "All sizes" : label, file, size: null, chapters });
  };
  if (has(CLIP)) bySize(CLIP, "The change", true);
  if (has(FLAG_CLIP.on)) out.push({ id: FLAG_CLIP.on, label: "Flag on", file: FLAG_CLIP.on, size: null, chapters: false, state: "on" });
  if (has(FLAG_CLIP.off)) out.push({ id: FLAG_CLIP.off, label: `Flag off, as on ${baseRef}`, file: FLAG_CLIP.off, size: null, chapters: false, state: "off" });
  if (whole) {
    if (out.length) out.push({ id: whole, label: "Whole test", file: whole, size: null, chapters: false });
    else bySize(whole, "Whole test", false);
  }
  return out;
}

/**
 * The window of a screenshot the video opens with, as CSS percentages for an image inside a 16:9 frame: at least
 * half the screenshot's width around `area`, so an area that is a little off still shows what it means, and
 * never beyond the image. Null when the area does not fit the image: the whole screenshot then shows.
 */
export function closeUp(image: { width: number; height: number }, area: Check["area"] | null): { width: string; left: string; top: string } | null {
  if (!area || image.width < 320 || image.height < 180) return null;
  const [x, y, w, h] = area;
  if (x + w > image.width * 1.02 || y + h > image.height * 1.02) return null;
  const ratio = 16 / 9;
  const width = Math.min(Math.max(w * 1.2, h * 1.2 * ratio, image.width / 2), image.width, image.height * ratio);
  const height = width / ratio;
  const clamp = (at: number, max: number) => Math.min(Math.max(at, 0), Math.max(0, max));
  const left = clamp(x + w / 2 - width / 2, image.width - width);
  const top = clamp(y + h / 2 - height / 2, image.height - height);
  const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;
  return { width: pct(image.width / width), left: pct(-left / width), top: pct(-top / height) };
}

/** 84.2 → "1:24". */
export const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
