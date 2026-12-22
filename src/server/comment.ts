import { pddNote } from "../verify/pdd.ts";
import { sizeFile, sizeOfFile } from "../verify/sizes.ts";
import { preExisting, unshown, untestedFlagFix, type AccessUse, type Check, type DataState, type Goal, type Judged, type PddSource, type Reference, type Verdict, type VerdictKind } from "../verify/verdict.ts";
import type { TrackerIssueTitle } from "./tracker-policy.ts";
import { VIEWPORTS, type Viewport } from "../verify/viewports.ts";

export interface CommentInput {
  outcome: VerdictKind;
  judged: Judged | null;
  /** Why there is no verdict, when gespann itself failed. */
  error?: string | null;
  /** Files of the run that were kept; proof outside this list is not shown. */
  files: string[];
  sizeVideoNotices?: string[];
  fileUrl: (file: string) => string;
  runUrl: string;
  /** Where gespann serves its web app; the comment's buttons and icons load from `<baseUrl>/badges/` (web/src/brand.ts). */
  baseUrl: string;
  head: string;
  baseRef: string;
  /** The merge gate's line, empty when the PR is not gated. */
  gate?: string;
  /** Files in conflict when the head does not merge onto the base: the PR was not tested. */
  conflict?: string[] | null;
  /** The PR comes from a fork: every outside service ran as a fake. */
  fork?: boolean;
  /** Details of public tracker-backed runs stay on the signed-in run page unless the owner opts in. */
  trackerTitles?: TrackerIssueTitle[] | null;
  /** A server-generated tracker access notice safe to post on GitHub. */
  trackerNotice?: string | null;
}

/**
 * The words for each state, the same as the app's (`web/src/outcome.ts`, word per key): the comment, the
 * check's title and the app call one state by one word. The server cannot import the app's file (it is
 * built from `src/` only), so test/comment.test.ts fails when the two drift apart.
 */
export const WORDS = {
  pass: "Passed",
  fail: "Failed",
  blocked: "Blocked",
  skip: "Skipped",
  /** gespann, not the PR, broke off before a verdict. */
  error: "Could not test",
  conflict: "Merge conflict",
} as const;

/** A status icon: the badge's name and its alt text, which mail notifications show instead. */
type Status = readonly [name: "pass" | "fail" | "blocked" | "skip" | "same" | "untested", alt: string];
const VERDICT: Record<VerdictKind, Status> = { PASS: ["pass", WORDS.pass], FAIL: ["fail", WORDS.fail], BLOCKED: ["blocked", WORDS.blocked], SKIP: ["skip", WORDS.skip] };
const MARK: Record<Check["result"], Status> = { pass: ["pass", WORDS.pass], fail: ["fail", WORDS.fail], blocked: ["blocked", WORDS.blocked], not_applicable: ["skip", "Not applicable"] };
const GOAL: Record<Goal["result"], Status> = { met: ["pass", "Met"], missed: ["fail", "Missed"], blocked: ["blocked", WORDS.blocked] };
const UNKNOWN: Status = ["skip", "Unknown"];
const SAME: Status = ["same", "Same on the base"];
/** gespann, not the PR, stopped the run: grey and hollow, never the red of a failed PR. */
const UNTESTED: Status = ["untested", WORDS.error];
/** Nothing was tested and the PR's agent updates the branch: grey, as in the app. */
const CONFLICT: Status = ["skip", WORDS.conflict];
/** The status icon per state, the same as the app's (`web/src/outcome.ts`, badge per key); test/comment.test.ts compares them. */
export const BADGES = { pass: VERDICT.PASS[0], fail: VERDICT.FAIL[0], blocked: VERDICT.BLOCKED[0], skip: VERDICT.SKIP[0], error: UNTESTED[0], conflict: CONFLICT[0] } as const;
const HOME = "https://gespann.app/?utm_source=github&utm_medium=pr_comment";
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
/** GitHub refuses a comment or check summary over 65,536 characters; gespann stays below with room to spare. */
export const COMMENT_LIMIT = 60_000;
/** Open checks listed one by one; more are counted and left to the run page, so the comment stays readable. */
const OPEN_MAX = 25;
/** Issue goals listed one by one, for the same reason. */
const GOAL_MAX = 25;

/** The conflicting files for one line of text, at most five by name. */
function fileList(files: string[]): string {
  const named = files.slice(0, 5).map((f) => `\`${f}\``).join(", ");
  return files.length > 5 ? `${named} and ${files.length - 5} more` : named;
}

/**
 * A PR whose head does not merge onto its base is not tested. Resolving the conflict is the job of
 * the PR's author or coding agent, not gespann's: this says what to do, for the check, the comment
 * and the MCP issue.
 */
export function conflictNote(baseRef: string, files: string[]): { title: string; fix: string } {
  return {
    title: `${WORDS.conflict} with ${baseRef} in ${fileList(files)}`,
    fix: `Merge ${baseRef} into the PR branch (or rebase onto it), resolve the conflicts in ${fileList(files)} and push. gespann tests the new head when the push starts a run; if none starts (a draft, or a PR outside the recipe's triggers), use Rerun on the run page.`,
  };
}

