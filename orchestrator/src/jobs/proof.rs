//! Proof collection by the sandbox runner's manifest, and the worker's decision on it.
//!
//! The worker is the one place that knows what reached the server: it requires every file the final verdict cites
//! to be one it copied and checked by size and SHA-256 (or, without a manifest, one it copied at all). Otherwise a
//! PASS becomes BLOCKED and names the files; a FAIL, BLOCKED or SKIP stays. Nothing the sandbox writes counts as a
//! statement about collection: the manifest only says what to copy and which bytes to expect.
use super::{boxes::{with_env, Sbx}, Cx};
use crate::sandbox::{scripts::q, Sandboxes};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, HashSet}, path::Path};
use tokio::fs;
use tokio::sync::Semaphore;
use tokio::time::{Duration, Instant};
use futures::{stream, StreamExt};
use std::sync::Mutex;

pub(super) const MAX_FILE: u64 = 100 * 1024 * 1024;
pub(super) const MAX_FILES: usize = 120;
const MAX_TOTAL: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub(super) struct Manifest {
    version: u32,
    #[serde(default, rename = "signatureOnly", skip_serializing_if = "std::ops::Not::not")]
    signature_only: bool,
    /// What the runner listed. `published` is set by `collect` only; a value from the sandbox is dropped there.
    entries: Vec<Entry>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role { Proof, Artifact, Control }

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Entry {
    path: String,
    role: Role,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    first: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    published: Option<String>,
}

/// The final verdict may carry another attempt's screenshots, and clips can finish after the tester.
pub(super) async fn finalized(cx: &Cx<'_>, b: &Sbx, dir: &str, first: &str, judged: &Value) -> Result<Manifest> {
    let sb = cx.sb();
    sb.write_file(&b.id, &format!("{dir}/work/collection.json"), &serde_json::to_vec(judged)?).await?;
    let cmd = with_env(b, &format!("gespann verify proof-manifest --dir {} --first-out {}", q(dir), q(&format!("{first}/out"))));
    let r = sb.exec(&b.id, &cmd, 300).await?;
    if r.exit_code != Some(0) { bail!("could not finalize the sandbox proof manifest"); }
    let raw = sb.read_file(&b.id, &format!("{dir}/out/.gespann-proof.json")).await?.context("sandbox manifest disappeared")?;
    Ok(serde_json::from_str(&raw)?)
}

fn validate_source(entry: &Entry) -> Result<()> {
    let path = &entry.path;
    if path.split('/').any(|s| s.is_empty() || s.starts_with('.')) || path.contains(['\\', '\0', '\r', '\n']) {
        bail!("invalid relative output path");
    }
    if entry.first && (path != "proxy-events.jsonl" || !matches!(entry.role, Role::Artifact)) {
        bail!("invalid first-attempt artifact");
    }
    Ok(())
}

fn public_name(entry: &Entry, index: usize, used: &mut HashSet<String>) -> String {
    let path = &entry.path;
    let lower = path.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map_or("", |(_, ext)| ext);
    let media = matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "webm" | "mp4");
    // Fixed artifact names and the entire numbered namespace are reserved, even on case-insensitive disks.
    if entry.first { return "first-proxy-events.jsonl".into(); }
    if path == "verdict.json" { return "tester-verdict.json".into(); }
    if path == "proxy-events.jsonl" { return path.clone(); }
    // A nested screenshot keeps its folder in the name (`shots/cart.png` → `shots--cart.png`), so its per-size
    // cut-outs (`shots/cart.size-phone.png`) keep the `<stem>.size-<id>` relation the server and run page read.
    let flat = path.replace('/', "--");
    let lower = flat.to_ascii_lowercase();
    if media && flat.len() <= 160 && flat.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        && !lower.starts_with("file-") && !lower.starts_with("reference-") && !lower.starts_with("private-reference-")
        && used.insert(lower) {
        return flat;
    }
    format!("file-{index}.{}", if media { ext } else { "bin" })
}

const TRANSFER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
struct Slots { total: Semaphore, optional: Semaphore }
impl Slots {
    const fn new() -> Self { Self { total: Semaphore::const_new(8), optional: Semaphore::const_new(4) } }
}
static SLOTS: Slots = Slots::new();

