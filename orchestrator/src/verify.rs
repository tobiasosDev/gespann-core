//! What the orchestrator reads from a run: screen sizes (as `src/verify/viewports.ts` stores them), live
//! progress (read by the UI as `src/verify/progress.ts`), same-screen screenshots and copy gaps.
//! Verdicts stay `serde_json::Value`: the in-sandbox CLI writes and judges them.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---- viewports.ts

/// A browser size the tester checks the app at, chosen per project on the Setup page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Viewport {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
}

/// Common device sizes in CSS pixels, smallest first.
pub static VIEWPORTS: LazyLock<Vec<Viewport>> = LazyLock::new(|| {
    [
        ("phone-s", "Small phone", 375, 667),
        ("phone-l", "Large phone", 430, 932),
        ("tablet", "Tablet", 768, 1024),
        ("laptop", "Laptop", 1280, 800),
        ("desktop", "Desktop", 1440, 900),
        ("desktop-l", "Large desktop", 1920, 1080),
    ]
    .into_iter()
    .map(|(id, name, width, height)| Viewport { id: id.into(), name: name.into(), width, height })
    .collect()
});

/// The project's stored list (`phone-s,desktop`), as known sizes in preset order; unknown ids drop out.
pub fn viewports_of(stored: &str) -> Vec<Viewport> {
    let ids: Vec<&str> = stored.split(',').map(str::trim).collect();
    VIEWPORTS.iter().filter(|v| ids.contains(&v.id.as_str())).cloned().collect()
}

/// The virtual screen a run needs so the browser window fits what the tester looks at: the window
/// adds Chromium's tab strip and toolbar (about 90 px) and sits 10 px from the screen's corner.
/// One size: the window at that size. Two or more: the mirror (`src/verify/mirror.ts`), every size
/// side by side, capped at a 4K screen. None without sizes: the sandbox keeps its default screen.
pub fn screen_for(viewports: &[Viewport]) -> Option<String> {
    let (w, h) = match viewports {
        [] => return None,
        [v] => (v.width, v.height),
        _ => mirror_canvas(viewports),
    };
    Some(format!("{}x{}x24", (w + 20).max(1440), (h + 120).max(900)))
}

/// `mirrorCanvas` in mirror.ts: frames left to right at full size, a new row when the next would pass
/// the widest row, plus the mirror's padding, labels and bar.
pub fn mirror_canvas(viewports: &[Viewport]) -> (u32, u32) {
    const PAD: u32 = 16;
    const GAP: u32 = 16;
    const LABEL: u32 = 24;
    const BAR: u32 = 96;
    const MAX: (u32, u32) = (3820, 2040);
    let inner = MAX.0 - 2 * PAD;
    let (mut x, mut y, mut row, mut width) = (0, 0, 0, 0);
    for v in viewports {
        if x > 0 && x + v.width > inner {
            x = 0;
            y += row + GAP;
            row = 0;
        }
        width = width.max(x + v.width);
        x += v.width + GAP;
        row = row.max(v.height + LABEL);
    }
    ((width + 2 * PAD).min(MAX.0), (y + row + BAR + 2 * PAD).min(MAX.1))
}

// ---- progress.ts

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Sandbox,
    Copy,
    Read,
    Checks,
    Verdict,
}

pub const STAGES: [Stage; 5] = [Stage::Sandbox, Stage::Copy, Stage::Read, Stage::Checks, Stage::Verdict];

impl Stage {
    pub fn name(self) -> &'static str {
        match self {
            Stage::Sandbox => "sandbox",
            Stage::Copy => "copy",
            Stage::Read => "read",
            Stage::Checks => "checks",
            Stage::Verdict => "verdict",
        }
    }
}

/// When each stage started; a stage is done when the next one has started.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StageTimes {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
}