/** One line of table text: no pipes or line breaks, cut at a word. */
export function cell(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > max * 0.6 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The base URL of gespann's badges, without a trailing slash. */
const badges = (c: Pick<CommentInput, "baseUrl">) => `${c.baseUrl.replace(/\/+$/, "")}/badges`;

/** A status icon from gespann's badges in place of an emoji. */
const icon = (base: string, [name, alt]: Status, size = 16) => `<img src="${base}/${name}.svg" width="${size}" height="${size}" align="absmiddle" alt="${alt}">`;

/** A button as an image in GitHub's light or dark theme, in a row under the title (floated right, it squeezed the title on a phone). */
const button = (base: string, name: string, alt: string, href: string) =>
  `<a href="${esc(href)}"><picture><source media="(prefers-color-scheme: dark)" srcset="${base}/${name}-dark.svg"><img alt="${alt}" src="${base}/${name}.svg"></picture></a>`;

/** The first sentences of a text, up to `max` characters. */
export function sentences(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let out = "";
  for (const s of flat.match(/[^.!?]+[.!?]+(\s|$)/g) ?? []) {
    if ((out + s).length > max) break;
    out += s;
  }
  return out.trim() || cell(flat, max);
}

/**
 * A check's text without the screen size or flag state the tester starts it with in brackets
 * (`[Small phone 375x667] …`, `[new-cart off] …`, src/verify/prompt.ts), and that size or state in words.
 * An unknown bracket stays in the text.
 */
export function splitTag(x: Pick<Check, "expect" | "flag" | "state">): { text: string; label: string | null } {
  const m = /^\s*\[([^\]]{1,80})\]\s*/.exec(x.expect);
  const tag = m?.[1]?.trim().toLowerCase() ?? "";
  if (!m || !tag) return { text: x.expect, label: null };
  const size = VIEWPORTS.find((v) => [v.id, v.name, `${v.name} ${v.width}x${v.height}`].some((n) => n.toLowerCase() === tag));
  if (size) return { text: x.expect.slice(m[0].length), label: size.name };
  if (x.flag && x.state && tag === `${x.flag} ${x.state}`.toLowerCase()) return { text: x.expect.slice(m[0].length), label: `flag \`${cell(x.flag, 40)}\` ${x.state}` };
  return { text: x.expect, label: null };
}

/** A check's text for people: the bracket the tester starts it with reads as an internal tag, so its size or flag state follows the text in words. */
export function checkText(x: Pick<Check, "expect" | "flag" | "state">, max: number): string {
  const t = splitTag(x);
  return t.label ? `${cell(t.text, max)} (${t.label})` : cell(t.text, max);
}

/** Links to a check's screenshots that the run kept: the proof next to the claim. */
function proofLinks(x: Pick<Check, "proof">, c: CommentInput): string {
  const shots = (x.proof ?? []).filter((f) => IMAGE.test(f) && c.files.includes(f)).slice(0, 3);
  if (!shots.length) return "";
  return shots.length === 1 ? ` · [Screenshot](${c.fileUrl(shots[0] as string)})` : ` · Screenshots ${shots.map((f, i) => `[${i + 1}](${c.fileUrl(f)})`).join(" · ")}`;
}

/**
 * Each check in one line of a table: what was expected and what the tester saw. The icon sits in the text's
 * cell: in a column of its own, a phone's narrow table shrank it to a dot.
 */
function table(base: string, checks: Check[]): string[] {
  return ["| Expected | Seen |", "|---|---|", ...checks.map((x) => `| ${icon(base, MARK[x.result] ?? UNKNOWN)} ${checkText(x, 80)} | ${cell(x.observed, 130)} |`)];
}

/**
 * A check that needs a person, in full: what was expected, what the tester saw and its screenshot; for a
 * check the copy could not run, plainly that it was not tested and what the copy lacked. A paragraph per
 * check with its icon in front, not a table, so it stays readable on a phone.
 */
function openItem(base: string, x: Check, c: CommentInput): string {
  const head = `${icon(base, MARK[x.result] ?? UNKNOWN)} **Expected:** ${checkText(x, 160)}<br>`;
  if (x.result === "blocked") {
    const lacks = x.fix?.trim() ? `<br>**${x.inconclusive ? "Next step" : "Missing in the test copy"}:** ${cell(x.fix, 200)}` : "";
    return `${head}**Seen:** ${cell(x.observed, 260)}${proofLinks(x, c)}${lacks}`;
  }
  return `${head}**Seen:** ${cell(x.observed, 260)}${proofLinks(x, c)}`;
}

/** A section of open checks, at most `OPEN_MAX` by name. */
function openList(base: string, heading: string, checks: Check[], c: CommentInput): string[] {
  if (!checks.length) return [];
  const more = checks.length - OPEN_MAX;
  return ["", `<h3>${heading}</h3>`, ...checks.slice(0, OPEN_MAX).flatMap((x) => ["", openItem(base, x, c)]), ...(more > 0 ? ["", `${more} more on the [run page](${c.runUrl}).`] : [])];
}

/** The issue's ref, linked to its page when the goal carries one (GitHub links `#12` by itself; Linear ids it does not). */
function issueCell(g: Goal): string {
  const ref = cell(g.issue, 40);
  return g.url && /^https?:\/\/[^\s()<>]+$/.test(g.url) ? `[${ref}](${g.url})` : ref;
}

/**
 * Whether the PR reaches what each linked issue asks for; always in the open, it is the PR's purpose. The icon
 * sits in the text's cell (in a column of its own, a phone shrank it to a dot); past `GOAL_MAX` goals the rest
 * are counted, so the comment stays readable and inside GitHub's limit.
 */
