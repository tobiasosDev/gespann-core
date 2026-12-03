//! Release notes: the project's agent rewrites the notes gespann drafted from the tests of the merged
//! PRs (src/server/releases.ts) for the product's users: texts, order, and which of the drafted
//! screenshots show the change. It can add nothing the draft did not have.

use std::time::Duration;

use anyhow::{bail, Result};
use rusqlite::OptionalExtension;
use serde_json::{json, Map, Value};

use super::boxes::{agent_exec, agent_for, ensure_sandbox, js_code, long, stop_sandbox, write_prompt, Sbx};
use super::suggest::checkout_default;
use super::{cut, never, tail, Cx};
use crate::codex::with_agent;
use crate::db::{now, Project};

/// The notes this job writes: the release whose newest job it is.
struct Release {
    id: i64,
    content: String,
    instructions: String,
    start: String,
    end: String,
}

fn release_of(cx: &Cx<'_>) -> Result<Option<Release>> {
    cx.ctx.db.with(|c| {
        c.query_row("select id, content, instructions, start_day, end_day from releases where job_id = ?", [cx.job.id], |r| {
            Ok(Release { id: r.get(0)?, content: r.get(1)?, instructions: r.get(2)?, start: r.get(3)?, end: r.get(4)? })
        })
        .optional()
    })
}

pub(crate) async fn release(cx: &Cx<'_>, p: &Project) -> Result<()> {
    let Some(r) = release_of(cx)? else {
        cx.log("the release notes were deleted; nothing to write");
        return Ok(());
    };
    let b = ensure_sandbox(cx, p, "install").await?;
    let res = write_release(cx, p, &b, &r).await;
    stop_sandbox(cx, &b).await;
    res
}

async fn write_release(cx: &Cx<'_>, p: &Project, b: &Sbx, r: &Release) -> Result<()> {
    let sb = cx.sb();
    let out = format!("{}/release-notes.json", b.gespann);
    let prompt_file = format!("{}/release-prompt.txt", b.gespann);
    checkout_default(cx, b, p, "release.checkout", &out).await?;
    let content: Value = serde_json::from_str(&r.content)?;
    let features: Vec<Value> = content["features"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|f| json!({ "pr": f["pr"], "title": f["title"], "summary": f["source"]["summary"], "checks": f["source"]["checks"], "shots": f["shots"] }))
        .collect();
    if features.is_empty() {
        bail!("these release notes have no feature to write about");
    }
    cx.jr
        .step("release.prompt", || async {
            let input = json!({ "repo": p.repo, "repoDir": b.repo, "out": out, "start": r.start, "end": r.end, "instructions": r.instructions, "features": features, "others": content["others"] });
            write_prompt(cx, b, "release", &input, &prompt_file).await
        })
        .await?;
    let agent = agent_for(cx, p).await?;
    let name = agent.provider.agent_name();
    cx.note("release.log.agent", &format!("{name} writes the release notes")).await;
    let command = agent_exec(b, &prompt_file, &format!("{}/release-last.txt", b.gespann), &format!("{}/release.jsonl", b.gespann), &agent, "medium", cx.ctx.cfg.codex_api.as_ref());
    let res = with_agent(cx.ctx, &cx.jr, "release.signin", p.owner_id, cx.sb(), &b.id, &agent, || long(cx, b, "release.agent", &command, Duration::from_secs(15 * 60), &never)).await?;
    let Some(written) = sb.read_file(&b.id, &out).await? else {
        bail!("{}", if res.timed_out { format!("{name} took longer than 15 minutes") } else { format!("{name} wrote no release notes (exit {}): {}", js_code(res.exit_code), tail(&res.tail, 500)) });
    };
    // Read again: only the texts change, on the notes as they are now.
    let Some(now_r) = release_of(cx)? else {
        cx.log("the release notes were deleted while the agent wrote them");
        return Ok(());
    };
    let mut merged = merge(&serde_json::from_str(&now_r.content)?, &written)?;
    cx.jr.json(&mut merged, "metadata");
    cx.ctx.db.with(|c| c.execute("update releases set content = ?, updated = ? where id = ? and job_id = ?", rusqlite::params![merged.to_string(), now(), now_r.id, cx.job.id]))?;
    cx.log("release notes written");
    Ok(())
}