/// Run-wide wall time during which at least one transfer is active.
struct Budget {
    remaining: Duration,
    since: Option<Instant>,
    active: usize,
}

impl Budget {
    fn new() -> Self { Self { remaining: Duration::from_secs(300), since: None, active: 0 } }
    fn begin(&mut self) -> Duration {
        self.active += 1;
        self.remaining.saturating_sub(self.since.get_or_insert_with(Instant::now).elapsed())
    }
    fn end(&mut self) {
        self.active -= 1;
        if self.active == 0 {
            self.remaining = self.remaining.saturating_sub(self.since.take().unwrap().elapsed());
        }
    }
}

async fn admitted<T>(slots: &Slots, cited: bool, budget: Option<&Mutex<Budget>>, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    let _optional = if cited { None } else { Some(slots.optional.acquire().await?) };
    let _permit = slots.total.acquire().await?;
    let remaining = budget.map_or(TRANSFER_TIMEOUT, |b| b.lock().unwrap().begin());
    if remaining.is_zero() {
        if let Some(b) = budget { b.lock().unwrap().end(); }
        bail!("proof collection deadline reached");
    }
    let result = tokio::time::timeout(remaining.min(TRANSFER_TIMEOUT), work).await;
    if let Some(b) = budget { b.lock().unwrap().end(); }
    result.context("proof download timed out")?
}

async fn digest(path: &Path) -> Result<String> {
    use tokio::io::AsyncReadExt;
    let mut file = fs::File::open(path).await?;
    let mut hash = Sha256::new();
    let mut buf = [0; 32 * 1024];
    loop {
        let read = file.read(&mut buf).await?;
        if read == 0 { break; }
        hash.update(&buf[..read]);
    }
    Ok(hex::encode(hash.finalize()))
}

async fn transfer(sb: &dyn Sandboxes, id: &str, root: &str, src: &str, dest: &Path, limit: u64, hash: Option<&str>) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let (file, temp) = tempfile::NamedTempFile::new_in(dest.parent().context("missing output directory")?)?.into_parts();
    let mut file = fs::File::from_std(file);
    let mut sink = crate::sandbox::ProofSink::new(&mut file, limit, hash.is_some());
    let bytes = sb.download_to(id, root, src, &mut sink, limit).await?;
    let actual = sink.digest();
    file.flush().await?;
    drop(file);
    if bytes > limit { bail!("download exceeded the byte limit"); }
    if let Some(hash) = hash {
        if bytes != limit || actual.as_deref() != Some(hash) {
            bail!("contents changed after the tester finished");
        }
    }
    temp.persist(dest)?;
    Ok(())
}

pub(super) async fn legacy_transfer(sb: &dyn Sandboxes, id: &str, root: &str, path: &str, dest: &Path) -> Result<()> {
    admitted(&SLOTS, false, None, transfer(sb, id, root, path, dest, MAX_FILE, None)).await
}

struct PlannedFile {
    index: usize,
    name: String,
    size: u64,
    hash: String,
    reuse: bool,
    root: String,
    path: String,
    cited: bool,
}

impl PlannedFile {
    async fn copy(&self, sb: &dyn Sandboxes, id: &str, dir: &Path, budget: &Mutex<Budget>) -> Result<()> {
        let dest = dir.join(&self.name);
        if self.reuse && digest(&dest).await.is_ok_and(|actual| actual == self.hash) { return Ok(()); }
        let attempts = if self.cited { 3 } else { 1 };
        for attempt in 1..=attempts {
            let copy = transfer(sb, id, &self.root, &self.path, &dest, self.size, Some(&self.hash));
            match admitted(&SLOTS, self.cited, Some(budget), copy).await {
                Ok(()) => return Ok(()),
                Err(err) if attempt == attempts => return Err(err),
                Err(_) => tokio::time::sleep(Duration::from_millis(100 * attempt)).await,
            }
        }
        unreachable!()
    }
}