function goalTable(base: string, goals: Goal[], runUrl: string): string[] {
  const shown = goals.slice(0, GOAL_MAX);
  const more = goals.length - shown.length;
  return [
    "| Goal | What the tester saw |",
    "|---|---|",
    ...shown.map((g) => `| ${icon(base, GOAL[g.result] ?? UNKNOWN)} ${issueCell(g)}: ${cell(g.goal, 80)} | ${cell(g.observed, 130)} |`),
    ...(more > 0 ? ["", `${count(more, "more goal")} on the [run page](${runUrl}).`] : []),
  ];
}

/** Where a reference image was: the PR text or an issue. */
const fromText = (r: Reference) => (!r.from || r.from === "PR" ? "the PR text" : r.from);

/**
 * Each target image next to the tester's screenshot of the same view in the copy, always in the open:
 * it shows at a glance whether the PR looks like what was asked for. Images that are no target are
 * named in one line with the tester's reason.
 */
function referenceLines(v: Verdict, c: CommentInput): { lines: string[]; shown: Set<string> } {
  const refs = v.references ?? [];
  const lines: string[] = [];
  const shown = new Set<string>();
  const targets = refs.filter((r) => r.target);
  const img = (f: string, alt: string) => `<a href="${esc(c.fileUrl(f))}"><img src="${esc(c.fileUrl(f))}" width="100%" alt="${esc(alt)}"></a>`;
  if (targets.length) {
    lines.push("", "<table>", "<tr><th>Target image</th><th>The copy</th></tr>");
    for (const r of targets) {
      const shot = (r.proof ?? []).find((f) => IMAGE.test(f) && c.files.includes(f));
      const has = c.files.includes(r.image);
      lines.push(
        `<tr><td width="50%" valign="top">${has ? img(r.image, `Target from ${fromText(r)}`) : "<sub>A private issue's image, shown only to the tester</sub>"}</td><td width="50%" valign="top">${shot ? img(shot, "The copy") : ""}</td></tr>`,
        `<tr><td colspan="2">${icon(badges(c), GOAL[r.result ?? "blocked"] ?? UNKNOWN)} ${(GOAL[r.result ?? "blocked"] ?? UNKNOWN)[1]} · from ${esc(fromText(r))} · ${esc(cell(r.observed || r.why, 200).replace(/\\\|/g, "|"))}</td></tr>`,
      );
      if (shot) shown.add(shot);
    }
    lines.push("</table>");
  }
  const others = refs.filter((r) => !r.target);
  if (others.length) lines.push("", `${others.length === 1 ? "One image" : `${others.length} images`} in the PR or its issues ${others.length === 1 ? "is" : "are"} no target: ${others.map((r) => `${cell(r.why, 90)} (${fromText(r)})`).join("; ")}.`);
  return { lines, shown };
}

/** The state of a flag's checks in one state: passed, failed (the PR's fault), or blocked. */
function stateMark(checks: Check[], flag: string, state: "off" | "on"): Status {
  const own = checks.filter((x) => x.flag === flag && x.state === state);
  if (own.some((x) => x.result === "fail" && !preExisting(x))) return MARK.fail;
  if (own.some((x) => x.result === "blocked")) return MARK.blocked;
  return own.some((c) => c.result !== "not_applicable") ? MARK.pass : UNKNOWN;
}

/**
 * One line per feature flag the PR touches: off (no user notices the PR) and on (the change works). A flag the
 * runner derived as untested (`untestedFlags`: never switched on, no valid exception) says so with its fix; a
 * runner from before that rule writes no `untestedFlags`, and its flags read as it judged them.
 */
function flagLines(base: string, v: Verdict): string[] {
  return (v.flags ?? []).map((f) =>
    f.tested
      ? `- Feature flag \`${cell(f.flag, 60)}\`: off ${icon(base, stateMark(v.checks, f.flag, "off"))} behaves as before the PR · on ${icon(base, stateMark(v.checks, f.flag, "on"))} the change works`
      : v.untestedFlags?.includes(f.flag)
        ? `- Feature flag \`${cell(f.flag, 60)}\`: ${icon(base, MARK.blocked)} never switched on in the test copy, and no exception quoting the diff applies: ${cell(f.why ?? "", 160)}.<br>**Missing in the test copy:** ${untestedFlagFix(cell(f.flag, 60))}`
        : `- Feature flag \`${cell(f.flag, 60)}\`: not tested, ${cell(f.why ?? "", 160)}`,
  );
}

/** The run's videos: the whole test, the part that shows the change, and that part per flag state (orchestrator/src/jobs/run.rs). */
export const CLIP = "change.mp4";
export const FLAG_CLIP = { off: "change-flag-off.mp4", on: "change-flag-on.mp4" } as const;
const CLIPS = new Set<string>([CLIP, ...Object.values(FLAG_CLIP)]);
/** A short sped-up GIF of the tester's path, made from the leading video (`gif_fn` in orchestrator/src/sandbox/scripts.rs). */
export const GIF = "change.gif";
export const RECORDING = "recording.mp4";
/** Suggested `.gespann/` diff produced when a repair fixed a repository recipe for this run only. */
export const RECIPE_PATCH = "recipe-patch.diff";
/** What the sandbox's recorder makes, never the tester: the comment links all of it, so its proof link is public. */
export const RECORDED = new Set<string>([...CLIPS, RECORDING, GIF]);

/** The kept cut-outs of `file`, one per screen size of the mirror, smallest size first (src/verify/sizes.ts). */
export function sizeCuts(file: string, files: string[]): { size: Viewport; file: string }[] {
  return VIEWPORTS.flatMap((size) => {
    const cut = sizeFile(file, size.id);
    return files.includes(cut) ? [{ size, file: cut }] : [];
  });
}

