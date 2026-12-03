import { alertRules } from "./alerts.js";
export const CAUSES = ["real_bug", "environment_gap", "false_alarm", "other", "unclear"];
const OUTCOMES = ["PASS", "FAIL", "BLOCKED", "SKIP"];
const DAY = 86_400_000;
export const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const short = (sha) => sha.slice(0, 7);
/** The Monday (UTC) of the week `ms` falls in, `YYYY-MM-DD`. */
export function weekOf(ms) {
    const d = new Date(ms);
    const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
    return day(monday);
}
/** A `YYYY-MM-DD` that is a real date; its week is the week it falls in. */
export function validWeek(s) {
    return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && day(Date.parse(`${s}T00:00:00Z`)) === s;
}
function judgedOf(run) {
    try {
        return run.verdict ? JSON.parse(run.verdict) : null;
    }
    catch {
        return null;
    }
}
/** The run gave the PR a verdict; otherwise it could not test (error) or tested nothing (conflict). */
function endedAs(r) {
    if (r.conflict)
        return "conflict";
    if (r.status === "done" && r.outcome)
        return r.outcome;
    return "error";
}
/** A SKIP says nothing observable changed: it never shows that a failed flow works. */
const passed = (r) => endedAs(r) === "PASS";
/**
 * The cause of one FAIL or BLOCKED verdict, from what gespann knows: its checks and the PR's later runs.
 * `later`: the PR's runs after this one, oldest first. In the order of docs/measure.md: real bug,
 * environment gap, false alarm, other; without evidence for any of them, `unclear`.
 */
export function causeOf(run, later) {
    const j = judgedOf(run);
    const v = j?.verdict ?? null;
    const checks = v?.checks ?? [];
    const failed = checks.some((c) => c.result === "fail" && !c.pre_existing) || !!v?.goals?.some((g) => g.result === "missed") || !!v?.references?.some((r) => r.target && r.result === "missed");
    const blocked = checks.filter((c) => c.result === "blocked");
    const sameHead = later.find((r) => r.head === run.head && passed(r));
    const fixedBy = later.find((r) => r.head !== run.head && passed(r));
    if (failed && fixedBy && !sameHead)
        return { cause: "real_bug", evidence: `a later commit fixed it: ${short(fixedBy.head)} passed in run #${fixedBy.id}`, by: fixedBy.id };
    if (blocked.length || v?.goals?.some((g) => g.result === "blocked")) {
        const c = blocked[0];
        return { cause: "environment_gap", evidence: c ? `the copy lacked what a check needed: ${firstLine(c.fix ?? c.observed)}` : "an issue goal could not be checked in the copy" };
    }
    if (failed && sameHead)
        return { cause: "false_alarm", evidence: `the same head passed on a rerun, run #${sameHead.id}`, by: sameHead.id };
    if (!v || j?.problems?.length)
        return { cause: "other", evidence: j?.problems?.[0] ? `the run broke: ${firstLine(j.problems[0])}` : "the run broke: no verdict" };
    return { cause: "unclear", evidence: later.length ? "no later run passed yet" : "no later run yet: no fix and no rerun" };
}
function firstLine(s, max = 160) {
    const t = s.trim().split("\n")[0] ?? "";
    return t.length > max ? `${t.slice(0, max)}…` : t;
}
const zero = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));
/** The report of the week starting `week` (a Monday; any day counts as its week). `now` decides whether the week is over. */
export function weeklyReport(db, p, week, now = Date.now()) {
    const monday = weekOf(Date.parse(`${week}T00:00:00Z`));
    const from = Date.parse(`${monday}T00:00:00Z`);
    const to = from + 7 * DAY;
    const ended = db.endedRuns(p.id, new Date(from).toISOString(), new Date(to).toISOString());
    const all = db.runsOfPrs(p.id, [...new Set(ended.map((r) => r.pr))]);
    const verdicts = { ...zero(OUTCOMES), total: 0 };
    const causes = zero(CAUSES);
    const items = [];
    const prs = new Set();
    let errors = 0;
    let conflicts = 0;
    for (const r of ended) {
        const as = endedAs(r);
        if (as === "error")
            errors++;
        else if (as === "conflict")
            conflicts++;
        else {
            verdicts[as]++;
            verdicts.total++;
            prs.add(r.pr);
            if (as === "FAIL" || as === "BLOCKED") {
                const later = all.filter((x) => x.pr === r.pr && x.id > r.id && x.status !== "cancelled");
                const c = causeOf(r, later);
                causes[c.cause]++;
                items.push({ run: r.id, pr: r.pr, title: r.title, head: r.head, outcome: as, ...c });
            }
        }
    }
    const steps = db.repairSteps(ended.map((r) => r.id));
    const healed = { tried: 0, fixed: 0, data: 0, after: zero([...OUTCOMES, "error"]) };
    for (const r of ended) {
        const s = steps.get(r.id);
        if (!s?.tried)
            continue;
        healed.tried++;
        if (!s.fixed)
            continue;
        healed.fixed++;
        if (judgedOf(r)?.data?.length)
            healed.data++;
        const as = endedAs(r);
        healed.after[as === "conflict" ? "error" : as]++;
    }
    return {
        project: { id: p.id, repo: p.repo },
        week: monday,
        end: day(to - DAY),
        partial: now < to,
        runs: ended.length,
        prs: prs.size,
        verdicts,
        errors,
        conflicts,
        causes,
        healed,
        merged: db.mergedPrs(p.id, new Date(from).toISOString(), new Date(to).toISOString()).length,
        acceptance: null,
        items,
    };
}
// ---- the weekly mail
export const CAUSE_LABEL = {
    real_bug: "Real bugs",
    environment_gap: "Environment gaps",
    false_alarm: "False alarms",
    other: "Run broke",
    unclear: "Not clear yet",
};
const MEASURE = "https://github.com/tobiasosDev/gespann-core/blob/main/docs/measure.md";
export function reportUrl(baseUrl, r) {
    return `${baseUrl}/projects/${r.project.id}/report?week=${r.week}`;
}
export function reportMail(baseUrl, r, owner) {
    const v = r.verdicts;
    const bad = v.FAIL + v.BLOCKED;
    const lines = [`Hi ${owner.name || owner.login},`, "", `What gespann did for ${r.project.repo} from ${r.week} to ${r.end} (UTC):`, ""];
    lines.push(`PRs tested: ${r.prs}`);
    lines.push(`Verdicts: ${v.total} (PASS ${v.PASS}, FAIL ${v.FAIL}, BLOCKED ${v.BLOCKED}, SKIP ${v.SKIP})`);
    if (r.errors || r.conflicts)
        lines.push(`Not tested: ${r.errors} could not test, ${r.conflicts} merge ${r.conflicts === 1 ? "conflict" : "conflicts"}`);
    if (bad) {
        lines.push("", `Why the ${bad} FAIL and BLOCKED ${bad === 1 ? "verdict" : "verdicts"} happened:`);
        for (const c of CAUSES)
            lines.push(`- ${CAUSE_LABEL[c]}: ${r.causes[c]} / ${bad}`);
    }
    if (r.healed.tried) {
        const h = r.healed;
        lines.push("", `Gaps gespann fixed itself: ${h.fixed} of ${h.tried} ${h.tried === 1 ? "try" : "tries"}${h.data ? ` (${h.data} with data set up for the run)` : ""}.`);
        if (h.fixed)
            lines.push(`After the fix: PASS ${h.after.PASS}, FAIL ${h.after.FAIL}, BLOCKED ${h.after.BLOCKED}, SKIP ${h.after.SKIP}, could not test ${h.after.error}.`);
    }
    lines.push("", `Merged PRs: ${r.merged}`);
    lines.push("Acceptance time per PR: not measured. gespann does not see how long someone tests a PR by hand.");
    lines.push("", `Details: ${reportUrl(baseUrl, r)}`, `How these are counted: ${MEASURE}`, `Turn this mail off: ${baseUrl}/settings#mail`);
    const subject = `gespann weekly report for ${r.project.repo}: ${r.prs} ${r.prs === 1 ? "PR" : "PRs"} tested, ${r.week} to ${r.end}`;
    return { to: owner.email, subject, text: `${lines.join("\n")}\n` };
}
/**
 * Mails each owner the report of the week that ended last, once per project and week, for projects
 * with a run that ended or a PR merged in it (merged PRs gespann did not test are worth knowing). An owner without an address or with the mail turned off gets none; a
 * failed send is tried again on the next call. Without a mail server nothing is marked, so the mail
 * still goes out once one is set up that week. Returns the project ids it mailed.
 */
