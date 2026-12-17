//! Facts recorded at finish and the decision made from the final, collected attempts.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Required {
    pub name: String,
    pub exit: Option<i32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    pub protocol: u8,
    pub run: String,
    pub doc: String,
    pub rule: Vec<String>,
    pub verdict: Value,
    pub kind: Option<String>,
    pub required: Vec<Required>,
    pub access: Vec<Value>,
    pub teardown_errors: Vec<String>,
    pub prepare_failure: Option<String>,
}

impl Receipt {
    pub fn matches(&self, run: &str) -> bool {
        self.protocol == 2
            && self.run == run
            && match self.doc.as_str() {
                "none" | "unreadable" => self.verdict.is_null(),
                "valid" | "rejected" => {
                    self.verdict["checks"].is_array()
                        && self.verdict["proof"].is_array()
                        && (self.doc != "valid" || matches!(self.kind.as_deref(), Some("PASS" | "FAIL" | "BLOCKED" | "SKIP")))
                        && self.verdict["verdict"].is_string()
                        && (self.doc == "valid") == self.rule.is_empty()
                }
                _ => false,
            }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Facts {
    pub n: u32,
    pub protocol: u8,
    pub tester: String,
    pub tester_cause: String,
    pub plan_saved: bool,
    pub acked: bool,
    pub finish_cause: String,
    pub doc: String,
    pub rule: Vec<String>,
    pub required: Vec<Required>,
    pub prepare_failure: Option<String>,
    pub cleanup: Option<String>,
    pub judged: Value,
    pub outcome: String,
    pub receipt: Option<Receipt>,
}

impl Facts {
    pub fn counts(&self) -> bool {
        self.acked && self.plan_saved && self.tester == "ok" && self.doc == "valid"
    }
    /// Only an acknowledged, clean startup failure has no test result to preserve.
    /// Never let a missing tester, a partial report or a required check qualify on its own.
    pub fn startup_failure(&self) -> Option<&str> {
        if self.n == 1 && self.protocol == 2 && self.acked && self.cleanup.is_none() && self.plan_saved
            && self.tester == "none" && self.doc == "none" && self.required.is_empty() && self.judged["verdict"].is_null()
            && self.receipt.as_ref()?.prepare_failure.is_some()
        {
            self.prepare_failure.as_deref().filter(|s| !s.trim().is_empty())
        } else {
            None
        }
    }
    fn cause(&self) -> String {
        if !self.acked {
            return self.finish_cause.clone();
        }
        if self.tester != "ok" {
            return self.tester_cause.clone();
        }
        if !self.plan_saved {
            return "could not keep the tester's plan".into();
        }
        format!("the report was {}", self.doc)
    }
}

fn entries<'a>(v: &'a Value, field: &str) -> &'a [Value] {
    v[field].as_array().map(Vec::as_slice).unwrap_or_default()
}

fn failure(e: &Value) -> bool {
    (e["result"] == "fail" && e["pre_existing"].as_str().is_none_or(|s| s.trim().is_empty())) || e["result"] == "missed"
}

fn observations(v: &Value) -> impl Iterator<Item = &Value> {
    entries(v, "checks")
        .iter()
        .chain(entries(v, "goals"))
        .chain(entries(v, "references").iter().filter(|r| r["target"] == true))
}

// M-11. A partial retest can add a failure but cannot replace a first observation.
pub(super) fn add_partial(first: &mut Value, second: &Value) -> Vec<String> {
    let mut files = vec![];
    for field in ["checks", "goals", "references"] {
        for row in entries(second, field).iter().filter(|e| failure(e) && (field != "references" || e["target"] == true)) {
            let rows = first.as_object_mut().unwrap().entry(field).or_insert_with(|| json!([])).as_array_mut().unwrap();
            if rows.contains(row) {
                continue;
            }
            let mut row = row.clone();
            if let Some(proof) = row["proof"].as_array_mut() {
                for path in proof {
                    if let Some(name) = path.as_str() {
                        files.push(name.to_owned());
                        *path = format!("second-{name}").into();
                    }
                }
            }
            rows.push(row);
        }
    }
    files
}

// M-14. Preserve recipe order. A later unfinished check cannot overwrite a recorded exit.
fn required(attempts: &[Facts]) -> Vec<Required> {
    let mut result: Vec<Required> = vec![];
    for a in attempts.iter().filter(|a| a.n <= 2 && a.acked) {
        for r in &a.required {
            if let Some(old) = result.iter_mut().find(|x| x.name == r.name) {
                if r.exit.is_some() {
                    old.exit = r.exit;
                }
            } else {
                result.push(r.clone());
            }
        }
    }
    result
}

// W-7. A required check that passed in the second test after it failed or did not finish in the first.
fn repaired_required(attempts: &[Facts]) -> Vec<String> {
    let reported = |n: u32, name: &str| attempts.iter().find(|a| a.n == n && a.acked).and_then(|a| a.required.iter().find(|r| r.name == name));
    let Some(second) = attempts.iter().find(|a| a.n == 2 && a.acked) else { return vec![] };
    second
        .required
        .iter()
        .filter(|r| r.exit == Some(0))
        .filter_map(|r| match reported(1, &r.name)?.exit {
            Some(0) => None,
            Some(code) => Some(format!("Required check \"{}\" exited {code} in the first test and passed after the copy was fixed.", r.name)),
            None => Some(format!("Required check \"{}\" did not finish in the first test and passed after the copy was fixed.", r.name)),
        })
        .collect()
}

