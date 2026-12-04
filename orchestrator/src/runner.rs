//! Which sandbox runner this worker installs, and whether it applies the approved key policy: decided on
//! the worker, from its own configuration and the runner's source repository, before any pull request code
//! runs. Nothing the sandbox answers enters this decision: the sandbox is where the pull request's code
//! runs, so an answer from it could claim an older runner to get every stored key (docs/access.md).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context as _, Result};
use serde::{Deserialize, Serialize};

use crate::ui::ACCESS_FORMAT_NUMBER;

/// Where sandboxes install the runner from unless `GESPANN_SOURCE_URL` says otherwise.
pub const DEFAULT_SOURCE: &str = "https://github.com/tobiasosDev/gespann-core";
/// The file whose `ACCESS_FORMAT` names the key file format a runner reads; a runner without it is older
/// than the approved key policy.
const ACCESS_FILE: &str = "src/verify/access.ts";
/// A file every runner has: it tells an older runner (this file, no access.ts) from a commit that is missing.
const CLI_FILE: &str = "src/cli.ts";
const TIMEOUT: Duration = Duration::from_secs(10);
/// A branch or tag may move; a commit never does. A moving ref is read again at most this often per worker.
const REF_TTL: Duration = Duration::from_secs(300);

/// What this job installs into its sandbox, as the worker established it. Kept in the job's journal, so a
/// resumed job decides the same way without asking anyone again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Runner {
    /// `GESPANN_REF` as configured.
    #[serde(rename = "ref")]
    pub git_ref: String,
    /// The commit the worker resolved `git_ref` to and the sandbox fetches; None when it could not resolve it.
    pub commit: Option<String>,
    /// The key file format of that commit's runner (0: older than the approved key policy); None when the
    /// worker could not read it.
    pub access_format: Option<u32>,
    /// Lite's runner baked into the sandbox image, built with this worker.
    #[serde(default)]
    pub bundled: bool,
    /// Why the worker could not establish the runner, for the run log.
    #[serde(default)]
    pub unknown: Option<String>,
}

impl Runner {
    /// Lite's bundled runner comes from the same build as this worker.
    pub fn bundled(git_ref: &str) -> Runner {
        Runner { git_ref: git_ref.into(), commit: None, access_format: Some(ACCESS_FORMAT_NUMBER), bundled: true, unknown: None }
    }

    /// The runner is known to be older than the approved key policy: a property of this installation
    /// (an old pinned `GESPANN_REF`), never of a sandbox's answer.
    pub fn known_old(&self) -> bool {
        self.access_format.is_some_and(|f| f < ACCESS_FORMAT_NUMBER)
    }

    /// What the install fetches: the resolved commit, or the ref when the worker could not resolve it.
    pub fn fetch(&self) -> &str {
        self.commit.as_deref().unwrap_or(&self.git_ref)
    }

    pub fn describe(&self) -> String {
        match &self.commit {
            Some(c) => format!("GESPANN_REF {} (commit {})", self.git_ref, &c[..c.len().min(12)]),
            None => format!("GESPANN_REF {}", self.git_ref),
        }
    }
}

/// How this run hands the project's keys to the sandbox.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyMode {
    /// The approved key policy: only the keys it grants, with the policy the runner applies.
    Policy,
    /// As before the approved key policy, because a part of this installation is older; the reason is logged.
    Legacy(String),
}

/// The decision, from facts the worker owns: the key protocol the authenticated server announced and the
/// runner this worker installed. An unknown runner gets the approved policy: a runner older than it then
/// uses no key, which hands out less, never more.
pub fn key_mode(server_format: u32, runner: &Runner) -> KeyMode {
    if server_format < ACCESS_FORMAT_NUMBER {
        KeyMode::Legacy("the gespann server is older than this worker".into())
    } else if runner.known_old() {
        KeyMode::Legacy(format!("the runner this worker installs ({}) is older than the worker", runner.describe()))
    } else {
        KeyMode::Policy
    }
}