/** The screenshots of a flag's checks in one state, kept files only, each once. */
export function stateShots(checks: Check[], flag: string, state: "off" | "on", files: string[]): string[] {
  return [...new Set(checks.filter((x) => x.flag === flag && x.state === state).flatMap((x) => x.proof ?? []))].filter((f) => IMAGE.test(f) && files.includes(f));
}

/** Off and on next to each other, per tested flag: the screenshots of both states, row by row. */
function flagShots(v: Verdict, c: CommentInput): { lines: string[]; shown: Set<string> } {
  const lines: string[] = [];
  const shown = new Set<string>();
  const caption = (f: string) => esc(cell(v.checks.find((x) => x.proof?.includes(f))?.expect ?? f, 60).replace(/\\\|/g, "|"));
  const td = (f: string | undefined) => (f ? `<td width="50%" valign="top"><a href="${esc(c.fileUrl(f))}"><img src="${esc(c.fileUrl(f))}" width="100%" alt="${caption(f)}"></a><br><sub>${caption(f)}</sub></td>` : '<td width="50%"></td>');
  for (const f of (v.flags ?? []).filter((x) => x.tested)) {
    const off = stateShots(v.checks, f.flag, "off", c.files).slice(0, 3);
    const on = stateShots(v.checks, f.flag, "on", c.files).slice(0, 3);
    if (!off.length && !on.length) continue;
    const key = esc(cell(f.flag, 60));
    lines.push("", "<table>", `<tr><th>${key} off: as on ${esc(c.baseRef)}</th><th>${key} on: with the change</th></tr>`);
    for (let i = 0; i < Math.max(off.length, on.length); i++) lines.push(`<tr>${td(off[i])}${td(on[i])}</tr>`);
    lines.push("</table>");
    for (const x of [...off, ...on]) shown.add(x);
  }
  return { lines, shown };
}

/**
 * Before and after, per check the tester marked `compare`: the same steps on the base branch without the PR
 * (`before`, orchestrator/src/verify.rs) next to the PR's screenshot, kept files only.
 */
export function beforeAfter(checks: Check[], files: string[]): { check: Check; before: string; after: string }[] {
  const kept = (list: string[] | undefined) => (list ?? []).find((f) => IMAGE.test(f) && files.includes(f));
  return checks.flatMap((check) => {
    const before = kept(check.before?.proof);
    const after = kept(check.proof);
    return before && after ? [{ check, before, after }] : [];
  });
}

/** The before and after pairs, always in the open: they show at a glance what the PR changes. */
function beforeAfterShots(v: Verdict, c: CommentInput): { lines: string[]; shown: Set<string> } {
  const lines: string[] = [];
  const shown = new Set<string>();
  const td = (f: string, alt: string) => `<td width="50%" valign="top"><a href="${esc(c.fileUrl(f))}"><img src="${esc(c.fileUrl(f))}" width="100%" alt="${esc(alt)}"></a></td>`;
  for (const { check, before, after } of beforeAfter(v.checks, c.files)) {
    if (!lines.length) lines.push("", "<table>", `<tr><th>Before: <code>${esc(c.baseRef)}</code></th><th>After: this PR</th></tr>`);
    const text = checkText(check, 120).replace(/\\\|/g, "|");
    lines.push(`<tr>${td(before, `Before: ${text}`)}${td(after, `After: ${text}`)}</tr>`, `<tr><td colspan="2"><b>${esc(text)}</b><br><sub>Before: ${esc(cell(check.before?.observed ?? "", 160).replace(/\\\|/g, "|"))} · After: ${esc(cell(check.observed, 160).replace(/\\\|/g, "|"))}</sub></td></tr>`);
    shown.add(before).add(after);
  }
  if (lines.length) lines.push("</table>");
  return { lines, shown };
}

/** Why a fork run faked every outside service, for the PR comment, the run page and MCP. */
export const FORK_FAKES = "the PR comes from a fork, and gespann never hands the project's keys to code from a fork";

/** Which outside services the run faked and which it reached for real (docs/access.md). */
export function accessLines(access: AccessUse[], fork = false): string[] {
  const fakes = access.filter((a) => !a.real && !a.recorded);
  const lines: string[] = [];
  if (fakes.length) {
    const one = fakes.length === 1;
    // No key switches a building block to the real service.
    const keyed = fakes.some((a) => !a.block);
    const why = fork && keyed ? `, because ${FORK_FAKES}` : "";
    const key = fork || !keyed ? "" : `; a key on the project's Setup page tests the real one on PRs that change its code`;
    lines.push("", `**Tested against a fake:** ${fakes.map((a) => a.about).join(", ")}${why}. What the app does with ${one ? "this service" : "these services"} was tested, not the real ${one ? "one" : "ones"}${key}.`);
  }
  for (const a of access.filter((x) => !x.real && x.recorded)) lines.push("", `**Recorded answers of ${a.about}**, replayed instead of the live service: ${a.why}.`);
  for (const a of access.filter((x) => x.real)) lines.push("", `**Real ${a.about}** with the project's key: ${a.why}.`);
  return lines;
}

/**
 * The data gespann's repair set up in the copy for this run (docs/recipe.md): a reviewer sees which
 * checks ran on records written straight into the copy rather than created through the app.
 */
export function dataLines(data: DataState[]): string[] {
  if (!data.length) return [];
  const list = data.map((d) => `${cell(d.what, 160)} (\`${cell(d.source, 120)}\`)`).join("; ");
  return ["", `**Data set up for this test:** ${list}. gespann wrote ${data.length === 1 ? "this record" : "these records"} straight into the copy, because no user can create ${data.length === 1 ? "it" : "them"} there during a test; checks on ${data.length === 1 ? "it" : "them"} show how the app treats such data, not how it comes about.`];
}