const RERUN_PAGE: &str = "then use Rerun on the run page";
/// `stopCause` in src/server/comment.ts: the fix for the cause it names "the app did not start in the test copy".
fn setup_fix() -> String {
    format!("If this PR changes dependencies or the build, check those first. Otherwise fix the setup on the project's Setup page, {RERUN_PAGE}.")
}

/// The fix line `stopCause` (src/server/comment.ts) gives for this cause, word for word and in its order.
fn stop_fix(cause: &str) -> String {
    let e = cause.to_lowercase();
    let has = |pattern: &str| regex::Regex::new(pattern).is_ok_and(|r| r.is_match(&e));
    if regex::Regex::new(r"^Sandbox cleanup on the (Linux SSH host \(SSH_HOST\)|macOS SSH host \(MACOS_SSH_HOST\)) failed").is_ok_and(|r| r.is_match(cause)) {
        format!("Ask the operator to confirm cleanup on the SSH host, {RERUN_PAGE}.")
    } else if e.contains("the tester's account") {
        // `tester_exit_cause` in run.rs: the agent's own message after it may say anything, billing too.
        format!("Check the tester's sign-in and usage limit in gespann's Settings, {RERUN_PAGE}.")
    } else if has(r"spending limit|test minutes|trial (has )?ended|billing") {
        format!("Raise the spending limit or change the plan in gespann's Settings, {RERUN_PAGE}.")
    } else if has(r"sandbox|\bvm\b|out of memory|\boom\b|no space left|docker") {
        "This is usually brief: use Rerun on the run page. If it fails again, the run page shows the log.".into()
    } else if has(r"codex|claude|openrouter|anthropic|openai|sign-?in|usage limit|rate limit|\b429\b|unauthori[sz]ed|\b401\b") {
        format!("Check the tester's sign-in and usage limit in gespann's Settings, {RERUN_PAGE}.")
    } else if has(r"recipe|env\.up|prepare|install|build|checkout|migrat|cannot find module") {
        setup_fix()
    } else {
        "Use Rerun on the run page. If it fails again, the run page shows the log.".into()
    }
}

/// How a check, goal or target image is named in a line: its expectation, issue or image.
fn label(e: &Value) -> String {
    let name = ["expect", "issue", "image", "observed"].iter().find_map(|f| e[*f].as_str().filter(|s| !s.trim().is_empty())).unwrap_or("");
    format!("\"{}\"", name.trim().chars().take(120).collect::<String>())
}

