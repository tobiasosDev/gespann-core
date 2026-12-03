/** A failed check whose behaviour is the same on the base branch: shown, but not the PR's fault. */
export const preExisting = (c) => c.result === "fail" && !!c.pre_existing;
/** A failed check the PR is to blame for. */
const failed = (c) => c.result === "fail" && !c.pre_existing;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const KINDS = new Set(["PASS", "FAIL", "BLOCKED", "SKIP"]);
const RESULTS = new Set(["pass", "fail", "blocked"]);
const GOALS = new Set(["met", "missed", "blocked"]);
const STATES = new Set(["off", "on"]);
const GAPS = new Set(["setup", "data"]);
const sameRef = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** A check's text as progress.json and verdict.json may both write it: without a leading `[size]`, case or extra spaces. */
export const sameCheck = (text) => text.replace(/^\s*\[[^\]]*\]\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
/**
 * Validates `verdict.json`. A verdict that breaks its own rules (PASS without proof,
 * BLOCKED with a failed check, proof files that do not exist) counts as FAIL. `issues` are the
 * linked issues the tester was given: each needs a goal, and a missed goal fails the PR. A failed
 * check marked `pre_existing` behaves the same on the base branch: it never fails the PR, unless it is a
 * focus check (`focus` there, or its text among `focus`, the focus checks of progress.json): a check of
 * what the PR changes is the PR's to pass, whatever the base does. `flags` are
 * the feature flags found in the diff: each needs an entry, and a tested flag needs checks with it
 * off and on, with a screenshot in each state the copy could reach. `references` are the images of the
 * PR text and the issues the tester was given: each needs an entry, and a target the copy does not
 * match fails the PR like a missed goal.
 */