/// Is `s` a full commit id?
fn is_commit(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The commit `want` names in a smart-HTTP ref advertisement (`info/refs?service=git-upload-pack`), the
/// way `git fetch` resolves a short name: a branch, then a tag (its commit, not the tag object), then a
/// full ref name.
pub fn resolve_ref(advertisement: &[u8], want: &str) -> Option<String> {
    let mut refs: HashMap<String, String> = HashMap::new();
    let mut rest = advertisement;
    while rest.len() >= 4 {
        let len = usize::from_str_radix(std::str::from_utf8(&rest[..4]).ok()?, 16).ok()?;
        if len < 4 {
            rest = &rest[4..];
            continue;
        }
        if len > rest.len() {
            break;
        }
        let line = String::from_utf8_lossy(&rest[4..len]);
        rest = &rest[len..];
        let line = line.trim_end_matches('\n');
        let line = line.split('\0').next().unwrap_or_default();
        if let Some((sha, name)) = line.split_once(' ') {
            if is_commit(sha) {
                refs.insert(name.to_string(), sha.to_lowercase());
            }
        }
    }
    [format!("refs/heads/{want}"), format!("refs/tags/{want}^{{}}"), format!("refs/tags/{want}"), want.to_string()].iter().find_map(|name| refs.get(name).cloned())
}

/// `ACCESS_FORMAT` in the runner's src/verify/access.ts.
pub fn access_format_of(source: &str) -> Option<u32> {
    source.lines().find_map(|l| l.trim().strip_prefix("export const ACCESS_FORMAT = ")?.trim_end_matches(';').trim().parse().ok())
}

/// The URL of one file at one commit of the runner's repository: GitHub's raw host for GitHub, otherwise
/// `<source>/raw/<commit>/<path>` (a test copy's fixture).
fn raw_url(source: &str, commit: &str, path: &str) -> String {
    let base = source.trim_end_matches('/').trim_end_matches(".git");
    match base.strip_prefix("https://github.com/") {
        Some(repo) => format!("https://raw.githubusercontent.com/{repo}/{commit}/{path}"),
        None => format!("{base}/raw/{commit}/{path}"),
    }
}

/// The git URL sandboxes clone and fetch.
pub fn git_url(source: &str) -> String {
    let base = source.trim_end_matches('/');
    if base.ends_with(".git") {
        base.to_string()
    } else {
        format!("{base}.git")
    }
}

/// After a failed read of one (source, ref), jobs use the last verified runner (or none) without asking again for this long.
const FAILURE_BACKOFF: Duration = Duration::from_secs(30);

/// What this worker knows of one (source, ref): the runner it verified last and when, the last failed read and
/// when, and the lock that lets one job read while the others wait for its outcome.
#[derive(Default)]
struct Entry {
    verified: Option<(Instant, Runner)>,
    failed: Option<(Instant, String)>,
    reading: std::sync::Arc<tokio::sync::Mutex<()>>,
}

type Cache = Mutex<HashMap<(String, String), Entry>>;

fn cache() -> &'static Cache {
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The answer without a read: the verified runner while it is fresh (a commit always is), or, within
/// `FAILURE_BACKOFF` of a failed read, the runner verified last or an unknown one that says why.
fn known(key: &(String, String)) -> Option<Runner> {
    let cache = cache().lock().ok()?;
    let entry = cache.get(key)?;
    if let Some((at, r)) = &entry.verified {
        if is_commit(&key.1) || at.elapsed() < REF_TTL {
            return Some(r.clone());
        }
    }
    let (at, why) = entry.failed.as_ref()?;
    (at.elapsed() < FAILURE_BACKOFF).then(|| fallback(entry, &key.1, why))
}

fn fallback(entry: &Entry, git_ref: &str, why: &str) -> Runner {
    entry.verified.as_ref().map(|(_, r)| r.clone()).unwrap_or_else(|| Runner { git_ref: git_ref.into(), commit: None, access_format: None, bundled: false, unknown: Some(why.into()) })
}

/// The runner `git_ref` installs from `source`, read on the worker: a commit once per worker, a branch or tag
/// at most every `REF_TTL`. Jobs that need the same (source, ref) together share one read and its outcome. When
/// the source does not answer, the runner this worker verified last for the same ref, its commit and format
/// together (the sandbox installs exactly that commit, so its format stays true), and no new read for
/// `FAILURE_BACKOFF`. Without one the runner is unknown (`unknown` says why) and gets the approved policy.
pub async fn establish(source: &str, git_ref: &str) -> Runner {
    if source.is_empty() {
        return Runner { git_ref: git_ref.into(), commit: None, access_format: None, bundled: false, unknown: Some("no runner source is configured".into()) };
    }
    let key = (source.to_string(), git_ref.to_string());
    if let Some(r) = known(&key) {
        return r;
    }
    let lock = match cache().lock() {
        Ok(mut c) => c.entry(key.clone()).or_default().reading.clone(),
        Err(_) => std::sync::Arc::default(),
    };
    let _one = lock.lock().await;
    if let Some(r) = known(&key) {
        return r;
    }
    let read = read(source, git_ref).await;
    let Ok(mut c) = cache().lock() else {
        return read.unwrap_or_else(|e| Runner { git_ref: git_ref.into(), commit: None, access_format: None, bundled: false, unknown: Some(format!("{e:#}")) });
    };
    let entry = c.entry(key).or_default();
    match read {
        Ok(r) => {
            entry.verified = Some((Instant::now(), r.clone()));
            entry.failed = None;
            r
        }
        Err(e) => {
            let why = format!("{e:#}");
            entry.failed = Some((Instant::now(), why.clone()));
            fallback(entry, git_ref, &why)
        }
    }
}

/// For tests: makes every cached answer and failure older than `REF_TTL` and `FAILURE_BACKOFF`.
#[doc(hidden)]
pub fn expire_cache() {
    let old = |at: &mut Instant| *at = Instant::now().checked_sub(REF_TTL.max(FAILURE_BACKOFF) + Duration::from_secs(1)).unwrap_or(*at);
    if let Ok(mut c) = cache().lock() {
        for entry in c.values_mut() {
            if let Some((at, _)) = entry.verified.as_mut() {
                old(at);
            }
            if let Some((at, _)) = entry.failed.as_mut() {
                old(at);
            }
        }
    }
}

async fn read(source: &str, git_ref: &str) -> Result<Runner> {
    let http = crate::http().timeout(TIMEOUT).build()?;
    let commit = if is_commit(git_ref) {
        git_ref.to_lowercase()
    } else {
        let url = format!("{}/info/refs?service=git-upload-pack", git_url(source));
        let res = http.get(&url).send().await.with_context(|| format!("reading the refs of {source}"))?;
        if !res.status().is_success() {
            bail!("{source} answered {} for its refs", res.status());
        }
        let body = res.bytes().await?;
        resolve_ref(&body, git_ref).ok_or_else(|| anyhow!("{source} has no branch or tag {git_ref}"))?
    };
    let access_format = match file(&http, source, &commit, ACCESS_FILE).await? {
        Some(text) => access_format_of(&text).ok_or_else(|| anyhow!("{ACCESS_FILE} at {commit} names no ACCESS_FORMAT"))?,
        // Older than the approved key policy, if the commit itself is there.
        None if file(&http, source, &commit, CLI_FILE).await?.is_some() => 0,
        None => bail!("{source} has no commit {commit}"),
    };
    Ok(Runner { git_ref: git_ref.into(), commit: Some(commit), access_format: Some(access_format), bundled: false, unknown: None })
}

/// One file of the runner at `commit`; None when the repository has no such file there.
async fn file(http: &reqwest::Client, source: &str, commit: &str, path: &str) -> Result<Option<String>> {
    let res = http.get(raw_url(source, commit, path)).send().await.with_context(|| format!("reading {path}"))?;
    match res.status() {
        s if s.is_success() => Ok(Some(res.text().await?)),
        reqwest::StatusCode::NOT_FOUND => Ok(None),
        s => bail!("{path} at {commit}: {s}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pkt(line: &str) -> String {
        format!("{:04x}{line}", line.len() + 4)
    }

    #[test]
    fn refs_resolve_like_git_fetch() {
        let a = "a".repeat(40);
        let t = "b".repeat(40);
        let peeled = "c".repeat(40);
        let body = [
            pkt("# service=git-upload-pack\n"),
            "0000".into(),
            pkt(&format!("{a} HEAD\0multi_ack side-band-64k\n")),
            pkt(&format!("{a} refs/heads/main\n")),
            pkt(&format!("{t} refs/tags/v0.3.1\n")),
            pkt(&format!("{peeled} refs/tags/v0.3.1^{{}}\n")),
            pkt(&format!("{t} refs/tags/light\n")),
            "0000".into(),
        ]
        .concat();
        assert_eq!(resolve_ref(body.as_bytes(), "main"), Some(a.clone()));
        assert_eq!(resolve_ref(body.as_bytes(), "v0.3.1"), Some(peeled), "an annotated tag resolves to its commit");
        assert_eq!(resolve_ref(body.as_bytes(), "light"), Some(t));
        assert_eq!(resolve_ref(body.as_bytes(), "refs/heads/main"), Some(a));
        assert_eq!(resolve_ref(body.as_bytes(), "nope"), None);
        assert_eq!(resolve_ref(b"zzzz", "main"), None);
    }

    #[test]
    fn the_format_comes_from_the_runner_source() {
        assert_eq!(access_format_of("import x;\nexport const ACCESS_FORMAT = 2;\n"), Some(2));
        assert_eq!(access_format_of("export const ACCESS_FORMAT = 13;"), Some(13));
        assert_eq!(access_format_of("const ACCESS_FORMAT = 2;"), None);
        assert_eq!(raw_url("https://github.com/o/r", "abc", "src/cli.ts"), "https://raw.githubusercontent.com/o/r/abc/src/cli.ts");
        assert_eq!(raw_url("https://github.com/o/r.git", "abc", "x"), "https://raw.githubusercontent.com/o/r/abc/x");
        assert_eq!(raw_url("http://127.0.0.1:9/core", "abc", "x"), "http://127.0.0.1:9/core/raw/abc/x");
        assert_eq!(git_url("https://github.com/o/r"), "https://github.com/o/r.git");
        assert_eq!(git_url("https://github.com/o/r.git"), "https://github.com/o/r.git");
    }

    /// A runner source on loopback: the ref advertisement and raw files, counting each request.
    async fn source(commit: &str) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/core", listener.local_addr().unwrap());
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (count, commit) = (hits.clone(), commit.to_string());
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let commit = commit.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = head.split(' ').nth(1).unwrap_or("").to_string();
                    let body = if path.starts_with("/core.git/info/refs") {
                        [pkt("# service=git-upload-pack\n"), "0000".into(), pkt(&format!("{commit} refs/heads/main\n")), "0000".into()].concat()
                    } else if path == format!("/core/raw/{commit}/src/verify/access.ts") {
                        "export const ACCESS_FORMAT = 2;\n".into()
                    } else {
                        String::new()
                    };
                    let status = if body.is_empty() { "404 Not Found" } else { "200 OK" };
                    let _ = sock.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        (url, hits, task)
    }

    #[tokio::test]
    async fn jobs_that_start_together_read_the_source_once_and_an_outage_keeps_the_verified_runner() {
        let commit = "e".repeat(40);
        let (url, hits, server) = source(&commit).await;
        let runners = futures::future::join_all((0..5).map(|_| establish(&url, "main"))).await;
        for r in &runners {
            assert_eq!((r.commit.as_deref(), r.access_format, r.unknown.as_deref()), (Some(commit.as_str()), Some(ACCESS_FORMAT_NUMBER), None));
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2, "one ref advertisement and one file for five jobs");
        // Within REF_TTL nothing is read again.
        establish(&url, "main").await;
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        // The source goes away after the cached answer expired: the runner verified last, commit and format together.
        server.abort();
        let _ = server.await;
        expire_cache();
        let offline = establish(&url, "main").await;
        assert_eq!((offline.commit.as_deref(), offline.access_format, offline.unknown), (Some(commit.as_str()), Some(ACCESS_FORMAT_NUMBER), None));
        // A ref this worker never verified stays unknown: no format is borrowed from another ref.
        let other = establish(&url, "release").await;
        assert!(other.unknown.is_some() && other.commit.is_none() && other.access_format.is_none(), "{other:?}");
    }

    /// A source that answers every request with 503 after `delay`, counting requests.
    async fn failing_source(delay: Duration) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/core", listener.local_addr().unwrap());
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    tokio::time::sleep(delay).await;
                    let _ = sock.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                });
            }
        });
        (url, hits)
    }

    #[tokio::test]
    async fn jobs_that_start_together_during_a_source_outage_share_one_failed_read_and_back_off() {
        let (url, hits) = failing_source(Duration::from_millis(150)).await;
        let started = Instant::now();
        let runners = futures::future::join_all((0..5).map(|_| establish(&url, "main"))).await;
        assert!(runners.iter().all(|r| r.unknown.is_some() && r.access_format.is_none()), "{runners:?}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1, "one read for five jobs");
        assert!(started.elapsed() < Duration::from_millis(600), "the jobs did not queue behind each other: {:?}", started.elapsed());
        // Within the backoff no job asks again; after it, one does.
        establish(&url, "main").await;
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        expire_cache();
        establish(&url, "main").await;
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn only_a_known_old_installation_or_server_hands_keys_out_the_old_way() {
        let old = Runner { git_ref: "v0.3.1".into(), commit: Some("d".repeat(40)), access_format: Some(0), bundled: false, unknown: None };
        let new = Runner { access_format: Some(ACCESS_FORMAT_NUMBER), ..old.clone() };
        let unknown = Runner { commit: None, access_format: None, unknown: Some("offline".into()), ..old.clone() };
        assert_eq!(key_mode(0, &new), KeyMode::Legacy("the gespann server is older than this worker".into()));
        assert_eq!(key_mode(0, &unknown), KeyMode::Legacy("the gespann server is older than this worker".into()));
        assert!(matches!(key_mode(ACCESS_FORMAT_NUMBER, &old), KeyMode::Legacy(why) if why.contains("GESPANN_REF v0.3.1 (commit dddddddddddd)")));
        assert_eq!(key_mode(ACCESS_FORMAT_NUMBER, &new), KeyMode::Policy);
        // A runner the worker could not establish never widens what it hands out.
        assert_eq!(key_mode(ACCESS_FORMAT_NUMBER, &unknown), KeyMode::Policy);
        assert_eq!(key_mode(ACCESS_FORMAT_NUMBER, &Runner::bundled("main")), KeyMode::Policy);
        assert_eq!(key_mode(ACCESS_FORMAT_NUMBER + 1, &Runner { access_format: Some(ACCESS_FORMAT_NUMBER + 1), ..new }), KeyMode::Policy);
    }
}