impl StageTimes {
    fn slot(&mut self, s: Stage) -> &mut Option<String> {
        match s {
            Stage::Sandbox => &mut self.sandbox,
            Stage::Copy => &mut self.copy,
            Stage::Read => &mut self.read,
            Stage::Checks => &mut self.checks,
            Stage::Verdict => &mut self.verdict,
        }
    }
    pub fn get(&self, s: Stage) -> Option<&String> {
        match s {
            Stage::Sandbox => self.sandbox.as_ref(),
            Stage::Copy => self.copy.as_ref(),
            Stage::Read => self.read.as_ref(),
            Stage::Checks => self.checks.as_ref(),
            Stage::Verdict => self.verdict.as_ref(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveCheck {
    pub expect: String,
    /// None while the check is planned or running.
    pub result: Option<String>,
    /// The tester said it is on this check now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed: Option<String>,
    /// When the server first saw the result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// When the server first saw the tester on this check ("running").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<String>,
    /// The tester marked it as a check of what the PR changes: the clip of the change covers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus: Option<bool>,
    /// A check of a feature flag the PR touches: the state ("off" or "on") the copy ran it in. Each
    /// state gets a clip of its own, shown side by side.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Said {
    pub at: String,
    pub text: String,
}

/// Live progress of a run, as `runs.progress` holds it for the run page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    #[serde(default)]
    pub at: StageTimes,
    /// 2 when the copy was fixed and the tester runs again.
    #[serde(default = "one")]
    pub attempt: u32,
    /// When the sandbox stage ended, kept when a second attempt starts the copy again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_done: Option<String>,
    #[serde(default)]
    pub checks: Vec<LiveCheck>,
    /// What the tester said it is doing, newest last, at most `TRAIL`.
    #[serde(default)]
    pub now: Vec<Said>,
    /// When the recording of this attempt started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording_at: Option<String>,
}

fn one() -> u32 {
    1
}

pub const TRAIL: usize = 3;
const MAX_CHECKS: usize = 20;
const MAX_TEXT: usize = 300;

pub fn empty_progress() -> Progress {
    Progress { at: StageTimes::default(), attempt: 1, sandbox_done: None, checks: vec![], now: vec![], recording_at: None }
}

fn current(p: &Progress) -> Option<Stage> {
    STAGES.iter().rev().copied().find(|s| p.at.get(*s).is_some())
}

/// Starts `stage` now. A later attempt starts over from the copy, with no checks from the attempt before.
pub fn start_stage(p: &Progress, stage: Stage, at: &str, attempt: Option<u32>) -> Progress {
    let attempt = attempt.unwrap_or(p.attempt);
    // Already running (the copy of a second attempt, after its fix): the stage keeps its start.
    if attempt == p.attempt && current(p) == Some(stage) {
        return p.clone();
    }
    let sandbox_done = p.sandbox_done.clone().or_else(|| p.at.copy.clone());
    let mut next = if attempt == p.attempt {
        p.clone()
    } else {
        Progress { at: StageTimes { sandbox: p.at.sandbox.clone(), ..Default::default() }, attempt, sandbox_done, checks: vec![], now: vec![], recording_at: None }
    };
    // A stage that starts again (a second attempt) drops the stages after it.
    let from = STAGES.iter().position(|s| *s == stage).unwrap_or(0);
    for s in &STAGES[from..] {
        *next.at.slot(*s) = None;
    }
    *next.at.slot(stage) = Some(at.to_string());
    next
}

fn text(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    Some(s.chars().take(MAX_TEXT).collect())
}

/// Merges what the tester wrote into `progress.json` (`{"checks":[{"expect","result","observed"}],"now":"..."}`).
/// Anything unreadable leaves the progress as it was: the file is the tester's, written mid-run.
pub fn merge_tester(p: &Progress, raw: Option<&str>, at: &str) -> Progress {
    let Some(raw) = raw.filter(|r| !r.is_empty()) else { return p.clone() };
    let Ok(Value::Object(o)) = serde_json::from_str::<Value>(raw) else { return p.clone() };
    let mut checks: Vec<LiveCheck> = vec![];
    if let Some(Value::Array(list)) = o.get("checks") {
        for c in list.iter().take(MAX_CHECKS) {
            let expect = if c.is_string() { text(Some(c)) } else { text(c.get("expect")) };
            let Some(expect) = expect else { continue };
            let raw_result = c.get("result").and_then(Value::as_str);
            let result = raw_result.filter(|r| ["pass", "fail", "blocked"].contains(r)).map(String::from);
            let before = p.checks.iter().find(|b| b.expect == expect);
            let observed = if result.is_some() { text(c.get("observed")) } else { None };
            let active = result.is_none() && raw_result == Some("running");
            let seen = result.as_ref().map(|r| match before {
                Some(b) if b.result.as_ref() == Some(r) && b.at.is_some() => b.at.clone().unwrap_or_default(),
                _ => at.to_string(),
            });
            let started = before.and_then(|b| b.started.clone()).or_else(|| active.then(|| at.to_string()));
            let focus = c.get("focus").and_then(Value::as_bool) == Some(true);
            let state = c.get("state").and_then(Value::as_str).filter(|s| FLAG_STATES.contains(s)).map(String::from);
            checks.push(LiveCheck { expect, result, active: active.then_some(true), observed, at: seen, started, focus: focus.then_some(true), state });
        }
    }
    let mut next = p.clone();
    if !checks.is_empty() && checks != p.checks {
        next.checks = checks;
        if next.at.checks.is_none() {
            next = start_stage(&next, Stage::Checks, at, None);
        }
    }
    if let Some(now) = text(o.get("now")) {
        if next.now.last().map(|n| &n.text) != Some(&now) {
            next.now.push(Said { at: at.to_string(), text: now });
            let drop = next.now.len().saturating_sub(TRAIL);
            next.now.drain(..drop);
        }
    }
    next
}

/// Seconds of the recording before the change starts that the clip keeps: the server sees a check
/// start only at its next look at progress.json, `poll` later.
const CLIP_LEAD: f64 = 4.0;
const CLIP_TAIL: f64 = 3.0;

/// The part of the recording that shows what the PR changes, as (start, length) in seconds from the
/// recording's start: from when the first check the tester marked `focus` started to when the last one
/// got its result. None without a recording time, focus checks or a finished one.
pub fn change_window(p: &Progress, poll: f64) -> Option<(f64, f64)> {
    window_of(p, poll, |c| c.focus == Some(true))
}

/// The states a feature flag the PR touches is tested in, off first.
pub const FLAG_STATES: [&str; 2] = ["off", "on"];

/// One clip per state of the feature flags the PR touches, as (state, start, length): from the first
/// check of that state to the last, like `change_window`. A blocked check does not count: the copy
/// never reached that state. Empty when the tester marked no flag checks.
pub fn flag_windows(p: &Progress, poll: f64) -> Vec<(&'static str, f64, f64)> {
    FLAG_STATES.iter().filter_map(|s| window_of(p, poll, |c| c.state.as_deref() == Some(*s) && c.result.as_deref() != Some("blocked")).map(|(a, b)| (*s, a, b))).collect()
}

fn window_of(p: &Progress, poll: f64, pick: impl Fn(&LiveCheck) -> bool) -> Option<(f64, f64)> {
    let secs = |t: &str| chrono::DateTime::parse_from_rfc3339(t).ok().map(|d| d.timestamp_millis() as f64 / 1000.0);
    let rec = secs(p.recording_at.as_deref()?)?;
    let ends: Vec<f64> = p.checks.iter().filter_map(|c| c.at.as_deref().and_then(secs)).collect();
    let mut from = f64::INFINITY;
    let mut to = f64::NEG_INFINITY;
    for c in p.checks.iter().filter(|c| pick(c)) {
        let end = c.at.as_deref().and_then(secs);
        // A check the tester never set running started when the check before it ended, or with the plan.
        let start = c.started.as_deref().and_then(secs).or_else(|| {
            let end = end?;
            ends.iter().copied().filter(|e| *e < end).reduce(f64::max).or_else(|| p.at.checks.as_deref().and_then(secs))
        });
        if let Some(s) = start {
            from = from.min(s);
        }
        if let Some(e) = end {
            to = to.max(e);
        }
    }
    if !from.is_finite() || !to.is_finite() || to <= from {
        return None;
    }
    let start = (from - rec - CLIP_LEAD - poll).max(0.0);
    let end = to - rec + CLIP_TAIL;
    (end > start).then(|| ((start * 10.0).round() / 10.0, ((end - start) * 10.0).round() / 10.0))
}

pub fn parse_progress(raw: Option<&str>) -> Option<Progress> {
    serde_json::from_str(raw.filter(|r| !r.is_empty())?).ok()
}

// ---- sizes.ts

/// Where `gespann shot` wrote the mirror's frames on the screen (`MIRROR_CROPS` in sizes.ts), in the run's work dir.
pub const MIRROR_CROPS: &str = "mirror-crops.json";

/// One size's frame on the screen, in screen pixels.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Crop {
    pub id: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Deserialize)]
struct CropScreen {
    w: u32,
    h: u32,
}

#[derive(Deserialize)]
struct Crops {
    screen: CropScreen,
    frames: Vec<Crop>,
}

/// The mirror's frames as the recording can be cut: inside the recording (the screen at even size)
/// and even, as yuv420p needs. Empty without the file or with one that does not parse.
pub fn video_crops(raw: Option<&str>) -> Vec<Crop> {
    let Some(c) = raw.and_then(|r| serde_json::from_str::<Crops>(r).ok()) else { return vec![] };
    let (sw, sh) = (c.screen.w & !1, c.screen.h & !1);
    c.frames
        .into_iter()
        .filter(|f| !f.id.is_empty() && f.id.len() <= 40 && f.id.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-'))
        .filter_map(|f| {
            let (x, y) = (f.x & !1, f.y & !1);
            let w = f.w.min(sw.saturating_sub(x)) & !1;
            let h = f.h.min(sh.saturating_sub(y)) & !1;
            (w >= 16 && h >= 16).then_some(Crop { id: f.id, x, y, w, h })
        })
        .collect()
}

/// `change.mp4` cut to the size `phone-s`: `change.size-phone-s.mp4` (`sizeFile` in sizes.ts).
pub fn size_file(file: &str, id: &str) -> String {
    match file.rfind('.') {
        Some(dot) if dot > 0 => format!("{}.size-{id}{}", &file[..dot], &file[dot..]),
        _ => format!("{file}.size-{id}"),
    }
}

// ---- same-screen screenshots

/// Side of the grey thumbnail two screenshots are compared on.
pub const THUMB: usize = 24;

/// Mean difference per pixel (0–255) below which two thumbnails count as the same screen.
/// Measured on a real run: the same page with another radio button selected scores 0–1.5,
/// different pages score 2.4 and up.
pub const SAME_SCREEN: f64 = 2.0;

/// Shell snippet that prints `<file> <base64 thumbnail>` per image, with ImageMagick 7 or 6.
/// File names are checked by the caller (letters, digits, `._-`), so plain quotes are enough.
pub fn thumb_command(files: &[String]) -> String {
    let size = format!("{THUMB}x{THUMB}!");
    files
        .iter()
        .map(|f| format!("printf '%s ' '{f}'; (magick '{f}' -resize {size} -colorspace Gray -depth 8 gray:- 2>/dev/null || convert '{f}' -resize {size} -colorspace Gray -depth 8 gray:- 2>/dev/null) | base64 -w0; echo"))
        .collect::<Vec<_>>()
        .join("; ")
}

pub fn parse_thumbs(stdout: &str) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    for line in stdout.split('\n') {
        let mut parts = line.trim().split(' ');
        let (Some(name), Some(b64)) = (parts.next(), parts.next()) else { continue };
        if name.is_empty() || b64.is_empty() {
            continue;
        }
        let Ok(buf) = base64::engine::general_purpose::STANDARD.decode(b64) else { continue };
        if buf.len() == THUMB * THUMB {
            out.insert(name.to_string(), buf);
        }
    }
    out
}

fn distance(a: &[u8], b: &[u8]) -> f64 {
    let sum: u64 = a.iter().zip(b).map(|(x, y)| u64::from(x.abs_diff(*y))).sum();
    sum as f64 / a.len() as f64
}

/// Maps each screenshot that shows the same screen as an earlier one (by file name order) to that
/// earlier one. Files without a thumbnail are kept as they are.
pub fn same_screens(thumbs: &BTreeMap<String, Vec<u8>>) -> BTreeMap<String, String> {
    let mut kept: Vec<(&String, &Vec<u8>)> = vec![];
    let mut alias = BTreeMap::new();
    for (name, t) in thumbs {
        match kept.iter().find(|(_, k)| distance(k, t) < SAME_SCREEN) {
            Some((twin, _)) => {
                alias.insert(name.clone(), (*twin).clone());
            }
            None => kept.push((name, t)),
        }
    }
    alias
}

/// Points the verdict's proof at the kept screenshots, each listed once.
pub fn with_aliases(j: &Value, alias: &BTreeMap<String, String>) -> Value {
    if alias.is_empty() || !j.get("verdict").is_some_and(Value::is_object) {
        return j.clone();
    }
    let map = |files: &Value| -> Value {
        let mut out: Vec<Value> = vec![];
        for f in files.as_array().into_iter().flatten() {
            let f = f.as_str().map(|s| alias.get(s).cloned().unwrap_or_else(|| s.to_string())).map(Value::String).unwrap_or_else(|| f.clone());
            if !out.contains(&f) {
                out.push(f);
            }
        }
        Value::Array(out)
    };
    let mut j = j.clone();
    let v = &mut j["verdict"];
    v["proof"] = map(&v["proof"]);
    for list in ["checks", "goals", "references"] {
        if let Some(items) = v.get_mut(list).and_then(Value::as_array_mut) {
            for c in items {
                if c.get("proof").is_some_and(|p| !p.is_null()) {
                    c["proof"] = map(&c["proof"]);
                }
            }
        }
    }
    j
}

// ---- verdict.ts

fn clean(j: &Value) -> bool {
    j.get("verdict").is_some_and(Value::is_object) && j.get("problems").and_then(Value::as_array).map_or(0, Vec::len) == 0
}

/// Blocked checks the copy could be changed to support: the run fixes the copy and tests again. Also
/// inside a FAIL: the failed checks stand, but the blocked ones would otherwise never be tested.
pub fn copy_gaps(j: Option<&Value>) -> Vec<Value> {
    let Some(j) = j else { return vec![] };
    if !clean(j) || !matches!(j.get("outcome").and_then(Value::as_str), Some("BLOCKED" | "FAIL")) {
        return vec![];
    }
    j["verdict"]["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["result"] == "blocked" && c.get("fix").and_then(Value::as_str).is_some_and(|f| !f.is_empty()))
        .cloned()
        .collect()
}

/// Prefix of the first test's proof files that the combined result keeps.
pub const FIRST: &str = "first-";

/// The result after the copy was fixed and the PR tested again. The second test judges the PR on the
/// fixed copy. A failure the first test found is a fault in the change, not in the copy: when the
/// second test did not fail, the first test's failed checks, missed goals and missed target images stay in the result and it
/// fails. Their proof is renamed with `FIRST`; the list names the first test's files to keep. `None`
/// when the second test's result stands as it is.
pub fn combine(first: &Value, second: &Value) -> Option<(Value, Vec<String>)> {
    if !clean(first) || !clean(second) || first["outcome"] != "FAIL" || second["outcome"] == "FAIL" {
        return None;
    }
    let (v1, v2) = (&first["verdict"], &second["verdict"]);
    let mut carried: Vec<String> = vec![];
    let note = "In the first test, before the copy was fixed: ";
    let mut moved = |e: &Value| {
        let mut e = e.clone();
        e["observed"] = Value::String(format!("{note}{}", e["observed"].as_str().unwrap_or("")));
        if let Some(proof) = e.get("proof").and_then(Value::as_array).cloned() {
            let names: Vec<String> = proof.iter().filter_map(Value::as_str).map(String::from).collect();
            for f in &names {
                if !carried.contains(f) {
                    carried.push(f.clone());
                }
            }
            e["proof"] = names.iter().map(|f| Value::String(format!("{FIRST}{f}"))).collect();
        }
        e
    };
    let list = |v: &Value, key: &str| v.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let first_checks = list(v1, "checks");
    let second_checks = list(v2, "checks");
    let flag_of = |c: &Value| c.get("flag").and_then(Value::as_str).map(String::from);
    let has = |checks: &[Value], f: &str, st: &Value| checks.iter().any(|c| c["flag"].as_str() == Some(f) && c["state"] == *st);
    // A flag that failed in the first test was tested; the state the second test left out comes along from the first.
    let failed_flags: Vec<String> = first_checks.iter().filter(|c| c["result"] == "fail").filter_map(flag_of).collect();
    let failed: Vec<Value> = first_checks
        .iter()
        .filter(|c| {
            c["result"] == "fail"
                || flag_of(c).is_some_and(|f| failed_flags.contains(&f) && !has(&second_checks, &f, &c["state"]) && !first_checks.iter().any(|o| o["result"] == "fail" && o["flag"] == c["flag"] && o["state"] == c["state"]))
        })
        .map(&mut moved)
        .collect();
    let missed: Vec<Value> = list(v1, "goals").iter().filter(|g| g["result"] == "missed").map(&mut moved).collect();
    let unmatched: Vec<Value> = list(v1, "references").iter().filter(|r| r["target"] == true && r["result"] == "missed").map(&mut moved).collect();
    let same = |a: &Value, b: &Value| a.as_str().unwrap_or("").trim().to_lowercase() == b.as_str().unwrap_or("").trim().to_lowercase();
    let mut verdict = v2.clone();
    verdict["verdict"] = "FAIL".into();
    let mut checks = second_checks.clone();
    checks.extend(failed);
    verdict["checks"] = Value::Array(checks);
    if !failed_flags.is_empty() {
        let mut flags = list(v2, "flags");
        for f in failed_flags {
            flags.retain(|e| e["flag"].as_str() != Some(f.as_str()) || e["tested"] == true);
            if !flags.iter().any(|e| e["flag"].as_str() == Some(f.as_str())) {
                flags.push(serde_json::json!({ "flag": f, "tested": true, "how": "in the first test" }));
            }
        }
        verdict["flags"] = Value::Array(flags);
    }
    if let Some(goals) = v2.get("goals").and_then(Value::as_array) {
        verdict["goals"] = goals.iter().map(|g| missed.iter().find(|m| same(&m["issue"], &g["issue"])).unwrap_or(g).clone()).collect();
    }
    if let Some(refs) = v2.get("references").and_then(Value::as_array) {
        verdict["references"] = refs.iter().map(|r| unmatched.iter().find(|m| m["image"] == r["image"]).unwrap_or(r).clone()).collect();
    }
    let mut proof = list(v2, "proof");
    proof.extend(carried.iter().map(|f| Value::String(format!("{FIRST}{f}"))));
    verdict["proof"] = Value::Array(proof);
    let s2 = v2["summary"].as_str().unwrap_or("");
    let after = format!("After the copy was fixed, the second test ended {}{}", second["outcome"].as_str().unwrap_or(""), if s2.is_empty() { ".".into() } else { format!(": {s2}") });
    verdict["summary"] = [v1["summary"].as_str().unwrap_or(""), &after].iter().filter(|x| !x.is_empty()).copied().collect::<Vec<_>>().join(" ").into();
    let mut judged = serde_json::json!({ "verdict": verdict, "outcome": "FAIL", "problems": [] });
    // The second test ran on the fixed copy: its outside services (faked or real) are the ones that stand.
    if let Some(access) = second.get("access").filter(|a| a.is_array()) {
        judged["access"] = access.clone();
    }
    // So do the data the repair set up for it.
    if let Some(data) = second.get("data").filter(|d| d.is_array()) {
        judged["data"] = data.clone();
    }
    Some((judged, carried))
}

/// Prefix of the base test's proof files next to the PR's.
pub const BASE: &str = "base-";

/// The same check by its text, the screen size in front included: only case and extra spaces may differ.
fn same_check(a: &Value, b: &Value) -> bool {
    let norm = |v: &Value| v.as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    norm(a) == norm(b)
}

/// The screen size a check names in front (`[Small phone 375x667] …`), if any.
fn size_of(v: &Value) -> Option<String> {
    let s = v.as_str().unwrap_or("").trim();
    s.strip_prefix('[').and_then(|r| r.split_once(']')).map(|(size, _)| size.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase())
}

fn is_claim(c: &Value) -> bool {
    c["result"] == "fail" && c.get("pre_existing").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
}

/// The failed checks the tester put down to the base branch (`pre_existing`), as the base tester gets
/// them. Empty when there are none, or when the run fails anyway: then the mark changes nothing.
pub fn base_claims(j: Option<&Value>) -> Vec<Value> {
    let Some(j) = j.filter(|j| j["outcome"] != "FAIL") else { return vec![] };
    j["verdict"]["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| is_claim(c))
        .map(|c| serde_json::json!({ "expect": c["expect"], "observed": c["observed"], "pre_existing": c["pre_existing"] }))
        .collect()
}

/// The PR's result once its `pre_existing` checks ran on a copy of the base without the PR (`base`, the
/// base test's judged result; None when it produced none, `why` says why). A mark stays only when that
/// check failed there the same way, with the base's observation and proof; every other one counts
/// against the PR and the run fails. `on` names the base (`main at 0d742738`). The list names the base
/// test's proof files to keep, renamed with `BASE`.
pub fn confirm_on_base(judged: &Value, base: Option<&Value>, on: &str, why: &str) -> (Value, Vec<String>) {
    let mut judged = judged.clone();
    let base_checks = base.and_then(|b| b["verdict"]["checks"].as_array().cloned()).unwrap_or_default();
    let mut carried: Vec<String> = vec![];
    let mut unconfirmed = 0;
    let claims = judged["verdict"]["checks"].as_array().map_or(0, |c| c.iter().filter(|c| is_claim(c)).count());
    // Each base answer goes to one claim only: by its text, else by its place when the base tester answered every claim.
    let mut used = vec![false; base_checks.len()];
    let mut i = 0;
    if let Some(checks) = judged["verdict"]["checks"].as_array_mut() {
        for c in checks.iter_mut().filter(|c| is_claim(c)) {
            let by_text = base_checks.iter().enumerate().position(|(j, b)| !used[j] && same_check(&b["expect"], &c["expect"]));
            // Never an answer for another screen size.
            let other_size = base_checks.get(i).is_some_and(|b| matches!((size_of(&b["expect"]), size_of(&c["expect"])), (Some(x), Some(y)) if x != y));
            let by_place = (base_checks.len() == claims && !used[i] && !other_size && !base_checks.iter().any(|b| same_check(&b["expect"], &c["expect"]))).then_some(i);
            let found = by_text.or(by_place).map(|j| {
                used[j] = true;
                &base_checks[j]
            });
            i += 1;
            let seen = found.and_then(|b| b["observed"].as_str()).unwrap_or("").trim().to_string();
            let proof: Vec<String> = found.and_then(|b| b["proof"].as_array()).into_iter().flatten().filter_map(Value::as_str).map(String::from).collect();
            for f in &proof {
                if !carried.contains(f) {
                    carried.push(f.clone());
                }
            }
            if let Some(list) = c.get_mut("proof").and_then(Value::as_array_mut) {
                list.extend(proof.iter().map(|f| Value::String(format!("{BASE}{f}"))));
            } else if !proof.is_empty() {
                c["proof"] = proof.iter().map(|f| Value::String(format!("{BASE}{f}"))).collect();
            }
            let result = found.and_then(|b| b["result"].as_str()).unwrap_or("");
            if result == "fail" && found.is_some_and(|b| b["same"] == true) {
                c["pre_existing"] = Value::String(format!("Ran on {on} without this PR and failed the same way: {seen}"));
                continue;
            }
            unconfirmed += 1;
            if let Some(o) = c.as_object_mut() {
                o.remove("pre_existing");
            }
            let what = match (found, result) {
                (None, _) => format!("it could not be run there ({why})"),
                (_, "pass") => format!("it passed there: {seen}"),
                (_, "fail") => format!("it failed there differently: {seen}"),
                _ => format!("it could not be run there: {seen}"),
            };
            let observed = c["observed"].as_str().unwrap_or("").trim().to_string();
            c["observed"] = Value::String(format!("{observed} Not confirmed on {on} without this PR: {what}"));
        }
    }
    if unconfirmed > 0 {
        judged["outcome"] = "FAIL".into();
        judged["verdict"]["verdict"] = "FAIL".into();
        let note = if unconfirmed == 1 {
            format!("1 failed check the tester put down to the base branch did not fail the same way on {on}, so it counts against this PR.")
        } else {
            format!("{unconfirmed} failed checks the tester put down to the base branch did not fail the same way on {on}, so they count against this PR.")
        };
        let summary = judged["verdict"]["summary"].as_str().unwrap_or("").trim().to_string();
        judged["verdict"]["summary"] = Value::String(if summary.is_empty() { note } else { format!("{note} {summary}") });
    }
    (judged, carried)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T1: &str = "2026-11-26T06:34:00.000Z";
    const T2: &str = "2026-11-26T06:35:00.000Z";

    fn ids(v: &[Viewport]) -> Vec<&str> {
        v.iter().map(|v| v.id.as_str()).collect()
    }

    fn check(expect: &str, result: Option<&str>) -> LiveCheck {
        LiveCheck { expect: expect.into(), result: result.map(String::from), active: None, observed: None, at: None, started: None, focus: None, state: None }
    }

    #[test]
    fn stored_sizes_come_back_in_preset_order_and_the_screen_fits_the_largest() {
        assert_eq!(ids(&viewports_of("desktop-l, phone-s,watch")), ["phone-s", "desktop-l"]);
        assert!(viewports_of("").is_empty());
        assert_eq!(screen_for(&[]), None);
        assert_eq!(screen_for(&viewports_of("laptop")).as_deref(), Some("1440x920x24"), "the window's toolbar sits above the 800 px page");
        assert_eq!(screen_for(&viewports_of("phone-s,desktop-l")).as_deref(), Some("2363x1352x24"), "the mirror shows both side by side");
        assert_eq!(mirror_canvas(&viewports_of("phone-s,desktop-l")), (2343, 1232));
        assert_eq!(mirror_canvas(&viewports_of("phone-s,phone-l,tablet,laptop,desktop,desktop-l")), (3408, 2040), "two rows, capped at a 4K screen");
        assert_eq!(screen_for(&viewports_of("phone-s,phone-l,tablet,laptop,desktop,desktop-l")).as_deref(), Some("3428x2160x24"));
        assert_eq!(screen_for(&viewports_of("tablet")).as_deref(), Some("1440x1144x24"));
    }

    #[test]
    fn the_testers_plan_starts_the_checks_stage_and_a_result_keeps_when_it_was_first_seen() {
        let mut p = start_stage(&start_stage(&empty_progress(), Stage::Sandbox, T1, None), Stage::Read, T1, None);
        p = merge_tester(&p, Some(&json!({"checks": [{"expect": "A", "result": null}, "B"], "now": "Reading the diff"}).to_string()), T1);
        assert_eq!(p.at.checks.as_deref(), Some(T1));
        assert_eq!(p.checks, vec![check("A", None), check("B", None)]);
        p = merge_tester(&p, Some(&json!({"checks": [{"expect": "A", "result": "pass", "observed": "fine"}, {"expect": "B"}], "now": "Opening B"}).to_string()), T1);
        p = merge_tester(&p, Some(&json!({"checks": [{"expect": "A", "result": "pass", "observed": "fine"}, {"expect": "B", "result": "weird"}], "now": "Opening B"}).to_string()), T2);
        assert_eq!(p.checks[0], LiveCheck { expect: "A".into(), result: Some("pass".into()), active: None, observed: Some("fine".into()), at: Some(T1.into()), started: None, focus: None, state: None });
        assert_eq!(p.checks[1], check("B", None), "an unknown result counts as not done");
        assert_eq!(p.now.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), ["Reading the diff", "Opening B"], "the same sentence twice is one entry");
    }

    #[test]
    fn a_broken_file_leaves_the_progress_and_the_trail_keeps_the_last_three() {
        let mut p = empty_progress();
        for raw in [None, Some(""), Some("{"), Some("[]"), Some("\"x\""), Some(r#"{"checks":"no"}"#)] {
            assert_eq!(merge_tester(&p, raw, T1), p);
        }
        for n in ["a", "b", "c", "d"] {
            p = merge_tester(&p, Some(&json!({ "now": n }).to_string()), T1);
        }
        assert_eq!(p.now.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), ["b", "c", "d"]);
    }

    #[test]
    fn a_second_attempt_starts_over_from_the_copy_and_keeps_when_the_sandbox_started() {
        let mut p = start_stage(&empty_progress(), Stage::Sandbox, T1, None);
        p = start_stage(&p, Stage::Copy, T1, None);
        p = merge_tester(&start_stage(&p, Stage::Read, T1, None), Some(r#"{"checks":["A"],"now":"x"}"#), T1);
        p = start_stage(&p, Stage::Verdict, T1, None);
        p = start_stage(&p, Stage::Copy, T2, Some(2));
        assert_eq!(serde_json::to_value(&p).unwrap(), json!({"at": {"sandbox": T1, "copy": T2}, "attempt": 2, "sandboxDone": T1, "checks": [], "now": []}), "the sandbox keeps its own end");
        assert_eq!(start_stage(&p, Stage::Copy, "2026-11-26T06:40:00.000Z", Some(2)), p, "the copy of the second attempt keeps the start of its fix");
    }

    #[test]
    fn the_check_the_tester_marks_running_is_the_active_one() {
        let p = merge_tester(&empty_progress(), Some(r#"{"checks":[{"expect":"A","result":null},{"expect":"B","result":"running"}]}"#), T1);
        assert_eq!(serde_json::to_value(&p.checks).unwrap(), json!([{"expect": "A", "result": null}, {"expect": "B", "result": null, "active": true, "started": T1}]));
    }

    #[test]
    fn the_clip_of_the_change_runs_from_the_first_focus_check_to_the_last() {
        let t = |m: u32, s: u32| format!("2026-11-26T07:{m:02}:{s:02}.000Z");
        let mut p = start_stage(&empty_progress(), Stage::Read, &t(0, 0), None);
        p.recording_at = Some(t(0, 0));
        let plan = |a: &str, b: &str, c: &str| json!({"checks": [{"expect": "Sign in", "result": a}, {"expect": "Play the video", "result": b, "focus": true}, {"expect": "Pause button", "result": c, "focus": true}]}).to_string();
        p = merge_tester(&p, Some(&plan("running", "", "")), &t(0, 30));
        assert_eq!(change_window(&p, 2.0), None, "no focus check is done yet");
        p = merge_tester(&p, Some(&plan("pass", "running", "")), &t(2, 0));
        // The tester sets the last check straight to pass: it started when the one before it ended.
        p = merge_tester(&p, Some(&plan("pass", "pass", "")), &t(3, 0));
        p = merge_tester(&p, Some(&plan("pass", "pass", "pass")), &t(3, 40));
        assert_eq!(p.checks[1].started.as_deref(), Some(t(2, 0).as_str()));
        // 2:00 less 4 s lead and 2 s poll; 3:40 plus 3 s.
        assert_eq!(change_window(&p, 2.0), Some((114.0, 109.0)));
        assert_eq!(change_window(&Progress { recording_at: None, ..p.clone() }, 2.0), None, "no recording");
        let unmarked = merge_tester(&p, Some(&plan("pass", "pass", "pass").replace(r#","focus":true"#, "")), &t(3, 50));
        assert_eq!(change_window(&unmarked, 2.0), None, "no focus check");
    }

    #[test]
    fn each_state_of_a_feature_flag_gets_a_clip_of_its_own() {
        let t = |m: u32, s: u32| format!("2026-11-26T07:{m:02}:{s:02}.000Z");
        let mut p = start_stage(&empty_progress(), Stage::Read, &t(0, 0), None);
        p.recording_at = Some(t(0, 0));
        let plan = |a: &str, b: &str, c: &str| {
            json!({"checks": [{"expect": "Sign in", "result": a}, {"expect": "[new-cart off] old cart", "result": b, "focus": true, "state": "off"}, {"expect": "[new-cart on] new cart", "result": c, "focus": true, "state": "on"}]}).to_string()
        };
        p = merge_tester(&p, Some(&plan("pass", "running", "")), &t(1, 0));
        p = merge_tester(&p, Some(&plan("pass", "pass", "")), &t(2, 0));
        assert_eq!(flag_windows(&p, 2.0), vec![("off", 54.0, 69.0)], "only the off state is done");
        p = merge_tester(&p, Some(&plan("pass", "pass", "running")), &t(2, 30));
        p = merge_tester(&p, Some(&plan("pass", "pass", "pass")), &t(4, 0));
        // Off: 1:00 less 6 s to 2:00 plus 3 s. On: 2:30 less 6 s to 4:00 plus 3 s.
        assert_eq!(flag_windows(&p, 2.0), vec![("off", 54.0, 69.0), ("on", 144.0, 99.0)]);
        // The clip of the change still covers both.
        assert_eq!(change_window(&p, 2.0), Some((54.0, 189.0)));
        let odd = merge_tester(&p, Some(&plan("pass", "pass", "pass").replace(r#""state":"on""#, r#""state":"maybe""#)), &t(4, 10));
        assert_eq!(odd.checks[2].state, None, "a state other than off or on is dropped");
        assert_eq!(flag_windows(&odd, 2.0).len(), 1);
        // A state the copy could not switch to has no clip.
        let blocked = merge_tester(&p, Some(&plan("pass", "pass", "blocked")), &t(4, 20));
        assert_eq!(flag_windows(&blocked, 2.0), vec![("off", 54.0, 69.0)]);
    }

    #[test]
    fn the_mirrors_frames_are_cut_even_and_inside_the_recording() {
        let raw = r#"{"screen":{"w":2667,"h":1297},"frames":[{"id":"phone-s","x":27,"y":233,"w":375,"h":667},{"id":"desktop","x":1201,"y":233,"w":1500,"h":1100},{"id":"tiny","x":10,"y":10,"w":9,"h":40},{"id":"../x","x":0,"y":0,"w":100,"h":100}]}"#;
        let c = video_crops(Some(raw));
        assert_eq!(c, vec![Crop { id: "phone-s".into(), x: 26, y: 232, w: 374, h: 666 }, Crop { id: "desktop".into(), x: 1200, y: 232, w: 1466, h: 1064 }]);
        assert!(video_crops(Some("{")).is_empty());
        assert!(video_crops(None).is_empty());
        assert_eq!(size_file("change.mp4", "phone-s"), "change.size-phone-s.mp4");
        assert_eq!(size_file("recording.mp4", "desktop-l"), "recording.size-desktop-l.mp4");
    }

    #[test]
    fn progress_json_has_the_shape_the_web_app_reads() {
        let p = empty_progress();
        assert_eq!(serde_json::to_string(&p).unwrap(), r#"{"at":{},"attempt":1,"checks":[],"now":[]}"#);
        assert_eq!(parse_progress(Some(&serde_json::to_string(&p).unwrap())), Some(p));
        assert_eq!(parse_progress(Some("{")), None);
        assert_eq!(parse_progress(None), None);
    }

    #[test]
    fn screenshots_of_the_same_screen_are_kept_once_and_the_verdict_points_at_the_kept_one() {
        let page = |v: u8, dot: usize| {
            let mut b = vec![v; THUMB * THUMB];
            for x in b.iter_mut().take(dot) {
                *x = 0;
            }
            b
        };
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let out = [
            format!("01-modal.png {}", b64(&page(200, 0))),
            // 5 of 576 pixels differ: same screen
            format!("02-modal-other-option.png {}", b64(&page(200, 5))),
            format!("03-checkout.png {}", b64(&page(120, 0))),
            format!("broken.png {}", b64(&[0, 0, 0])),
        ]
        .join("\n");
        let thumbs = parse_thumbs(&out);
        assert_eq!(thumbs.len(), 3);
        let alias = same_screens(&thumbs);
        assert_eq!(alias.into_iter().collect::<Vec<_>>(), [("02-modal-other-option.png".to_string(), "01-modal.png".to_string())]);
        let alias = same_screens(&thumbs);
        let judged = with_aliases(
            &json!({
                "outcome": "PASS", "problems": [],
                "verdict": {
                    "verdict": "PASS", "summary": "",
                    "proof": ["01-modal.png", "02-modal-other-option.png", "03-checkout.png"],
                    "checks": [{"expect": "b", "observed": "b", "result": "pass", "proof": ["02-modal-other-option.png"]}, {"expect": "c", "observed": "c", "result": "pass"}]
                }
            }),
            &alias,
        );
        assert_eq!(judged["verdict"]["proof"], json!(["01-modal.png", "03-checkout.png"]));
        assert_eq!(judged["verdict"]["checks"][0]["proof"], json!(["01-modal.png"]));
        assert!(judged["verdict"]["checks"][1].get("proof").is_none(), "a check without proof stays without");
        assert!(judged["verdict"].get("goals").is_none());
    }

    #[test]
    fn the_thumbnail_command_tries_imagemagick_7_then_6() {
        let c = thumb_command(&["a.png".into(), "b.png".into()]);
        assert!(c.starts_with("printf '%s ' 'a.png'; (magick 'a.png' -resize 24x24! -colorspace Gray -depth 8 gray:- 2>/dev/null || convert 'a.png'"));
        assert!(c.contains("| base64 -w0; echo; printf '%s ' 'b.png'"));
    }

    #[test]
    fn a_clean_blocked_or_failed_verdict_asks_for_a_repair() {
        let blocked = json!({
            "outcome": "BLOCKED", "problems": [],
            "verdict": {"verdict": "BLOCKED", "summary": "s", "proof": [], "checks": [
                {"expect": "pricing on the landing page", "observed": "landing not built on the copy", "result": "blocked", "fix": "build and serve apps/landing"},
                {"expect": "pay", "observed": "needs a real card reader", "result": "blocked"},
                {"expect": "login", "observed": "ok", "result": "pass", "fix": "ignored on a pass"}
            ]}
        });
        let gaps = copy_gaps(Some(&blocked));
        assert_eq!(gaps.iter().map(|g| g["expect"].as_str().unwrap()).collect::<Vec<_>>(), ["pricing on the landing page"]);
        // A failed check does not hide a gap in the copy: the blocked check still gets its repair.
        let mut failed = blocked.clone();
        failed["outcome"] = json!("FAIL");
        assert_eq!(copy_gaps(Some(&failed)).len(), 1);
        let mut skipped = blocked.clone();
        skipped["outcome"] = json!("SKIP");
        assert!(copy_gaps(Some(&skipped)).is_empty());
        let mut broken = blocked.clone();
        broken["problems"] = json!(["BLOCKED with a failed check"]);
        assert!(copy_gaps(Some(&broken)).is_empty());
        assert!(copy_gaps(None).is_empty());
        assert!(copy_gaps(Some(&json!({"verdict": null, "outcome": "BLOCKED", "problems": []}))).is_empty());
    }

    #[test]
    fn after_the_copy_is_fixed_a_failure_the_first_test_found_stays_in_the_result() {
        let first = json!({
            "outcome": "FAIL", "problems": [],
            "verdict": {"verdict": "FAIL", "summary": "fail", "proof": ["report-error.png"], "checks": [
                {"expect": "pair Zotero", "observed": "no Zotero client", "result": "blocked", "fix": "provide a Zotero test client"},
                {"expect": "open the report", "observed": "React error #185", "result": "fail", "proof": ["report-error.png"]}
            ], "goals": [{"issue": "#7", "goal": "g", "observed": "report breaks", "result": "missed", "proof": ["report-error.png"]}]}
        });
        let passed = json!({
            "outcome": "PASS", "problems": [],
            "verdict": {"verdict": "PASS", "summary": "pass", "proof": ["paired.png", "report.png"], "checks": [
                {"expect": "pair Zotero", "observed": "paired", "result": "pass", "proof": ["paired.png"]},
                {"expect": "open the report", "observed": "opened", "result": "pass", "proof": ["report.png"]}
            ], "goals": [{"issue": " #7", "goal": "g", "observed": "ok", "result": "met"}]}
        });
        let (j, carried) = combine(&first, &passed).expect("the first test's failure is kept");
        assert_eq!(j["outcome"], "FAIL");
        assert_eq!(j["verdict"]["verdict"], "FAIL");
        assert_eq!(carried, ["report-error.png"]);
        let checks: Vec<(&str, &str)> = j["verdict"]["checks"].as_array().unwrap().iter().map(|c| (c["expect"].as_str().unwrap(), c["result"].as_str().unwrap())).collect();
        assert_eq!(checks, [("pair Zotero", "pass"), ("open the report", "pass"), ("open the report", "fail")]);
        assert!(j["verdict"]["checks"][2]["observed"].as_str().unwrap().starts_with("In the first test, before the copy was fixed: React error #185"));
        assert_eq!(j["verdict"]["checks"][2]["proof"], json!(["first-report-error.png"]));
        assert_eq!(j["verdict"]["goals"][0]["result"], "missed");
        assert_eq!(j["verdict"]["proof"], json!(["paired.png", "report.png", "first-report-error.png"]));
        assert_eq!(j["verdict"]["summary"], "fail After the copy was fixed, the second test ended PASS: pass");
        assert!(j.get("access").is_none(), "no outside services, no access list");
        // The fake the fix added is what the result names.
        let mut faked = passed.clone();
        faked["access"] = json!([{"name": "ZOTERO_KEY", "about": "Zotero account", "real": false, "why": "no key stored"}]);
        assert_eq!(combine(&first, &faked).unwrap().0["access"][0]["name"], "ZOTERO_KEY");
        // So is the data the repair set up for the second test.
        let mut seeded = passed.clone();
        seeded["data"] = json!([{"what": "an order placed under last year's tax rule", "source": "src/orders/store.ts:40"}]);
        assert_eq!(combine(&first, &seeded).unwrap().0["data"][0]["source"], "src/orders/store.ts:40");
        // A second FAIL, or a first test that was only blocked, is reported as the second test found it.
        let mut failed_again = passed.clone();
        failed_again["outcome"] = json!("FAIL");
        assert!(combine(&first, &failed_again).is_none());
        let mut blocked = first.clone();
        blocked["outcome"] = json!("BLOCKED");
        assert!(combine(&blocked, &passed).is_none());
    }

    #[test]
    fn a_target_image_the_first_test_found_unmatched_stays_unmatched() {
        let reference = |result: &str, observed: &str, proof: &str| json!({"image": "reference-1.png", "target": true, "why": "mockup", "observed": observed, "result": result, "proof": [proof]});
        let first = json!({
            "outcome": "FAIL", "problems": [],
            "verdict": {"verdict": "FAIL", "summary": "s", "proof": ["cart.png"], "checks": [{"expect": "cart", "observed": "ok", "result": "pass", "proof": ["cart.png"]}],
                "references": [reference("missed", "the button is left, not right", "cart.png"), {"image": "reference-2.png", "target": false, "why": "the old screen", "observed": ""}]}
        });
        let passed = json!({
            "outcome": "PASS", "problems": [],
            "verdict": {"verdict": "PASS", "summary": "s", "proof": ["cart2.png"], "checks": [{"expect": "cart", "observed": "ok", "result": "pass", "proof": ["cart2.png"]}],
                "references": [reference("met", "matches", "cart2.png"), {"image": "reference-2.png", "target": false, "why": "the old screen", "observed": ""}]}
        });
        let (j, carried) = combine(&first, &passed).expect("the unmatched target is kept");
        assert_eq!(j["outcome"], "FAIL");
        assert_eq!(carried, ["cart.png"]);
        assert_eq!(j["verdict"]["references"][0]["result"], "missed");
        assert_eq!(j["verdict"]["references"][0]["proof"], json!(["first-cart.png"]));
        assert_eq!(j["verdict"]["references"][1]["target"], false);
    }

    #[test]
    fn a_flag_that_failed_off_in_the_first_test_stays_tested_after_the_copy_is_fixed() {
        let first = json!({
            "outcome": "FAIL", "problems": [],
            "verdict": {"verdict": "FAIL", "summary": "fail", "proof": ["off.png"], "checks": [
                {"expect": "[new-cart on] the new cart", "observed": "flag cannot be switched", "result": "blocked", "fix": "add flags.switch", "flag": "new-cart", "state": "on"},
                {"expect": "[new-cart off] the old cart", "observed": "the cart button is gone", "result": "fail", "proof": ["off.png"], "flag": "new-cart", "state": "off"}
            ], "flags": [{"flag": "new-cart", "tested": true, "how": "admin page"}]}
        });
        let untested = json!({
            "outcome": "PASS", "problems": [],
            "verdict": {"verdict": "PASS", "summary": "pass", "proof": ["cart.png"], "checks": [
                {"expect": "the cart opens", "observed": "it does", "result": "pass", "proof": ["cart.png"]}
            ], "flags": [{"flag": "new-cart", "tested": false, "why": "no user sees it"}, {"flag": "other", "tested": false, "why": "removed"}]}
        });
        let (j, _) = combine(&first, &untested).expect("the first test's failure is kept");
        let states: Vec<(&str, &str)> = j["verdict"]["checks"].as_array().unwrap().iter().filter(|c| c["flag"] == "new-cart").map(|c| (c["state"].as_str().unwrap(), c["result"].as_str().unwrap())).collect();
        assert_eq!(states, [("on", "blocked"), ("off", "fail")], "both states of the tested flag survive");
        assert_eq!(j["verdict"]["flags"], json!([{"flag": "other", "tested": false, "why": "removed"}, {"flag": "new-cart", "tested": true, "how": "in the first test"}]));
        let mut tested = untested.clone();
        tested["verdict"]["flags"] = json!([{"flag": "new-cart", "tested": true, "how": "flags.switch"}]);
        assert_eq!(combine(&first, &tested).unwrap().0["verdict"]["flags"], json!([{"flag": "new-cart", "tested": true, "how": "flags.switch"}]));
    }

    fn claimed(outcome: &str) -> Value {
        json!({
            "outcome": outcome,
            "problems": [],
            "verdict": {
                "verdict": outcome,
                "summary": "It works.",
                "checks": [
                    {"expect": "Sign in works", "observed": "it does", "result": "pass", "proof": ["a.png"]},
                    {"expect": "[Large desktop 1920x1080] The video is readable", "observed": "the right side is black", "result": "fail", "pre_existing": "capture.mjs clips it on main too", "proof": ["video.png"]}
                ],
                "proof": ["a.png", "video.png"]
            }
        })
    }

    fn on_base(result: &str, same: bool) -> Value {
        json!({ "outcome": "FAIL", "problems": [], "verdict": { "verdict": "FAIL", "summary": "", "checks": [
            {"expect": "the video is readable", "observed": "black on the right", "result": result, "same": same, "proof": ["video.png"]}
        ], "proof": ["video.png"] } })
    }

    #[test]
    fn only_a_run_that_would_not_fail_anyway_tests_its_claims_on_the_base() {
        assert_eq!(base_claims(Some(&claimed("PASS"))), vec![json!({"expect": "[Large desktop 1920x1080] The video is readable", "observed": "the right side is black", "pre_existing": "capture.mjs clips it on main too"})]);
        assert!(base_claims(Some(&claimed("FAIL"))).is_empty(), "the mark changes nothing on a FAIL");
        let mut none = claimed("PASS");
        none["verdict"]["checks"][1]["pre_existing"] = json!(" ");
        assert!(base_claims(Some(&none)).is_empty());
        assert!(base_claims(None).is_empty());
    }

    #[test]
    fn a_claim_that_fails_the_same_way_on_the_base_stays_with_the_base_proof() {
        let (j, carried) = confirm_on_base(&claimed("PASS"), Some(&on_base("fail", true)), "main at 0d742738", "");
        assert_eq!(j["outcome"], "PASS");
        let c = &j["verdict"]["checks"][1];
        assert_eq!(c["pre_existing"], "Ran on main at 0d742738 without this PR and failed the same way: black on the right");
        assert_eq!(c["proof"], json!(["video.png", "base-video.png"]));
        assert_eq!(carried, vec!["video.png".to_string()]);
        assert_eq!(j["verdict"]["summary"], "It works.");
    }

    #[test]
    fn a_claim_the_base_does_not_confirm_fails_the_run() {
        for (base, what) in [
            (Some(on_base("pass", false)), "it passed there: black on the right"),
            (Some(on_base("fail", false)), "it failed there differently: black on the right"),
            (Some(on_base("blocked", false)), "it could not be run there: black on the right"),
            (None, "it could not be run there (the copy did not come up)"),
        ] {
            let (j, _) = confirm_on_base(&claimed("PASS"), base.as_ref(), "main at 0d742738", "the copy did not come up");
            assert_eq!(j["outcome"], "FAIL", "{what}");
            assert_eq!(j["verdict"]["verdict"], "FAIL");
            let c = &j["verdict"]["checks"][1];
            assert!(c.get("pre_existing").is_none());
            assert_eq!(c["observed"], format!("the right side is black Not confirmed on main at 0d742738 without this PR: {what}"));
            assert!(j["verdict"]["summary"].as_str().unwrap().starts_with("1 failed check the tester put down to the base branch did not fail the same way on main at 0d742738"));
        }
    }

    #[test]
    fn one_base_answer_never_confirms_two_claims_nor_another_size() {
        let mut two = claimed("PASS");
        let other = json!({"expect": "[Small phone 375x667] The video is readable", "observed": "cut off", "result": "fail", "pre_existing": "same capture", "proof": ["p.png"]});
        two["verdict"]["checks"].as_array_mut().unwrap().push(other);
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("[Large desktop 1920x1080] The video is readable");
        let (j, _) = confirm_on_base(&two, Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "FAIL", "the phone claim got no answer of its own");
        assert!(j["verdict"]["checks"][1]["pre_existing"].as_str().unwrap().starts_with("Ran on main"));
        assert!(j["verdict"]["checks"][2].get("pre_existing").is_none());
    }

    #[test]
    fn an_answer_for_another_size_never_confirms_a_claim_by_its_place() {
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("[Small phone 375x667] The video is readable");
        let (j, _) = confirm_on_base(&claimed("PASS"), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "FAIL", "the desktop claim was not tested at its size");
    }

    #[test]
    fn base_checks_match_by_position_when_reworded() {
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("Video readable at desktop size");
        let (j, _) = confirm_on_base(&claimed("PASS"), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "PASS");
    }
}