/// A text of the agent's, cut to `max` characters; None when it wrote none.
fn text(v: &Value, max: usize) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(|s| cut(s, max))
}

/// The agent's notes (`{title, intro, features: [{pr, title, text, shots}]}`) over the drafted ones:
/// their texts, order and choice of screenshots. Features the agent left out keep their draft and come last; PRs the notes do not
/// have are ignored, so the agent can add no feature and no media.
pub(crate) fn merge(content: &Value, written: &str) -> Result<Value> {
    let raw = written.trim().trim_start_matches("```json").trim_start_matches("```").trim_end_matches("```").trim();
    let w: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => bail!("the release notes are not JSON: {e}"),
    };
    let mut out = content.clone();
    let mut drafted: Vec<Value> = content["features"].as_array().cloned().unwrap_or_default();
    let mut ordered = Vec::new();
    for f in w["features"].as_array().into_iter().flatten() {
        let Some(i) = drafted.iter().position(|d| d["pr"] == f["pr"] && f["pr"].is_i64()) else { continue };
        let mut d = drafted.remove(i);
        let obj: &mut Map<String, Value> = d.as_object_mut().expect("a feature is an object");
        if let Some(t) = text(&f["title"], 200) {
            obj.insert("title".into(), Value::String(t));
        }
        if let Some(t) = text(&f["text"], 4000) {
            obj.insert("text".into(), Value::String(t));
        }
        // The screenshots the agent chose, in its order, with its caption; only ones the feature has.
        if let Some(chosen) = f["shots"].as_array() {
            let have: Vec<Value> = obj.get("shots").and_then(Value::as_array).cloned().unwrap_or_default();
            let kept: Vec<Value> = chosen
                .iter()
                .filter_map(|c| {
                    // `"file.png"` or `{"file": "file.png", "caption": "..."}`.
                    let file = c.as_str().or_else(|| c["file"].as_str())?;
                    let mut shot = have.iter().find(|h| h["file"] == file)?.clone();
                    if let Some(caption) = text(&c["caption"], 200) {
                        shot["caption"] = Value::String(caption);
                    }
                    Some(shot)
                })
                .take(3)
                .collect();
            obj.insert("shots".into(), Value::Array(kept));
        }
        ordered.push(d);
    }
    if ordered.is_empty() {
        bail!("the release notes name none of the features");
    }
    ordered.extend(drafted);
    let o = out.as_object_mut().expect("the notes are an object");
    o.insert("features".into(), Value::Array(ordered));
    if let Some(t) = text(&w["title"], 200) {
        o.insert("title".into(), Value::String(t));
    }
    if let Some(t) = text(&w["intro"], 4000) {
        o.insert("intro".into(), Value::String(t));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> Value {
        json!({
            "title": "What's new in app", "intro": "",
            "features": [
                { "pr": 1, "title": "Fix: a", "text": "tester a", "run": 10, "video": "10-change.mp4", "shots": [{ "file": "10-a.png", "caption": "a" }, { "file": "10-login.png", "caption": "sign in" }], "source": { "summary": "tester a", "checks": [] } },
                { "pr": 2, "title": "Feat: b", "text": "tester b", "run": 11, "video": null, "shots": [], "source": { "summary": "tester b", "checks": [] } }
            ],
            "others": [{ "pr": 3, "title": "Refactor" }]
        })
    }

    #[test]
    fn merge_takes_texts_and_order_but_never_media_or_new_features() {
        let written = r#"```json
{"title":"November","intro":"Two changes.","features":[{"pr":2,"title":"B for users","text":"B helps.","video":"evil.mp4"},{"pr":99,"title":"Invented","text":"x"},{"pr":1,"title":"","text":"A helps.","shots":[{"file":"10-a.png","caption":"A for readers"},"../etc/passwd",7,{"caption":"no file"}]}]}
```"#;
        let m = merge(&draft(), written).unwrap();
        assert_eq!(m["title"], "November");
        assert_eq!(m["intro"], "Two changes.");
        let f = m["features"].as_array().unwrap();
        assert_eq!(f.len(), 2, "no invented feature");
        assert_eq!((f[0]["pr"].as_i64(), f[0]["title"].as_str(), f[0]["text"].as_str(), &f[0]["video"]), (Some(2), Some("B for users"), Some("B helps."), &Value::Null));
        assert_eq!((f[1]["title"].as_str(), f[1]["text"].as_str(), f[1]["video"].as_str()), (Some("Fix: a"), Some("A helps."), Some("10-change.mp4")), "an empty title keeps the draft's");
        assert_eq!(f[1]["shots"], json!([{ "file": "10-a.png", "caption": "A for readers" }]), "only the chosen screenshots the feature has, with the agent's caption");
        assert_eq!(m["others"], draft()["others"]);
    }

    /// A real answer of Codex (medium effort) to the release prompt for three gespann-core PRs:
    /// it chose the screenshots that show each change and wrote an entry for an "also merged" PR too.
    #[test]
    fn merge_takes_a_real_codex_answer() {
        let shot = |f: &str| json!({ "file": f, "caption": f });
        let feature = |pr: i64, shots: &[&str]| json!({ "pr": pr, "title": "t", "text": "x", "run": pr, "video": null, "shots": shots.iter().map(|f| shot(f)).collect::<Vec<_>>(), "source": { "summary": "", "checks": [] } });
        let draft = json!({
            "title": "What's new in gespann-core", "intro": "",
            "features": [feature(61, &["3-projects.png", "3-marker.png", "3-settings.png"]), feature(63, &["2-projects.png", "2-clip.png", "2-whole.png"]), feature(66, &["1-linear-goals.png", "1-linear-outage.png", "1-codex.png"])],
            "others": [{ "pr": 64, "title": "License new versions under FSL-1.1-ALv2" }]
        });
        let written = r#"{"title":"Linear goals and clearer run recordings","intro":"Gespann can now use linked Linear issues to understand what a change should accomplish.","features":[
          {"pr":66,"title":"Use Linear issues to set goals for a change","text":"Connect your Linear workspace to use linked or referenced issues as goals alongside GitHub issues.","shots":["1-linear-goals.png","1-linear-outage.png"]},
          {"pr":61,"title":"Spot change clips in the Runs list","text":"The Runs list marks entries that have a clip showing just the change.","shots":["3-marker.png"]},
          {"pr":63,"title":"See how long each recording lasts","text":"The run page shows the rounded duration of the video you're viewing.","shots":["2-clip.png","2-whole.png"]},
          {"pr":64,"title":"Get new Gespann Core releases under FSL-1.1-ALv2","text":"New versions use the FSL-1.1-ALv2 license.","shots":[]}]}"#;
        let m = merge(&draft, written).unwrap();
        let f = m["features"].as_array().unwrap();
        let got: Vec<(i64, &str, Vec<&str>)> = f.iter().map(|x| (x["pr"].as_i64().unwrap(), x["title"].as_str().unwrap(), x["shots"].as_array().unwrap().iter().map(|s| s["file"].as_str().unwrap()).collect())).collect();
        assert_eq!(
            got,
            [
                (66, "Use Linear issues to set goals for a change", vec!["1-linear-goals.png", "1-linear-outage.png"]),
                (61, "Spot change clips in the Runs list", vec!["3-marker.png"]),
                (63, "See how long each recording lasts", vec!["2-clip.png", "2-whole.png"]),
            ],
            "PR 64 stays under others, not a feature"
        );
        assert_eq!(m["others"], draft["others"]);
        assert_eq!(m["title"], "Linear goals and clearer run recordings");
    }

    #[test]
    fn merge_keeps_left_out_features_last_and_rejects_useless_answers() {
        let m = merge(&draft(), r#"{"features":[{"pr":2,"text":"only b"}]}"#).unwrap();
        let prs: Vec<i64> = m["features"].as_array().unwrap().iter().map(|f| f["pr"].as_i64().unwrap()).collect();
        assert_eq!(prs, [2, 1]);
        assert_eq!(m["features"][1]["shots"].as_array().unwrap().len(), 2, "no choice keeps the drafted screenshots");
        assert_eq!(m["title"], "What's new in app", "no title keeps the draft's");
        assert!(merge(&draft(), "not json").unwrap_err().to_string().contains("not JSON"));
        assert!(merge(&draft(), r#"{"features":[{"pr":"1","text":"x"}]}"#).unwrap_err().to_string().contains("none of the features"));
    }
}
