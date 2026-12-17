import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Judged, Verdict } from "../verify/verdict.ts";
import type { Db, Run } from "./db.ts";
import { trackerTitles } from "./gate.ts";
import { pageCss, type PageFonts, PAGE_TOKENS } from "./page-style.ts";

/**
 * Release notes: the features merged between two dates, with text, screenshots and short videos
 * from tests of the final PR head and target branch. The project's agent rewrites the draft for
 * readers (orchestrator/src/jobs/release.rs), and the user edits and publishes it as a page and as Markdown. The media are copied when the notes are made, so they outlive the runs' media
 * retention (90 days after a merge by default).
 */

export interface ReleaseShot {
  /** File name in the release's folder (`<run>-<file>`). */
  file: string;
  caption: string;
}

export interface ReleaseFeature {
  pr: number;
  title: string;
  text: string;
  /** The run the media and source come from. */
  run: number;
  video: string | null;
  shots: ReleaseShot[];
  /** What the tester wrote, for the agent that rewrites the text; never shown to readers. */
  source: { summary: string; checks: string[] };
}

export interface ReleaseContent {
  title: string;
  intro: string;
  features: ReleaseFeature[];
  /** Merged PRs without a visible change to show (SKIP, or never tested): listed by title only. */
  others: { pr: number; title: string }[];
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
/** Screenshots per feature to choose from; the agent keeps the few that show the change. */
const MAX_SHOTS = 6;
/** The video of just the change; for a PR behind a flag the one with the flag on (orchestrator/src/jobs/run.rs). */
const CLIPS = ["change.mp4", "change-flag-on.mp4"];

export const LIMITS = { title: 200, intro: 4000, featureTitle: 200, text: 4000, caption: 200, instructions: 1000 } as const;

/** `YYYY-MM-DD` that is a real date. */
export function validDate(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** The range as ISO times: from the start of `start` up to, not including, the day after `end` (UTC). */
export function rangeOf(start: string, end: string): { from: string; to: string } {
  return { from: `${start}T00:00:00.000Z`, to: new Date(Date.parse(`${end}T00:00:00Z`) + DAY).toISOString() };
}

/** `feat(ui): the run page …` → `The run page …`: conventional-commit prefixes are for developers. */
export function featureTitle(title: string): string {
  const t = title.replace(/^\s*[a-z]+(\([^)]*\))?!?:\s*/i, "").trim() || title.trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** The verdict the tester wrote; `runs.verdict` holds it judged (`{verdict, outcome, problems}`). */
function verdictOf(run: Run): Verdict | null {
  if (!run.verdict) return null;
  const v = (JSON.parse(run.verdict) as Judged).verdict;
  return v && Array.isArray(v.checks) ? v : null;
}

/** The run that shows what a merged PR changed: its newest PASS, else its newest finished test with a verdict. */
function bestRun(runs: Run[]): { run: Run; v: Verdict } | undefined {
  const tested = runs.filter((r) => r.status === "done" && r.outcome && !r.conflict).flatMap((run) => {
    const v = verdictOf(run);
    return v ? [{ run, v }] : [];
  });
  return tested.find((t) => t.run.outcome === "PASS") ?? tested[0];
}

interface Planned {
  content: ReleaseContent;
  /** Files to copy: from the run's folder to the release's. */
  copies: { run: number; file: string; to: string }[];
}

/**
 * What the notes contain, from the project's PRs merged in the range and their tests. Copies nothing. Text and
 * file names pass the run's evidence filter, as on every other read path. A run whose tracker details stay
 * private (`trackerTitles`) gives the notes nothing but its PR's title.
 */
export function planRelease(db: Db, projectId: number, repo: string, start: string, end: string): Planned {
  const { from, to } = rangeOf(start, end);
  const content: ReleaseContent = { title: `What's new in ${repo.split("/")[1] ?? repo}`, intro: "", features: [], others: [] };
  const copies: Planned["copies"] = [];
  const project = db.project(projectId);
  const shareable = (run: Run) => !!project && !trackerTitles(project, run, run.verdict ? JSON.parse(run.verdict) as Judged : null);
  for (const merged of db.mergedPrs(projectId, from, to)) {
    const pr = merged.pr;
    const runs = db.runsOfPr(projectId, pr, 1000);
    const title = featureTitle(merged.title ?? runs.find((r) => r.title)?.title ?? `Pull request #${pr}`);
    const best = bestRun(runs.filter((r) => r.head === merged.merged_head && r.base_ref === merged.merged_base_ref && shareable(r)));
    if (!best || best.run.outcome === "SKIP") {
      content.others.push({ pr, title });
      continue;
    }
    const { run, v } = best;
    const filter = db.evidence(run.id);
    const files = JSON.parse(run.files) as string[];
    const kept = (f: string) => files.includes(f) && !f.includes("/");
    const passed = v.checks.filter((c) => c.result === "pass");
    const captions = new Map<string, string>();
    for (const c of passed) for (const f of c.proof ?? []) if (!captions.has(f)) captions.set(f, filter(c.expect));
    const images = [...new Set([...passed.flatMap((c) => c.proof ?? []), ...(v.proof ?? [])])].filter((f) => IMAGE.test(f) && kept(f)).slice(0, MAX_SHOTS);
    const clip = CLIPS.find(kept) ?? null;
    const name = (f: string) => `${run.id}-${filter(f)}`;
    for (const f of [...images, ...(clip ? [clip] : [])]) copies.push({ run: run.id, file: f, to: name(f) });
    content.features.push({
      pr,
      title,
      text: filter(v.summary).trim(),
      run: run.id,
      video: clip ? name(clip) : null,
      shots: images.map((f) => ({ file: name(f), caption: (captions.get(f) ?? "").slice(0, LIMITS.caption) })),
      source: { summary: filter(v.summary).trim(), checks: passed.map((c) => filter(c.expect)) },
    });
  }
  return { content, copies };
}

export function releaseDir(dataDir: string, id: number): string {
  return join(dataDir, "releases", String(id));
}

/**
 * Copies the media into the release's folder and drops from the content what was already gone (a run
 * whose media the retention deleted). Returns the content as it can be shown.
 */
export function copyMedia(dataDir: string, id: number, plan: Planned): ReleaseContent {
  const dir = releaseDir(dataDir, id);
  mkdirSync(dir, { recursive: true });
  const have = new Set<string>();
  for (const c of plan.copies) {
    const src = join(dataDir, "runs", String(c.run), c.file);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(dir, c.to));
    have.add(c.to);
  }
  return {
    ...plan.content,
    features: plan.content.features.map((f) => ({ ...f, video: f.video && have.has(f.video) ? f.video : null, shots: f.shots.filter((s) => have.has(s.file)) })),
  };
}

export function removeMedia(dataDir: string, id: number): void {
  rmSync(releaseDir(dataDir, id), { recursive: true, force: true });
}

/** The media files a release shows; only these are served. */
export function mediaOf(c: ReleaseContent): Set<string> {
  return new Set(c.features.flatMap((f) => [...(f.video ? [f.video] : []), ...f.shots.map((s) => s.file)]));
}

export interface ReleaseEdit {
  title: string;
  intro: string;
  features: { pr: number; title: string; text: string; shots: string[]; video: boolean }[];
  others: number[];
}

const str = (v: unknown, max: number, what: string): string => {
  if (typeof v !== "string") throw new Error(`${what} must be text`);
  if (v.length > max) throw new Error(`${what} is longer than ${max} characters`);
  return v;
};

/**
 * The user's edit applied to the stored notes: texts change, features, screenshots and videos can be
 * removed and reordered, nothing can be added that the notes did not have (a file of another run).
 */
export function applyEdit(c: ReleaseContent, body: unknown): ReleaseContent {
  if (!body || typeof body !== "object") throw new Error("expected the notes");
  const e = body as Record<string, unknown>;
  if (!Array.isArray(e.features) || !Array.isArray(e.others)) throw new Error("features and others must be lists");
  const byPr = new Map(c.features.map((f) => [f.pr, f]));
  const seen = new Set<number>();
  const features = (e.features as unknown[]).map((raw) => {
    const x = (raw ?? {}) as Record<string, unknown>;
    const f = byPr.get(Number(x.pr));
    if (!f || seen.has(f.pr)) throw new Error(`no feature for PR ${String(x.pr)}`);
    seen.add(f.pr);
    if (!Array.isArray(x.shots)) throw new Error("shots must be a list");
    const shots = (x.shots as unknown[]).map((s) => {
      const shot = f.shots.find((o) => o.file === s);
      if (!shot) throw new Error(`PR ${f.pr} has no screenshot ${String(s)}`);
      return shot;
    });
    return { ...f, title: str(x.title, LIMITS.featureTitle, "a feature's title").trim(), text: str(x.text, LIMITS.text, "a feature's text"), shots, video: x.video === false ? null : f.video };
  });
  const others = (e.others as unknown[]).map((pr) => {
    const o = c.others.find((x) => x.pr === pr);
    if (!o) throw new Error(`no other change for PR ${String(pr)}`);
    return o;
  });
  return { title: str(e.title, LIMITS.title, "the title").trim(), intro: str(e.intro, LIMITS.intro, "the intro"), features, others };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** Markdown text that cannot open links, images or HTML of its own. */
const mdText = (s: string) => s.replace(/[\\`*_[\]<>]/g, (ch) => `\\${ch}`);
const mdAlt = (s: string) => s.replace(/[[\]\\\n]/g, " ");

/** The notes as Markdown for a blog, changelog or GitHub release; media as absolute links. */
export function releaseMarkdown(c: ReleaseContent, fileUrl: (file: string) => string): string {
  const lines = [`# ${mdText(c.title)}`];
  if (c.intro.trim()) lines.push("", mdText(c.intro.trim()));
  for (const f of c.features) {
    lines.push("", `## ${mdText(f.title)}`);
    if (f.text.trim()) lines.push("", mdText(f.text.trim()));
    if (f.video) lines.push("", `🎬 [Watch the video](${fileUrl(f.video)})`);
    for (const s of f.shots) lines.push("", `![${mdAlt(s.caption || f.title)}](${fileUrl(s.file)})`);
  }
  if (c.others.length) lines.push("", "## Also in this release", "", ...c.others.map((o) => `- ${mdText(o.title)}`));
  return `${lines.join("\n")}\n`;
}

/** Paragraphs of plain text as HTML. */
const paras = (s: string) =>
  s
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");

/**
 * The public page of published notes: one file, no script, readable on a phone. It wears the app's
 * look (page-style.ts): paper or night as the reader's system says, the title (the user's words) in Archivo, and each
 * screenshot and video on a neutral mat so the customer's own colours are not tinted by the page.
 */
export function releasePage(c: ReleaseContent, period: string, fileUrl: (file: string) => string, markdownUrl: string, fonts: PageFonts = {}): string {
  const features = c.features
    .map(
      (f) => `<section><h2>${esc(f.title)}</h2>${paras(f.text)}${f.video ? `<div class="mat" data-media-frame="mat"><video src="${esc(fileUrl(f.video))}" controls playsinline preload="metadata"></video></div>` : ""}${
        f.shots.length ? `<div class="shots">${f.shots.map((s) => `<figure><a class="mat" data-media-frame="mat" href="${esc(fileUrl(s.file))}"><img src="${esc(fileUrl(s.file))}" alt="${esc(s.caption || f.title)}" loading="lazy"></a>${s.caption ? `<figcaption>${esc(s.caption)}</figcaption>` : ""}</figure>`).join("")}</div>` : ""
      }</section>`,
    )
    .join("");
  const others = c.others.length ? `<section><h2>Also in this release</h2><ul>${c.others.map((o) => `<li>${esc(o.title)}</li>`).join("")}</ul></section>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(c.title)}</title><meta name="theme-color" content="${PAGE_TOKENS.light.background}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${PAGE_TOKENS.dark.background}" media="(prefers-color-scheme: dark)"><style>
${pageCss(fonts)}
main{max-width:760px;margin:0 auto;padding:48px 16px 64px}
header p{color:var(--muted-foreground);margin:8px 0 0}
h1{font-size:2.25rem;line-height:1.15;font-weight:600;margin:0;overflow-wrap:anywhere}
h2{font-size:1.375rem;line-height:1.3;font-weight:600;margin:0 0 8px}
section{border-top:1px solid var(--border);padding:32px 0}
.intro{margin-top:16px}
.mat{display:block;padding:4px;border:1px solid var(--border);border-radius:8px;background:var(--mat)}
video,img{display:block;width:100%;border-radius:4px;background:transparent}
section>.mat{margin:16px 0}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px;margin-top:16px}
figure{margin:0}figcaption{color:var(--muted-foreground);font-size:.875rem;margin-top:6px}
footer{color:var(--muted-foreground);font-size:.875rem;border-top:1px solid var(--border);padding-top:16px}
</style></head><body><main><header><h1>${esc(c.title)}</h1><p>${esc(period)}</p></header>${c.intro.trim() ? `<div class="intro">${paras(c.intro)}</div>` : ""}${features}${others}<footer>Screenshots and videos come from the acceptance test of each change · <a href="${esc(markdownUrl)}">Markdown</a></footer></main></body></html>`;
}

/** `2026-11-01 – 2026-11-28`, or one day. */
export function periodOf(start: string, end: string): string {
  return start === end ? start : `${start} – ${end}`;
}