/** Checks the PR comment lists under the PDD Kit report note; the rest are on the run page. */
const PDD_MAX = 5;

/**
 * An opted-in PDD Kit report (docs/recipe.md#pdd-kit-report): the note MCP gives too, then the checks the
 * tester added from it. Advisory: those checks also stand in the usual lists, and the title count is unchanged.
 */
export function pddLines(base: string, pdd: PddSource, checks: Check[], runUrl: string): string[] {
  // The run page numbers checks in verdict order, before grouping them by result.
  const related = checks.flatMap((check, i) => check.pdd ? [{ check, n: i + 1 }] : []);
  const more = related.length - PDD_MAX;
  return [
    "",
    `**PDD Kit report:** ${pddNote(pdd, related.length)}`,
    ...(related.length ? [""] : []),
    ...related.slice(0, PDD_MAX).map(({ check, n }) =>
      `- ${icon(base, MARK[check.result] ?? UNKNOWN)} [Check ${n}](${runUrl}#check-${n}) ${checkText(check, 80)}`,
    ),
    ...(more > 0 ? ["", `${count(more, "more check")} on the [run page](${runUrl}).`] : []),
  ];
}

/** `1 check`, `3 checks`. */
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cap = (s: string) => `${s[0]?.toUpperCase() ?? ""}${s.slice(1)}`;

/**
 * Why gespann stopped before a verdict, from the run's error, and what the reader can do. It is never the
 * PR's verdict: the PR may be fine. The raw error goes into a folded block under it.
 */
export function stopCause(error: string): { title: string; what: string } {
  const e = error.toLowerCase();
  const rerun = "then use Rerun on the run page";
  const ssh = /^Sandbox cleanup on the (Linux SSH host \(SSH_HOST\)|macOS SSH host \(MACOS_SSH_HOST\)) failed/.exec(error)?.[1];
  if (ssh) return { title: `Could not test: cleanup failed on the ${ssh}`, what: `Ask the operator to confirm cleanup on the SSH host, ${rerun}.` };
  // `tester_exit_cause` in orchestrator/src/jobs/run.rs: the agent's own message after it may say anything, billing too.
  if (e.includes("the tester's account")) return { title: "Could not test: the tester could not run", what: `Check the tester's sign-in and usage limit in gespann's Settings, ${rerun}.` };
  if (/spending limit|test minutes|trial (has )?ended|billing/.test(e)) return { title: "Could not test: the plan's test minutes are used up", what: `Raise the spending limit or change the plan in gespann's Settings, ${rerun}.` };
  if (/sandbox|\bvm\b|out of memory|\boom\b|no space left|docker/.test(e)) return { title: "Could not test: the test machine failed", what: `This is usually brief: use Rerun on the run page. If it fails again, the run page shows the log.` };
  if (/codex|claude|openrouter|anthropic|openai|sign-?in|usage limit|rate limit|\b429\b|unauthori[sz]ed|\b401\b/.test(e)) return { title: "Could not test: the tester could not run", what: `Check the tester's sign-in and usage limit in gespann's Settings, ${rerun}.` };
  if (/recipe|env\.up|prepare|install|build|checkout|migrat|cannot find module/.test(e)) return { title: "Could not test: the app did not start in the test copy", what: `If this PR changes dependencies or the build, check those first. Otherwise fix the setup on the project's Setup page, ${rerun}.` };
  return { title: "Could not test: gespann stopped before a verdict", what: "Use Rerun on the run page. If it fails again, the run page shows the log." };
}

/** What the title needs to know about a run. */
type TitleInput = Pick<CommentInput, "outcome" | "judged" | "error" | "conflict" | "baseRef">;

/** A run skipped because the PR's other checks failed first (src/server/jobs.ts). */
export const SKIPPED_FOR_CHECKS = `${WORDS.skip}: other checks failed first`;

/**
 * The outcome in words with the one count that matters: the one source of the comment's title and the check's
 * title, also for a short report that leaves out the details. A run gespann could not finish is never a verdict.
 */
export function headline(c: TitleInput): { status: Status; text: string } {
  const v = c.judged?.verdict ?? null;
  if (c.conflict?.length) return { status: CONFLICT, text: `${WORDS.conflict} with ${c.baseRef}` };
  if (c.judged?.decision) return { status: VERDICT[c.outcome], text: c.judged.decision.headline };
  if (!v) {
    if (c.outcome === "SKIP") return { status: VERDICT.SKIP, text: /other checks failed/i.test(c.error ?? "") ? SKIPPED_FOR_CHECKS : WORDS.skip };
    return { status: UNTESTED, text: stopCause(c.error ?? "").title };
  }
  const checks = v.checks;
  const failed = checks.filter((x) => x.result === "fail" && !preExisting(x));
  const blocked = checks.filter((x) => x.result === "blocked");
  const passed = checks.filter((x) => x.result === "pass");
  const onBase = checks.filter(preExisting);
  const status = VERDICT[c.outcome];
  switch (c.outcome) {
    case "FAIL": {
      if (failed.length) return { status, text: `Failed: ${failed.length} of ${count(checks.length, "check")}` };
      const missed = (v.goals ?? []).filter((g) => g.result === "missed").length;
      if (missed) return { status, text: `Failed: ${count(missed, "issue goal")} missed` };
      if ((v.references ?? []).some((r) => r.target && r.result === "missed")) return { status, text: "Failed: the PR does not match the target image" };
      if (c.judged?.problems.length) return { status, text: "Failed: the tester's report was rejected" };
      return { status, text: "Failed" };
    }
    case "BLOCKED":
      // Every focus check failed at a step the PR does not reach, the same way on the base (`unshown`).
      if (!blocked.length && unshown(checks)) return { status, text: `${WORDS.blocked}: the change could not be shown, an earlier step fails on ${c.baseRef} too` };
      return { status, text: blocked.length ? `${WORDS.blocked}: ${blocked.length} of ${count(checks.length, "check")}` : "Blocked: not everything could be tested" };
    case "PASS":
      if (onBase.length) return { status, text: `Passed: ${count(passed.length, "check")}, ${onBase.length} already broken on ${c.baseRef}` };
      return { status, text: checks.length ? `${WORDS.pass}: ${count(checks.length, "check")}` : WORDS.pass };
    default:
      return { status, text: "Skipped: nothing to test in this change" };
  }
}