export function judge(raw, proofExists, issues = [], flags = [], references = [], focus = []) {
    const focused = new Set(focus.map(sameCheck));
    if (raw === null)
        return { verdict: null, outcome: "FAIL", problems: ["the tester wrote no verdict.json"] };
    let v;
    try {
        v = JSON.parse(raw);
    }
    catch {
        return { verdict: null, outcome: "FAIL", problems: ["verdict.json is not JSON"] };
    }
    if (typeof v !== "object" || v === null || Array.isArray(v))
        return { verdict: null, outcome: "FAIL", problems: ["verdict.json is not an object"] };
    const problems = [];
    const written = String(v.verdict ?? "");
    if (!KINDS.has(written))
        problems.push(`unknown verdict ${JSON.stringify(written)}`);
    const entries = Array.isArray(v.checks) ? v.checks : [];
    const checks = [];
    for (const e of entries) {
        if (typeof e !== "object" || e === null) {
            problems.push("a check entry is not an object");
            continue;
        }
        const c = e;
        const result = String(c.result ?? "");
        if (!RESULTS.has(result))
            problems.push(`check result ${JSON.stringify(result)} is not pass, fail or blocked`);
        const proof = Array.isArray(c.proof) ? c.proof.map(String) : undefined;
        const fix = result === "blocked" && typeof c.fix === "string" && c.fix.trim() ? c.fix.trim() : undefined;
        const gap = fix && c.gap !== undefined && c.gap !== null ? String(c.gap) : undefined;
        if (gap !== undefined && !GAPS.has(gap))
            problems.push(`check gap ${JSON.stringify(gap)} is not setup or data`);
        const isFocus = c.focus === true || focused.has(sameCheck(String(c.expect ?? "")));
        const base = result === "fail" && !isFocus && typeof c.pre_existing === "string" && c.pre_existing.trim() ? c.pre_existing.trim() : undefined;
        const flag = typeof c.flag === "string" && c.flag.trim() ? c.flag.trim() : undefined;
        const state = c.state === undefined || c.state === null ? undefined : String(c.state);
        if (state !== undefined && !STATES.has(state))
            problems.push(`check state ${JSON.stringify(state)} is not off or on`);
        if (!!flag !== (state !== undefined))
            problems.push("a flag check needs both flag and state");
        checks.push({
            expect: String(c.expect ?? ""),
            observed: String(c.observed ?? ""),
            result: result,
            ...(proof ? { proof } : {}),
            ...(fix ? { fix } : {}),
            ...(gap && GAPS.has(gap) ? { gap: gap } : {}),
            ...(base ? { pre_existing: base } : {}),
            ...(isFocus ? { focus: true } : {}),
            ...(typeof c.same === "boolean" ? { same: c.same } : {}),
            ...(flag && state && STATES.has(state) ? { flag, state: state } : {}),
        });
    }
    const flagged = [];
    for (const e of Array.isArray(v.flags) ? v.flags : []) {
        if (typeof e !== "object" || e === null) {
            problems.push("a flag entry is not an object");
            continue;
        }
        const f = e;
        const how = typeof f.how === "string" && f.how.trim() ? f.how.trim() : undefined;
        const why = typeof f.why === "string" && f.why.trim() ? f.why.trim() : undefined;
        flagged.push({ flag: String(f.flag ?? "").trim(), tested: f.tested === true, ...(how ? { how } : {}), ...(why ? { why } : {}) });
    }
    for (const key of flags) {
        const n = flagged.filter((f) => f.flag === key).length;
        if (n !== 1)
            problems.push(n ? `flag ${key} judged ${n} times` : `no entry for the feature flag ${key} found in the diff`);
    }
    for (const f of flagged) {
        if (!f.flag)
            problems.push("flag entry without the flag's key");
        else if (f.tested) {
            for (const st of ["off", "on"]) {
                const own = checks.filter((c) => c.flag === f.flag && c.state === st);
                if (!own.length)
                    problems.push(`flag ${f.flag} tested without a check with it ${st}`);
                // The run page and PR comment put the two states side by side: a state the copy reached needs a picture.
                else if (own.some((c) => c.result !== "blocked") && !own.some((c) => c.proof?.some((x) => IMAGE.test(x))))
                    problems.push(`flag ${f.flag} tested ${st} without a screenshot`);
            }
        }
        else if (!f.why)
            problems.push(`flag ${f.flag} not tested without saying why`);
    }
    for (const key of new Set(checks.flatMap((c) => (c.flag ? [c.flag] : []))))
        if (!flagged.some((f) => f.flag === key && f.tested))
            problems.push(`checks for the flag ${key}, which the verdict does not list as tested`);
    const goals = [];
    for (const e of Array.isArray(v.goals) ? v.goals : []) {
        if (typeof e !== "object" || e === null) {
            problems.push("a goal entry is not an object");
            continue;
        }
        const g = e;
        const result = String(g.result ?? "");
        if (!GOALS.has(result))
            problems.push(`goal result ${JSON.stringify(result)} is not met, missed or blocked`);
        const proof = Array.isArray(g.proof) ? g.proof.map(String) : undefined;
        goals.push({ issue: String(g.issue ?? ""), goal: String(g.goal ?? ""), observed: String(g.observed ?? ""), result: result, ...(proof ? { proof } : {}) });
    }
    for (const ref of issues) {
        const n = goals.filter((g) => sameRef(g.issue, ref)).length;
        if (n !== 1)
            problems.push(n ? `issue ${ref} judged ${n} times` : `no goal judged for issue ${ref}`);
    }
    for (const g of goals)
        if (!issues.some((ref) => sameRef(g.issue, ref)))
            problems.push(`goal for ${JSON.stringify(g.issue)}, which is no issue this PR resolves`);
    const refs = [];
    for (const e of Array.isArray(v.references) ? v.references : []) {
        if (typeof e !== "object" || e === null) {
            problems.push("a reference entry is not an object");
            continue;
        }
        const r = e;
        if (typeof r.target !== "boolean")
            problems.push(`image ${String(r.image ?? "")} without "target": true or false`);
        const target = r.target === true;
        const result = target ? String(r.result ?? "") : undefined;
        if (result !== undefined && !GOALS.has(result))
            problems.push(`reference result ${JSON.stringify(result)} is not met, missed or blocked`);
        const proof = Array.isArray(r.proof) ? r.proof.map(String) : undefined;
        refs.push({ image: String(r.image ?? "").trim(), target, why: String(r.why ?? ""), observed: String(r.observed ?? ""), ...(result ? { result: result } : {}), ...(proof ? { proof } : {}) });
    }
    for (const file of references) {
        const n = refs.filter((r) => r.image === file).length;
        if (n !== 1)
            problems.push(n ? `image ${file} judged ${n} times` : `no entry for the image ${file} from the PR or its issues`);
    }
    for (const r of refs) {
        if (!references.includes(r.image))
            problems.push(`reference ${JSON.stringify(r.image)}, which is no image the tester was given`);
        if (!r.why.trim())
            problems.push(`image ${r.image} without what it shows`);
        if (r.target && r.result !== "met" && !r.observed.trim())
            problems.push(`image ${r.image} not matched without an observation`);
        // The run page and PR comment show the target next to the copy: a comparison needs the picture it was made with.
        if (r.target && (r.result === "met" || r.result === "missed") && !r.proof?.some((x) => IMAGE.test(x)))
            problems.push(`image ${r.image} compared without a screenshot of the copy`);
    }
    const targets = refs.filter((r) => r.target);
    const proof = Array.isArray(v.proof) ? v.proof.map(String) : [];
    const missed = goals.some((g) => g.result === "missed") || targets.some((r) => r.result === "missed");
    const blockedGoal = goals.some((g) => g.result === "blocked") || targets.some((r) => r.result === "blocked");
    // A FAIL whose only failures are already on the base branch is what the other checks make it; the verdict keeps what the tester wrote.
    let kind = written;
    if (written === "FAIL" && !missed && !checks.some(failed) && checks.some(preExisting))
        kind = checks.some((c) => c.result === "blocked") || blockedGoal ? "BLOCKED" : "PASS";
    const verdict = { verdict: written, summary: String(v.summary ?? ""), checks, ...(goals.length ? { goals } : {}), ...(refs.length ? { references: refs } : {}), ...(flagged.length ? { flags: flagged } : {}), proof };
    if (kind === "PASS") {
        if (!checks.length)
            problems.push("PASS without checks");
        if (checks.some((c) => c.result !== "pass" && !preExisting(c)))
            problems.push("PASS with a check that did not pass");
        if (goals.some((g) => g.result !== "met"))
            problems.push("PASS with an issue goal that was not met");
        if (targets.some((r) => r.result !== "met"))
            problems.push("PASS with a target image the copy does not match");
        if (!proof.some((f) => IMAGE.test(f)))
            problems.push("PASS without a screenshot in proof");
    }
    else if (kind === "BLOCKED") {
        if (!checks.some((c) => c.result === "blocked") && !blockedGoal)
            problems.push("BLOCKED without a blocked check");
        if (checks.some(failed))
            problems.push("BLOCKED with a failed check");
        if (goals.some((g) => g.result === "missed"))
            problems.push("BLOCKED with a missed issue goal");
        if (targets.some((r) => r.result === "missed"))
            problems.push("BLOCKED with a target image the copy does not match");
        if (checks.some((c) => c.result === "blocked" && !c.observed.trim()))
            problems.push("blocked check without an observation");
    }
    else if (kind === "FAIL") {
        if (!checks.some(failed) && !missed)
            problems.push("FAIL without a failed check");
    }
    else if (kind === "SKIP") {
        // An issue asks for a change; "nothing observable changed" cannot meet it, nor a picture of the result.
        if (issues.length && (!goals.length || goals.some((g) => g.result !== "met")))
            problems.push("SKIP although the PR resolves an issue whose goal was not met");
        if (targets.some((r) => r.result !== "met"))
            problems.push("SKIP although a target image was not matched");
    }
    if (goals.some((g) => !g.goal.trim()))
        problems.push("goal without the issue's goal");
    if (goals.some((g) => g.result !== "met" && !g.observed.trim()))
        problems.push("goal without an observation");
    const all = [...proof, ...checks.flatMap((c) => c.proof ?? []), ...goals.flatMap((g) => g.proof ?? []), ...refs.flatMap((r) => r.proof ?? [])];
    const missing = [...new Set(all.filter((f) => f.includes("/") || f.startsWith(".") || !proofExists(f)))];
    if (missing.length)
        problems.push(`proof files missing: ${missing.join(", ")}`);
    return { verdict, outcome: problems.length ? "FAIL" : kind, problems };
}
/** Where the orchestrator leaves what the first test settled, in the second test's work dir. */
export const SETTLED = "settled.json";
const entriesOf = (v, key) => (Array.isArray(v[key]) ? v[key].filter((e) => typeof e === "object" && e !== null) : []);
/** How a blocked entry reads that the second test left out: it stays blocked (`NOT_AGAIN` in orchestrator/src/verify.rs). */
const NOT_AGAIN = "The second test did not test this again after the copy was fixed. Before: ";
/** Starts the summary's part about the second test (`AFTER_FIX` in orchestrator/src/verify.rs). */
const AFTER_FIX = "After the copy was fixed, the checks it had blocked were tested again";
const blocked = (e) => e.result === "blocked";
/** Deep equality of two JSON values, whatever their key order (`==` on `serde_json::Value` in orchestrator/src/verify.rs). */
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const openReference = (r) => r.target === true && blocked(r);
const noted = (e, prefix) => {
    const o = String(e.observed ?? "");
    return o.startsWith(prefix) ? e : { ...e, observed: `${prefix}${o}` };
};
/**
 * A check as both tests name it (`check_key` in orchestrator/src/verify.rs): its whole text, a leading `[size]` or `[flag state]`
 * included, without case or extra spaces, and its flag and state. The same text at two screen sizes or in two flag states stays two
 * checks: a desktop pass never answers a check the copy blocked on the phone.
 */
