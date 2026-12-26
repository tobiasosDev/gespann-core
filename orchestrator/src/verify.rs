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
    /// The tester's ID for it, which verdict.json uses too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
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

/// Where a check of the change starts in the clip of the change (`change.mp4` and its size cuts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chapter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub expect: String,
    pub ms: i64,
}

/// A focus check in the clip of the change before anything is cut out of it: when it starts, in seconds
/// from the clip's start.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mark {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub expect: String,
    pub start: f64,
    /// When it got its result: what it proves is on the screen then.
    pub end: f64,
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
    /// The chapters of the clip the run shows, once it is made: the run page jumps to them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chapters: Vec<Chapter>,
}

fn one() -> u32 {
    1
}

pub const TRAIL: usize = 3;
const MAX_CHECKS: usize = 20;
const MAX_TEXT: usize = 300;

pub fn empty_progress() -> Progress {
    Progress { at: StageTimes::default(), attempt: 1, sandbox_done: None, checks: vec![], now: vec![], recording_at: None, chapters: vec![] }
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
        Progress { at: StageTimes { sandbox: p.at.sandbox.clone(), ..Default::default() }, attempt, sandbox_done, checks: vec![], now: vec![], recording_at: None, chapters: vec![] }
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
            let result = raw_result.filter(|r| ["pass", "fail", "blocked", "not_applicable"].contains(r)).map(String::from);
            let before = p.checks.iter().find(|b| b.expect == expect);
            let observed = if result.is_some() { text(c.get("observed")) } else { None };
            let active = result.is_none() && raw_result == Some("running");
            let seen = result.as_ref().map(|r| match before {
                Some(b) if b.result.as_ref() == Some(r) && b.at.is_some() => b.at.clone().unwrap_or_default(),
                _ => at.to_string(),
            });
            let started = before.and_then(|b| b.started.clone()).or_else(|| active.then(|| at.to_string()));
            // Fast checks may start and finish between polls. Use the batch clock only
            // inside the observed recording interval, otherwise retain the poll times.
            let stamp = |key: &str| {
                let ms = c.get(key)?.as_i64()?;
                let rec = chrono::DateTime::parse_from_rfc3339(p.recording_at.as_ref()?).ok()?;
                let now = chrono::DateTime::parse_from_rfc3339(at).ok()?;
                (rec.timestamp_millis()..=now.timestamp_millis()).contains(&ms).then_some(ms)
            };
            let iso = |ms| chrono::DateTime::from_timestamp_millis(ms).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            let (started, seen) = match (stamp("startedMs"), stamp("endedMs")) {
                (Some(a), Some(b)) if result.is_some() && a <= b => (iso(a), iso(b)),
                _ => (started, seen),
            };
            let focus = c.get("focus").and_then(Value::as_bool) == Some(true);
            let state = c.get("state").and_then(Value::as_str).filter(|s| FLAG_STATES.contains(s)).map(String::from);
            let id = match c.get("id") {
                Some(Value::Number(n)) => Some(n.to_string()),
                id => text(id),
            };
            checks.push(LiveCheck { id, expect, result, active: active.then_some(true), observed, at: seen, started, focus: focus.then_some(true), state });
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

/// Intervals to drop relative to the change clip. Preserve the edges around
/// each action and never guess where an unobserved check began.
pub fn change_gaps(p: &Progress, start: f64, poll: f64) -> Vec<(f64, f64)> {
    let secs = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis() as f64 / 1000.0);
    let Some(rec) = p.recording_at.as_deref().and_then(secs) else { return vec![] };
    let mut spans = Vec::new();
    for c in p.checks.iter().filter(|c| c.focus == Some(true) && c.result.is_some()) {
        let (Some(a), Some(b)) = (c.started.as_deref().and_then(secs), c.at.as_deref().and_then(secs)) else { return vec![] };
        if a > b || a < rec { return vec![]; }
        spans.push((a - rec - start, b - rec - start));
    }
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut gaps = vec![];
    let mut end: f64 = 0.0;
    for (a, b) in spans {
        if end > 0.0 && a - end > poll + 4.0 {
            gaps.push((end + 1.0, a - poll - 1.0));
        }
        end = end.max(b);
    }
    gaps
}

/// The focus checks inside the clip that starts at `start` (`change_window`), in the order they started.
/// A check whose start nobody saw is left out: a wrong jump is worse than none.
pub fn change_marks(p: &Progress, start: f64) -> Vec<Mark> {
    let secs = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis() as f64 / 1000.0);
    let Some(rec) = p.recording_at.as_deref().and_then(secs) else { return vec![] };
    let mut marks: Vec<Mark> = p
        .checks
        .iter()
        .filter(|c| c.focus == Some(true) && c.result.is_some())
        .filter_map(|c| {
            let from = secs(c.started.as_deref()?)? - rec - start;
            Some(Mark { id: c.id.clone(), expect: c.expect.clone(), start: from, end: c.at.as_deref().and_then(secs).map_or(from, |t| t - rec - start) })
        })
        .filter(|m| m.start >= 0.0)
        .collect();
    marks.sort_by(|a, b| a.start.total_cmp(&b.start));
    marks
}

/// How much of a stretch in which the screen stands still the clip keeps: a moment to read what is there, and a
/// moment before it goes on, since a change too small to count as movement (one digit) may have come in between.
const STILL_HEAD: f64 = 1.0;
const STILL_TAIL: f64 = 1.0;
/// Around the moment a check got its result the clip keeps this much on either side, still or not: that is the
/// picture the reviewer came for, and what changed in it can be a single number.
const RESULT_KEEP: f64 = 1.0;
/// The most parts the clip is cut into: the filter that cuts them grows with each.
const MAX_GAPS: usize = 60;

