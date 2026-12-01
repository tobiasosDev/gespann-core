import { sizeFile, sizeOfFile } from "../verify/sizes.ts";
import { preExisting, type AccessUse, type Check, type DataState, type Goal, type Judged, type Reference, type Verdict, type VerdictKind } from "../verify/verdict.ts";
import { VIEWPORTS, type Viewport } from "../verify/viewports.ts";

export interface CommentInput {
  outcome: VerdictKind;
  judged: Judged | null;
  /** Why there is no verdict, when gespann itself failed. */
  error?: string | null;
  /** Files of the run that were kept; proof outside this list is not shown. */
  files: string[];
  fileUrl: (file: string) => string;
  runUrl: string;
  head: string;
  baseRef: string;
  /** The merge gate's line, empty when the PR is not gated. */
  gate?: string;
  /** Files in conflict when the head does not merge onto the base: the PR was not tested. */
  conflict?: string[] | null;
  /** The PR comes from a fork: every outside service ran as a fake. */
  fork?: boolean;
}

const ICON: Record<VerdictKind, string> = { PASS: "✅", FAIL: "❌", BLOCKED: "⛔", SKIP: "⏭️" };
const MARK: Record<Check["result"], string> = { pass: "✅", fail: "❌", blocked: "⛔" };
const GOAL: Record<Goal["result"], string> = { met: "✅ met", missed: "❌ missed", blocked: "⛔ blocked" };
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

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
    title: `Not tested: the PR has merge conflicts with ${baseRef} in ${fileList(files)}`,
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

function table(checks: Check[]): string[] {
  return ["| | Check | What the tester saw |", "|:-:|---|---|", ...checks.map((x) => `| ${MARK[x.result] ?? "❔"} | ${cell(x.expect, 80)} | ${cell(x.observed, 130)} |`)];
}

/** The issue's ref, linked to its page when the goal carries one (GitHub links `#12` by itself; Linear ids it does not). */
function issueCell(g: Goal): string {
  const ref = cell(g.issue, 40);
  return g.url && /^https?:\/\/[^\s()<>]+$/.test(g.url) ? `[${ref}](${g.url})` : ref;
}

/** Whether the PR reaches what each linked issue asks for; always in the open, it is the PR's purpose. */
function goalTable(goals: Goal[]): string[] {
  return ["| Issue | Goal | Result | What the tester saw |", "|---|---|---|---|", ...goals.map((g) => `| ${issueCell(g)} | ${cell(g.goal, 80)} | ${GOAL[g.result] ?? "❔"} | ${cell(g.observed, 130)} |`)];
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
        `<tr><td colspan="2">${GOAL[r.result ?? "blocked"] ?? "❔"} · from ${esc(fromText(r))} · ${esc(cell(r.observed || r.why, 200).replace(/\\\|/g, "|"))}</td></tr>`,
      );
      if (shot) shown.add(shot);
    }
    lines.push("</table>");
  }
  const others = refs.filter((r) => !r.target);
  if (others.length) lines.push("", `🖼️ ${others.length === 1 ? "One image" : `${others.length} images`} in the PR or its issues ${others.length === 1 ? "is" : "are"} no target: ${others.map((r) => `${cell(r.why, 90)} (${fromText(r)})`).join("; ")}.`);
  return { lines, shown };
}

/** The state of a flag's checks in one state: passed, failed (the PR's fault), or blocked. */
function stateMark(checks: Check[], flag: string, state: "off" | "on"): string {
  const own = checks.filter((x) => x.flag === flag && x.state === state);
  if (own.some((x) => x.result === "fail" && !preExisting(x))) return "❌";
  if (own.some((x) => x.result === "blocked")) return "⛔";
  return own.length ? "✅" : "❔";
}

/** One line per feature flag the PR touches: off (no user notices the PR) and on (the change works). */
function flagLines(v: Verdict): string[] {
  return (v.flags ?? []).map((f) =>
    f.tested
      ? `- Feature flag \`${cell(f.flag, 60)}\`: off ${stateMark(v.checks, f.flag, "off")} behaves as before the PR · on ${stateMark(v.checks, f.flag, "on")} the change works`
      : `- Feature flag \`${cell(f.flag, 60)}\`: not tested, ${cell(f.why ?? "", 160)}`,
  );
}

/** The run's videos: the whole test, the part that shows the change, and that part per flag state (orchestrator/src/jobs/run.rs). */
export const CLIP = "change.mp4";
export const FLAG_CLIP = { off: "change-flag-off.mp4", on: "change-flag-on.mp4" } as const;
const CLIPS = new Set<string>([CLIP, ...Object.values(FLAG_CLIP)]);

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

/** Why a fork run faked every outside service, for the PR comment, the run page and MCP. */
export const FORK_FAKES = "the PR comes from a fork, and gespann never hands the project's keys to code from a fork";