/** The gespann/verify check's title: the same words as the comment's title, so the PR's checks list and the comment agree. Use it for every finished check, also a short one. */
export function checkTitle(c: TitleInput): string {
  // A check's title is plain text: no backticks.
  if (c.conflict?.length) return conflictNote(c.baseRef, c.conflict).title.replace(/`/g, "").slice(0, 200);
  return headline(c).text.slice(0, 200);
}

/**
 * The comment's first lines: the status icon and `headline`, then the buttons. Every report of a run starts
 * with it, also a short one that leaves the details on the run page, so a run gespann could not finish never
 * reads as a failed PR.
 */
export function heading(c: TitleInput & Pick<CommentInput, "baseUrl">, buttons: string): string[] {
  const head = headline(c);
  return [`<h2>${icon(badges(c), head.status, 20)} ${esc(head.text)}</h2>`, "", buttons];
}

/** The raw error, folded: what support or the operator needs, not what a reviewer reads first. */
function errorDetails(error: string): string[] {
  const text = error.trim().slice(0, 2000);
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return ["", "<details><summary>What went wrong</summary>", "", `${fence}text`, text, fence, "", "</details>"];
}

/** One plain line on how the copy differed from production: shown even with the details folded, because a fake is not the real service. */
function setupSummary(access: AccessUse[], data: DataState[]): string {
  const names = (l: AccessUse[]) => l.map((a) => a.about).join(", ");
  const fakes = access.filter((a) => !a.real && !a.recorded);
  const recorded = access.filter((a) => !a.real && a.recorded);
  const real = access.filter((a) => a.real);
  const parts = [
    fakes.length ? `fakes stood in for ${names(fakes)}` : "",
    recorded.length ? `${names(recorded)} answered from a recording` : "",
    real.length ? `real ${names(real)}` : "",
    data.length ? `${count(data.length, "record")} set up by gespann` : "",
  ].filter(Boolean);
  return esc(cell(`How the test copy was set up: ${parts.join("; ")}`, 240).replace(/\\\|/g, "|"));
}

/** A part of the comment; the parts a reader can do without give way to a short line when the comment would be too long for GitHub. */
interface Part {
  lines: string[];
  short?: string[];
}

/** The parts joined; folded parts give way from the last one on until the comment fits GitHub's limit. */
function fit(parts: Part[], limit: number): string {
  const text = () => parts.flatMap((p) => p.lines).join("\n");
  for (let i = parts.length - 1; i >= 0 && text().length > limit; i--) {
    const p = parts[i] as Part;
    if (p.short) parts[i] = { lines: p.short };
  }
  const out = text();
  if (out.length <= limit) return out;
  // Cut at a line, never inside a tag or a table row, so GitHub shows no half element.
  const head = out.slice(0, limit - 80);
  return `${head.slice(0, Math.max(0, head.lastIndexOf("\n")))}\n\n…cut to fit GitHub. Everything is on the run page.`;
}

/**
 * The PR comment, read in five seconds: the verdict and its one count in the title, buttons to the run and
 * its video, one sentence of what happened, the merge gate, a GIF of the tester's path. Then what needs a
 * person: failed checks, then checks not tested, each with what was expected, what was seen and its
 * screenshot. Issue goals and target images follow; passed checks, how the copy was set up and the
 * screenshots are folded. A run gespann could not finish is never shown as a failed PR: grey icon, the
 * cause in one sentence and what to do. Status icons and buttons are images served by gespann
 * (web/src/brand.ts), not emoji. gespann edits this one comment per PR.
 */
export function renderComment(c: CommentInput): string {
  const base = badges(c);
  const trackerNotice = c.trackerNotice ? ["", esc(c.trackerNotice)] : [];
  if (c.trackerTitles) {
    const buttons = button(base, "view", "View in gespann", c.runUrl);
    return [
      ...heading(c, buttons),
      ...(c.gate ? ["", c.gate] : []),
      ...trackerNotice,
      "",
      "Sign in to gespann to see the test details and proof.",
      ...(c.trackerTitles.length ? ["", ...c.trackerTitles.map(({ ref, title }) => `- <code>${esc(cell(ref, 40))}</code> <code>${esc(cell(title, 160))}</code>`)] : []),
    ].join("\n");
  }
  const v = c.judged?.verdict ?? null;
  const checks = v?.checks ?? [];
  const passed = checks.filter((x) => x.result === "pass");
  const onBase = checks.filter(preExisting);
  const failed = checks.filter((x) => x.result === "fail" && !preExisting(x));
  const blocked = checks.filter((x) => x.result === "blocked");
  const inapplicable = checks.filter((x) => x.result === "not_applicable");

  // GitHub plays no video from another site, so the leading video is a button under the title.
  // change.mp4 is the part of the recording that shows what the PR changes; it leads when there is one.
  // With a feature flag, each state has a video of its own; the flag on shows the change.
  const videos = c.files.filter((f) => /\.(mp4|webm)$/i.test(f) && !sizeOfFile(f));
  const clip = videos.find((f) => f === CLIP);
  const whole = videos.find((f) => !CLIPS.has(f));
  const [off, on] = [FLAG_CLIP.off, FLAG_CLIP.on].map((f) => (videos.includes(f) ? f : undefined));
  const lead = clip ?? (off && on ? on : undefined);
  const buttons =
    button(base, "view", "View in gespann", c.runUrl) +
    (lead ? ` ${button(base, "change", "Watch the change", c.fileUrl(lead))}` : whole ? ` ${button(base, "recording", "Watch recording", c.fileUrl(whole))}` : "");

  const top: string[] = heading(c, buttons);
  if (c.conflict?.length) {
    const n = conflictNote(c.baseRef, c.conflict);
    top.push("", `Nothing was tested: the PR does not merge onto ${c.baseRef}. ${n.fix}`);
  } else if (c.judged?.decision) {
    const d = c.judged.decision;
    for (const line of d.lines) top.push("", esc(cell(line, 600)));
    if (d.fix) top.push("", esc(cell(d.fix, 600)));
    // What a test that did not count still observed (W-1): shown, never counted.
    for (const a of d.attempts.filter((a) => a.partial.length)) {
      top.push("", `What test ${a.n} observed before it stopped (not counted):`, "", ...a.partial.map((e) => `- ${esc(cell(e.observed, 300))}`));
    }
    if (v?.summary.trim()) top.push("", sentences(v.summary, 260));
  } else if (!v && c.outcome === "SKIP") {
    top.push("", `${cap(cell(c.error ?? "gespann did not test this head", 300))}.`.replace(/\.\.$/, "."));
  } else if (!v) {
    top.push("", `**This is not a verdict on the PR:** gespann could not finish its test. ${stopCause(c.error ?? "").what}`);
  } else if (c.judged?.problems.length) {
    // The tester's own words may say it passed: they come after why the report does not count.
    top.push("", `**Why it counts as failed:** gespann rejected the tester's report: ${c.judged.problems.map((p) => cell(p, 200).replace(/[.!?]+$/, "")).join("; ")}. Use Rerun on the run page for a new report.`);
    if (v.summary.trim()) top.push("", `The tester wrote: ${sentences(v.summary, 200)}`);
  } else if (v.summary.trim()) {
    top.push("", sentences(v.summary, 260));
  }
  if (c.gate) top.push("", c.gate);
  top.push(...trackerNotice);
  // GitHub plays no video in a comment but shows a GIF: the tester's path at the top, linked to the video it was made from.
  const full = [CLIP, FLAG_CLIP.on, RECORDING].find((f) => videos.includes(f)) ?? whole;
  if (c.files.includes(GIF) && !c.conflict?.length) top.push("", `<a href="${esc(full ? c.fileUrl(full) : c.runUrl)}"><img src="${esc(c.fileUrl(GIF))}" alt="The tester's path, sped up"></a>`);
  top.push(...openList(base, "Failed checks", failed, c), ...openList(base, "Blocked checks", blocked, c));
  if (c.files.includes(RECIPE_PATCH)) {
    top.push("", `**Suggested recipe patch:** gespann patched \`.gespann/\` for this run only to unblock a check. Review and commit [\`${RECIPE_PATCH}\`](${c.fileUrl(RECIPE_PATCH)}) to keep this fix in the repository.`);
  }
  if (v?.goals?.length) top.push("", "<h3>Issue goals</h3>", "", ...goalTable(base, v.goals, c.runUrl));
  const compared = v ? referenceLines(v, c) : { lines: [], shown: new Set<string>() };
  top.push(...compared.lines);
  const pairs = v ? beforeAfterShots(v, c) : { lines: [], shown: new Set<string>() };
  top.push(...pairs.lines);
  const sideBySide = v ? flagShots(v, c) : { lines: [], shown: new Set<string>() };
  if (v?.flags?.length) top.push("", ...flagLines(base, v), ...sideBySide.lines);
  // Neutral notes about the flags (a failed scan, a switch that restarted services): they change no outcome.
  const flagNotes = v ? (c.judged?.flagNotes ?? []) : [];
  if (flagNotes.length) top.push("", ...flagNotes.map((n) => `- Note: ${cell(n, 300)}`));
  const parts: Part[] = [{ lines: top }];
  if (inapplicable.length) parts.push({ lines: ["", "<h3>Not applicable</h3>", "", ...table(base, inapplicable)] });

  if (onBase.length) {
    const summary = `${count(onBase.length, "check")} ${onBase.length === 1 ? "fails" : "fail"} the same way on <code>${esc(c.baseRef)}</code>, so ${onBase.length === 1 ? "it does" : "they do"} not count against this PR`;
    parts.push({
      lines: ["", `<details><summary>${summary}</summary>`, "", "| Expected | Seen | Same on the base |", "|---|---|---|", ...onBase.map((x) => `| ${icon(base, SAME)} ${checkText(x, 80)} | ${cell(x.observed, 130)} | ${cell(x.pre_existing ?? "", 130)} |`), "", "</details>"],
      short: ["", `${cap(summary)}: listed on the [run page](${c.runUrl}).`],
    });
  }
  if (passed.length) {
    const summary = `${count(passed.length, "passed check")}`;
    parts.push({ lines: ["", `<details><summary>${summary}</summary>`, "", ...table(base, passed), "", "</details>"], short: ["", `${cap(summary)}: listed on the [run page](${c.runUrl}).`] });
  }
  const access = v ? (c.judged?.access ?? []) : [];
  const data = v ? (c.judged?.data ?? []) : [];
  if (access.length || data.length) parts.push({ lines: ["", `<details><summary>${setupSummary(access, data)}</summary>`, ...accessLines(access, c.fork), ...dataLines(data), "", "</details>"] });
  if (v && c.judged?.pdd) {
    const note = pddLines(base, c.judged.pdd, checks, c.runUrl);
    parts.push({ lines: note, short: note.slice(0, 2) });
  }

  const media: string[] = [];
  // The other videos, next to the one the button plays: the flag's two states and the whole test.
  const more = [off && on && lead !== clip ? `flag [off](${c.fileUrl(off)})` : off && on ? `flag [off](${c.fileUrl(off)}) and [on](${c.fileUrl(on)})` : "", lead && whole ? `[whole test](${c.fileUrl(whole)})` : ""].filter(Boolean);
  if (more.length) media.push("", `**More videos:** ${more.join(" · ")}`);
  // With the mirror, the leading video comes cut to each screen size too.
  const videoCuts = sizeCuts(clip ?? whole ?? "", c.files);
  if (videoCuts.length && (clip || !(off && on))) media.push("", `**Each screen size on its own:** ${videoCuts.map((x) => `[${x.size.name}](${c.fileUrl(x.file)})`).join(" · ")}`);
  if (c.sizeVideoNotices?.length) media.push("", "**Screen-size videos**", ...c.sizeVideoNotices.map((note) => `- ${note}`));
  parts.push({ lines: media });

  // Screenshots already side by side above are not repeated here.
  const proofs = [...new Set([...checks.flatMap((x) => x.proof ?? []), ...(v?.goals ?? []).flatMap((g) => g.proof ?? []), ...(v?.proof ?? [])])].filter((f) => IMAGE.test(f) && c.files.includes(f) && !sideBySide.shown.has(f) && !compared.shown.has(f) && !pairs.shown.has(f));
  const caption = (f: string, max = 48) => {
    const check = checks.find((x) => x.proof?.includes(f));
    return esc(cell(check ? splitTag(check).text : (v?.goals?.find((g) => g.proof?.includes(f))?.goal ?? f), max).replace(/\\\|/g, "|"));
  };
  const onRunPage = (n: number) => ["", `${count(n, "screenshot")}: on the [run page](${c.runUrl}).`];
  // A screenshot of the mirror shows every size at once: its sizes go next to each other, each as wide as its shape needs.
  const bySize = proofs.filter((f) => sizeCuts(f, c.files).length > 1);
  if (bySize.length) {
    const n = sizeCuts(bySize[0] as string, c.files).length;
    const lines = ["", `<details><summary>${bySize.length} ${bySize.length === 1 ? "screenshot" : "screenshots"} at ${n} screen sizes, each size on its own</summary>`, "", "<table>"];
    for (const f of bySize) {
      const cuts = sizeCuts(f, c.files);
      const total = cuts.reduce((t, x) => t + x.size.width / x.size.height, 0);
      lines.push(`<tr><td colspan="${cuts.length}"><b>${caption(f, 120)}</b> · <a href="${esc(c.fileUrl(f))}">all sizes</a></td></tr>`);
      lines.push(
        `<tr>${cuts.map((x) => `<td width="${Math.round((x.size.width / x.size.height / total) * 100)}%" valign="top"><a href="${esc(c.fileUrl(x.file))}"><img src="${esc(c.fileUrl(x.file))}" width="100%" alt="${esc(x.size.name)}: ${caption(f)}"></a><br><sub>${esc(x.size.name)} ${x.size.width}x${x.size.height}</sub></td>`).join("")}</tr>`,
      );
    }
    lines.push("</table>", "", "</details>");
    parts.push({ lines, short: onRunPage(bySize.length) });
  }
  const shown = proofs.filter((f) => !bySize.includes(f));
  if (shown.length) {
    const lines = ["", `<details><summary>${shown.length} ${bySize.length ? "other " : ""}${shown.length === 1 ? "screenshot" : "screenshots"}</summary>`, "", "<table>"];
    for (let i = 0; i < shown.length; i += 3) {
      const row = shown.slice(i, i + 3).map((f) => `<td width="33%" valign="top"><a href="${esc(c.fileUrl(f))}"><img src="${esc(c.fileUrl(f))}" width="100%" alt="${caption(f)}"></a><br><sub>${caption(f)}</sub></td>`);
      lines.push(`<tr>${row.join("")}</tr>`);
    }
    lines.push("</table>", "", "</details>");
    parts.push({ lines, short: onRunPage(shown.length) });
  }
  const tail: string[] = [];
  if (!v && !c.conflict?.length && c.outcome !== "SKIP" && c.error?.trim()) tail.push(...errorDetails(c.error));
  const merged = c.conflict?.length ? "does not merge onto" : "merged onto";
  tail.push("", `<sub>\`${c.head.slice(0, 7)}\` ${merged} \`${c.baseRef}\` · [Tested by gespann](${HOME})</sub>`);
  // The footer stays last whatever gives way above it.
  const footer = tail.join("\n");
  return `${fit(parts, COMMENT_LIMIT - footer.length - 1)}\n${footer}`;
}