/// The stretches `still` (seconds in the clip, as `still_script` prints them) without what the clip keeps of each
/// and of the checks' results, joined with the waits between checks that already go (`change_gaps`). In order, none
/// touching another.
pub fn clip_gaps(gaps: &[(f64, f64)], still: &[(f64, f64)], marks: &[Mark]) -> Vec<(f64, f64)> {
    let mut cuts: Vec<(f64, f64)> = still.iter().map(|(a, b)| (a + STILL_HEAD, b - STILL_TAIL)).collect();
    for m in marks {
        let (from, to) = (m.end - RESULT_KEEP, m.end + RESULT_KEEP);
        cuts = cuts.into_iter().flat_map(|(a, b)| if to <= a || from >= b { vec![(a, b)] } else { vec![(a, from), (to, b)] }).collect();
    }
    let mut all: Vec<(f64, f64)> = gaps.to_vec();
    all.extend(cuts.into_iter().filter(|(a, b)| b - a >= 0.5));
    // The longest stay when there are too many.
    all.sort_by(|a, b| (b.1 - b.0).total_cmp(&(a.1 - a.0)));
    all.truncate(MAX_GAPS);
    all.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out: Vec<(f64, f64)> = vec![];
    for (a, b) in all {
        match out.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    out
}

/// The stretches `still_script` printed, `still <from> <to>` each.
pub fn still_stretches(out: &str) -> Vec<(f64, f64)> {
    out.lines()
        .filter_map(|l| {
            let mut parts = l.strip_prefix("still ")?.split_whitespace().map(|x| x.parse::<f64>().ok().filter(|n| n.is_finite()));
            Some((parts.next()??, parts.next()??))
        })
        .filter(|(a, b)| *a >= 0.0 && b > a)
        .collect()
}

/// What `plan_script` printed: the clips it has a plan for with their seconds, and where each check starts in the
/// clip of the change, in seconds without the intro.
#[derive(Debug, Default, PartialEq)]
pub struct ClipPlan {
    pub clips: Vec<(String, f64)>,
    pub checks: Vec<(f64, Option<String>, String)>,
}

pub fn clip_plan(out: &str) -> ClipPlan {
    let mut plan = ClipPlan::default();
    let secs = |x: &str| x.parse::<f64>().ok().filter(|n| n.is_finite());
    for l in out.lines() {
        if let Some((name, length)) = l.strip_prefix("planned ").and_then(|l| l.split_once(' ')) {
            if let Some(s) = secs(length) {
                plan.clips.push((name.to_string(), s));
            }
        } else if let Some((at, check)) = l.strip_prefix("chapter ").and_then(|l| l.split_once(' ')) {
            let check: Value = serde_json::from_str(check).unwrap_or_default();
            if let (Some(at), Some(expect)) = (secs(at), text(check.get("expect"))) {
                plan.checks.push((at, text(check.get("id")), expect));
            }
        }
    }
    plan
}

impl ClipPlan {
    /// The chapters of the finished clip, after `lead` seconds of intro.
    pub fn chapters(&self, lead: f64) -> Vec<Chapter> {
        self.checks.iter().map(|(at, id, expect)| Chapter { id: id.clone(), expect: expect.clone(), ms: ((lead + at) * 1000.0).round() as i64 }).collect()
    }
}

/// Where each check starts in the finished clip: `lead` seconds of intro, and without the parts cut out.
pub fn chapters(marks: &[Mark], gaps: &[(f64, f64)], lead: f64) -> Vec<Chapter> {
    marks
        .iter()
        .map(|m| {
            let cut: f64 = gaps.iter().map(|(a, b)| (m.start - a).clamp(0.0, b - a)).sum();
            Chapter { id: m.id.clone(), expect: m.expect.clone(), ms: ((lead + m.start - cut) * 1000.0).round() as i64 }
        })
        .collect()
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

/// The published verdict.json with its proof pointed at the kept screenshots (`with_aliases`), so the
/// downloadable file names only files the run kept. `None` leaves the file as it is: no screenshot was
/// left out, or it is no verdict object.
pub fn aliased_verdict(raw: &[u8], alias: &BTreeMap<String, String>) -> Option<Vec<u8>> {
    if alias.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_slice(raw).ok().filter(Value::is_object)?;
    let aliased = with_aliases(&serde_json::json!({ "verdict": v }), alias);
    Some(format!("{:#}\n", aliased["verdict"]).into_bytes())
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
                // The base's picture of a compared check: a screenshot equal to the PR's is kept once too.
                if c.pointer("/before/proof").is_some_and(|p| !p.is_null()) {
                    c["before"]["proof"] = map(&c["before"]["proof"]);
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
    if let Some(pdd) = second.get("pdd").filter(|p| p.is_object()).or_else(|| first.get("pdd").filter(|p| p.is_object())) {
        judged["pdd"] = pdd.clone();
    }
    Some((judged, carried))
}

/// What the first test settled, for a second test that runs only what the copy blocked before.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Settled {
    /// The first test's whole verdict, its proof renamed with `FIRST`: what passed or failed stands, and
    /// each blocked entry waits for the second test's result (`merge_settled`). `finish` of the second test
    /// adds what it tests to it before judging (`work/settled.json`, `mergeSettled` in verdict.ts); the
    /// orchestrator's own `merge_settled` is the result that counts.
    pub verdict: Value,
    /// The first test's proof files the verdict names, its top-level proof included, as they are named
    /// in its out dir.
    pub files: Vec<String>,
    /// What the second tester gets: the blocked checks to test again, the settled ones it leaves alone,
    /// and the issues and images whose result the copy blocked (`retest` in the tester prompt).
    pub retest: Value,
}

fn is_blocked(e: &Value) -> bool {
    e["result"] == "blocked"
}

/// A target image whose comparison the copy blocked; any other image's entry stands as it is.
fn open_reference(r: &Value) -> bool {
    r["target"] == true && is_blocked(r)
}

/// How the first test's failures read next to checks of the fixed copy.
const BEFORE_FIX: &str = "In the first test, before the copy was fixed: ";
/// How a blocked entry reads that the second test left out: it stays blocked.
const NOT_AGAIN: &str = "The second test did not test this again after the copy was fixed. Before: ";
/// Starts the summary's part about the second test.
const AFTER_FIX: &str = "After the copy was fixed, the checks it had blocked were tested again";

/// `observed` with `prefix` in front, once.
fn noted(e: &Value, prefix: &str) -> Value {
    let mut e = e.clone();
    let o = e["observed"].as_str().unwrap_or("");
    if !o.starts_with(prefix) {
        e["observed"] = Value::String(format!("{prefix}{o}"));
    }
    e
}

/// The first test's result split into what stands and what the second test runs again: every check, goal
/// and target image that passed or failed stands, with its proof (a real failure is never tested away),
/// and only the blocked ones are tested again. `None` when the first test has no clean verdict, blocked no
/// check, or nothing of it stands: the second test then runs in full.
pub fn settle(first: &Value) -> Option<Settled> {
    if !clean(first) {
        return None;
    }
    let v = &first["verdict"];
    let list = |key: &str| v.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let (checks, goals, refs) = (list("checks"), list("goals"), list("references"));
    let open_checks: Vec<&Value> = checks.iter().filter(|c| is_blocked(c)).collect();
    // A screenshot the first test took stands too, even when the copy blocked every check: the second
    // test then runs them all, and the screenshot stays in the result.
    let shot = v.get("proof").and_then(Value::as_array).is_some_and(|p| p.iter().any(|f| f.as_str().is_some_and(|f| !f.trim().is_empty())));
    let stands = checks.iter().any(|c| !is_blocked(c)) || goals.iter().any(|g| !is_blocked(g)) || refs.iter().any(|r| r["target"] == true && !is_blocked(r)) || shot;
    if open_checks.is_empty() || !stands {
        return None;
    }
    let mut files: Vec<String> = vec![];
    let mut add = |names: &[String]| {
        for f in names {
            if !files.contains(f) {
                files.push(f.clone());
            }
        }
    };
    let names = |e: &Value, key: &str| -> Vec<String> { e.get(key).and_then(Value::as_array).map(|p| p.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default() };
    let renamed = |names: &[String]| -> Value { names.iter().map(|f| Value::String(format!("{FIRST}{f}"))).collect() };
    let moved = |e: &Value, add: &mut dyn FnMut(&[String])| {
        let mut e = e.clone();
        if e.get("proof").is_some_and(Value::is_array) {
            let n = names(&e, "proof");
            add(&n);
            e["proof"] = renamed(&n);
        }
        e
    };
    let kept_checks: Vec<Value> = checks.iter().map(|c| moved(&if c["result"] == "fail" { noted(c, BEFORE_FIX) } else { c.clone() }, &mut add)).collect();
    let kept_goals: Vec<Value> = goals.iter().map(|g| moved(g, &mut add)).collect();
    let kept_refs: Vec<Value> = refs.iter().map(|r| moved(r, &mut add)).collect();
    // A screenshot only the top-level proof names comes along too.
    add(&names(v, "proof"));
    let mut verdict = serde_json::json!({ "summary": v["summary"].as_str().unwrap_or(""), "checks": kept_checks, "proof": renamed(&files) });
    for key in ["headline", "lead", "changes"] {
        if let Some(x) = v.get(key).filter(|x| !x.is_null()) {
            verdict[key] = x.clone();
        }
    }
    if v.get("goals").is_some_and(Value::is_array) {
        verdict["goals"] = Value::Array(kept_goals);
    }
    if v.get("references").is_some_and(Value::is_array) {
        verdict["references"] = Value::Array(kept_refs);
    }
    if let Some(flags) = v.get("flags").filter(|f| f.is_array()) {
        verdict["flags"] = flags.clone();
    }
    let short = |c: &Value| serde_json::json!({ "expect": c["expect"], "result": c["result"] });
    let retest = serde_json::json!({
        "checks": open_checks.iter().map(|c| serde_json::json!({ "expect": c["expect"], "observed": c["observed"], "fix": c.get("fix").cloned().unwrap_or(Value::Null), "flag": c.get("flag").cloned().unwrap_or(Value::Null), "state": c.get("state").cloned().unwrap_or(Value::Null) })).collect::<Vec<_>>(),
        "settled": checks.iter().filter(|c| !is_blocked(c)).map(short).collect::<Vec<_>>(),
        "goals": goals.iter().filter(|g| is_blocked(g)).map(|g| g["issue"].clone()).collect::<Vec<_>>(),
        "references": refs.iter().filter(|r| open_reference(r)).map(|r| r["image"].clone()).collect::<Vec<_>>(),
    });
    Some(Settled { verdict, files, retest })
}

/// A check as the first and the second test both name it: its whole text, a leading `[size]` or
/// `[flag state]` included, without case or extra spaces (`checkKey` in verdict.ts), and its flag and
/// state. The same text at two screen sizes or in two flag states stays two checks: a desktop pass never
/// answers a check the copy blocked on the phone.
fn check_key(c: &Value) -> (String, String, String) {
    let t = c["expect"].as_str().unwrap_or("");
    let part = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    (t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase(), part("flag"), part("state"))
}

fn same_ref(a: &Value, b: &Value) -> bool {
    a.as_str().unwrap_or("").trim().to_lowercase() == b.as_str().unwrap_or("").trim().to_lowercase()
}

/// Goals or target images of both tests, by `id`: an entry the copy blocked takes the second test's
/// entry, or stays blocked when it has none; an entry the first test judged stands, unless the second
/// test found it missed. `open` says which entries the second test was to judge again; `fits` which of
/// the second test's entries can answer one: a blocked target image only a comparison with it as a target,
/// never an entry that calls it no target and compares nothing.
fn merge_by(first: &[Value], next: &[Value], id: &str, open: fn(&Value) -> bool, fits: fn(&Value) -> bool) -> Vec<Value> {
    let mut out: Vec<Value> = first
        .iter()
        .map(|f| match next.iter().find(|n| same_ref(&n[id], &f[id])) {
            Some(n) if fits(n) && (open(f) || n["result"] == "missed") => n.clone(),
            Some(_) if open(f) => noted(f, NOT_AGAIN),
            Some(_) => f.clone(),
            None if open(f) => noted(f, NOT_AGAIN),
            None => f.clone(),
        })
        .collect();
    out.extend(next.iter().filter(|n| !first.iter().any(|f| same_ref(&f[id], &n[id]))).cloned());
    out
}

/// The run's result after a second test of only what the copy blocked: the first test's settled verdict
/// (`Settled::verdict`) with the second test's judged result (`second`) added. Every check that passed or
/// failed stays as it was, a failure included: the second test never replaces it; one it ran again with the
/// same result counts once. Every blocked check, goal and target image takes the second test's result for
/// it, and stays blocked when the second test has none (a second test that skipped or wrote no checks
/// leaves them blocked, never passed). The verdict and outcome follow from all entries together. The
/// result is the same whether or not the second test's `finish` already merged them (`mergeSettled` in
/// verdict.ts), and whatever the sandbox's CLI did: this is the result that counts.
pub fn merge_settled(settled: &Value, second: &Value) -> Value {
    let list = |v: &Value, key: &str| v.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let sv = &second["verdict"];
    let (first_checks, next_checks) = (list(settled, "checks"), list(sv, "checks"));
    let mut used = vec![false; next_checks.len()];
    // Independent of the order of the first test's entries (`mergeSettled` in verdict.ts): a settled check first
    // sets aside its own unchanged copy (a second test that already merged), then blocked checks take the rest of
    // their key. A blocked check that finds nothing else takes a set-aside copy: a rerun that happens to read exactly
    // like a settled pass answers it. Only then does a settled check absorb a rerun with its result. A pass never
    // eats the rerun a blocked check needs.
    let mut copy = vec![false; next_checks.len()];
    for f in first_checks.iter().filter(|f| !is_blocked(f)) {
        if let Some(i) = (0..next_checks.len()).find(|&i| !used[i] && next_checks[i] == *f) {
            used[i] = true;
            copy[i] = true;
        }
    }
    // A blocked check's own left-over copy (a second test that already merged and left it blocked) answers nothing:
    // the check writes it again itself when nothing else answers it, so two blocked checks of one key never grow by one.
    for f in first_checks.iter().filter(|f| is_blocked(f)) {
        let left = noted(f, NOT_AGAIN);
        if let Some(i) = (0..next_checks.len()).find(|&i| !used[i] && next_checks[i] == left) {
            used[i] = true;
        }
    }
    let mut checks: Vec<Value> = vec![];
    // The ID a blocked check had, and where in `checks` stands what answered it: the changes name those from then on.
    let mut answered_by: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    // Where in `checks` the second test's own entries stand.
    let mut from_second: Vec<usize> = vec![];
    for f in &first_checks {
        if !is_blocked(f) {
            checks.push(f.clone());
            continue;
        }
        let key = check_key(f);
        let mut found: Vec<usize> = (0..next_checks.len()).filter(|&i| !used[i] && check_key(&next_checks[i]) == key).collect();
        if found.is_empty() {
            found.extend((0..next_checks.len()).find(|&i| copy[i] && check_key(&next_checks[i]) == key));
        }
        for &i in &found {
            used[i] = true;
            copy[i] = false;
            let mut answered = next_checks[i].clone();
            if f["pdd"] == true && answered["pdd"] != true {
                answered["pdd"] = Value::Bool(true);
            }
            from_second.push(checks.len());
            checks.push(answered);
        }
        if found.is_empty() {
            checks.push(noted(f, NOT_AGAIN));
        } else if let Some(id) = f["id"].as_str() {
            answered_by.insert(id.to_string(), (checks.len() - found.len()..checks.len()).collect());
        }
    }
    for f in first_checks.iter().filter(|f| !is_blocked(f)) {
        let key = check_key(f);
        for (i, n) in next_checks.iter().enumerate() {
            if !used[i] && check_key(n) == key && n["result"] == f["result"] {
                used[i] = true;
            }
        }
    }
    for (n, _) in next_checks.iter().zip(&used).filter(|(_, u)| !**u) {
        from_second.push(checks.len());
        checks.push(n.clone());
    }
    // Both tests number their checks on their own: an ID the first test's result still uses goes to that check, and the
    // second test's gets a new one, so a change and a chapter never point to the wrong check.
    let mut kept: Vec<String> = (0..checks.len()).filter(|i| !from_second.contains(i)).filter_map(|i| checks[i]["id"].as_str().map(String::from)).collect();
    for &i in &from_second {
        let Some(own) = checks[i]["id"].as_str().map(String::from) else { continue };
        let id = std::iter::once(own.clone()).chain((2..).map(|k| format!("{own}-{k}"))).find(|id| !kept.contains(id)).unwrap_or(own);
        checks[i]["id"] = Value::String(id.clone());
        kept.push(id);
    }
    let has = |v: &Value, key: &str| v.get(key).is_some_and(Value::is_array);
    let goals = (has(settled, "goals") || has(sv, "goals")).then(|| merge_by(&list(settled, "goals"), &list(sv, "goals"), "issue", is_blocked, |_| true));
    let references = (has(settled, "references") || has(sv, "references")).then(|| merge_by(&list(settled, "references"), &list(sv, "references"), "image", open_reference, |n| n["target"] == true));
    let flags = (has(settled, "flags") || has(sv, "flags")).then(|| {
        let (first, next) = (list(settled, "flags"), list(sv, "flags"));
        let mut out: Vec<Value> = first.iter().map(|f| next.iter().find(|n| n["flag"] == f["flag"]).filter(|n| !(f["tested"] == true && n["tested"] != true)).unwrap_or(f).clone()).collect();
        out.extend(next.iter().filter(|n| !first.iter().any(|f| f["flag"] == n["flag"])).cloned());
        out
    });
    let mut proof: Vec<Value> = vec![];
    for p in list(settled, "proof").into_iter().chain(list(sv, "proof")) {
        if !proof.contains(&p) {
            proof.push(p);
        }
    }
    let targets: Vec<&Value> = references.iter().flatten().filter(|r| r["target"] == true).collect();
    let goals_all: Vec<&Value> = goals.iter().flatten().collect();
    let missed = goals_all.iter().chain(&targets).any(|e| e["result"] == "missed");
    let blocked = checks.iter().chain(goals_all.iter().copied()).chain(targets.iter().copied()).any(is_blocked);
    let written = if missed || checks.iter().any(|c| c["result"] == "fail") { "FAIL" } else if blocked { "BLOCKED" } else { "PASS" };
    // A failure marked as already on the base branch is not the PR's (`judge` in verdict.ts); the base test checks the mark later.
    let failed = checks.iter().any(|c| c["result"] == "fail" && c.get("pre_existing").and_then(Value::as_str).is_none_or(|p| p.trim().is_empty()));
    let mut problems: Vec<Value> = list(second, "problems");
    let mut outcome = if missed || failed { "FAIL" } else if blocked || unshown(&checks) { "BLOCKED" } else { "PASS" };
    if outcome == "PASS" {
        let image = |f: &Value| f.as_str().is_some_and(|f| [".png", ".jpg", ".jpeg", ".gif", ".webp"].iter().any(|e| f.to_ascii_lowercase().ends_with(e)));
        let mut problem = |p: &str| {
            if !problems.iter().any(|x| x == p) {
                problems.push(Value::String(p.into()));
            }
        };
        if checks.is_empty() {
            problem("PASS without checks");
        }
        if !proof.iter().any(image) {
            problem("PASS without a screenshot in proof");
        }
    }
    if !problems.is_empty() {
        outcome = "FAIL";
    }
    // The untested-flag rule (`untestedFlags` in src/verify/verdict.ts), derived again from the merged flags: a real
    // failure stays FAIL, otherwise a flag never switched on without a valid exception makes the run BLOCKED. Only
    // when the runner applies the rule too (it writes `untestedFlags`): an older runner's result stays as it judged it.
    let untested = sv.get("untestedFlags").filter(|u| u.is_array()).map(|_| untested_flags(flags.as_deref().unwrap_or_default()));
    if outcome != "FAIL" && untested.as_ref().is_some_and(|u| !u.is_empty()) {
        outcome = "BLOCKED";
    }
    let s2 = sv["summary"].as_str().unwrap_or("").trim();
    let summary = if s2.contains(AFTER_FIX) {
        s2.to_string()
    } else {
        [settled["summary"].as_str().unwrap_or("").trim().to_string(), if s2.is_empty() { format!("{AFTER_FIX}.") } else { format!("{AFTER_FIX}: {s2}") }].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
    };
    let mut verdict = serde_json::json!({ "verdict": written, "summary": summary, "checks": checks, "proof": proof });
    if let Some(g) = goals {
        verdict["goals"] = Value::Array(g);
    }
    if let Some(r) = references {
        verdict["references"] = Value::Array(r);
    }
    if let Some(f) = flags {
        verdict["flags"] = Value::Array(f);
    }
    if let Some(u) = untested {
        verdict["untestedFlags"] = Value::Array(u);
    }
    // The run page's top (`mergeSettled` in verdict.ts): the first test's headline and changes stand unless it wrote
    // none; what works and what does not is the second test's to say, since it saw the fixed copy.
    let said = |v: &Value, key: &str| v.get(key).filter(|x| x.as_str().is_some_and(|x| !x.trim().is_empty())).cloned();
    if let Some(x) = said(settled, "headline").or_else(|| said(sv, "headline")) {
        verdict["headline"] = x;
    }
    if let Some(x) = said(sv, "lead").or_else(|| said(settled, "lead")) {
        verdict["lead"] = x;
    }
    let first_changes = list(settled, "changes");
    let changes = if first_changes.is_empty() { list(sv, "changes") } else { first_changes };
    if !changes.is_empty() {
        verdict["changes"] = changes
            .into_iter()
            .map(|mut c| {
                if let Some(ids) = c.get("checks").and_then(Value::as_array).cloned() {
                    let mut own: Vec<Value> = vec![];
                    let now = |id: &Value| match id.as_str().and_then(|k| answered_by.get(k)) {
                        Some(at) => at.iter().filter_map(|&i| checks[i].get("id").filter(|x| x.is_string()).cloned()).collect(),
                        None => vec![id.clone()],
                    };
                    for id in ids.iter().flat_map(now) {
                        if !own.contains(&id) {
                            own.push(id);
                        }
                    }
                    c["checks"] = Value::Array(own);
                }
                c
            })
            .collect();
    }
    let mut judged = second.clone();
    judged["verdict"] = verdict;
    judged["outcome"] = Value::String(outcome.into());
    judged["problems"] = Value::Array(problems);
    judged
}

/// The flags that keep a run from passing (`untestedFlags` in src/verify/verdict.ts): not tested and without an
/// exception. The runner keeps an entry's `exception` only when it quotes a line of the PR's diff, so its presence
/// is the valid exception.
fn untested_flags(flags: &[Value]) -> Vec<Value> {
    flags
        .iter()
        .filter(|f| f["tested"] != true && f.get("exception").is_none_or(Value::is_null))
        .filter_map(|f| f["flag"].as_str().filter(|k| !k.trim().is_empty()).map(|k| Value::String(k.into())))
        .collect()
}

/// The published result of a second test with the flag notes of both tests: the second result replaces the
/// first, but a switch the first test made (a service that exited while it ran) stays worth saying. The
/// first test's notes say they are from it; each note appears once.
pub fn with_flag_notes(first: Option<&Value>, second: Option<&Value>, mut result: Value) -> Value {
    let notes = |j: Option<&Value>| -> Vec<String> { j.and_then(|j| j["flagNotes"].as_array()).into_iter().flatten().filter_map(Value::as_str).map(String::from).collect() };
    let mut all: Vec<String> = notes(first).into_iter().map(|n| format!("In the first test, before the copy was fixed: {n}")).collect();
    for n in notes(second).into_iter().chain(notes(Some(&result))) {
        if !all.contains(&n) {
            all.push(n);
        }
    }
    if !all.is_empty() && result.is_object() {
        result["flagNotes"] = all.into_iter().map(Value::String).collect();
    }
    result
}

/// Prefix of the base test's proof files next to the PR's.
pub const BASE: &str = "base-";

/// The same check by its text, the screen size in front included: only case and extra spaces may differ.
fn same_check(a: &Value, b: &Value) -> bool {
    let norm = |v: &Value| v.as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    norm(a) == norm(b)
}

fn is_claim(c: &Value) -> bool {
    c["result"] == "fail" && c.get("pre_existing").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
}

/// The change could not be shown (`unshown` in src/verify/verdict.ts): a focus check failed at a step the diff
/// does not reach (`pre_existing`) and no focus check passed. Such a run is BLOCKED, never PASS.
pub(crate) fn unshown(checks: &[Value]) -> bool {
    checks.iter().any(|c| c["focus"] == true && is_claim(c)) && !checks.iter().any(|c| c["focus"] == true && c["result"] == "pass")
}

/// At most this many checks get a before picture (`COMPARE_MAX` in src/verify/verdict.ts).
const COMPARE_MAX: usize = 2;

/// A passed focus check the tester marked `compare`: its change shows on screen, so the base tester
/// takes the same steps for a before picture. It changes no outcome.
fn is_compare(c: &Value) -> bool {
    c["compare"] == true && c["focus"] == true && c["result"] == "pass"
}

/// The checks the base tester runs, as it gets them: the failed checks the tester put down to the base
/// branch (`pre_existing`), then at most `COMPARE_MAX` checks marked `compare`. Empty when there are
/// none, or when the run fails anyway: then the mark changes nothing, and a reviewer looks at the failure.
pub fn base_claims(j: Option<&Value>) -> Vec<Value> {
    let Some(j) = j.filter(|j| j["outcome"] != "FAIL") else { return vec![] };
    let checks = j["verdict"]["checks"].as_array().map(Vec::as_slice).unwrap_or_default();
    let claims = checks.iter().filter(|c| is_claim(c)).map(|c| serde_json::json!({ "expect": c["expect"], "observed": c["observed"], "pre_existing": c["pre_existing"] }));
    let compares = checks.iter().filter(|c| is_compare(c)).take(COMPARE_MAX).map(|c| serde_json::json!({ "expect": c["expect"], "observed": c["observed"], "compare": true }));
    claims.chain(compares).collect()
}

/// In confirmed mode, investigate every unexplained failure, including failures the PR
/// tester did not suspect on the base. Reproduced defects in new functionality have no
/// comparable base action. They already have proof and a validated diff citation.
fn investigate(c: &Value) -> bool {
    c["result"] == "fail" && c["change_failure"].is_null()
}

pub fn review_claims(j: Option<&Value>, confirmed: bool) -> Vec<Value> {
    let Some(j) = j.filter(|j| confirmed && j["outcome"] == "FAIL" && clean(j)) else { return base_claims(j) };
    j["verdict"]["checks"].as_array().into_iter().flatten().filter(|c| investigate(c))
        .map(|c| serde_json::json!({"expect": c["expect"], "observed": c["observed"], "pre_existing": c["pre_existing"]}))
        .collect()
}

/// The PR's result once its `pre_existing` checks ran on a copy of the base without the PR (`base`, the
/// base test's judged result; None when it produced none, `why` says why). A mark stays only when that
/// check failed there the same way, with the base's observation and proof; every other one counts
/// against the PR and the run fails. When every mark stays but it leaves no focus check passed (`unshown`),
/// the change could not be shown: the run is BLOCKED, never PASS, and its summary says why. A check marked
/// `compare` gets the base's observation and screenshots as `before`, and its outcome stays. `on` names the base (`main at 0d742738`). The list names the base
/// test's proof files to keep, renamed with `BASE`.
#[cfg(test)]
fn confirm_on_base(judged: &Value, base: Option<&Value>, on: &str, why: &str) -> (Value, Vec<String>) {
    resolve_on_base(judged, base, on, why, false)
}

pub fn resolve_on_base(judged: &Value, base: Option<&Value>, on: &str, why: &str, confirmed: bool) -> (Value, Vec<String>) {
    let mut judged = judged.clone();
    let base_checks = base.filter(|b| clean(b)).and_then(|b| b["verdict"]["checks"].as_array().cloned()).unwrap_or_default();
    let mut carried: Vec<String> = vec![];
    let mut unconfirmed = 0;
    let mut uncertain = 0;
    let mut existing = 0;
    // Each base answer goes to the one claim with its text, never by its place: an answer about another
    // check (another heading, another screen size) must not confirm this one.
    let mut used = vec![false; base_checks.len()];
    // Why a claim without an answer of its own was not confirmed.
    let why = match base {
        Some(b) if !clean(b) => "the verdict on the base was rejected",
        Some(_) => "the test there gave no answer for this check",
        None => why,
    };
    if let Some(checks) = judged["verdict"]["checks"].as_array_mut() {
        for c in checks.iter_mut().filter(|c| if confirmed { investigate(c) } else { is_claim(c) }) {
            let found = base_checks.iter().enumerate().position(|(j, b)| !used[j] && same_check(&b["expect"], &c["expect"])).map(|j| {
                used[j] = true;
                &base_checks[j]
            });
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
                existing += 1;
                c["pre_existing"] = Value::String(format!("Ran on {on} without this PR and failed the same way: {seen}"));
                continue;
            }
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
            if confirmed && result != "pass" {
                uncertain += 1;
                c["inconclusive"] = true.into();
                c["result"] = "blocked".into();
                c["observed"] = format!("{observed} Comparison inconclusive on {on}: {what}").into();
                c["fix"] = "Investigate this step on both revisions with the same input and document the evidence before attributing it to the PR.".into();
            } else {
                if confirmed {
                    c["base_passed"] = true.into();
                }
                unconfirmed += 1;
                c["observed"] = if confirmed {
                    format!("Passed on {on} without this PR: {seen}. On the PR: {observed}").into()
                } else {
                    format!("{observed} Not confirmed on {on} without this PR: {what}").into()
                };
            }
        }
        // Before and after: the base's screenshot goes next to the PR's, never into the check's own proof.
        // An answer that is missing or has no screenshot leaves the check as it was.
        for c in checks.iter_mut().filter(|c| is_compare(c)).take(COMPARE_MAX) {
            let Some(j) = base_checks.iter().enumerate().position(|(j, b)| !used[j] && same_check(&b["expect"], &c["expect"])) else { continue };
            used[j] = true;
            let b = &base_checks[j];
            let proof: Vec<String> = b["proof"].as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect();
            // The base lacks the change, so its tester may call that a failure: a picture is a picture.
            if !matches!(b["result"].as_str(), Some("pass" | "fail")) || proof.is_empty() {
                continue;
            }
            for f in &proof {
                if !carried.contains(f) {
                    carried.push(f.clone());
                }
            }
            let seen = b["observed"].as_str().unwrap_or("").trim();
            c["before"] = serde_json::json!({ "observed": seen, "proof": proof.iter().map(|f| format!("{BASE}{f}")).collect::<Vec<_>>() });
        }
    }
    if confirmed && existing + uncertain + unconfirmed > 0 {
        // The decision table still considers required commands, goals and other blocked checks.
        let doc = &judged["verdict"];
        let direct = doc["checks"].as_array().into_iter().flatten().any(|c| c["result"] == "fail" && !is_claim(c));
        let missed = ["goals", "references"].iter().any(|k| doc[*k].as_array().into_iter().flatten().any(|g| g["result"] == "missed"));
        let outcome = if direct || missed { "FAIL" } else { "BLOCKED" };
        judged["outcome"] = outcome.into();
        judged["verdict"]["verdict"] = outcome.into();
        judged["verdict"]["summary"] = format!("Compared with {on} without the PR: {unconfirmed} passed there, {existing} failed the same way, {uncertain} inconclusive.").into();
    } else if unconfirmed > 0 {
        judged["outcome"] = "FAIL".into();
        judged["verdict"]["verdict"] = "FAIL".into();
        let note = if unconfirmed == 1 {
            format!("1 failed check the tester put down to the base branch did not fail the same way on {on}, so it counts against this PR.")
        } else {
            format!("{unconfirmed} failed checks the tester put down to the base branch did not fail the same way on {on}, so they count against this PR.")
        };
        // The tester's own summary was written before this test and may say the opposite.
        judged["verdict"]["summary"] = Value::String(note);
    } else if judged["outcome"] != "FAIL" && judged["verdict"]["checks"].as_array().is_some_and(|c| unshown(c)) {
        judged["outcome"] = "BLOCKED".into();
        judged["verdict"]["verdict"] = "BLOCKED".into();
        // Only when nothing else blocks the run: a blocked check's or an untested flag's own explanation stays.
        let v = &judged["verdict"];
        let open = ["checks", "goals", "references"].iter().flat_map(|k| v[*k].as_array().into_iter().flatten()).any(|e| e["result"] == "blocked")
            || v["untestedFlags"].as_array().is_some_and(|u| !u.is_empty());
        if !open {
            judged["verdict"]["summary"] = Value::String(format!(
                "The change could not be shown: its focus checks failed at a step this PR does not reach, and the same way on {on} without this PR. Fix that step on {on}, then test this PR again."
            ));
        }
    }
    (judged, carried)
}

/// The speed claim the PR's tester measured on its copy (`measured`, written by `gespann measure`, src/verify/measure.ts),
/// to be measured on the base too. None without one, or when the run fails anyway.
pub fn base_measure(j: Option<&Value>) -> Option<Value> {
    let j = j.filter(|j| j["outcome"] != "FAIL")?;
    side(&j["measured"])?;
    Some(j["measured"].clone())
}

/// The base test asks: the claimed checks, and the speed claim as `{"measure": …}` after them.
pub fn base_asks(claims: Vec<Value>, measure: Option<Value>) -> Vec<Value> {
    claims.into_iter().chain(measure.map(|m| serde_json::json!({ "measure": m }))).collect()
}

/// The base test only takes before pictures: no answer of it can change the verdict. A failure to confirm or
/// investigate and a speed claim are never `compare`.
pub fn only_pictures(asks: &[Value]) -> bool {
    !asks.is_empty() && asks.iter().all(|a| a["compare"] == true)
}

/// The base test's input from its asks: the checks for `claims`, the speed claim for `measure`.
pub fn split_asks(asks: &[Value]) -> (Vec<Value>, Option<Value>) {
    let measure = asks.iter().find_map(|a| a.get("measure").cloned());
    (asks.iter().filter(|a| a.get("measure").is_none()).cloned().collect(), measure)
}

/// One side's numbers: p50 and p99 in ms, successes and requests.
fn side(m: &Value) -> Option<(f64, f64, u64, u64)> {
    let s = (m["p50"].as_f64()?, m["p99"].as_f64()?, m["ok"].as_u64()?, m["total"].as_u64()?);
    (s.0 >= 0.0 && s.1 >= 0.0 && s.3 > 0 && s.2 <= s.3).then_some(s)
}

/// `1,786 ms`, `254 ms`, `4.2 ms`.
pub fn ms(v: f64) -> String {
    if v < 100.0 {
        let t = format!("{:.1}", (v * 10.0).round() / 10.0);
        return format!("{} ms", t.strip_suffix(".0").unwrap_or(&t));
    }
    let digits = (v.round() as u64).to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    format!("{out} ms")
}

/// p50 needs to fall by this much for a claim of faster; a claim of not slower allows this much more.
const MARGIN: f64 = 0.10;

/// The PR's speed claim compared with the base (`base`: the base test's `measured`; None when it has none, `why`
/// says why). The comparison is the same call only: method, path, requests and concurrency. Adds `measure` with
/// both sides and one line for the PR comment's title (`decide`), and a check `gespann:measure`: pass when the
/// numbers support the claim, fail when they do not (the run fails), blocked when the base has no numbers.
pub fn compare_measure(judged: &Value, base: Option<&Value>, base_ref: &str, why: &str) -> Value {
    let mut judged = judged.clone();
    let m = judged["measured"].clone();
    let Some((p50, p99, ok, total)) = side(&m) else { return judged };
    let same = |b: &&Value| ["method", "path", "data", "otherOrigin", "requests", "concurrency"].iter().all(|k| b[*k] == m[*k]);
    // A base where no request succeeded (the path is new, the sign-in was missing) has no time to compare with.
    let b = base.filter(same).and_then(|b| side(b).map(|s| (b, s))).filter(|(_, s)| s.2 > 0);
    let what = m["what"].as_str().unwrap_or("").trim().chars().take(60).collect::<String>();
    let what = if what.is_empty() { format!("{} {}", m["method"].as_str().unwrap_or(""), m["path"].as_str().unwrap_or("")) } else { what };
    let faster = m["expect"] == "faster";
    let pr = serde_json::json!({ "p50": p50, "p99": p99, "ok": ok, "total": total });
    let mut out = serde_json::json!({ "what": what, "expect": m["expect"], "method": m["method"], "path": m["path"], "requests": m["requests"], "concurrency": m["concurrency"], "pr": pr });
    let (line, supported, reason) = match b {
        Some((_, (b50, b99, bok, btotal))) => {
            let moved = |from: f64, to: f64| if to < from { "fell" } else if to > from { "rose" } else { "stayed" };
            let (v50, v99) = (moved(b50, p50), moved(b99, p99));
            let first = if v50 == "stayed" { format!("p50 stayed at {}", ms(p50)) } else { format!("p50 {v50} from {} to {}", ms(b50), ms(p50)) };
            let second = if v99 == "stayed" { format!("p99 stayed at {}", ms(p99)) } else if v99 == v50 { format!("p99 from {} to {}", ms(b99), ms(p99)) } else { format!("p99 {v99} from {} to {}", ms(b99), ms(p99)) };
            let ok_line = if bok == btotal && ok == total && btotal == total { format!("{total} of {total} requests succeeded on each side") } else { format!("{bok} of {btotal} requests succeeded on {base_ref}, {ok} of {total} on this PR") };
            out["base"] = serde_json::json!({ "p50": b50, "p99": b99, "ok": bok, "total": btotal });
            let supported = ok == total && if faster { p50 <= b50 * (1.0 - MARGIN) } else { p50 <= b50 * (1.0 + MARGIN) };
            let reason = if ok < total {
                format!("{} of {total} requests failed on this PR.", total - ok)
            } else if faster {
                format!("The PR says this request gets faster: p50 has to fall by at least {} %.", (MARGIN * 100.0) as u32)
            } else {
                format!("The PR says its change costs no speed: p50 may rise by at most {} %.", (MARGIN * 100.0) as u32)
            };
            (format!("{what}: {first} and {second}; {ok_line}"), Some(supported), reason)
        }
        None => {
            let why = match base {
                Some(b) if !same(&b) => "it timed another request there".to_string(),
                Some(_) => "no request succeeded there".to_string(),
                None => why.trim().trim_end_matches('.').to_string(),
            };
            out["why"] = Value::String(why.clone());
            (format!("{what}: p50 {} and p99 {} on this PR, {ok} of {total} requests succeeded; not measured on {base_ref}: {why}", ms(p50), ms(p99)), None, String::new())
        }
    };
    out["supported"] = supported.map_or(Value::Null, Value::Bool);
    out["line"] = Value::String(line.clone());
    let n = m["requests"].as_u64().unwrap_or(total);
    let c = m["concurrency"].as_u64().unwrap_or(1);
    let expect = format!("{what} answers {} on {base_ref} ({n} requests, {c} at a time)", if faster { "faster than" } else { "no slower than" });
    let (result, observed) = match supported {
        Some(true) => ("pass", format!("{line}.")),
        Some(false) => ("fail", format!("{line}. {reason}")),
        None => ("blocked", format!("{line}.")),
    };
    if let Some(checks) = judged["verdict"]["checks"].as_array_mut() {
        checks.retain(|c| c["id"] != "gespann:measure");
        checks.push(serde_json::json!({ "id": "gespann:measure", "expect": expect, "observed": observed, "result": result }));
        let outcome = judged["outcome"].as_str().unwrap_or("FAIL").to_string();
        let next = match (result, outcome.as_str()) {
            ("fail", _) => "FAIL",
            ("blocked", "PASS" | "SKIP") => "BLOCKED",
            // A measured claim is tested, never skipped.
            ("pass", "SKIP") => "PASS",
            (_, o) => if o == "PASS" { "PASS" } else if o == "BLOCKED" { "BLOCKED" } else { "FAIL" },
        };
        judged["outcome"] = next.into();
        judged["verdict"]["verdict"] = next.into();
    }
    judged["measure"] = out;
    judged
}

/// Keeps large `NOTES.md` files from bloating every agent turn (mirrors `compactNotes` in `src/verify/notes.ts`).
/// Short notes stay inline; large ones keep their overview and a line-numbered heading index pointing to `file_path`.
pub fn compact_notes(text: &str, file_path: &str) -> String {
    const MAX_INLINE: usize = 4000;
    const MAX_PREAMBLE: usize = 2400;
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() <= MAX_INLINE || file_path.is_empty() {
        return trimmed.to_string();
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut headings: Vec<(usize, String, usize)> = vec![];
    let mut in_fence = false;
    for (i, line) in lines.iter().enumerate() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(rest) = line.strip_prefix("### ") {
            let t = rest.trim();
            if !t.is_empty() {
                headings.push((3, t.to_string(), i + 1));
            }
        } else if let Some(rest) = line.strip_prefix("## ") {
            let t = rest.trim();
            if !t.is_empty() {
                headings.push((2, t.to_string(), i + 1));
            }
        }
    }
    let first_heading = headings.first().map_or(lines.len() + 1, |h| h.2);
    let preamble = lines[..first_heading.saturating_sub(1)].join("\n");
    let preamble = preamble.trim();
    let mut parts: Vec<String> = vec![];
    if !preamble.is_empty() {
        if preamble.len() <= MAX_PREAMBLE {
            parts.push(preamble.to_string());
        } else {
            let mut end = MAX_PREAMBLE;
            while end > 0 && !preamble.is_char_boundary(end) {
                end -= 1;
            }
            parts.push(format!("{}\n…", preamble[..end].trim_end()));
        }
    }
    if headings.is_empty() {
        parts.push(format!("Full project notes are in {file_path} ({} lines). Search only what matches the PR diff with `rg -n <term> {file_path}`.", lines.len()));
    } else {
        parts.push(format!(
            "Additional sections in {file_path} ({} lines total — read only sections relevant to this PR with `sed -n 'START,ENDp' {file_path}` or `rg -n <term> {file_path}`):",
            lines.len()
        ));
        for (idx, (level, title, start)) in headings.iter().enumerate() {
            let end = headings.get(idx + 1).map_or(lines.len(), |n| n.2 - 1);
            let indent = "  ".repeat(level.saturating_sub(2));
            parts.push(format!("{indent}- {title} (L{start}-{end})"));
        }
    }
    parts.join("\n")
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
        LiveCheck { id: None, expect: expect.into(), result: result.map(String::from), active: None, observed: None, at: None, started: None, focus: None, state: None }
    }

    #[test]
    fn compact_notes_keeps_short_files_and_indexes_large_ones() {
        assert_eq!(compact_notes("Short notes.", "/p/NOTES.md"), "Short notes.");
        let big_body = "Detail line about a specific fixture scenario.\n".repeat(120);
        let raw = format!("# Copy\n\nOverview line.\n\n## Alpha\n{big_body}\n### Beta\nMore details.\n");
        let out = compact_notes(&raw, "/p/NOTES.md");
        assert!(out.len() < 1000, "indexed notes stay compact: {}", out.len());
        assert!(out.contains("Overview line."));
        assert!(out.contains("- Alpha (L5-126)"));
        assert!(out.contains("  - Beta (L127-128)"));
        assert!(out.contains("sed -n 'START,ENDp' /p/NOTES.md"));
        let with_blanks = format!("\n\n{raw}");
        let out_blanks = compact_notes(&with_blanks, "/p/NOTES.md");
        assert!(out_blanks.contains("- Alpha (L7-128)"), "{out_blanks}");
        assert!(out_blanks.contains("  - Beta (L129-130)"), "{out_blanks}");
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
        assert_eq!(p.checks[0], LiveCheck { id: None, expect: "A".into(), result: Some("pass".into()), active: None, observed: Some("fine".into()), at: Some(T1.into()), started: None, focus: None, state: None });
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
    fn the_clip_leaves_out_what_stands_still_and_its_chapters_follow() {
        let still = still_stretches("still 10.0 20.0\nnoise\nstill x 3\nstill 30 31\nstill 40.5 60\n");
        assert_eq!(still, vec![(10.0, 20.0), (30.0, 31.0), (40.5, 60.0)], "unreadable lines are skipped");
        let gaps = clip_gaps(&[(55.0, 70.0)], &still, &[]);
        assert_eq!(gaps, vec![(11.0, 19.0), (41.5, 70.0)], "a moment of each stays, a short pause stays whole, and what overlaps is one cut");
        let marks = |starts: &[f64]| starts.iter().map(|s| Mark { id: Some(format!("c{s}")), expect: "e".into(), start: *s, end: *s }).collect::<Vec<_>>();
        let at: Vec<i64> = chapters(&marks(&[5.0, 15.0, 25.0, 80.0]), &gaps, 1.6).iter().map(|c| c.ms).collect();
        assert_eq!(at, vec![6600, 12600, 18600, 45100], "a check that starts inside a cut starts where the clip goes on");
        assert_eq!(clip_gaps(&[(1.0, 2.0)], &[], &[]), vec![(1.0, 2.0)]);
        let kept = clip_gaps(&[], &[(0.0, 30.0)], &marks(&[1.5, 14.0, 28.8]));
        assert_eq!(kept, vec![(2.5, 13.0), (15.0, 27.8)], "a second on either side of a check's result stays, however still the screen is");
        let many: Vec<(f64, f64)> = (0..200).map(|i| (i as f64 * 10.0, i as f64 * 10.0 + 3.0 + (i % 5) as f64)).collect();
        assert_eq!(clip_gaps(&[], &many, &[]).len(), MAX_GAPS);
    }

    #[test]
    fn a_clip_plan_names_its_clips_and_where_their_checks_start() {
        let plan = clip_plan("planned change.mp4 14.25\nplanned change-flag-on.mp4 2\nchapter 0.000 {\"id\":\"a\",\"expect\":\"The \\\"list\\\" opens\"}\nchapter 6.500 {\"expect\":\"B\"}\nchapter x {}\nchapter 1 {broken\nplanned y\nnoise\n");
        assert_eq!(plan.clips, vec![("change.mp4".to_string(), 14.25), ("change-flag-on.mp4".to_string(), 2.0)]);
        assert_eq!(plan.chapters(1.6), vec![Chapter { id: Some("a".into()), expect: "The \"list\" opens".into(), ms: 1600 }, Chapter { id: None, expect: "B".into(), ms: 8100 }]);
        assert_eq!(clip_plan("no clip plan: unknown command"), ClipPlan::default());
    }

    #[test]
    fn a_mark_is_a_focus_check_that_somebody_saw_start() {
        let mut p = empty_progress();
        p.recording_at = Some("2026-01-01T00:00:00.000Z".into());
        let raw = json!({"checks": [
            {"id": "signin", "expect": "Sign in", "result": "pass", "startedMs": 1767225605000_i64, "endedMs": 1767225606000_i64},
            {"id": 2, "expect": "B", "focus": true, "result": "pass", "startedMs": 1767225630000_i64, "endedMs": 1767225632000_i64},
            {"id": "a", "expect": "A", "focus": true, "result": "fail", "startedMs": 1767225620000_i64, "endedMs": 1767225622000_i64},
            {"id": "never", "expect": "C", "focus": true, "result": "blocked"},
        ]}).to_string();
        let p = merge_tester(&p, Some(&raw), "2026-01-01T00:01:00.000Z");
        assert_eq!(change_marks(&p, 14.0), vec![Mark { id: Some("a".into()), expect: "A".into(), start: 6.0, end: 8.0 }, Mark { id: Some("2".into()), expect: "B".into(), start: 16.0, end: 18.0 }]);
        assert_eq!(change_marks(&Progress { recording_at: None, ..p }, 14.0), vec![]);
    }

    #[test]
    fn the_run_page_story_survives_a_second_test() {
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "s1", "headline": "Mails go out", "lead": "The mail could not be shown.", "changes": [
                {"title": "The list opens", "checks": ["a"]}, {"title": "The mail arrives", "detail": "Within a minute.", "checks": ["b", "a"]}, {"title": "Not shown"},
            ], "proof": ["a.png"], "checks": [
            {"id": "a", "expect": "A", "observed": "ok", "result": "pass", "proof": ["a.png"]},
            {"id": "b", "expect": "B", "observed": "no mail", "result": "blocked", "fix": "a mail server"},
        ]}));
        let s = settle(&first).unwrap();
        assert_eq!(s.verdict["headline"], "Mails go out");
        let second = judged_of(json!({"verdict": "PASS", "summary": "s2", "headline": "Something else", "lead": "Before, no mail went out.", "proof": ["b.png"], "checks": [{"id": "retest-1", "expect": "B", "observed": "sent", "result": "pass", "proof": ["b.png"]}]}));
        let m = merge_settled(&s.verdict, &second);
        assert_eq!(m["outcome"], "PASS");
        assert_eq!(m["verdict"]["headline"], "Mails go out", "both tests read the same diff");
        assert_eq!(m["verdict"]["lead"], "Before, no mail went out.", "the second test saw the fixed copy");
        assert_eq!(m["verdict"]["changes"], json!([{"title": "The list opens", "checks": ["a"]}, {"title": "The mail arrives", "detail": "Within a minute.", "checks": ["retest-1", "a"]}, {"title": "Not shown"}]));
        assert_eq!(merge_settled(&s.verdict, &m), m, "merging again changes nothing");
        // The second test numbers its checks on its own: its "a" is another check than the first test's.
        let clash = judged_of(json!({"verdict": "FAIL", "summary": "s2", "checks": [{"id": "a", "expect": "B", "observed": "still no mail", "result": "fail"}, {"id": "a-2", "expect": "C", "observed": "ok", "result": "pass"}]}));
        let m = merge_settled(&s.verdict, &clash);
        assert_eq!(m["verdict"]["checks"].as_array().unwrap().iter().map(|c| (c["id"].as_str().unwrap(), c["result"].as_str().unwrap())).collect::<Vec<_>>(), vec![("a", "pass"), ("a-2", "fail"), ("a-2-2", "pass")]);
        assert_eq!(m["verdict"]["changes"][1]["checks"], json!(["a-2", "a"]), "the mail change names the check that failed");
        assert_eq!(merge_settled(&s.verdict, &m), m, "merging again changes nothing");
        // An older runner's second test says nothing of it, and one that skipped leaves the check blocked under its own ID.
        let skip = judged_of(json!({"verdict": "SKIP", "summary": "", "checks": [], "proof": []}));
        let left = merge_settled(&s.verdict, &skip);
        assert_eq!((&left["verdict"]["lead"], &left["verdict"]["changes"][1]["checks"]), (&json!("The mail could not be shown."), &json!(["b", "a"])));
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
    fn fast_checks_keep_their_own_frames_without_the_wait_between_batches() {
        let mut p = empty_progress();
        p.recording_at = Some("2026-01-01T00:00:00Z".into());
        let plan = json!({"checks":[
            {"expect":"A","focus":true,"result":"pass","startedMs":1767225610000_i64,"endedMs":1767225612000_i64},
            {"expect":"B","focus":true,"result":"pass","startedMs":1767225745000_i64,"endedMs":1767225748000_i64}
        ]});
        let p = merge_tester(&p, Some(&plan.to_string()), "2026-01-01T00:02:30Z");
        let (start, length) = change_window(&p, 2.0).unwrap();
        assert_eq!((start, length), (4.0, 147.0));
        assert_eq!(change_gaps(&p, start, 2.0), [(9.0, 138.0)]);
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
    fn size_videos_keep_the_source_extension() {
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

    #[test]
    fn the_second_test_runs_only_what_the_copy_blocked_and_a_first_failure_stands() {
        // Run 314: a real failure of the first test must never be tested away by the second.
        let first = json!({
            "outcome": "FAIL", "problems": [],
            "verdict": {"verdict": "FAIL", "summary": "the report breaks", "proof": ["login.png", "report-error.png", "zotero.png", "overview.png"], "checks": [
                {"expect": "sign in", "observed": "ok", "result": "pass", "proof": ["login.png"]},
                {"expect": "open the report", "observed": "React error #185", "result": "fail", "proof": ["report-error.png"], "focus": true},
                {"expect": "pair Zotero", "observed": "no Zotero client", "result": "blocked", "fix": "provide a Zotero test client", "gap": "setup", "proof": ["zotero.png"]}
            ],
            "goals": [{"issue": "#7", "goal": "g", "observed": "report breaks", "result": "missed", "proof": ["report-error.png"]}, {"issue": "#8", "goal": "h", "observed": "needs Zotero", "result": "blocked"}],
            "references": [{"image": "reference-1.png", "target": true, "why": "mockup", "observed": "needs Zotero", "result": "blocked"}, {"image": "reference-2.png", "target": false, "why": "old screen", "observed": ""}],
            "flags": [{"flag": "new-report", "tested": false, "why": "operator setting"}]}
        });
        let s = settle(&first).expect("the passed and failed checks stand");
        let checks: Vec<(&str, &str)> = s.verdict["checks"].as_array().unwrap().iter().map(|c| (c["expect"].as_str().unwrap(), c["result"].as_str().unwrap())).collect();
        assert_eq!(checks, [("sign in", "pass"), ("open the report", "fail"), ("pair Zotero", "blocked")], "the blocked check waits for the second test's result");
        assert_eq!(s.verdict["checks"][1]["proof"], json!(["first-report-error.png"]));
        assert!(s.verdict["checks"][1]["observed"].as_str().unwrap().starts_with("In the first test, before the copy was fixed: React error #185"));
        assert_eq!(s.verdict["checks"][0]["observed"], "ok", "a pass reads as it was");
        // Every screenshot comes along, also one only the top-level proof names.
        assert_eq!(s.files, ["login.png", "report-error.png", "zotero.png", "overview.png"]);
        assert_eq!(s.verdict["proof"], json!(["first-login.png", "first-report-error.png", "first-zotero.png", "first-overview.png"]));
        assert_eq!(s.verdict["goals"][0], json!({"issue": "#7", "goal": "g", "observed": "report breaks", "result": "missed", "proof": ["first-report-error.png"]}));
        assert_eq!(s.verdict["goals"][1]["result"], "blocked");
        assert_eq!(s.verdict["references"].as_array().unwrap().len(), 2);
        assert_eq!(s.verdict["flags"], first["verdict"]["flags"]);
        assert!(s.verdict.get("verdict").is_none(), "the merge works the verdict out from both tests");
        assert_eq!(s.retest["checks"], json!([{"expect": "pair Zotero", "observed": "no Zotero client", "fix": "provide a Zotero test client", "flag": null, "state": null}]));
        assert_eq!(s.retest["settled"], json!([{"expect": "sign in", "result": "pass"}, {"expect": "open the report", "result": "fail"}]));
        assert_eq!(s.retest["goals"], json!(["#8"]));
        assert_eq!(s.retest["references"], json!(["reference-1.png"]));
    }

    #[test]
    fn a_second_test_runs_in_full_when_nothing_of_the_first_stands() {
        let all_blocked = json!({"outcome": "BLOCKED", "problems": [], "verdict": {"verdict": "BLOCKED", "summary": "", "proof": [], "checks": [{"expect": "a", "observed": "o", "result": "blocked", "fix": "f"}]}});
        assert!(settle(&all_blocked).is_none());
        // Every check blocked, but the first test judged an issue goal: that goal stands.
        let mut judged_goal = all_blocked.clone();
        judged_goal["verdict"]["goals"] = json!([{"issue": "#7", "goal": "g", "observed": "the text is there", "result": "met", "proof": ["text.png"]}]);
        let s = settle(&judged_goal).expect("the judged goal stands");
        assert_eq!(s.verdict["goals"][0]["result"], "met");
        assert_eq!(s.files, ["text.png"]);
        assert_eq!(s.retest["settled"], json!([]));
        let mut broken = all_blocked.clone();
        broken["verdict"]["checks"].as_array_mut().unwrap().push(json!({"expect": "b", "observed": "o", "result": "pass"}));
        assert!(settle(&broken).is_some());
        broken["problems"] = json!(["proof files missing: x.png"]);
        assert!(settle(&broken).is_none(), "a verdict with problems is no ground to stand on");
        assert!(settle(&json!({"outcome": "FAIL", "problems": [], "verdict": null})).is_none());
    }

    fn judged_of(verdict: Value) -> Value {
        json!({ "verdict": verdict, "outcome": verdict["verdict"], "problems": [] })
    }

    fn results(j: &Value) -> Vec<(String, String)> {
        j["verdict"]["checks"].as_array().unwrap().iter().map(|c| (c["expect"].as_str().unwrap().to_string(), c["result"].as_str().unwrap().to_string())).collect()
    }

    #[test]
    fn a_blocked_check_the_second_test_left_out_stays_blocked_and_never_passes() {
        // Astra's case: the first test passed A and was blocked on B; the second wrote SKIP without checks.
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "B needs mail", "proof": ["a.png"], "checks": [
            {"expect": "A", "observed": "ok", "result": "pass", "proof": ["a.png"]},
            {"expect": "B", "observed": "no mail service", "result": "blocked", "fix": "fake the mail service"}
        ]}));
        let s = settle(&first).unwrap();
        let skip = judged_of(json!({"verdict": "SKIP", "summary": "nothing to test", "checks": [], "proof": []}));
        let m = merge_settled(&s.verdict, &skip);
        assert_eq!(m["outcome"], "BLOCKED", "never PASS: B has no result");
        assert_eq!(m["verdict"]["verdict"], "BLOCKED");
        assert_eq!(results(&m), [("A".into(), "pass".into()), ("B".into(), "blocked".into())]);
        assert!(m["verdict"]["checks"][1]["observed"].as_str().unwrap().starts_with("The second test did not test this again"));
        // No verdict entries at all: the same.
        assert_eq!(merge_settled(&s.verdict, &json!({"verdict": {"verdict": "PASS", "summary": ""}, "outcome": "PASS", "problems": []}))["outcome"], "BLOCKED");
        // B tested and passed: PASS, with the first test's screenshot.
        let passed = judged_of(json!({"verdict": "PASS", "summary": "mail sent", "checks": [{"expect": "B", "observed": "sent", "result": "pass", "proof": ["b.png"]}], "proof": ["b.png"]}));
        let m = merge_settled(&s.verdict, &passed);
        assert_eq!((m["outcome"].as_str(), m["verdict"]["verdict"].as_str()), (Some("PASS"), Some("PASS")));
        assert_eq!(m["verdict"]["proof"], json!(["first-a.png", "b.png"]));
        assert_eq!(m["verdict"]["summary"], "B needs mail After the copy was fixed, the checks it had blocked were tested again: mail sent");
    }

    #[test]
    fn the_first_tests_failure_stands_whatever_the_second_test_says() {
        let first = judged_of(json!({"verdict": "FAIL", "summary": "", "proof": ["r.png"], "checks": [
            {"expect": "open the report", "observed": "error", "result": "fail", "proof": ["r.png"]},
            {"expect": "pay", "observed": "no card", "result": "blocked", "fix": "a test card"}
        ]}));
        let s = settle(&first).unwrap();
        let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [{"expect": "Open  the report", "observed": "fine now", "result": "pass", "proof": ["x.png"]}, {"expect": "pay", "observed": "paid", "result": "pass", "proof": ["p.png"]}], "proof": ["x.png", "p.png"]}));
        let m = merge_settled(&s.verdict, &second);
        assert_eq!(m["outcome"], "FAIL");
        assert_eq!(results(&m), [("open the report".into(), "fail".into()), ("pay".into(), "pass".into()), ("Open  the report".into(), "pass".into())]);
        // A failure marked as already on the base branch is not the PR's; the base test checks the mark.
        let mut marked = first.clone();
        marked["verdict"]["checks"][0]["pre_existing"] = json!("main shows it too");
        let m = merge_settled(&settle(&marked).unwrap().verdict, &second);
        assert_eq!((m["outcome"].as_str(), m["verdict"]["verdict"].as_str()), (Some("PASS"), Some("FAIL")));
    }

    /// The sandbox runner's `judge` (src/verify/verdict.ts), run by Node: what the runner of this commit writes. `diff`
    /// is the PR's changed lines (`diff-lines.json`), what a flag exception has to quote.
    fn runner_judge(verdict: Value, flags: &[&str], settled: Option<&Value>) -> Value {
        use std::io::Write;
        let script = "import { judge } from './src/verify/verdict.ts'; let s = ''; for await (const c of process.stdin) s += c; \
            const a = JSON.parse(s); process.stdout.write(JSON.stringify(judge(JSON.stringify(a.verdict), () => true, [], a.flags, [], [], { ...(a.settled ? { settled: a.settled } : {}), diff: a.diff })));";
        let mut child = std::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
            .args(["--input-type=module", "-e", script])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("start node");
        child.stdin.take().unwrap().write_all(json!({ "verdict": verdict, "flags": flags, "settled": settled, "diff": [REMOVED_LINE, SETTING_LINE] }).to_string().as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "node judge failed");
        serde_json::from_slice(&out.stdout).unwrap()
    }

    const REMOVED_LINE: &str = "return useFlag(\"cart\") ? <NewCart /> : <Cart />;";
    const SETTING_LINE: &str = "if (process.env.CART_ENABLED === \"1\") enableAdminCart();";

    fn home() -> Value {
        json!({"id": "home", "expect": "the home page loads", "observed": "ok", "result": "pass", "proof": ["home.png"]})
    }
    fn seed() -> Value {
        json!({"id": "orders", "expect": "the order list shows orders", "observed": "empty", "result": "blocked", "fix": "seed one order", "gap": "data"})
    }
    fn seeded() -> Value {
        json!({"id": "orders", "expect": "the order list shows orders", "observed": "one order", "result": "pass", "proof": ["orders.png"]})
    }
    fn untested(why: &str) -> Value {
        json!({"flag": "cart", "tested": false, "why": why})
    }
    fn off_check() -> Value {
        json!({"id": "cart-off", "expect": "[cart off] the cart looks as before", "observed": "old cart", "result": "pass", "flag": "cart", "state": "off", "proof": ["off.png"]})
    }
    fn on_check(result: &str) -> Value {
        json!({"id": "cart-on", "expect": "[cart on] the new cart opens", "observed": "new cart", "result": result, "flag": "cart", "state": "on", "proof": ["on.png"]})
    }
    fn first_test(kind: &str, checks: Value, flags: Value) -> Value {
        runner_judge(json!({"verdict": kind, "summary": "s", "checks": checks, "flags": flags, "proof": ["home.png"]}), &["cart"], None)
    }
    /// A repair round as the worker runs it: settle the first test, the runner judges the second against it, the worker merges.
    fn repair_round(first: &Value, kind: &str, checks: Value, flags: Value) -> Value {
        assert!(!copy_gaps(Some(first)).is_empty(), "the first test asks for a repair: {first:#}");
        let s = settle(first).unwrap();
        let judged = runner_judge(json!({"verdict": kind, "summary": "s2", "checks": checks, "flags": flags, "proof": ["off.png", "on.png", "orders.png"]}), &["cart"], Some(&s.verdict));
        let merged = merge_settled(&s.verdict, &judged);
        assert_eq!(merged["outcome"], judged["outcome"], "the worker's merge agrees with the runner's: {merged:#} {judged:#}");
        merged
    }
    fn outcome(j: &Value) -> (&str, Vec<&str>) {
        (j["outcome"].as_str().unwrap_or(""), j["verdict"]["untestedFlags"].as_array().map(|u| u.iter().filter_map(Value::as_str).collect()).unwrap_or_default())
    }

    /// Decision table row 2 (PR text): a flag never switched on, no exception: BLOCKED. No check is added, so there is
    /// nothing to repair for it and nothing a later merge must find: the worker publishes the runner's result.
    #[test]
    fn flag_rule_row_2_never_switched_on_is_blocked_without_a_derived_check() {
        let first = first_test("PASS", json!([home()]), json!([untested("no switch")]));
        assert_eq!(outcome(&first), ("BLOCKED", vec!["cart"]));
        assert_eq!(first["verdict"]["checks"].as_array().map(Vec::len), Some(1));
        assert!(copy_gaps(Some(&first)).is_empty());
    }

    /// Row 6: a real failure beside an untested flag stays FAIL, also when it stands from the first test.
    #[test]
    fn flag_rule_row_6_a_real_failure_stays_fail() {
        let failed = json!({"id": "home", "expect": "the home page loads", "observed": "blank", "result": "fail", "proof": ["home.png"]});
        assert_eq!(outcome(&first_test("FAIL", json!([failed]), json!([untested("no switch")]))), ("FAIL", vec!["cart"]));
        let first = first_test("FAIL", json!([failed, seed()]), json!([untested("no switch")]));
        assert_eq!(outcome(&repair_round(&first, "PASS", json!([seeded()]), json!([untested("no switch")]))), ("FAIL", vec!["cart"]));
    }

    /// Row 7 (batch-89 D1): the second test switches the flag on and reuses the blocked on-check's ID: PASS.
    #[test]
    fn flag_rule_row_7_a_repair_that_switches_the_flag_on_passes_whatever_the_id() {
        let mut blocked_on = on_check("blocked");
        blocked_on["fix"] = json!("a flags.switch command in the recipe that switches cart on the copy");
        blocked_on["proof"] = json!([]);
        let switched = json!([{"flag": "cart", "tested": true, "how": "flags.switch"}]);
        let first = first_test("BLOCKED", json!([home(), off_check(), blocked_on]), switched.clone());
        assert_eq!(outcome(&first), ("BLOCKED", vec![]));
        let m = repair_round(&first, "PASS", json!([on_check("pass")]), switched);
        assert_eq!((outcome(&m), m["problems"].as_array().map(Vec::len)), (("PASS", vec![]), Some(0)), "{m:#}");
    }

    /// Row 8: a repair round for another gap; the flag is still never switched on: BLOCKED, also when the second test
    /// writes no entry for it.
    #[test]
    fn flag_rule_row_8_a_repair_for_another_gap_keeps_an_untested_flag_blocked() {
        let first = first_test("BLOCKED", json!([home(), seed()]), json!([untested("no switch")]));
        assert_eq!(outcome(&repair_round(&first, "PASS", json!([seeded()]), json!([untested("the switch still fails")]))), ("BLOCKED", vec!["cart"]));
        assert_eq!(outcome(&repair_round(&first, "PASS", json!([seeded()]), json!([]))), ("BLOCKED", vec!["cart"]));
    }

    /// Row 9: a valid exception (a quoted line of the diff) passes through a repair round for another check.
    #[test]
    fn flag_rule_row_9_a_valid_exception_survives_a_repair_round() {
        let exception = json!([{"flag": "cart", "tested": false, "exception": "operator_setting", "why": format!("`{SETTING_LINE}` is an admin opt-in")}]);
        let first = first_test("BLOCKED", json!([home(), seed()]), exception.clone());
        assert_eq!(outcome(&first), ("BLOCKED", vec![]));
        assert_eq!(outcome(&repair_round(&first, "PASS", json!([seeded()]), exception)), ("PASS", vec![]));
    }

    /// Row 10: the repair round finds the flag's on state failing: FAIL.
    #[test]
    fn flag_rule_row_10_a_failing_on_state_after_the_repair_is_fail() {
        let mut blocked_on = on_check("blocked");
        blocked_on["fix"] = json!("a flags.switch command");
        blocked_on["proof"] = json!([]);
        let switched = json!([{"flag": "cart", "tested": true, "how": "flags.switch"}]);
        let first = first_test("BLOCKED", json!([home(), off_check(), blocked_on]), switched.clone());
        assert_eq!(outcome(&repair_round(&first, "FAIL", json!([on_check("fail")]), switched)), ("FAIL", vec![]));
    }

    /// Row 11 (the PR #215 case): the repair round finds a valid removal exception: PASS, and no first-test check is
    /// answered "not applicable".
    #[test]
    fn flag_rule_row_11_a_removal_found_in_the_repair_round_passes() {
        let first = first_test("BLOCKED", json!([home(), seed()]), json!([untested("no switch")]));
        let removal = json!([{"flag": "cart", "tested": false, "exception": "removed", "why": format!("the PR deletes `{REMOVED_LINE}`")}]);
        let m = repair_round(&first, "PASS", json!([seeded()]), removal);
        assert_eq!(outcome(&m), ("PASS", vec![]));
        assert!(!m["verdict"]["checks"].as_array().unwrap().iter().any(|c| c["result"] == "not_applicable"));
    }

    /// Old runner + this worker: a runner from before the rule writes no `untestedFlags`, and its exceptions are a
    /// reason only. The merge leaves its result as main's worker would: PASS (batch-82 D2).
    #[test]
    fn flag_rule_an_older_runners_result_merges_as_on_main() {
        let first = json!({"verdict": {"verdict": "BLOCKED", "summary": "s", "checks": [home(), seed()], "flags": [{"flag": "ALLOW_SIGNUPS", "tested": false, "why": "operator setting"}], "proof": ["home.png"]}, "outcome": "BLOCKED", "problems": []});
        let s = settle(&first).unwrap();
        let second = judged_of(json!({"verdict": "PASS", "summary": "s2", "checks": [seeded()], "flags": [{"flag": "ALLOW_SIGNUPS", "tested": false, "why": "operator setting"}], "proof": ["orders.png"]}));
        let m = merge_settled(&s.verdict, &second);
        assert_eq!(m["outcome"], "PASS");
        assert!(m["verdict"].get("untestedFlags").is_none());
    }

    /// The flag notes of both tests reach the published result (batch-89 D5): the first test's marked as its own.
    #[test]
    fn flag_notes_of_the_first_test_survive_the_second() {
        let first = json!({"outcome": "BLOCKED", "problems": [], "verdict": {}, "flagNotes": ["While the command switching the feature flag cart on ran, cache (started by gespann) exited or restarted, so the flag states may not have run against the same services."]});
        let second = json!({"outcome": "PASS", "problems": [], "verdict": {}, "flagNotes": ["n2"]});
        let merged = with_flag_notes(Some(&first), Some(&second), json!({"outcome": "PASS", "problems": [], "verdict": {}}));
        assert_eq!(merged["flagNotes"], json!(["In the first test, before the copy was fixed: While the command switching the feature flag cart on ran, cache (started by gespann) exited or restarted, so the flag states may not have run against the same services.", "n2"]));
        // Nothing to say: no field.
        assert!(with_flag_notes(None, Some(&json!({})), json!({"outcome": "PASS"})).get("flagNotes").is_none());
        // Notes already in the result appear once.
        assert_eq!(with_flag_notes(None, Some(&second), second.clone())["flagNotes"], json!(["n2"]));
    }

    #[test]
    fn the_same_text_in_two_flag_states_stays_two_checks() {
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["off.png"], "checks": [
            {"expect": "[cart off] the cart opens", "observed": "old cart", "result": "pass", "flag": "cart", "state": "off", "proof": ["off.png"]},
            {"expect": "[cart on] the cart opens", "observed": "cannot switch", "result": "blocked", "flag": "cart", "state": "on", "fix": "flags.switch"}
        ], "flags": [{"flag": "cart", "tested": true, "how": "admin"}]}));
        let s = settle(&first).unwrap();
        // The second tester ran the off state again too, with the same result: counted once.
        let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [
            {"expect": "[cart off] the cart opens", "observed": "old cart", "result": "pass", "flag": "cart", "state": "off", "proof": ["off2.png"]},
            {"expect": "[cart on] the cart opens", "observed": "new cart", "result": "pass", "flag": "cart", "state": "on", "proof": ["on.png"]}
        ], "flags": [{"flag": "cart", "tested": true, "how": "flags.switch"}], "proof": ["on.png"]}));
        let m = merge_settled(&s.verdict, &second);
        let states: Vec<(&str, &str)> = m["verdict"]["checks"].as_array().unwrap().iter().map(|c| (c["state"].as_str().unwrap(), c["result"].as_str().unwrap())).collect();
        assert_eq!(states, [("off", "pass"), ("on", "pass")]);
        assert_eq!(m["outcome"], "PASS");
        // Only the off state in the second test: the on state stays blocked, not collapsed into the off pass.
        let off_only = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [second["verdict"]["checks"][0].clone()], "proof": ["off2.png"]}));
        let m = merge_settled(&s.verdict, &off_only);
        assert_eq!(m["outcome"], "BLOCKED");
        assert_eq!(m["verdict"]["checks"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn merging_what_finish_already_merged_changes_nothing() {
        let first = judged_of(json!({"verdict": "FAIL", "summary": "s1", "proof": ["a.png", "r.png"], "checks": [
            {"expect": "A", "observed": "ok", "result": "pass", "proof": ["a.png"]},
            {"expect": "R", "observed": "broken", "result": "fail", "proof": ["r.png"]},
            {"expect": "B", "observed": "no mail", "result": "blocked", "fix": "f"},
            {"expect": "C", "observed": "no card", "result": "blocked", "fix": "g"}
        ], "goals": [{"issue": "#7", "goal": "g", "observed": "needs mail", "result": "blocked"}]}));
        let s = settle(&first).unwrap();
        let second = judged_of(json!({"verdict": "PASS", "summary": "s2", "checks": [{"expect": "B", "observed": "sent", "result": "pass", "proof": ["b.png"]}], "goals": [{"issue": "#7", "goal": "g", "observed": "sent", "result": "met", "proof": ["b.png"]}], "proof": ["b.png"]}));
        let once = merge_settled(&s.verdict, &second);
        // An older sandbox CLI leaves finish's result unmerged; a newer one merged it already: both count the same.
        let twice = merge_settled(&s.verdict, &once);
        assert_eq!(once["outcome"], "FAIL");
        assert_eq!(twice, once);
        assert_eq!(results(&once), [("A".into(), "pass".into()), ("R".into(), "fail".into()), ("B".into(), "pass".into()), ("C".into(), "blocked".into())]);
        assert_eq!(once["verdict"]["goals"][0]["result"], "met");
    }

    #[test]
    fn two_blocked_checks_of_one_key_stay_two_when_merged_again() {
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["home.png"], "checks": [
            {"expect": "pay", "observed": "no card", "result": "blocked", "fix": "f"},
            {"expect": "pay", "observed": "no card", "result": "blocked", "fix": "f"}
        ]}));
        let s = settle(&first).unwrap();
        let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [{"expect": "pay", "observed": "paid", "result": "pass"}]}));
        let once = merge_settled(&s.verdict, &second);
        let twice = merge_settled(&s.verdict, &once);
        assert_eq!(results(&once), [("pay".into(), "pass".into()), ("pay".into(), "blocked".into())]);
        assert_eq!(twice, once);
    }

    #[test]
    fn a_desktop_pass_never_answers_a_check_the_copy_blocked_on_the_phone_in_any_order() {
        let desktop = json!({"expect": "[desktop] the cart opens", "observed": "ok", "result": "pass", "proof": ["d.png"]});
        let phone = json!({"expect": "[phone-s] the cart opens", "observed": "no touch emulation", "result": "blocked", "fix": "f"});
        let again = json!({"expect": "[desktop]  The cart opens", "observed": "ok", "result": "pass", "proof": ["d2.png"]});
        for checks in [json!([desktop.clone(), phone.clone()]), json!([phone.clone(), desktop.clone()])] {
            let s = settle(&judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["d.png"], "checks": checks}))).unwrap();
            let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [again.clone()], "proof": ["d2.png"]}));
            let m = merge_settled(&s.verdict, &second);
            assert_eq!(m["outcome"], "BLOCKED", "the phone check was never tested: {m}");
            let phone_result = m["verdict"]["checks"].as_array().unwrap().iter().find(|c| c["expect"].as_str().unwrap().starts_with("[phone-s]")).unwrap()["result"].clone();
            assert_eq!(phone_result, "blocked");
            assert_eq!(m["verdict"]["checks"].as_array().unwrap().len(), 2, "the desktop rerun counts once");
            // Merging again changes nothing.
            assert_eq!(merge_settled(&s.verdict, &m), m);
        }
    }

    #[test]
    fn a_pass_and_a_block_on_the_same_check_merge_alike_in_either_order() {
        let pass = json!({"expect": "pay", "observed": "paid on desktop", "result": "pass", "proof": ["a.png"]});
        let block = json!({"expect": "pay", "observed": "no card", "result": "blocked", "fix": "f"});
        let again = json!({"expect": "pay", "observed": "paid", "result": "pass", "proof": ["b.png"]});
        for checks in [json!([pass.clone(), block.clone()]), json!([block.clone(), pass.clone()])] {
            let s = settle(&judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["a.png"], "checks": checks}))).unwrap();
            let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [again.clone()], "proof": ["b.png"]}));
            let m = merge_settled(&s.verdict, &second);
            assert_eq!(m["outcome"], "PASS", "the rerun answers the blocked check: {m}");
            assert_eq!(m["verdict"]["checks"].as_array().unwrap().len(), 2);
            assert_eq!(merge_settled(&s.verdict, &m), m, "merging again changes nothing");
        }
    }

    #[test]
    fn a_rerun_that_reads_exactly_like_the_settled_pass_answers_the_blocked_check() {
        let pass = json!({"expect": "pay", "observed": "ok", "result": "pass", "proof": ["a.png"]});
        let block = json!({"expect": "pay", "observed": "no card", "result": "blocked", "fix": "f"});
        for checks in [json!([pass.clone(), block.clone()]), json!([block.clone(), pass.clone()])] {
            let s = settle(&judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["a.png"], "checks": checks}))).unwrap();
            let second = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [pass.clone()], "proof": ["a.png"]}));
            let m = merge_settled(&s.verdict, &second);
            assert_eq!(m["outcome"], "PASS", "the rerun answers the blocked check: {m}");
            assert_eq!(m["verdict"]["checks"].as_array().unwrap().len(), 2);
            assert_eq!(merge_settled(&s.verdict, &m), m, "merging again changes nothing");
        }
    }

    #[test]
    fn a_blocked_target_image_is_answered_only_by_a_comparison_with_it_as_a_target() {
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["a.png"], "checks": [
            {"expect": "A", "observed": "ok", "result": "pass", "proof": ["a.png"]},
            {"expect": "B", "observed": "no data", "result": "blocked", "fix": "f"}
        ], "references": [{"image": "reference-1.png", "target": true, "why": "mockup", "observed": "needs data", "result": "blocked"}]}));
        let s = settle(&first).unwrap();
        let checks = json!([{"expect": "B", "observed": "ok", "result": "pass", "proof": ["b.png"]}]);
        let not_target = judged_of(json!({"verdict": "PASS", "summary": "", "checks": checks, "proof": ["b.png"], "references": [{"image": "reference-1.png", "target": false, "why": "just the old screen", "observed": ""}]}));
        let m = merge_settled(&s.verdict, &not_target);
        assert_eq!(m["outcome"], "BLOCKED", "the target was never compared: {m}");
        assert_eq!(m["verdict"]["references"][0]["target"], true);
        assert!(m["verdict"]["references"][0]["observed"].as_str().unwrap().starts_with("The second test did not test this again"));
        assert_eq!(m["verdict"]["references"].as_array().unwrap().len(), 1);
        let compared = judged_of(json!({"verdict": "PASS", "summary": "", "checks": checks, "proof": ["b.png"], "references": [{"image": "reference-1.png", "target": true, "why": "mockup", "observed": "matches", "result": "met", "proof": ["b.png"]}]}));
        assert_eq!(merge_settled(&s.verdict, &compared)["outcome"], "PASS");
    }

    #[test]
    fn a_screenshot_of_a_test_the_copy_blocked_entirely_comes_along() {
        let all_blocked = json!({"outcome": "BLOCKED", "problems": [], "verdict": {"verdict": "BLOCKED", "summary": "", "proof": ["login-wall.png"], "checks": [{"expect": "a", "observed": "o", "result": "blocked", "fix": "f"}]}});
        let s = settle(&all_blocked).expect("the screenshot stands");
        assert_eq!(s.files, ["login-wall.png"]);
        assert_eq!(s.verdict["proof"], json!(["first-login-wall.png"]));
        assert_eq!(s.retest["settled"], json!([]));
        assert_eq!(s.retest["checks"][0]["expect"], "a");
        let passed = judged_of(json!({"verdict": "PASS", "summary": "", "checks": [{"expect": "a", "observed": "ok", "result": "pass", "proof": ["a.png"]}], "proof": ["a.png"]}));
        let m = merge_settled(&s.verdict, &passed);
        assert_eq!(m["outcome"], "PASS");
        assert_eq!(m["verdict"]["proof"], json!(["first-login-wall.png", "a.png"]));
    }

    #[test]
    fn the_downloadable_verdict_names_only_the_kept_screenshots() {
        let alias: BTreeMap<String, String> = [("b.png".to_string(), "a.png".to_string())].into();
        let raw = serde_json::to_vec(&json!({"verdict": "PASS", "summary": "s", "proof": ["a.png", "b.png"], "checks": [{"expect": "x", "observed": "o", "result": "pass", "proof": ["b.png"]}]})).unwrap();
        let out: Value = serde_json::from_slice(&aliased_verdict(&raw, &alias).unwrap()).unwrap();
        assert_eq!(out["proof"], json!(["a.png"]));
        assert_eq!(out["checks"][0]["proof"], json!(["a.png"]));
        assert_eq!(out["summary"], "s");
        assert!(aliased_verdict(&raw, &BTreeMap::new()).is_none(), "nothing left out: the file stays as it is");
        assert!(aliased_verdict(b"not json", &alias).is_none());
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
            {"expect": "[Large desktop 1920x1080] the video is  readable", "observed": "black on the right", "result": result, "same": same, "proof": ["video.png"]}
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
    fn a_rejected_verdict_on_the_base_cannot_confirm_a_claim() {
        let mut base = on_base("fail", true);
        base["problems"] = json!(["checks entry 1 needs nonempty text for observed"]);
        let (j, carried) = confirm_on_base(&claimed("PASS"), Some(&base), "main", "");
        assert_eq!(j["outcome"], "FAIL");
        assert!(carried.is_empty());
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
            assert_eq!(j["verdict"]["summary"], "1 failed check the tester put down to the base branch did not fail the same way on main at 0d742738, so it counts against this PR.", "the tester's summary said it was on main");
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

    /// acurio run 1208: the PR's only focus check failed on an HTTP 500 of a shared endpoint the diff does not reach.
    fn focus_claimed() -> Value {
        json!({ "outcome": "BLOCKED", "problems": [], "verdict": { "verdict": "BLOCKED", "summary": "The export failed.", "checks": [
            {"expect": "Sign in works", "observed": "it does", "result": "pass", "proof": ["a.png"]},
            {"expect": "The downloaded DOCX lists both findings", "observed": "POST /api/export-docx answered 500: TypeError in buildDocument", "result": "fail", "focus": true, "pre_existing": "the export route fails before the PR's appendix code runs", "proof": ["export.png"]}
        ], "proof": ["a.png", "export.png"] } })
    }

    #[test]
    fn a_focus_check_that_fails_the_same_way_on_the_base_blocks_the_run_instead_of_failing_it() {
        assert_eq!(base_claims(Some(&focus_claimed())).len(), 1, "the focus claim goes to the base");
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("The downloaded DOCX lists both findings");
        let (j, _) = confirm_on_base(&focus_claimed(), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "BLOCKED", "the change could not be shown: never PASS, never FAIL");
        assert_eq!(j["verdict"]["verdict"], "BLOCKED");
        assert!(j["verdict"]["checks"][1]["pre_existing"].as_str().unwrap().starts_with("Ran on main at 0d742738"));
        assert!(j["verdict"]["summary"].as_str().unwrap().starts_with("The change could not be shown"));
        // Another focus check that passed showed the change: the excused one does not hold the run back.
        let mut shown = focus_claimed();
        shown["outcome"] = json!("PASS");
        shown["verdict"]["checks"][0]["focus"] = json!(true);
        let (j, _) = confirm_on_base(&shown, Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "PASS");
    }

    #[test]
    fn a_focus_check_the_base_does_not_confirm_fails_the_run() {
        let mut base = on_base("pass", false);
        base["verdict"]["checks"][0]["expect"] = json!("The downloaded DOCX lists both findings");
        let (j, _) = confirm_on_base(&focus_claimed(), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "FAIL");
        assert!(j["verdict"]["checks"][1].get("pre_existing").is_none());
        let (j, _) = confirm_on_base(&focus_claimed(), None, "main", "the copy did not come up");
        assert_eq!(j["outcome"], "FAIL", "no base answer, no excuse");
    }

    #[test]
    fn a_repair_round_keeps_a_run_whose_change_could_not_be_shown_blocked() {
        let first = judged_of(json!({"verdict": "BLOCKED", "summary": "", "proof": ["export.png"], "checks": [
            {"expect": "The downloaded DOCX lists both findings", "observed": "500", "result": "fail", "focus": true, "pre_existing": "shared route", "proof": ["export.png"]},
            {"expect": "Mail arrives", "observed": "no fake", "result": "blocked", "fix": "add a mail fake"}
        ]}));
        let s = settle(&first).unwrap();
        let second = judged_of(json!({"verdict": "PASS", "summary": "", "proof": ["mail.png"], "checks": [{"expect": "Mail arrives", "observed": "it does", "result": "pass", "proof": ["mail.png"]}]}));
        assert_eq!(merge_settled(&s.verdict, &second)["outcome"], "BLOCKED");
    }

    fn compared(outcome: &str) -> Value {
        json!({ "outcome": outcome, "problems": [], "verdict": { "verdict": outcome, "summary": "", "checks": [
            {"expect": "The page shows the new heading", "observed": "Demo PR #42", "result": "pass", "focus": true, "compare": true, "proof": ["after.png"]},
            {"expect": "Not focus", "observed": "ok", "result": "pass", "compare": true, "proof": ["b.png"]},
            {"expect": "Second", "observed": "ok", "result": "pass", "focus": true, "compare": true, "proof": ["c.png"]},
            {"expect": "Third", "observed": "ok", "result": "pass", "focus": true, "compare": true, "proof": ["d.png"]}
        ], "proof": ["after.png"] } })
    }

    #[test]
    fn passed_focus_checks_marked_compare_go_to_the_base_for_a_before_picture_at_most_two() {
        let claims = base_claims(Some(&compared("PASS")));
        assert_eq!(claims, vec![
            json!({"expect": "The page shows the new heading", "observed": "Demo PR #42", "compare": true}),
            json!({"expect": "Second", "observed": "ok", "compare": true}),
        ], "a check that is not focus is skipped, and a third waits");
        assert!(base_claims(Some(&compared("FAIL"))).is_empty(), "a failed run gets no before picture");
        // Failures to confirm come first, then the pictures.
        let mut both = claimed("PASS");
        both["verdict"]["checks"][0] = compared("PASS")["verdict"]["checks"][0].clone();
        let claims = base_claims(Some(&both));
        assert_eq!(claims.len(), 2);
        assert!(claims[0].get("pre_existing").is_some());
        assert_eq!(claims[1]["compare"], true);
    }

    #[test]
    fn only_a_base_test_without_a_failure_or_a_measurement_is_about_pictures() {
        let pictures = base_claims(Some(&compared("PASS")));
        assert_eq!(pictures.len(), 2);
        assert!(only_pictures(&base_asks(pictures.clone(), None)));
        assert!(!only_pictures(&base_asks(pictures, Some(json!({"p50": 200.0})))), "a speed claim is measured there too");
        let mut both = claimed("PASS");
        both["verdict"]["checks"][0] = compared("PASS")["verdict"]["checks"][0].clone();
        assert!(!only_pictures(&base_asks(base_claims(Some(&both)), None)), "a claimed old failure decides the verdict");
        let mut failed = compared("FAIL");
        failed["verdict"]["checks"][0]["result"] = json!("fail");
        let investigated = review_claims(Some(&failed), true);
        assert_eq!(investigated.len(), 1);
        assert!(!only_pictures(&investigated), "nor does an investigated failure count as a picture");
        assert!(!only_pictures(&[]));
    }

    #[test]
    fn the_base_picture_goes_next_to_the_check_and_never_changes_the_outcome() {
        let base = json!({ "outcome": "PASS", "problems": [], "verdict": { "verdict": "PASS", "summary": "", "checks": [
            {"expect": "the page shows the new  heading", "observed": "Demo main branch", "result": "pass", "proof": ["before.png"]},
            {"expect": "Second", "observed": "could not open it", "result": "blocked"}
        ], "proof": ["before.png"] } });
        let (j, carried) = confirm_on_base(&compared("PASS"), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "PASS");
        let c = &j["verdict"]["checks"][0];
        assert_eq!(c["before"], json!({"observed": "Demo main branch", "proof": ["base-before.png"]}));
        assert_eq!(c["proof"], json!(["after.png"]), "the PR's own proof stays its own");
        assert!(j["verdict"]["checks"][2].get("before").is_none(), "blocked on the base: no picture");
        assert_eq!(carried, vec!["before.png".to_string()]);
        // No base answer at all: nothing changes.
        let (none, carried) = confirm_on_base(&compared("PASS"), None, "main at 0d742738", "the copy did not come up");
        assert_eq!(none, compared("PASS"));
        assert!(carried.is_empty());
        // A kept duplicate is named once, also in the before picture.
        let alias: BTreeMap<String, String> = [("base-before.png".to_string(), "after.png".to_string())].into();
        assert_eq!(with_aliases(&j, &alias)["verdict"]["checks"][0]["before"]["proof"], json!(["after.png"]));
    }

    #[test]
    fn an_answer_for_another_size_never_confirms_a_claim_by_its_place() {
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("[Small phone 375x667] The video is readable");
        let (j, _) = confirm_on_base(&claimed("PASS"), Some(&base), "main at 0d742738", "");
        assert_eq!(j["outcome"], "FAIL", "the desktop claim was not tested at its size");
    }

    #[test]
    fn an_answer_about_another_check_never_confirms_a_claim() {
        // Run 314: the only answer was about a missing heading on main, and it excused a failed checkout.
        let mut base = on_base("fail", true);
        base["verdict"]["checks"][0]["expect"] = json!("The PR heading shows");
        let (j, carried) = confirm_on_base(&claimed("PASS"), Some(&base), "main at 0d742738", "unused");
        assert_eq!(j["outcome"], "FAIL");
        assert!(carried.is_empty(), "its screenshot is no proof for this check");
        assert_eq!(j["verdict"]["checks"][1]["observed"], "the right side is black Not confirmed on main at 0d742738 without this PR: it could not be run there (the test there gave no answer for this check)");
    }
}

#[cfg(test)]
mod measure_tests {
    use super::*;
    use serde_json::json;

    fn measured(p50: f64, p99: f64, ok: u64, expect: &str) -> Value {
        json!({"what": "sidebar session list", "expect": expect, "method": "GET", "url": "http://127.0.0.1:3000/api/sessions", "path": "/api/sessions", "headers": ["Cookie"], "requests": 100, "concurrency": 4, "p50": p50, "p99": p99, "ok": ok, "total": 100})
    }

    fn passed(pr: Value) -> Value {
        json!({"outcome": "PASS", "verdict": {"verdict": "PASS", "summary": "s", "checks": [{"id": "check-1", "expect": "e", "observed": "o", "result": "pass", "proof": ["a.png"]}], "proof": ["a.png"]}, "problems": [], "measured": pr})
    }

    #[test]
    fn milliseconds_read_like_the_comment() {
        assert_eq!(ms(1786.4), "1,786 ms");
        assert_eq!(ms(254.0), "254 ms");
        assert_eq!(ms(4.24), "4.2 ms");
        assert_eq!(ms(12.0), "12 ms");
        assert_eq!(ms(1_234_567.0), "1,234,567 ms");
    }

    #[test]
    fn a_supported_speed_up_passes_with_both_sides_in_one_line() {
        let j = compare_measure(&passed(measured(254.0, 264.0, 100, "faster")), Some(&measured(1786.0, 1802.0, 100, "faster")), "main", "");
        assert_eq!(j["measure"]["line"], "sidebar session list: p50 fell from 1,786 ms to 254 ms and p99 from 1,802 ms to 264 ms; 100 of 100 requests succeeded on each side");
        assert_eq!(j["measure"]["supported"], true);
        assert_eq!(j["measure"]["base"]["p50"], 1786.0);
        assert_eq!(j["outcome"], "PASS");
        let c = &j["verdict"]["checks"][1];
        assert_eq!((c["id"].as_str(), c["result"].as_str()), (Some("gespann:measure"), Some("pass")));
        assert_eq!(c["expect"], "sidebar session list answers faster than on main (100 requests, 4 at a time)");
    }

    #[test]
    fn numbers_that_do_not_support_the_claim_fail_the_run() {
        // 5 % faster is noise, not the speed-up the PR claims.
        let j = compare_measure(&passed(measured(237.5, 300.0, 100, "faster")), Some(&measured(250.0, 290.0, 100, "faster")), "main", "");
        assert_eq!(j["outcome"], "FAIL");
        assert_eq!(j["verdict"]["verdict"], "FAIL");
        assert_eq!(j["measure"]["supported"], false);
        assert_eq!(j["measure"]["line"], "sidebar session list: p50 fell from 250 ms to 238 ms and p99 rose from 290 ms to 300 ms; 100 of 100 requests succeeded on each side");
        assert!(j["verdict"]["checks"][1]["observed"].as_str().unwrap().ends_with("p50 has to fall by at least 10 %."));
        // Faster but with failed requests is no speed-up either.
        let j = compare_measure(&passed(measured(100.0, 120.0, 97, "faster")), Some(&measured(250.0, 290.0, 100, "faster")), "main", "");
        assert_eq!(j["outcome"], "FAIL");
        assert!(j["measure"]["line"].as_str().unwrap().ends_with("100 of 100 requests succeeded on main, 97 of 100 on this PR"));
        // Not slower allows 10 % either way.
        let j = compare_measure(&passed(measured(270.0, 300.0, 100, "not_slower")), Some(&measured(250.0, 290.0, 100, "not_slower")), "main", "");
        assert_eq!(j["outcome"], "PASS");
        let j = compare_measure(&passed(measured(280.0, 300.0, 100, "not_slower")), Some(&measured(250.0, 290.0, 100, "not_slower")), "main", "");
        assert_eq!(j["outcome"], "FAIL");
    }

    #[test]
    fn without_numbers_from_the_base_the_claim_is_blocked() {
        let j = compare_measure(&passed(measured(254.0, 264.0, 100, "faster")), None, "main", "the copy of the base did not come up.");
        assert_eq!(j["outcome"], "BLOCKED");
        assert_eq!(j["measure"]["supported"], Value::Null);
        assert_eq!(j["measure"]["line"], "sidebar session list: p50 254 ms and p99 264 ms on this PR, 100 of 100 requests succeeded; not measured on main: the copy of the base did not come up");
        // Another request on the base compares nothing.
        let mut other = measured(1786.0, 1802.0, 100, "faster");
        other["path"] = json!("/api/other");
        let j = compare_measure(&passed(measured(254.0, 264.0, 100, "faster")), Some(&other), "main", "");
        assert_eq!(j["measure"]["why"], "it timed another request there");
        assert_eq!(j["outcome"], "BLOCKED");
        // 100 answers of 404 on the base are no time to compare with.
        let j = compare_measure(&passed(measured(254.0, 264.0, 100, "faster")), Some(&measured(3.0, 4.0, 0, "faster")), "main", "");
        assert_eq!(j["measure"]["why"], "no request succeeded there");
        assert_eq!(j["outcome"], "BLOCKED");
        // The API's /search on the PR and the frontend's /search on the base are two requests.
        let mut api = measured(254.0, 264.0, 100, "faster");
        api["otherOrigin"] = json!(true);
        let j = compare_measure(&passed(api), Some(&measured(1786.0, 1802.0, 100, "faster")), "main", "");
        assert_eq!(j["measure"]["why"], "it timed another request there");
    }

    #[test]
    fn the_base_is_asked_only_for_a_run_that_did_not_fail() {
        let j = passed(measured(254.0, 264.0, 100, "faster"));
        assert!(base_measure(Some(&j)).is_some());
        let mut failed = j.clone();
        failed["outcome"] = json!("FAIL");
        assert!(base_measure(Some(&failed)).is_none());
        let mut broken = j;
        broken["measured"]["ok"] = json!(101);
        assert!(base_measure(Some(&broken)).is_none());
        let asks = base_asks(vec![json!({"expect": "e"})], Some(json!({"p50": 1})));
        let (claims, m) = split_asks(&asks);
        assert_eq!((claims, m), (vec![json!({"expect": "e"})], Some(json!({"p50": 1}))));
    }

    #[test]
    fn combined_failure_keeps_its_pdd_source() {
        let pdd = json!({"state": "used", "file": "plans/completion-delay.md", "origin": "commit", "usable": 2, "ignored": 0});
        let first_fail = json!({
            "outcome": "FAIL",
            "problems": [],
            "pdd": pdd,
            "verdict": {
                "verdict": "FAIL",
                "summary": "failed",
                "checks": [{"expect": "Expired bar hides history", "observed": "history cleared", "result": "fail", "pdd": true, "proof": ["fail.png"]}],
                "proof": ["fail.png"]
            }
        });
        let second_pass = json!({
            "outcome": "PASS",
            "problems": [],
            "verdict": {
                "verdict": "PASS",
                "summary": "passed",
                "checks": [{"expect": "Regular", "observed": "ok", "result": "pass", "proof": ["ok.png"]}],
                "proof": ["ok.png"]
            }
        });
        let (combined, _) = combine(&first_fail, &second_pass).unwrap();
        assert_eq!(combined["pdd"], pdd);
        assert_eq!(combined["verdict"]["checks"][1]["pdd"], json!(true));
    }
}