/** Which outside services the run faked and which it reached for real (docs/access.md). */
export function accessLines(access: AccessUse[], fork = false): string[] {
  const fakes = access.filter((a) => !a.real && !a.recorded);
  const lines: string[] = [];
  if (fakes.length) {
    const one = fakes.length === 1;
    const why = fork ? `, because ${FORK_FAKES}` : "";
    const key = fork ? "" : `; a key on the project's Setup page tests the real one on PRs that change its code`;
    lines.push("", `🎭 **Tested against a fake:** ${fakes.map((a) => a.about).join(", ")}${why}. What the app does with ${one ? "this service" : "these services"} was tested, not the real ${one ? "one" : "ones"}${key}.`);
  }
  for (const a of access.filter((x) => !x.real && x.recorded)) lines.push("", `📼 **Recorded answers of ${a.about}**, replayed by gespann's recording proxy: ${a.why}.`);
  for (const a of access.filter((x) => x.real)) lines.push("", `🔑 **Real ${a.about}** with the project's key: ${a.why}.`);
  return lines;
}

/**
 * The data gespann's repair set up in the copy for this run (docs/recipe.md): a reviewer sees which
 * checks ran on records written straight into the copy rather than created through the app.
 */
export function dataLines(data: DataState[]): string[] {
  if (!data.length) return [];
  const list = data.map((d) => `${cell(d.what, 160)} (\`${cell(d.source, 120)}\`)`).join("; ");
  return ["", `🧪 **Data set up for this test:** ${list}. gespann wrote ${data.length === 1 ? "this record" : "these records"} straight into the copy, because no user can create ${data.length === 1 ? "it" : "them"} there during a test; checks on ${data.length === 1 ? "it" : "them"} show how the app treats such data, not how it comes about.`];
}

/**
 * The PR comment, short on purpose: outcome and count in the title, the summary, the merge gate,
 * the checks that need a person in the open, and passed checks and screenshots folded away.
 * gespann edits this one comment per PR.
 */