/// A measured speed claim (`compare_measure` in verify.rs) leads the title with its numbers: alone when it decides
/// the outcome, after the title's own count when other checks do.
fn with_measure(judged: &Value, id: &str, headline: String) -> String {
    let Some(line) = judged["measure"]["line"].as_str().filter(|l| !l.trim().is_empty()) else { return headline };
    let open: Vec<&Value> = observations(&judged["verdict"]).filter(|e| failure(e) || e["result"] == "blocked").collect();
    let only = !open.is_empty() && open.iter().all(|c| c["id"] == "gespann:measure");
    match id {
        "D-14" => format!("Passed: {line}"),
        "D-1" if only => format!("Failed: {line}"),
        "D-12" if only => format!("Blocked: {line}"),
        _ => format!("{headline}; {line}"),
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Saved {
    pub judged: Value,
    pub error: Option<String>,
}

/// `uncollected`: why the run's files could not be collected at all (D-10a); `None` when the collection ran.
pub(super) fn decide(attempts: &[Facts], mut judged: Value, base: &str, notes: &[String], uncollected: Option<&str>) -> Saved {
    // After a failed startup, attempt 2 is the first actual test. Apply all the ordinary
    // gates to it (including an interrupted tester) and keep both attempts in history.
    let startup = attempts[0].startup_failure();
    let retry = attempts.get(1).filter(|a| a.n == 2 && startup.is_some());
    let first = retry.unwrap_or(&attempts[0]);
    let doc = &judged["verdict"];
    let checks = entries(doc, "checks");
    let count = |n, noun: &str| format!("{n} {noun}{}", if n == 1 { "" } else { "s" });
    let failed: Vec<_> = observations(doc).filter(|e| failure(e)).collect();
    let blocked: Vec<_> = observations(doc).filter(|e| e["result"] == "blocked").collect();
    let required = required(attempts);
    let flags = entries(doc, "untestedFlags");
    let mut winner = None;
    let mut lines: Vec<String> = vec![];
    let mut problems = vec![];
    let mut row = |id: &str, outcome: &str, headline: String, fix: String, details: Vec<String>| {
        if winner.is_none() {
            if matches!(id, "D-2" | "D-6" | "D-8") {
                problems.clone_from(&details);
            }
            winner = Some((id.to_owned(), outcome.to_owned(), headline, fix));
        }
        lines.extend(details);
    };
    let rerun = "Use Rerun.";
    let withheld = judged["access"].as_array().is_some_and(|a| a.iter().any(|u| u["withheld"] == true));
    if !failed.is_empty() {
        let n = checks.iter().filter(|c| failure(c)).count();
        let g = entries(doc, "goals").iter().filter(|c| failure(c)).count();
        let title = if n > 0 {
            format!("Failed: {n} of {}", count(checks.len(), "check"))
        } else if g > 0 {
            format!("Failed: {} missed", count(g, "issue goal"))
        } else {
            "Failed: the PR does not match the target image".into()
        };
        // The failed rows are the document's own rows: every representation lists them already.
        row("D-1", "FAIL", title, "Fix the change. The failed checks say what broke.".into(), vec![]);
    }
    let bad: Vec<_> = required.iter().filter_map(|r| r.exit.filter(|&x| x != 0).map(|exit| (r, exit))).collect();
    if let Some((r, exit)) = bad.first() {
        let more = if bad.len() > 1 { format!(" and {} more", bad.len() - 1) } else { String::new() };
        row(
            "D-2",
            "FAIL",
            format!("Failed: required check \"{}\" exited {exit}{more}", r.name),
            format!("Make {} pass on this branch.", r.name),
            bad.iter().map(|(r, x)| format!("alongside check \"{}\" exited {x}", r.name)).collect(),
        );
    }
    if !first.acked {
        row("D-3", "BLOCKED", "Could not test: the test did not finish".into(), rerun.into(), vec![first.finish_cause.clone()]);
    }
    if let Some(reason) = &first.prepare_failure {
        row("D-4", "BLOCKED", "Could not test: the app did not start in the test copy".into(), setup_fix(), vec![reason.clone()]);
    }
    let interrupted = first.prepare_failure.is_none() && (first.tester != "ok" || !first.plan_saved);
    if interrupted {
        let mut details = vec![];
        if first.tester != "ok" {
            details.push(first.tester_cause.clone());
        }
        if !first.plan_saved {
            details.push("could not keep the tester's plan".into());
        }
        row("D-5", "BLOCKED", "Could not test: the tester stopped before it finished".into(), stop_fix(&first.tester_cause), details);
    }
    let open: Vec<_> = required.iter().filter(|r| r.exit.is_none()).collect();
    if let Some(r) = open.first().filter(|_| attempts.iter().rev().find(|a| a.n <= 2 && a.acked).is_some_and(|a| a.tester == "ok")) {
        row(
            "D-6",
            "FAIL",
            format!("Failed: required check \"{}\" did not finish", r.name),
            format!("Make {} finish, or raise its time limit in the recipe.", r.name),
            open.iter().map(|r| format!("alongside check \"{}\" did not finish", r.name)).collect(),
        );
    }
    // Only a finish that reported can say what the tester left: an unreported one is D-3 (`doc` "unknown").
    if first.protocol == 2 && first.acked && first.prepare_failure.is_none() && matches!(first.doc.as_str(), "none" | "unreadable") {
        row(
            "D-7",
            "BLOCKED",
            "Could not test: the tester wrote no usable report".into(),
            rerun.into(),
            vec![if first.doc == "none" { "the tester wrote no verdict.json" } else { "verdict.json is not JSON" }.into()],
        );
    }
    // A rejected report, or the base merge's own validation of a valid one. Required-check exits are accounted for separately.
    let rules: Vec<String> = match first.doc.as_str() {
        "rejected" => first.rule.clone(),
        "valid" => entries(&judged, "problems").iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        _ => vec![],
    };
    if !rules.is_empty() || first.doc == "rejected" {
        row("D-8", "FAIL", "Failed: the tester's report was rejected".into(), "Use Rerun for a new report.".into(), rules);
    }
    if let Some(cause) = uncollected {
        row("D-10a", "BLOCKED", "Blocked: the test's files could not be collected".into(), rerun.into(), vec![cause.to_owned()]);
    }
    if let Some(flag) = flags.first().and_then(Value::as_str) {
        row(
            "D-11",
            "BLOCKED",
            "Blocked: not everything could be tested".into(),
            format!("Add a flags.switch command to the recipe that switches {flag} on the copy."),
            flags
                .iter()
                .filter_map(Value::as_str)
                .map(|f| format!("Feature flag {f} was never switched on in the test copy."))
                .collect(),
        );
    }
    if !blocked.is_empty() {
        let n = checks.iter().filter(|c| c["result"] == "blocked").count();
        let title = if n > 0 {
            format!("Blocked: {n} of {}", count(checks.len(), "check"))
        } else {
            "Blocked: not everything could be tested".into()
        };
        row(
            "D-12",
            "BLOCKED",
            title,
            blocked.iter().find_map(|e| e["fix"].as_str().filter(|f| !f.trim().is_empty())).map_or_else(
                // A key gespann withheld comes back with no Rerun: its check says what to correct (verify.ts).
                || if withheld { String::new() } else { rerun.into() },
                String::from,
            ),
            vec![],
        );
    }
    // Every focus check failed at a step the PR does not reach, the same way on the base (`unshown` in verify.rs):
    // nothing showed the change, so the run is not a PASS.
    if crate::verify::unshown(checks) {
        row(
            "D-12a",
            "BLOCKED",
            format!("Blocked: the change could not be shown, an earlier step fails on {base} too"),
            format!("Fix the failing step on {base}, then use Rerun."),
            checks
                .iter()
                .filter(|c| c["focus"] == true && c["result"] == "fail")
                .map(|c| format!("{}: {}", label(c), c["pre_existing"].as_str().unwrap_or("").trim()))
                .collect(),
        );
    }
    if doc["verdict"] == "SKIP" {
        row("D-13", "SKIP", "Skipped: nothing to test in this change".into(), String::new(), vec![]);
    }
    let on_base = checks.iter().filter(|c| c["result"] == "fail" && !failure(c)).count();
    let passed = if on_base > 0 {
        format!(
            "Passed: {}, {on_base} already broken on {base}",
            count(checks.iter().filter(|c| c["result"] == "pass").count(), "check")
        )
    } else {
        format!("Passed: {}", count(checks.len(), "check"))
    };
    let (id, outcome, headline, fix) = winner.unwrap_or_else(|| ("D-14".into(), "PASS".into(), passed, String::new()));
    let headline = with_measure(&judged, &id, headline);
    if let (Some(reason), Some(_)) = (startup, retry) {
        lines.push(format!("First startup failed before testing ({reason}). The result is from the retry after recipe repair."));
    }
    lines.extend(repaired_required(attempts));
    let mut history = vec![];
    for a in attempts {
        let mut partial = vec![];
        if a.n == 2 && retry.is_none() && !a.counts() {
            // M-11 added this test's failures as rows of the result: they count, the rest is shown as not counted.
            let (failed, seen): (Vec<_>, Vec<_>) =
                if a.acked { observations(&a.judged["verdict"]).filter(|e| !e["result"].is_null()).partition(|e| failure(e)) } else { Default::default() };
            let mut counted = vec![];
            if !failed.is_empty() {
                counted.push(format!("Its failed checks count: {}.", failed.iter().map(|e| label(e)).collect::<Vec<_>>().join(", ")));
            }
            // M-14: a required check's exit from this test replaces the first test's, so it counts too.
            let first_exit = |name: &str| attempts.iter().find(|x| x.n == 1 && x.acked).and_then(|x| x.required.iter().find(|r| r.name == name)).and_then(|r| r.exit);
            let exits: Vec<String> = a
                .required
                .iter()
                .filter(|r| a.acked && r.exit != first_exit(&r.name))
                .filter_map(|r| match r.exit? {
                    0 => Some(format!("\"{}\" passed", r.name)),
                    code => Some(format!("\"{}\" exited {code}", r.name)),
                })
                .collect();
            if !exits.is_empty() {
                counted.push(format!("Its required checks count: {}.", exits.join(", ")));
            }
            if counted.is_empty() {
                counted.push("The first test's result stands.".into());
            }
            lines.push(format!("The second test did not count: {}. {}", a.cause(), counted.join(" ")));
            partial.extend(seen);
        }
        if let Some(note) = &a.cleanup {
            lines.push(note.clone());
        }
        history.push(json!({"n":a.n,"tester":a.tester,"finish":if a.acked {"acked"} else {"unacked"},"doc":a.doc,"counts":a.counts(),"partial":partial}));
    }
    if matches!(id.as_str(), "D-1" | "D-2") && (!first.acked || interrupted) {
        lines.push(format!("The test did not run to its end: {}. The failure above was recorded before that.", first.cause()));
    }
    lines.extend_from_slice(notes);
    let mut error = None;
    // S-5: a run that could not finish its test reads as blocked also to a server that does not know `decision`.
    if matches!(id.as_str(), "D-3" | "D-5" | "D-7" | "D-10a") {
        let cause = lines.first().cloned().unwrap_or_default();
        if doc.is_object() {
            if let Some(checks) = judged["verdict"]["checks"].as_array_mut() {
                let expect = if id == "D-10a" { "The test's files reach gespann" } else { "The test finishes" };
                checks.push(json!({"id":"gespann:incomplete","expect":expect,"result":"blocked","observed":cause,"fix":fix}));
            }
        } else {
            error = Some(cause);
        }
    }
    if judged.is_null() {
        judged = json!({"verdict":null});
    }
    // An older server uses the presence of a document to enforce the merge gate. A
    // required command supplies its own result even when the tester supplied no document.
    if judged["verdict"].is_null() && matches!(id.as_str(), "D-2" | "D-6") {
        // No summary: the headline is the title already.
        judged["verdict"] = json!({"summary":"","checks":[],"proof":[]});
    }
    if judged["verdict"].is_object() {
        judged["verdict"]["verdict"] = json!(outcome);
    }
    judged["outcome"] = json!(outcome);
    judged["problems"] = json!(problems);
    judged["decision"] = json!({"v":2,"row":id,"outcome":outcome,"headline":headline,"lines":lines,"fix":if fix.is_empty(){None}else{Some(fix)},"attempts":history,"changed":[],"proof":[]});
    Saved { judged, error }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A complete, healthy first test (H-1): tester exit 0, finish reported, one passed check with a screenshot.
    fn first() -> Facts {
        Facts {
            n: 1,
            protocol: 2,
            tester: "ok".into(),
            tester_cause: "exit 17".into(),
            plan_saved: true,
            acked: true,
            finish_cause: "finish did not report a result (exit 17)".into(),
            doc: "valid".into(),
            rule: vec![],
            required: vec![],
            prepare_failure: None,
            cleanup: None,
            judged: json!({"verdict":{"verdict":"PASS","checks":[{"expect":"loads","result":"pass","observed":"OK","proof":["page.png"]}],"summary":"ready","proof":["page.png"]},"outcome":"PASS","problems":[]}),
            outcome: "PASS".into(),
            receipt: None,
        }
    }
    fn result(a: &Facts) -> Value {
        decide(std::slice::from_ref(a), a.judged.clone(), "main", &[], None).judged
    }
    fn failed_check(a: &mut Facts) {
        a.judged["verdict"]["checks"][0]["result"] = "fail".into();
        a.judged["verdict"]["verdict"] = "FAIL".into();
    }
    fn req(a: &mut Facts, code: Option<i32>) {
        a.required.push(Required { name: "tests".into(), exit: code });
    }
    #[test]
    fn a_measured_speed_claim_leads_the_title_with_its_numbers() {
        let line = "sidebar: p50 fell from 1,786 ms to 254 ms and p99 from 1,802 ms to 264 ms; 100 of 100 requests succeeded on each side";
        let measure = |a: &mut Facts, result: &str| {
            a.judged["measure"] = json!({ "line": line });
            a.judged["verdict"]["checks"].as_array_mut().unwrap().push(json!({"id":"gespann:measure","expect":"sidebar answers faster than on main","observed":"o","result":result}));
        };
        let mut a = first();
        measure(&mut a, "pass");
        assert_eq!(result(&a)["decision"]["headline"], format!("Passed: {line}"));
        let mut a = first();
        measure(&mut a, "fail");
        a.judged["verdict"]["verdict"] = "FAIL".into();
        assert_eq!(result(&a)["decision"]["headline"], format!("Failed: {line}"));
        let mut a = first();
        measure(&mut a, "blocked");
        assert_eq!(result(&a)["decision"]["headline"], format!("Blocked: {line}"));
        // Another failed check keeps its count first.
        let mut a = first();
        measure(&mut a, "pass");
        failed_check(&mut a);
        assert_eq!(result(&a)["decision"]["headline"], format!("Failed: 1 of 2 checks; {line}"));
        // Without a measurement the title is unchanged.
        assert_eq!(result(&first())["decision"]["headline"], "Passed: 1 check");
    }

    /// One test per row: the row that wins, its outcome and headline, and that the stored outcome is the decision's.
    macro_rules! decision_row {
        ($name:ident, $id:literal, $outcome:literal, $headline:literal, $setup:expr) => {
            #[test]
            fn $name() {
                let mut attempt = first();
                ($setup)(&mut attempt);
                let j = result(&attempt);
                assert_eq!(j["decision"]["row"], $id, "{j:#}");
                assert_eq!(j["outcome"], $outcome);
                assert_eq!(j["decision"]["outcome"], j["outcome"]);
                assert_eq!(j["decision"]["headline"], $headline);
                if j["verdict"].is_object() {
                    assert_eq!(j["verdict"]["verdict"], j["outcome"], "the stored document says the decided outcome");
                }
            }
        };
    }
    decision_row!(d_1_failed_check, "D-1", "FAIL", "Failed: 1 of 1 check", failed_check);
    decision_row!(d_2_required_check_exit, "D-2", "FAIL", "Failed: required check \"tests\" exited 7", |a: &mut Facts| req(a, Some(7)));
    decision_row!(d_3_finish_unacknowledged, "D-3", "BLOCKED", "Could not test: the test did not finish", |a: &mut Facts| a.acked = false);
    decision_row!(d_4_prepare_failure, "D-4", "BLOCKED", "Could not test: the app did not start in the test copy", |a: &mut Facts| {
        a.prepare_failure = Some("readiness timed out".into());
        a.tester = "none".into();
        a.doc = "none".into();
        a.judged = json!({"verdict":null,"outcome":"BLOCKED","problems":[]});
    });
    decision_row!(d_5_tester_stopped, "D-5", "BLOCKED", "Could not test: the tester stopped before it finished", |a: &mut Facts| a
        .tester =
        "abnormal".into());
    decision_row!(d_5_plan_lost, "D-5", "BLOCKED", "Could not test: the tester stopped before it finished", |a: &mut Facts| a.plan_saved =
        false);
    decision_row!(d_6_required_check_open, "D-6", "FAIL", "Failed: required check \"tests\" did not finish", |a: &mut Facts| req(a, None));
    decision_row!(d_7_no_report, "D-7", "BLOCKED", "Could not test: the tester wrote no usable report", |a: &mut Facts| {
        a.doc = "unreadable".into();
        a.judged["verdict"] = Value::Null;
    });
    decision_row!(d_8_report_rejected, "D-8", "FAIL", "Failed: the tester's report was rejected", |a: &mut Facts| {
        a.doc = "rejected".into();
        a.rule.push("proof files missing: page.png".into());
    });
    decision_row!(d_11_untested_flag, "D-11", "BLOCKED", "Blocked: not everything could be tested", |a: &mut Facts| a.judged["verdict"]
        ["untestedFlags"] =
        json!(["cart"]));
    decision_row!(d_12_blocked_check, "D-12", "BLOCKED", "Blocked: 1 of 1 check", |a: &mut Facts| a.judged["verdict"]["checks"][0]
        ["result"] = "blocked".into());
    decision_row!(d_12a_change_not_shown, "D-12a", "BLOCKED", "Blocked: the change could not be shown, an earlier step fails on main too", |a: &mut Facts| {
        let claim = json!({"expect":"export","result":"fail","focus":true,"observed":"500","pre_existing":"Ran on main without this PR and failed the same way: 500"});
        a.judged["verdict"]["checks"].as_array_mut().unwrap().push(claim);
    });
    decision_row!(d_14_excused_focus_claim_beside_a_shown_change, "D-14", "PASS", "Passed: 1 check, 1 already broken on main", |a: &mut Facts| {
        a.judged["verdict"]["checks"][0]["focus"] = json!(true);
        let claim = json!({"expect":"export","result":"fail","focus":true,"observed":"500","pre_existing":"Ran on main without this PR and failed the same way: 500"});
        a.judged["verdict"]["checks"].as_array_mut().unwrap().push(claim);
    });
    decision_row!(d_13_skip, "D-13", "SKIP", "Skipped: nothing to test in this change", |a: &mut Facts| {
        a.judged["verdict"]["verdict"] = "SKIP".into();
        a.judged["verdict"]["checks"] = json!([]);
    });
    decision_row!(d_14_pass, "D-14", "PASS", "Passed: 1 check", |_: &mut Facts| {});
    decision_row!(d_14_excused_claim, "D-14", "PASS", "Passed: 1 check, 1 already broken on main", |a: &mut Facts| {
        let claim = json!({"expect":"footer","result":"fail","observed":"broken","pre_existing":"Ran on main without this PR and failed the same way: broken"});
        a.judged["verdict"]["checks"].as_array_mut().unwrap().push(claim);
    });
    // H-9: a failure with nothing to show stays a failure.
    decision_row!(h_9_failure_without_screenshot, "D-1", "FAIL", "Failed: 1 of 1 check", |a: &mut Facts| {
        failed_check(a);
        a.judged["verdict"]["checks"][0]["proof"] = json!([]);
        a.judged["verdict"]["proof"] = json!([]);
    });

    #[test]
    fn d_1_fix_and_no_repeated_rows() {
        let mut a = first();
        failed_check(&mut a);
        let d = &result(&a)["decision"];
        assert_eq!(d["fix"], "Fix the change. The failed checks say what broke.");
        assert_eq!(d["lines"], json!([]), "the failed rows are the document's own rows");
    }
    #[test]
    fn d_12_fix_of_the_first_blocked_entry_or_rerun() {
        let mut a = first();
        a.judged["verdict"]["checks"][0]["result"] = "blocked".into();
        assert_eq!(result(&a)["decision"]["fix"], "Use Rerun.");
        a.judged["verdict"]["checks"][0]["fix"] = "fake the mail service".into();
        assert_eq!(result(&a)["decision"]["fix"], "fake the mail service");
    }
    #[test]
    fn d_12_a_withheld_key_is_not_fixed_by_rerun() {
        let mut a = first();
        a.judged["verdict"]["checks"][0]["result"] = "blocked".into();
        a.judged["access"] = json!([{"name":"SHOP_KEY","withheld":true}]);
        assert_eq!(result(&a)["decision"]["fix"], Value::Null);
    }
    #[test]
    fn d_5_never_passes_a_stopped_tester_that_wrote_pass() {
        let mut a = first();
        a.tester = "abnormal".into();
        let j = result(&a);
        assert_eq!(j["outcome"], "BLOCKED");
        assert_eq!(j["decision"]["lines"][0], "exit 17");
        assert_eq!(j["decision"]["fix"], "Use Rerun on the run page. If it fails again, the run page shows the log.");
        a.tester_cause = "exit 1: Codex usage limit reached".into();
        assert_eq!(result(&a)["decision"]["fix"], "Check the tester's sign-in and usage limit in gespann's Settings, then use Rerun on the run page.");
    }
    #[test]
    fn d_4_d_5_fix_is_the_servers_stop_text() {
        let mut a = first();
        a.prepare_failure = Some("the app never answered".into());
        assert_eq!(
            result(&a)["decision"]["fix"],
            "If this PR changes dependencies or the build, check those first. Otherwise fix the setup on the project's Setup page, then use Rerun on the run page."
        );
        // One cause per branch of `stopCause`, in its order: each fix must be the server's own, run by Node.
        let causes = [
            "Sandbox cleanup on the Linux SSH host (SSH_HOST) failed: exit 1",
            "exit 1: the tester's account is out of credits or over its usage limit (check your billing details)",
            "exit 1: billing: test minutes used up",
            "exit 1: sandbox service POST /exec: 500",
            "exit 1: HTTP 429",
            "exit 1: env.up failed",
            "ran out of time (30 min)",
        ];
        let script = "import { stopCause } from './src/server/comment.ts'; \
            process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map((c) => stopCause(c).what)));";
        let out = std::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
            .args(["--input-type=module", "-e", script, &json!(causes).to_string()])
            .output()
            .expect("start node");
        assert!(out.status.success(), "node stopCause failed: {}", String::from_utf8_lossy(&out.stderr));
        let server: Vec<String> = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(server.iter().collect::<std::collections::BTreeSet<_>>().len(), 6, "six different sentences: {server:?}");
        for (cause, fix) in causes.iter().zip(&server) {
            assert_eq!(&stop_fix(cause), fix, "{cause}");
        }
    }
    #[test]
    fn w_7_required_check_that_passed_after_the_repair() {
        let mut a = first();
        a.judged["verdict"]["checks"][0]["result"] = "blocked".into();
        req(&mut a, Some(7));
        let mut b = first();
        b.n = 2;
        req(&mut b, Some(0));
        let j = decide(&[a.clone(), b.clone()], b.judged.clone(), "main", &[], None).judged;
        assert_eq!(j["outcome"], "PASS", "M-14: the counted exit is the second test's");
        assert_eq!(j["decision"]["lines"], json!(["Required check \"tests\" exited 7 in the first test and passed after the copy was fixed."]));
        a.required[0].exit = None;
        let j = decide(&[a.clone(), b.clone()], b.judged.clone(), "main", &[], None).judged;
        assert_eq!(j["decision"]["lines"], json!(["Required check \"tests\" did not finish in the first test and passed after the copy was fixed."]));
        a.required[0].exit = Some(0);
        assert_eq!(decide(&[a, b.clone()], b.judged.clone(), "main", &[], None).judged["decision"]["lines"], json!([]));
    }
    #[test]
    fn d_10a_files_not_collected() {
        let a = first();
        let lost = Some("Could not collect the run files: 500");
        let j = decide(std::slice::from_ref(&a), a.judged.clone(), "main", &[], lost).judged;
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("BLOCKED"), Some("D-10a")));
        assert_eq!(j["decision"]["headline"], "Blocked: the test's files could not be collected");
        assert_eq!(j["decision"]["fix"], "Use Rerun.");
        assert_eq!(j["decision"]["lines"], json!(["Could not collect the run files: 500"]));
        assert_eq!(j["verdict"]["checks"][1]["result"], "blocked", "S-5: an older server reads it as blocked");
        assert_eq!(j["problems"], json!([]));
        let mut b = first();
        failed_check(&mut b);
        let j = decide(std::slice::from_ref(&b), b.judged.clone(), "main", &[], lost).judged;
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("FAIL"), Some("D-1")));
        assert_eq!(j["decision"]["lines"], json!(["Could not collect the run files: 500"]));
        let mut c = first();
        c.judged["verdict"]["verdict"] = "SKIP".into();
        c.judged["verdict"]["checks"] = json!([]);
        assert_eq!(decide(std::slice::from_ref(&c), c.judged.clone(), "main", &[], lost).judged["outcome"], "BLOCKED");
    }
    #[test]
    fn d_3_unread_report_is_not_called_missing() {
        let mut a = first();
        a.acked = false;
        a.doc = "unknown".into();
        a.judged = json!({"verdict":null,"problems":[]});
        let j = result(&a);
        assert_eq!(j["decision"]["row"], "D-3");
        assert_eq!(j["decision"]["lines"], json!(["finish did not report a result (exit 17)"]));
    }
    #[test]
    fn d_7_line_once() {
        let mut a = first();
        a.doc = "none".into();
        a.rule = vec!["the tester wrote no verdict.json".into()];
        a.judged = json!({"verdict":null,"problems":["the tester wrote no verdict.json"]});
        assert_eq!(result(&a)["decision"]["lines"], json!(["the tester wrote no verdict.json"]));
        req(&mut a, Some(7));
        let j = result(&a);
        assert_eq!(j["decision"]["row"], "D-2");
        assert_eq!(j["decision"]["lines"], json!(["alongside check \"tests\" exited 7", "the tester wrote no verdict.json"]));
        assert_eq!(j["verdict"]["summary"], "", "the headline is not repeated as the summary");
    }
    #[test]
    fn d_6_only_when_the_tester_ran_to_its_end() {
        let mut a = first();
        req(&mut a, None);
        a.tester = "abnormal".into();
        assert_eq!(result(&a)["decision"]["row"], "D-5", "the stopped tester explains the open check");
    }
    #[test]
    fn d_7_protocol_1_stays_as_the_old_judge() {
        let mut a = first();
        a.protocol = 1;
        a.doc = "rejected".into();
        a.rule = vec!["verdict.json is missing".into()];
        a.judged["verdict"] = Value::Null;
        let j = result(&a);
        assert_eq!(j["decision"]["row"], "D-8", "an old runner's missing report stays FAIL as all-old judges it");
        assert_eq!(j["outcome"], "FAIL");
    }
    #[test]
    fn reading_rule_first_match_sets_outcome_later_rows_add_lines() {
        let mut a = first();
        failed_check(&mut a);
        req(&mut a, Some(7));
        let j = result(&a);
        assert_eq!(j["decision"]["row"], "D-1");
        assert_eq!(j["decision"]["headline"], "Failed: 1 of 1 check");
        assert_eq!(j["decision"]["fix"], "Fix the change. The failed checks say what broke.");
        assert_eq!(j["decision"]["lines"], json!(["alongside check \"tests\" exited 7"]));
        assert_eq!(j["problems"], json!([]), "S-3: problems only when D-2, D-6 or D-8 wins");
        // Two BLOCKED rows: the flag rule wins, the blocked check adds nothing and changes nothing.
        let mut b = first();
        b.judged["verdict"]["untestedFlags"] = json!(["cart"]);
        b.judged["verdict"]["checks"][0]["result"] = "blocked".into();
        let j = result(&b);
        assert_eq!((j["decision"]["row"].as_str(), j["outcome"].as_str()), (Some("D-11"), Some("BLOCKED")));
    }
    #[test]
    fn w_1_second_test_that_does_not_count() {
        let a = first();
        let mut b = a.clone();
        b.n = 2;
        b.plan_saved = false;
        let j = decide(&[a.clone(), b], a.judged, "main", &[], None).judged;
        assert_eq!(j["outcome"], "PASS", "W-1 never changes the outcome");
        assert_eq!(j["decision"]["attempts"][1]["counts"], false);
        assert_eq!(
            j["decision"]["lines"][0],
            "The second test did not count: could not keep the tester's plan. The first test's result stands."
        );
        assert_eq!(j["decision"]["attempts"][1]["partial"][0]["observed"], "OK");
    }
    #[test]
    fn w_1_m_11_names_the_failures_that_count() {
        let a = first();
        let mut b = first();
        b.n = 2;
        b.tester = "abnormal".into();
        b.tester_cause = "exit 5".into();
        failed_check(&mut b);
        let mut merged = a.judged.clone();
        add_partial(&mut merged["verdict"], &b.judged["verdict"]);
        let j = decide(&[a, b], merged, "main", &[], None).judged;
        assert_eq!(j["outcome"], "FAIL");
        assert_eq!(j["decision"]["lines"], json!(["The second test did not count: exit 5. Its failed checks count: \"loads\"."]));
        assert_eq!(j["decision"]["attempts"][1]["partial"], json!([]), "a counted failure is not listed as not counted");
    }
    #[test]
    fn w_1_m_14_names_the_required_checks_that_count() {
        let mut a = first();
        a.judged["verdict"]["checks"][0]["result"] = "blocked".into();
        let mut b = first();
        b.n = 2;
        b.tester = "abnormal".into();
        b.tester_cause = "exit 5".into();
        for (exits, outcome, said) in [((0, 7), "FAIL", "\"tests\" exited 7"), ((7, 0), "BLOCKED", "\"tests\" passed")] {
            a.required = vec![Required { name: "tests".into(), exit: Some(exits.0) }];
            b.required = vec![Required { name: "tests".into(), exit: Some(exits.1) }];
            let j = decide(&[a.clone(), b.clone()], a.judged.clone(), "main", &[], None).judged;
            assert_eq!(j["outcome"], outcome, "{exits:?}");
            let line = format!("The second test did not count: exit 5. Its required checks count: {said}.");
            assert!(j["decision"]["lines"].as_array().unwrap().contains(&json!(line)), "{exits:?}: {}", j["decision"]["lines"]);
        }
    }
    #[test]
    fn w_4_cleanup_note_only() {
        let mut a = first();
        a.cleanup = Some("env.down failed".into());
        let j = result(&a);
        assert_eq!(j["outcome"], "PASS");
        assert_eq!(j["decision"]["lines"], json!(["env.down failed"]));
    }
    #[test]
    fn w_6_failure_recorded_before_the_interruption() {
        let mut a = first();
        a.acked = false;
        failed_check(&mut a);
        let j = result(&a);
        assert_eq!(j["outcome"], "FAIL", "a real FAIL stays FAIL");
        assert_eq!(j["decision"]["row"], "D-1");
        let last = j["decision"]["lines"].as_array().unwrap().last().unwrap().as_str().unwrap().to_owned();
        assert_eq!(
            last,
            "The test did not run to its end: finish did not report a result (exit 17). The failure above was recorded before that."
        );
        let mut b = first();
        b.tester = "abnormal".into();
        req(&mut b, Some(7));
        assert!(result(&b)["decision"]["lines"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l.as_str().unwrap().starts_with("The test did not run to its end: exit 17")));
    }
    #[test]
    fn m_1_first_observations_remain() {
        let mut a = first();
        failed_check(&mut a);
        let mut doc = a.judged["verdict"].clone();
        let original = doc.clone();
        add_partial(&mut doc, &first().judged["verdict"]);
        assert_eq!(doc, original, "a passing second test that does not count adds nothing");
    }
    #[test]
    fn m_11_only_the_failures_of_a_test_that_does_not_count() {
        let mut doc = first().judged["verdict"].clone();
        let second = json!({"checks":[{"expect":"new","result":"fail","proof":["second.png"]},{"result":"pass"},{"result":"fail","pre_existing":"on base"}],"goals":[{"result":"missed"}]});
        assert_eq!(add_partial(&mut doc, &second), ["second.png"]);
        assert_eq!(doc["checks"].as_array().unwrap().len(), 2);
        assert_eq!(doc["checks"][1]["proof"], json!(["second-second.png"]));
        assert_eq!(doc["goals"][0]["result"], "missed");
    }
    #[test]
    fn m_13_only_flags_the_runner_derived_count() {
        let mut a = first();
        a.judged["verdict"]["flags"] = json!([{"flag":"cart","tested":false}]);
        assert_eq!(result(&a)["outcome"], "PASS", "an old runner's result stays as it judged it");
        a.judged["verdict"]["untestedFlags"] = json!(["cart"]);
        assert_eq!(result(&a)["outcome"], "BLOCKED");
    }
    #[test]
    fn m_14_latest_reported_exit_of_the_pr_attempts() {
        let mut a = first();
        req(&mut a, Some(7));
        let mut b = a.clone();
        b.n = 2;
        b.required[0].exit = None;
        let mut base = a.clone();
        base.n = 3;
        base.required[0].exit = Some(0);
        assert_eq!(required(&[a.clone(), b.clone(), base])[0].exit, Some(7), "the base test is ignored, an open exit keeps the earlier one");
        b.required[0].exit = Some(0);
        assert_eq!(required(&[a.clone(), b.clone()])[0].exit, Some(0));
        b.acked = false;
        assert_eq!(required(&[a, b])[0].exit, Some(7), "an unreported finish counts nothing");
    }
    #[test]
    fn s_3_problems_only_for_d_2_d_6_d_8() {
        let mut a = first();
        a.doc = "rejected".into();
        a.rule = vec!["rejected".into()];
        assert_eq!(result(&a)["problems"], json!(["rejected"]));
        a.tester = "abnormal".into();
        assert_eq!(result(&a)["problems"], json!([]), "D-5 wins: a BLOCKED run never says why it counts as failed");
        req(&mut a, Some(7));
        assert_eq!(result(&a)["problems"], json!(["alongside check \"tests\" exited 7"]));
    }
    #[test]
    fn s_4_stores_the_final_document() {
        let mut a = first();
        failed_check(&mut a);
        let j = result(&a);
        assert_eq!(j["verdict"]["checks"], a.judged["verdict"]["checks"]);
        assert_eq!(j["verdict"]["proof"], a.judged["verdict"]["proof"]);
    }
    #[test]
    fn s_5_incomplete_check_or_the_cause_as_error() {
        let mut a = first();
        a.acked = false;
        let j = decide(std::slice::from_ref(&a), a.judged.clone(), "main", &[], None);
        assert_eq!(
            j.judged["verdict"]["checks"][1],
            json!({"id":"gespann:incomplete","expect":"The test finishes","result":"blocked","observed":"finish did not report a result (exit 17)","fix":"Use Rerun."})
        );
        assert_eq!(j.judged["verdict"]["verdict"], "BLOCKED");
        assert_eq!(j.error, None);
        a.judged["verdict"] = Value::Null;
        let j = decide(std::slice::from_ref(&a), a.judged.clone(), "main", &[], None);
        assert_eq!(j.judged["verdict"], Value::Null);
        assert_eq!(j.error, Some(a.finish_cause));
    }
    #[test]
    fn s_6_decision_shape() {
        let d = &result(&first())["decision"];
        assert_eq!(d["v"], 2);
        assert_eq!(d["fix"], Value::Null);
        assert_eq!(d["attempts"], json!([{"n":1,"tester":"ok","finish":"acked","doc":"valid","counts":true,"partial":[]}]));
        assert_eq!(d["changed"], json!([]));
        assert_eq!(d["proof"], json!([]));
    }
}