impl Manifest {
    pub(super) async fn collect(&mut self, sb: &dyn Sandboxes, id: &str, out: &str, first: &str, dir: &Path, previous: Option<&Manifest>) -> Result<Vec<String>> {
        if self.version != 1 { bail!("unsupported proof manifest version {}", self.version); }
        fs::create_dir_all(dir).await?;
        // Only what this worker copies and checks below counts as collected.
        for e in &mut self.entries { e.published = None; }
        self.entries.sort_by_key(|e| !matches!(e.role, Role::Proof));
        let collected: HashMap<_, _> = previous.into_iter().flat_map(|m| &m.entries)
            .filter_map(|e| Some(((e.first, e.path.as_str()), e.published.as_deref()?))).collect();
        let budget = Mutex::new(Budget::new());
        let mut plan = vec![];
        let mut used = HashSet::new();
        let mut identities = HashSet::new();
        let mut saved = vec![];
        let mut remaining = MAX_TOTAL;
        let mut count = 0;
        for (index, e) in self.entries.iter_mut().enumerate() {
            if !identities.insert((e.first, e.path.clone())) { bail!("duplicate entry in sandbox proof manifest"); }
            if e.reason.is_some() { continue; }
            let result = (|| -> Result<_> {
                validate_source(e)?;
                let hash = e.sha256.clone().context("manifest has no content hash")?;
                let size = e.size.context("manifest has no file size")?;
                if size > MAX_FILE { bail!("file exceeds the {MAX_FILE}-byte limit"); }
                if size > remaining { bail!("run exceeds the {MAX_TOTAL}-byte limit"); }
                if count == MAX_FILES { bail!("run reached the {MAX_FILES}-file limit"); }
                count += 1;
                remaining -= size;
                let name = public_name(e, index, &mut used);
                let reuse = collected.get(&(e.first, e.path.as_str())) == Some(&name.as_str());
                Ok(PlannedFile {
                    index, name, size, hash, reuse, root: if e.first { first } else { out }.into(),
                    path: e.path.clone(), cited: matches!(e.role, Role::Proof),
                })
            })();
            match result {
                Ok(item) => plan.push(item),
                Err(err) => e.reason = Some(sb.public(&err.to_string())),
            }
        }
        let mut downloads = stream::iter(plan).map(|item| {
            let budget = &budget;
            async move {
                let result = item.copy(sb, id, dir, budget).await;
                (item.index, item.name, result)
            }
        }).buffered(4);
        while let Some((index, name, result)) = downloads.next().await {
            match result {
                Ok(()) => { self.entries[index].published = Some(name.clone()); saved.push(name); }
                Err(err) => self.entries[index].reason = Some(sb.public(&err.to_string())),
            }
        }
        Ok(saved)
    }

    /// The saved verdict: citations renamed to the names the files were published under, and the decision.
    pub(super) fn decide(&self, judged: &Value) -> Value {
        let names: HashMap<&str, &str> = self.entries.iter().filter(|e| !e.first)
            .filter_map(|e| Some((e.path.as_str(), e.published.as_deref()?))).collect();
        let missing: Vec<(String, String)> = cited(judged).into_iter().filter(|p| !names.contains_key(p.as_str())).map(|p| {
            let why = self.entries.iter().find(|e| !e.first && e.path == p).and_then(|e| e.reason.clone());
            (p, why.unwrap_or_else(|| "not listed in the runner's proof manifest".into()))
        }).collect();
        let mut j = judged.clone();
        if let Some(o) = j.as_object_mut() { o.remove("proofManifest"); }
        // A citation that did not arrive is dropped, not kept under its sandbox path: that path may be the published
        // name of another file. The problems name it.
        for_each_proof(&mut j, |files| {
            *files = files.iter().filter_map(|f| Some(Value::String((*names.get(f.as_str()?)?).to_string()))).collect();
        });
        require(&mut j, &missing);
        j
    }

    pub(super) fn omissions(&self) -> impl Iterator<Item = String> + '_ {
        self.entries.iter().filter_map(|e| e.reason.as_ref().map(|why| format!("{}: {why}", e.path)))
    }
    pub(super) fn complete(&self) -> bool {
        self.entries.iter().all(|e| !matches!(e.role, Role::Proof) || e.published.is_some())
    }
}

fn for_each_proof(j: &mut Value, mut f: impl FnMut(&mut Vec<Value>)) {
    if let Some(files) = j["verdict"].get_mut("proof").and_then(Value::as_array_mut) { f(files); }
    for list in ["checks", "goals", "references"] {
        for group in j["verdict"].get_mut(list).and_then(Value::as_array_mut).into_iter().flatten() {
            if let Some(files) = group.get_mut("proof").and_then(Value::as_array_mut) { f(files); }
        }
    }
}