const checkKey = (c) => JSON.stringify([String(c.expect ?? "").replace(/\s+/g, " ").trim().toLowerCase(), typeof c.flag === "string" ? c.flag : "", typeof c.state === "string" ? c.state : ""]);
/**
 * The second test's verdict.json added to what the first test settled (`settle` in orchestrator/src/verify.rs,
 * the first test's whole verdict): the second test ran only what the copy blocked before. Every check that
 * passed or failed stays as it was, a failure included: the second test never replaces it; one it ran again
 * with the same result counts once. Every blocked check, goal and target image takes the second test's
 * result, and stays blocked when the second test has none, so a second test that skipped never passes it.
 * A flag takes the second test's entry, unless only the first test tested it. The verdict follows from all
 * entries together; `judge` then holds it to the rules. The orchestrator's `merge_settled` does the same
 * and is the result that counts.
 */
export function mergeSettled(settled, second) {
    const first = entriesOf(settled, "checks");
    const next = entriesOf(second, "checks");
    const used = next.map(() => false);
    // Independent of the order of the first test's entries: a settled check first sets aside its own unchanged copy
    // (a second test that already merged), then blocked checks take the rest of their key. A blocked check that finds
    // nothing else takes a set-aside copy: a rerun that happens to read exactly like a settled pass answers it. Only
    // then does a settled check absorb a rerun with its result. A pass never eats the rerun a blocked check needs.
    const copy = next.map(() => false);
    for (const f of first.filter((f) => !blocked(f))) {
        const i = next.findIndex((n, j) => !used[j] && same(n, f));
        if (i >= 0)
            used[i] = copy[i] = true;
    }
    // A blocked check's own left-over copy (a second test that already merged and left it blocked) answers nothing:
    // the check writes it again itself when nothing else answers it, so two blocked checks of one key never grow by one.
    for (const f of first.filter(blocked)) {
        const left = noted(f, NOT_AGAIN);
        const i = next.findIndex((n, j) => !used[j] && same(n, left));
        if (i >= 0)
            used[i] = true;
    }
    const answers = first.map((f) => {
        if (!blocked(f))
            return [f];
        const key = checkKey(f);
        let found = next.flatMap((n, i) => (!used[i] && checkKey(n) === key ? [i] : []));
        if (!found.length)
            found = next.flatMap((n, i) => (copy[i] && checkKey(n) === key ? [i] : [])).slice(0, 1);
        for (const i of found)
            used[i] = true;
        for (const i of found)
            copy[i] = false;
        return found.length ? found.map((i) => next[i]) : [noted(f, NOT_AGAIN)];
    });
    for (const f of first.filter((f) => !blocked(f))) {
        const key = checkKey(f);
        next.forEach((n, i) => {
            if (!used[i] && checkKey(n) === key && n.result === f.result)
                used[i] = true;
        });
    }
    const checks = [...answers.flat(), ...next.filter((_, i) => !used[i])];
    const has = (v, key) => Array.isArray(v[key]);
    // `fits`: which of the second test's entries can answer one; a blocked target image only a comparison with it as a target.
    const byKey = (key, id, open, fits) => {
        if (!has(settled, key) && !has(second, key))
            return undefined;
        const first = entriesOf(settled, key);
        const later = entriesOf(second, key);
        const out = first.map((f) => {
            const s = later.find((n) => sameRef(String(n[id] ?? ""), String(f[id] ?? "")));
            if (s && fits(s) && (open(f) || s.result === "missed"))
                return s;
            return open(f) ? noted(f, NOT_AGAIN) : f;
        });
        for (const n of later)
            if (!first.some((f) => sameRef(String(f[id] ?? ""), String(n[id] ?? ""))))
                out.push(n);
        return out;
    };
    const goals = byKey("goals", "issue", blocked, () => true);
    const references = byKey("references", "image", openReference, (n) => n.target === true);
    let flags;
    if (has(settled, "flags") || has(second, "flags")) {
        const first = entriesOf(settled, "flags");
        const later = entriesOf(second, "flags");
        flags = first.map((f) => {
            const n = later.find((x) => x.flag === f.flag);
            return n && !(f.tested === true && n.tested !== true) ? n : f;
        });
        for (const n of later)
            if (!first.some((f) => f.flag === n.flag))
                flags.push(n);
    }
    const proof = [...new Set([...(Array.isArray(settled.proof) ? settled.proof : []), ...(Array.isArray(second.proof) ? second.proof : [])].map(String))];
    const all = [...checks, ...(goals ?? []), ...(references ?? []).filter((r) => r.target === true)];
    const verdict = all.some((e) => e.result === "fail" || e.result === "missed") ? "FAIL" : all.some(blocked) ? "BLOCKED" : "PASS";
    const s2 = String(second.summary ?? "").trim();
    const summary = s2.includes(AFTER_FIX) ? s2 : [String(settled.summary ?? "").trim(), s2 ? `${AFTER_FIX}: ${s2}` : `${AFTER_FIX}.`].filter(Boolean).join(" ");
    return { verdict, summary, checks, ...(goals ? { goals } : {}), ...(references ? { references } : {}), ...(flags ? { flags } : {}), proof };
}