export function renderComment(c: CommentInput): string {
  const v = c.judged?.verdict ?? null;
  const checks = v?.checks ?? [];
  const passed = checks.filter((x) => x.result === "pass");
  const onBase = checks.filter(preExisting);
  const open = checks.filter((x) => x.result !== "pass" && !preExisting(x));
  const lines: string[] = [];
  if (c.conflict?.length) {
    const n = conflictNote(c.baseRef, c.conflict);
    lines.push("### 🔀 gespann: not tested, merge conflict", "", `> ${n.title}.`, "", n.fix);
  } else if (!v) {
    lines.push("### ⚠️ gespann could not test this PR", "", `> ${cell(c.error ?? "The run produced no verdict.", 300)}`);
  } else {
    const count = checks.length ? ` · ${passed.length}/${checks.length} checks passed${onBase.length ? ` · ${onBase.length} already on \`${c.baseRef}\`` : ""}` : "";
    lines.push(`### ${ICON[c.outcome]} gespann: ${c.outcome}${count}`);
    if (v.summary.trim()) lines.push("", `> ${sentences(v.summary, 260)}`);
  }
  if (c.gate) lines.push("", c.gate);
  for (const p of c.judged?.problems ?? []) if (v) lines.push("", `⚠️ Verdict rejected: ${cell(p, 200)}`);
  if (v?.goals?.length) lines.push("", ...goalTable(v.goals));
  const compared = v ? referenceLines(v, c) : { lines: [], shown: new Set<string>() };
  lines.push(...compared.lines);
  const sideBySide = v ? flagShots(v, c) : { lines: [], shown: new Set<string>() };
  if (v?.flags?.length) lines.push("", ...flagLines(v), ...sideBySide.lines);
  if (v) lines.push(...accessLines(c.judged?.access ?? [], c.fork), ...dataLines(c.judged?.data ?? []));
  if (open.length) lines.push("", ...table(open));
  if (onBase.length)
    lines.push(
      "",
      `**Already on \`${c.baseRef}\`**: ${onBase.length === 1 ? "this check fails" : "these checks fail"} on the base branch the same way, so ${onBase.length === 1 ? "it does" : "they do"} not count against this PR.`,
      "",
      "| | Check | What the tester saw | Same on the base |",
      "|:-:|---|---|---|",
      ...onBase.map((x) => `| 🔁 | ${cell(x.expect, 80)} | ${cell(x.observed, 130)} | ${cell(x.pre_existing ?? "", 130)} |`),
    );
  if (passed.length) lines.push("", `<details><summary>✅ ${passed.length} passed ${passed.length === 1 ? "check" : "checks"}</summary>`, "", ...table(passed), "", "</details>");

  // GitHub plays no video from another site, so the recording is a link, above the screenshots.
  // change.mp4 is the part of the recording that shows what the PR changes; it leads when there is one.
  // With a feature flag, each state has a video of its own.
  const videos = c.files.filter((f) => /\.(mp4|webm)$/i.test(f) && !sizeOfFile(f));
  const clip = videos.find((f) => f === CLIP);
  const whole = videos.find((f) => !CLIPS.has(f));
  const [off, on] = [FLAG_CLIP.off, FLAG_CLIP.on].map((f) => (videos.includes(f) ? f : undefined));
  const states = off && on ? ` · flag [off](${c.fileUrl(off)}) and [on](${c.fileUrl(on)})` : "";
  if (clip) lines.push("", `🎬 **[Watch the change](${c.fileUrl(clip)})** in the tester's recording${states}${whole ? ` · [whole test](${c.fileUrl(whole)})` : ""}`);
  else if (off && on) lines.push("", `🎬 **Watch the change** with the flag [off](${c.fileUrl(off)}) and [on](${c.fileUrl(on)})${whole ? ` · [whole test](${c.fileUrl(whole)})` : ""}`);
  else if (whole) lines.push("", `🎬 **[Watch the recording](${c.fileUrl(whole)})** of the tester's screen`);
  // With the mirror, the leading video comes cut to each screen size too.
  const videoCuts = sizeCuts(clip ?? whole ?? "", c.files);
  if (videoCuts.length > 1 && (clip || !(off && on))) lines.push("", `📐 **Each screen size on its own:** ${videoCuts.map((x) => `[${x.size.name}](${c.fileUrl(x.file)})`).join(" · ")}`);

  // Screenshots already side by side above are not repeated here.
  const proofs = [...new Set([...checks.flatMap((x) => x.proof ?? []), ...(v?.goals ?? []).flatMap((g) => g.proof ?? []), ...(v?.proof ?? [])])].filter((f) => IMAGE.test(f) && c.files.includes(f) && !sideBySide.shown.has(f) && !compared.shown.has(f));
  const caption = (f: string, max = 48) => esc(cell(checks.find((x) => x.proof?.includes(f))?.expect ?? v?.goals?.find((g) => g.proof?.includes(f))?.goal ?? f, max).replace(/\\\|/g, "|"));
  // A screenshot of the mirror shows every size at once: its sizes go next to each other, each as wide as its shape needs.
  const bySize = proofs.filter((f) => sizeCuts(f, c.files).length > 1);
  if (bySize.length) {
    const n = sizeCuts(bySize[0] as string, c.files).length;
    lines.push("", `<details><summary>📐 ${bySize.length} ${bySize.length === 1 ? "screenshot" : "screenshots"} at ${n} screen sizes, each size on its own</summary>`, "", "<table>");
    for (const f of bySize) {
      const cuts = sizeCuts(f, c.files);
      const total = cuts.reduce((t, x) => t + x.size.width / x.size.height, 0);
      lines.push(`<tr><td colspan="${cuts.length}"><b>${caption(f, 120)}</b> · <a href="${esc(c.fileUrl(f))}">all sizes</a></td></tr>`);
      lines.push(
        `<tr>${cuts.map((x) => `<td width="${Math.round(((x.size.width / x.size.height) / total) * 100)}%" valign="top"><a href="${esc(c.fileUrl(x.file))}"><img src="${esc(c.fileUrl(x.file))}" width="100%" alt="${esc(x.size.name)}: ${caption(f)}"></a><br><sub>${esc(x.size.name)} ${x.size.width}x${x.size.height}</sub></td>`).join("")}</tr>`,
      );
    }
    lines.push("</table>", "", "</details>");
  }
  const shown = proofs.filter((f) => !bySize.includes(f));
  if (shown.length) {
    lines.push("", `<details><summary>📸 ${shown.length} ${bySize.length ? "other " : ""}${shown.length === 1 ? "screenshot" : "screenshots"}</summary>`, "", "<table>");
    for (let i = 0; i < shown.length; i += 3) {
      const row = shown.slice(i, i + 3).map((f) => `<td width="33%" valign="top"><a href="${esc(c.fileUrl(f))}"><img src="${esc(c.fileUrl(f))}" width="100%" alt="${caption(f)}"></a><br><sub>${caption(f)}</sub></td>`);
      lines.push(`<tr>${row.join("")}</tr>`);
    }
    lines.push("</table>", "", "</details>");
  }
  const merged = c.conflict?.length ? "does not merge onto" : "merged onto";
  lines.push("", `<sub>\`${c.head.slice(0, 7)}\` ${merged} \`${c.baseRef}\` · [Full run](${c.runUrl}) · gespann</sub>`);
  return lines.join("\n");
}