/// Every file the verdict cites as proof (its own, its checks', goals' and references'), once each.
pub(super) fn cited(judged: &Value) -> Vec<String> {
    let mut j = judged.clone();
    let mut seen = HashSet::new();
    let mut all = vec![];
    for_each_proof(&mut j, |files| {
        for p in files.iter().filter_map(Value::as_str) {
            if seen.insert(p.to_string()) { all.push(p.to_string()); }
        }
    });
    all
}

/// A PASS with cited files that did not reach the server is BLOCKED and names each (path, why). Missing proof never
/// changes another outcome: a FAIL stays a FAIL. True when it blocked.
pub(super) fn require(j: &mut Value, missing: &[(String, String)]) -> bool {
    if missing.is_empty() || j["outcome"] != "PASS" { return false; }
    j["outcome"] = "BLOCKED".into();
    if j["verdict"].is_object() { j["verdict"]["verdict"] = "BLOCKED".into(); }
    if !j["problems"].is_array() { j["problems"] = json!([]); }
    if let Some(problems) = j["problems"].as_array_mut() {
        problems.extend(missing.iter().map(|(path, why)| Value::String(format!("Missing proof \"{path}\": {why}."))));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::DockerConfig, sandbox::docker::Docker};
    use std::os::unix::fs::PermissionsExt;

    #[derive(Deserialize)]
    struct Cases {
        accepted: Vec<String>,
        many: usize,
        oversize: u64,
        disappear: Vec<String>,
        lied: String,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!("../../../test/fixtures/proof-manifest.json")).unwrap()
    }

    fn entry(path: &str, bytes: &[u8]) -> Entry {
        Entry {
            path: path.into(), role: Role::Proof, first: false, size: Some(bytes.len() as u64),
            sha256: Some(hex::encode(Sha256::digest(bytes))), reason: None, published: None,
        }
    }

    struct Local {
        tmp: tempfile::TempDir,
        sb: Docker,
    }
    impl Local {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let exe = tmp.path().join("sandbox");
            // Execute the provider's quoted command locally. The marker simulates the provider
            // removing the output directory immediately after its first successful download.
            std::fs::write(&exe, format!("#!/bin/bash\nif [[ \"${{!#}}\" == *two.png* ]] && test -f {0}/disappear; then while test -d {0}/out; do sleep .01; done; fi\nbash -c \"${{!#}}\"\ns=$?\nif test -f {0}/disappear; then rm -rf {0}/out; fi\nexit $s\n", q(tmp.path().to_str().unwrap()))).unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
            let home = tmp.path().join("mounted-home");
            std::os::unix::fs::symlink(tmp.path(), &home).unwrap();
            let sb = Docker::with_bin(DockerConfig { home: home.display().to_string(), ..Default::default() }, exe.to_str().unwrap());
            Self { tmp, sb }
        }
        fn put(&self, root: &str, path: &str, bytes: &[u8]) {
            let file = self.tmp.path().join(root).join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
        }
        async fn collect(&self, entries: Vec<Entry>) -> Manifest {
            let mut manifest = Manifest { version: 1, signature_only: false, entries };
            let dir = self.tmp.path().join("mounted-home");
            manifest.collect(&self.sb, "gsp-isolated-v1-test", dir.join("out").to_str().unwrap(), dir.join("first").to_str().unwrap(), &dir.join("saved"), None).await.unwrap();
            manifest
        }
    }

    #[test]
    fn a_pass_whose_cited_files_did_not_arrive_is_blocked_and_a_fail_stays() {
        let mut nested = entry("shots/cart.png", b"a");
        nested.published = Some("shots--cart.png".into());
        let mut changed = entry("gone.png", b"b");
        changed.reason = Some("contents changed after the tester finished".into());
        let m = Manifest { version: 1, signature_only: false, entries: vec![nested, changed] };
        let judged = |outcome: &str, proof: &[&str]| json!({
            "outcome": outcome, "problems": [], "proofManifest": { "version": 1, "entries": [] },
            "verdict": { "verdict": outcome, "summary": "", "proof": ["shots/cart.png"], "checks": [{ "expect": "e", "observed": "o", "result": "pass", "proof": proof }] },
        });
        let d = m.decide(&judged("PASS", &["shots/cart.png", "gone.png", "unlisted.png"]));
        assert_eq!(d["outcome"], "BLOCKED");
        assert_eq!(d["verdict"]["verdict"], "BLOCKED");
        assert_eq!(d["problems"], json!([
            "Missing proof \"gone.png\": contents changed after the tester finished.",
            "Missing proof \"unlisted.png\": not listed in the runner's proof manifest.",
        ]));
        assert_eq!(d["verdict"]["proof"], json!(["shots--cart.png"]));
        assert_eq!(d["verdict"]["checks"][0]["proof"], json!(["shots--cart.png"]));
        assert!(d.get("proofManifest").is_none(), "the sandbox's manifest is not saved with the verdict");
        let failed = m.decide(&judged("FAIL", &["gone.png"]));
        assert_eq!((&failed["outcome"], &failed["problems"]), (&json!("FAIL"), &json!([])), "missing proof never changes a FAIL");
        assert_eq!(m.decide(&judged("PASS", &["shots/cart.png"]))["outcome"], "PASS");
    }

    #[tokio::test]
    async fn a_published_name_from_the_sandbox_is_not_taken_as_collected() {
        let local = Local::new();
        let mut claimed = entry("absent.png", b"abc");
        claimed.published = Some("absent.png".into());
        claimed.reason = Some("file is missing".into());
        let plan = local.collect(vec![claimed]).await;
        assert!(plan.entries[0].published.is_none());
        let j = json!({ "outcome": "PASS", "problems": [], "verdict": { "verdict": "PASS", "summary": "", "proof": ["absent.png"], "checks": [] } });
        assert_eq!(plan.decide(&j)["outcome"], "BLOCKED");
    }

    #[tokio::test]
    async fn thirty_downloads() {
        let local = Local::new();
        let dir = local.tmp.path();
        let exe = dir.join("sandbox");
        let original = std::fs::read_to_string(&exe).unwrap();
        let monitor = format!(r#"#!/bin/bash
active={}/active.$$
touch "$active"
trap 'rm -f "$active"' EXIT
running=({}/active.*)
echo "${{#running[@]}}" >> {}/counts
sleep 0.2"#, dir.display(), dir.display(), dir.display());
        std::fs::write(exe, original.replace("#!/bin/bash", &monitor)).unwrap();
        let entries = (0..30).map(|i| {
            let name = format!("proof-{i}.png");
            local.put("out", &name, b"proof");
            entry(&name, b"proof")
        }).collect();
        assert!(local.collect(entries).await.complete());
        let counts = std::fs::read_to_string(dir.join("counts")).unwrap();
        let max_active = counts.lines().map(|line| line.parse::<usize>().unwrap()).max().unwrap();
        // Never more than four at once. Fewer can overlap on a loaded machine, or while the other proof tests
        // in this binary hold permits of the process-wide transfer limit.
        assert!((2..=4).contains(&max_active), "{max_active} downloads ran at once");
    }

    #[tokio::test(start_paused = true)]
    async fn queued_citations_keep_their_full_budget() {
        let slots = Slots::new();
        let busy = slots.total.acquire_many(8).await.unwrap();
        let budget = Mutex::new(Budget::new());
        let proof = admitted(&slots, true, Some(&budget), async { Ok(()) });
        tokio::pin!(proof);
        tokio::select! {
            result = &mut proof => panic!("unexpected transfer {result:?}"),
            _ = tokio::time::sleep(Duration::from_secs(301)) => {}
        }
        drop(busy);
        proof.await.unwrap();
    }

    #[tokio::test]
    async fn eight_optional_downloads_leave_capacity_for_citations() {
        let slots = Slots::new();
        let optional = futures::future::join_all((0..8).map(|_| admitted(&slots, false, None, std::future::pending::<Result<()>>())));
        tokio::pin!(optional);
        assert!(futures::poll!(&mut optional).is_pending());
        assert_eq!(slots.total.available_permits(), 4);
        assert!(futures::poll!(Box::pin(admitted(&slots, true, None, async { Ok(()) }))).is_ready());
    }

    #[tokio::test]
    async fn linked_roots_directories_and_files_are_omitted() {
        use std::os::unix::fs::symlink;
        let local = Local::new();
        local.put("other", "sample.log", b"fixture");
        local.put("out/deep", "plain.log", b"ok");
        let dir = local.tmp.path();
        symlink(dir.join("other"), dir.join("out/deep/link")).unwrap();
        symlink(dir.join("other/sample.log"), dir.join("out/leaf")).unwrap();
        let plan = local.collect(vec![entry("deep/link/sample.log", b"fixture"), entry("leaf", b"fixture"), entry("deep/plain.log", b"ok")]).await;
        assert!(plan.entries[..2].iter().all(|e| e.reason.is_some() && e.published.is_none()));
        assert!(plan.entries[2].published.is_some());
        std::fs::remove_dir_all(dir.join("out")).unwrap();
        symlink(dir.join("other"), dir.join("out")).unwrap();
        assert!(!local.collect(vec![entry("sample.log", b"fixture")]).await.complete());
    }

    #[tokio::test]
    async fn exact_paths_get_distinct_downloads_even_for_reserved_names_and_first_attempt_logs() {
        let local = Local::new();
        let mut entries = vec![];
        for path in cases().accepted {
            let bytes = path.to_lowercase().into_bytes();
            local.put("out", &path, &bytes);
            let mut e = entry(&path, &bytes);
            if path == "verdict.json" { e.role = Role::Control; }
            entries.push(e);
        }
        local.put("first", "proxy-events.jsonl", b"first attempt");
        entries.push(Entry { first: true, role: Role::Artifact, ..entry("proxy-events.jsonl", b"first attempt") });
        let plan = local.collect(entries).await;
        assert!(plan.complete(), "{:?}", plan.omissions().collect::<Vec<_>>());
        let mut names = HashSet::new();
        for e in plan.entries {
            let name = e.published.unwrap();
            assert!(names.insert(name.to_lowercase()));
            if e.first { assert_eq!(name, "first-proxy-events.jsonl"); }
            if e.path == "first-proxy-events.jsonl" { assert_ne!(name, e.path); }
            let bytes = std::fs::read(local.tmp.path().join("saved").join(name)).unwrap();
            assert_eq!(hex::encode(Sha256::digest(bytes)), e.sha256.unwrap());
        }
    }

    #[tokio::test]
    async fn missing_changed_and_disappearing_sources_never_get_a_download_name() {
        let local = Local::new();
        let cases = cases();
        for p in &cases.disappear { local.put("out", p, b"abc"); }
        local.put("", "disappear", b"");
        let plan = local.collect(cases.disappear.iter().map(|p| entry(p, b"abc")).collect()).await;
        assert!(plan.entries[0].published.is_some());
        assert!(plan.entries[1].published.is_none());
        assert!(!plan.complete());
        std::fs::remove_file(local.tmp.path().join("disappear")).unwrap();
        local.put("out", "screen shot.png", b"abc");
        local.put("out", "changed.png", b"xyz");
        let plan = local.collect(vec![entry("screen shot.png", b"abc"), entry("file-0.png", b"abc"), entry(&cases.lied, b"abc"), entry("changed.png", b"abc")]).await;
        assert_eq!(plan.entries[0].published.as_deref(), Some("file-0.png"));
        assert!(plan.entries[1..].iter().all(|e| e.reason.is_some() && e.published.is_none()));
    }

    #[tokio::test]
    async fn count_and_byte_limits_name_each_omission_after_prioritizing_citations() {
        let local = Local::new();
        let cases = cases();
        let mut entries = vec![Entry { role: Role::Artifact, ..entry("optional.mp4", b"clip") }, Entry { size: Some(cases.oversize), ..entry("oversize.png", b"") }];
        for i in 0..cases.many {
            let path = format!("shot-{i}.png");
            local.put("out", &path, b"image");
            entries.push(entry(&path, b"image"));
        }
        let plan = local.collect(entries).await;
        assert_eq!(plan.entries.iter().filter(|e| e.published.is_some()).count(), MAX_FILES);
        assert_eq!(plan.omissions().count(), cases.many + 2 - MAX_FILES);
        assert!(plan.entries[0].reason.as_ref().unwrap().contains("byte limit"));
        assert_eq!(plan.entries.last().unwrap().path, "optional.mp4");
        assert!(plan.entries.last().unwrap().reason.as_ref().unwrap().contains("file limit"));
    }
}