export async function sendWeeklyReports(d) {
    if (!d.mailer.sends)
        return [];
    const now = (d.now ?? Date.now)();
    const thisWeek = Date.parse(`${weekOf(now)}T00:00:00Z`);
    const week = day(thisWeek - 7 * DAY);
    const from = new Date(thisWeek - 7 * DAY).toISOString();
    const to = new Date(thisWeek).toISOString();
    const mailed = [];
    for (const id of d.db.projectsActiveIn(from, to)) {
        const p = d.db.project(id);
        const owner = p ? d.db.user(p.owner_id) : undefined;
        if (!p || !owner?.email)
            continue;
        if (!alertRules(d.db, owner.id).find((r) => r.id === "weekly")?.on)
            continue;
        if (!d.db.markReportMailed(p.id, week))
            continue;
        try {
            await d.mailer.send(reportMail(d.baseUrl, weeklyReport(d.db, p, week, now), owner));
            mailed.push(p.id);
        }
        catch (err) {
            d.db.unmarkReportMailed(p.id, week);
            console.error(JSON.stringify({ level: "error", at: "weekly report mail", project: p.id, week, message: err instanceof Error ? err.message : String(err) }));
        }
    }
    return mailed;
}
/** Looks every hour, first a minute after start: the week's mail goes out early on Monday (UTC). */
export function startWeeklyReports(d) {
    const go = () => void sendWeeklyReports(d).then((ids) => ids.length && console.log(JSON.stringify({ level: "info", message: `mailed the weekly report of ${ids.length} ${ids.length === 1 ? "project" : "projects"}` })), (err) => console.error(JSON.stringify({ level: "error", at: "weekly report mail", message: err.message })));
    setTimeout(go, 60_000).unref();
    setInterval(go, 3_600_000).unref();
}
