//! A host you already run, reached over SSH. Each sandbox uses its own directory as `HOME`.
//! All sandboxes run as the same OS user and share the host's processes, network and devices.

use std::sync::atomic::AtomicU64;
use std::time::Duration;

use anyhow::{bail, Result};
use async_trait::async_trait;

use super::scripts::{prelude, q, safe_path, screen_script};
use super::shell::{head, sandbox_name, spawn_collect, Ran, ShellSandboxes};
use super::{CommandResult, CreateOpts, ProcessStatus, Sandboxes, SharedCleanup};

pub(crate) fn ssh_target(host: &str, port: &str) -> String {
    if port.is_empty() || port == "22" {
        host.into()
    } else {
        format!("{host} (port {port})")
    }
}

#[derive(Debug, Clone, Default)]
pub struct SshOptions {
    /// `user@host` or a host alias.
    pub host: String,
    pub port: String,
    /// Private key file; empty uses ssh's defaults.
    pub key_file: String,
    pub known_hosts_file: String,
    /// With a known_hosts file from the operator; otherwise a new host key is accepted once and pinned.
    pub strict_host_keys: bool,
    /// Directory on the host that holds one directory per sandbox; may start with `~/`.
    pub root: String,
    /// Local directory for the shared connection socket.
    pub control_dir: String,
}

enum Transport {
    Ssh { o: SshOptions, bin: String },
    Local { root: String },
}

pub struct Ssh {
    transport: Transport,
    seq: AtomicU64,
}

impl Ssh {
    pub fn new(o: SshOptions) -> Ssh {
        Ssh { transport: Transport::Ssh { o, bin: "ssh".into() }, seq: AtomicU64::new(0) }
    }

    pub fn local(root: String) -> Ssh {
        Ssh { transport: Transport::Local { root }, seq: AtomicU64::new(0) }
    }

    fn root(&self) -> &str {
        match &self.transport {
            Transport::Ssh { o, .. } => &o.root,
            Transport::Local { root } => root,
        }
    }

    fn host_label(&self) -> &str {
        match &self.transport {
            Transport::Ssh { o, .. } => &o.host,
            Transport::Local { .. } => "local",
        }
    }

    fn is_local(&self) -> bool {
        matches!(self.transport, Transport::Local { .. })
    }

    fn ssh_args(o: &SshOptions) -> Vec<String> {
        let mut a: Vec<String> = [
            "-o", "BatchMode=yes",
            "-o", "LogLevel=ERROR",
            "-o", "ControlMaster=auto",
            "-o", &format!("ControlPath={}/%C", o.control_dir),
            "-o", "ControlPersist=600",
            "-o", "ServerAliveInterval=30",
            "-o", if o.strict_host_keys { "StrictHostKeyChecking=yes" } else { "StrictHostKeyChecking=accept-new" },
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        if !o.known_hosts_file.is_empty() {
            a.extend(["-o".into(), format!("UserKnownHostsFile={}", o.known_hosts_file)]);
        }
        if !o.key_file.is_empty() {
            a.extend(["-i".into(), o.key_file.clone(), "-o".into(), "IdentitiesOnly=yes".into()]);
        }
        if !o.port.is_empty() {
            a.extend(["-p".into(), o.port.clone()]);
        }
        a.push(o.host.clone());
        a
    }

    async fn raw(&self, script: &str, input: Option<&[u8]>, timeout: Duration) -> Result<Ran> {
        match &self.transport {
            Transport::Ssh { o, bin } => {
                let mut a = Self::ssh_args(o);
                a.push(format!("bash -c {}", q(script)));
                let r = spawn_collect(bin, &a, input, timeout).await?;
                // 255 is ssh's own failure (connection, key, host key); the command never ran.
                if r.code == Some(255) {
                    bail!("ssh {}: {}", o.host, head(r.err().trim(), 300));
                }
                Ok(r)
            }
            Transport::Local { .. } => spawn_collect("env", &local_args(script), input, timeout).await,
        }
    }

    async fn create_directory(&self, name: &str, create: bool) -> Result<Option<String>> {
        let prepare = if create { r#"mkdir -p "$d""# } else { r#"[ -d "$d" ] || exit 0"# };
        let r = self.raw(&format!(r#"set -e; d={}/{}; {prepare}; cd "$d"; pwd -P"#, self.root_expr(), q(name)), None, Duration::from_secs(60)).await?;
        let dir = r.out().trim().to_owned();
        if r.code == Some(0) && !create && dir.is_empty() {
            return Ok(None);
        }
        if r.code != Some(0) || !dir.starts_with('/') {
            bail!("could not read the sandbox directory on {}: {}", self.host_label(), head(&r.err(), 300));
        }
        if !safe_path(&dir) {
            bail!("sandbox directory {dir} has characters gespann does not quote; use a SANDBOX_ROOT of letters, digits, . _ - and /");
        }
        Ok(Some(dir))
    }

    fn root_expr(&self) -> String {
        let r = self.root();
        if r == "~" {
            r#""$HOME""#.into()
        } else if let Some(rest) = r.strip_prefix("~/") {
            format!(r#""$HOME"/{}"#, q(rest))
        } else {
            q(r)
        }
    }

    /// Sandboxes share the machine, and jobs run side by side: each sandbox gets its own virtual screen,
    /// so a tester's browser and screenshots never show another job's window. Only on a machine set up
    /// with a screen (`DISPLAY` set and Xvfb installed); Xvfb picks a free display number itself.
    async fn screen(&self, id: &str) -> Result<()> {
        let r = self.raw(&screen_script(id), None, Duration::from_secs(60)).await?;
        if r.code != Some(0) {
            bail!("could not start the sandbox's screen on {}: {}", self.host_label(), head(r.err().trim(), 300));
        }
        Ok(())
    }
}

/// The orchestrator's environment (its port, data folder, session secret, model key) stays out of local
/// sandboxes: they get only what a shell, Docker and the browser need, as on an SSH host.
const LOCAL_ENV: &[&str] = &[
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TERM", "TMPDIR", "DISPLAY", "PLAYWRIGHT_BROWSERS_PATH",
    "DOCKER_HOST", "DOCKER_CONTEXT", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];

fn local_args(script: &str) -> Vec<String> {
    let mut a = vec!["-i".to_string()];
    a.extend(LOCAL_ENV.iter().filter_map(|k| std::env::var(k).ok().map(|v| format!("{k}={v}"))));
    a.extend(["bash".into(), "-c".into(), script.into()]);
    a
}

/// Reserve a marker before launching. The child publishes its PID (also the PGID) before
/// running the payload, so losing the SSH wrapper cannot hide a live command.
/// Keep the host-side timeout inside the wrapper so the wrapper can reap it on timeout.
fn tracked_exec(command: &str, handle: u64, timeout_secs: u64) -> String {
    format!(
        r#"dir="$HOME/.gespann-foreground"; marker="$dir/{handle}"; mkdir -p "$dir" && : > "$marker" || exit 1
set -m
bash -c '
    tmp="${{1%/*}}/.${{1##*/}}"
    printf "%s\n" "$$" > "$tmp" && mv -f "$tmp" "$1" || exit 1
    if limit=$(command -v timeout || command -v gtimeout); then
        exec "$limit" -k 5 "$2" bash -c "$3"
    fi
    exec bash -c "$3"
' _ "$marker" {} {} </dev/null &
p=$!
wait "$p"; status=$?
if ! kill -0 -- "-$p" 2>/dev/null; then rm -f "$marker" || exit 1; fi
exit "$status""#,
        timeout_secs.saturating_add(5),
        q(command)
    )
}

fn checked_stop(id: &str) -> String {
    format!(
        r#"home={}
processes="$(ps -A -o pid=,pgid=,stat=)" || exit 1
running() {{
    awk -v p="$1" '($1 == p || $2 == p) && $3 !~ /^Z/ {{ found = 1 }} END {{ exit !found }}' <<< "$processes"
}}
for f in "$home"/.gespann-foreground/*; do
    [ -e "$f" ] || continue
    p="$(cat "$f")" || {{ [ ! -e "$f" ] && continue; exit 1; }}
    case "$p" in
        ''|0*|*[!0-9]*) echo "foreground command ${{f##*/}} has no recorded process group" >&2; exit 1 ;;
    esac
    if running "$p"; then
        echo "foreground command ${{f##*/}} is still running" >&2; exit 1
    fi
    rm -f "$f" || exit 1
done
for f in "$home"/.gespann-proc/*.pid; do
    [ -s "$f" ] && [ ! -e "${{f%.pid}}.exit" ] || continue
    p="$(cat "$f")" || exit 1
    case "$p" in ''|*[!0-9]*) exit 1;; esac
    if running "$p"; then
        echo "a background command is still running" >&2; exit 1
    fi
done
f="$home/.gespann-display"
if [ -e "$f.pid" ]; then
    p="$(cat "$f.pid")" || exit 1
    case "$p" in ''|0|*[!0-9]*) exit 1;; esac
    if kill -0 "$p" 2>/dev/null; then
        kill "$p" || exit 1
        for i in 1 2 3 4 5 6 7 8 9 10; do
            kill -0 "$p" 2>/dev/null || break
            sleep 0.1
        done
        if kill -0 "$p" 2>/dev/null; then echo "Xvfb did not stop" >&2; exit 1; fi
    fi
fi
rm -f "$f" "$f.pid" "$f.size" "$home/.gespann-screen""#,
        q(id)
    )
}

fn cleanup_script(id: &str, run: Option<&str>, phase: SharedCleanup) -> String {
    let action = match phase {
        SharedCleanup::Record => "record",
        SharedCleanup::Terminate => "terminate",
        SharedCleanup::Verify => "verify",
    };
    format!("node -e {} -- {} {} {action}", q(include_str!("ssh_cleanup.cjs")), q(id), q(run.unwrap_or_default()))
}

/// Only directories this provider made: absolute, with a legacy name or a durable allocation key.
fn removable(id: &str) -> bool {
    let Some(i) = id.rfind('/') else { return false };
    let (parent, last) = (&id[..i], &id[i + 1..]);
    let legacy_name = last.strip_prefix("gespann-").is_some_and(|name| {
        !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
    });
    parent.len() >= 2
        && parent.starts_with('/')
        && !parent[1..].contains(['\n', '\r', '\u{2028}', '\u{2029}'])
        && (legacy_name || super::check_create_key(last).is_ok())
}

#[async_trait]
impl ShellSandboxes for Ssh {
    async fn shell(&self, id: &str, script: &str, input: Option<&[u8]>, timeout: Duration) -> Result<Ran> {
        self.raw(&format!("{}\n{script}", prelude(id)), input, timeout).await
    }

    fn seq(&self) -> &AtomicU64 {
        &self.seq
    }

    fn shared_screen(&self) -> bool {
        true
    }
}

#[async_trait]
impl Sandboxes for Ssh {
    fn ssh_target(&self) -> Option<String> {
        match &self.transport {
            Transport::Ssh { o, .. } => Some(ssh_target(&o.host, &o.port)),
            Transport::Local { .. } => None,
        }
    }

    fn public(&self, text: &str) -> String {
        match &self.transport {
            Transport::Ssh { o, .. } => public_text(&o.host, text),
            Transport::Local { .. } => text.to_string(),
        }
    }

    fn kind(&self) -> &str {
        if self.is_local() { "local" } else { "ssh" }
    }

    async fn create(&self, opts: CreateOpts) -> Result<String> {
        self.create_directory(&sandbox_name(&opts.name), true).await?.ok_or_else(|| anyhow::anyhow!("sandbox directory was not created"))
    }

    fn recoverable_creates(&self) -> bool {
        true
    }

    async fn create_as(&self, key: &str, _opts: CreateOpts) -> Result<String> {
        super::check_create_key(key)?;
        self.create_directory(key, true).await?.ok_or_else(|| anyhow::anyhow!("sandbox directory was not created"))
    }

    async fn find_create(&self, key: &str) -> Result<Option<String>> {
        super::check_create_key(key)?;
        self.create_directory(key, false).await
    }

    async fn exists(&self, id: &str) -> Result<bool> {
        if !id.starts_with('/') {
            return Ok(false);
        }
        let r = self.raw(&format!("test -d {}", q(id)), None, Duration::from_secs(60)).await?;
        match r.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => bail!("{} {}: could not check {id}{}", self.kind(), self.host_label(), if r.timed_out { " (timed out)" } else { "" }),
        }
    }

    fn home(&self, id: &str) -> String {
        id.to_string()
    }

    async fn ensure_running(&self, id: &str) -> Result<()> {
        if !self.exists(id).await? {
            bail!("sandbox directory {id} is gone on {}", self.host_label());
        }
        self.screen(id).await
    }

    async fn keep_alive(&self, _id: &str) -> Result<()> {
        Ok(())
    }

    /// The machine keeps running; the copy is already down when a job ends. The sandbox's screen goes.
    async fn stop(&self, id: &str) -> Result<()> {
        let r = self.raw(&checked_stop(id), None, Duration::from_secs(60)).await?;
        if r.timed_out || r.code != Some(0) {
            bail!("could not confirm {} sandbox stop: {}", if self.is_local() { "local" } else { "SSH" }, head(r.err().trim(), 300));
        }
        Ok(())
    }

    async fn reconcile_shared_host(&self, id: &str, run: Option<&str>, phase: SharedCleanup) -> Result<()> {
        let script = cleanup_script(id, run, phase);
        let r = self.raw(&script, None, Duration::from_secs(30)).await?;
        if r.code != Some(0) {
            bail!("could not verify {} cleanup: {}", if self.is_local() { "local" } else { "SSH" }, head(r.err().trim(), 300));
        }
        Ok(())
    }

    async fn remove(&self, id: &str) -> Result<()> {
        if !removable(id) {
            bail!("refusing to delete {id}: not a gespann sandbox directory");
        }
        self.stop(id).await?;
        let r = self.raw(&format!("chmod -R u+w {p} 2>/dev/null; rm -rf -- {p}", p = q(id)), None, Duration::from_secs(10 * 60)).await?;
        if r.code != Some(0) {
            bail!("could not delete {id}: {}", head(&r.err(), 300));
        }
        Ok(())
    }

    async fn exec(&self, id: &str, command: &str, timeout_secs: u64) -> Result<CommandResult> {
        let script = tracked_exec(command, super::new_handle(), timeout_secs);
        let r = self.shell(id, &script, None, Duration::from_secs(timeout_secs)).await?;
        Ok(CommandResult { exit_code: if r.timed_out { None } else { r.code }, stdout: r.out(), stderr: r.err(), timed_out: r.timed_out })
    }

    async fn start(&self, id: &str, command: &str) -> Result<u64> {
        ShellSandboxes::start(self, id, command).await
    }

    fn recoverable_process_starts(&self) -> bool {
        true
    }

    async fn start_as(&self, id: &str, handle: u64, command: &str) -> Result<u64> {
        ShellSandboxes::start_as(self, id, handle, command).await
    }

    async fn status(&self, id: &str, pid: u64, tail_bytes: usize) -> Result<ProcessStatus> {
        ShellSandboxes::status(self, id, pid, tail_bytes).await
    }

    async fn kill(&self, id: &str, pid: u64) -> Result<()> {
        ShellSandboxes::kill(self, id, pid).await
    }

    async fn read_file(&self, id: &str, path: &str) -> Result<Option<String>> {
        ShellSandboxes::read_file(self, id, path).await
    }

    async fn write_file(&self, id: &str, path: &str, content: &[u8]) -> Result<()> {
        ShellSandboxes::write_file(self, id, path, content).await
    }

    async fn download(&self, id: &str, path: &str) -> Result<Vec<u8>> {
        ShellSandboxes::download(self, id, path).await
    }

    async fn check_connection(&self) -> Result<()> {
        let r = self.raw("true", None, Duration::from_secs(60)).await?;
        if r.code != Some(0) {
            bail!("{} {}: connection probe did not finish successfully", self.kind(), self.host_label());
        }
        Ok(())
    }

    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        let r = self.raw("case $(uname -s) in Darwin) sysctl -n hw.ncpu; echo $(( $(sysctl -n hw.memsize) / 1024 ));; Linux) getconf _NPROCESSORS_ONLN; awk '/^MemTotal:/ { print $2 }' /proc/meminfo;; esac", None, Duration::from_secs(60)).await?;
        if r.code != Some(0) {
            bail!("{} {}: {}", self.kind(), self.host_label(), head(r.err().trim(), 200));
        }
        let out = r.out();
        let mut it = out.split_whitespace();
        let cpus = it.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let kb = it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        Ok(Some((cpus, kb / 1024f64.powi(2))))
    }

    async fn start_recording(&self, id: &str, file: &str) -> Result<()> {
        ShellSandboxes::start_recording(self, id, file).await
    }

    async fn stop_recording(&self, id: &str) -> Result<()> {
        ShellSandboxes::stop_recording(self, id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_gespann_dirs_are_removable() {
        assert!(removable("/home/ci/gespann-sandboxes/gespann-acme-1a2b3c"));
        assert!(removable("/x/gespann-a"));
        for id in ["/gespann-a", "gespann-a", "/x/gespann-", "/x/gespann-a/b", "/x/other", "/x/gespann-a b", "//gespann-a"] {
            assert!(!removable(id), "{id}");
        }
    }

    #[tokio::test]
    async fn ssh_finds_and_removes_keyed_and_legacy_sandboxes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let bin = root.join("ssh");
        std::fs::write(&bin, "#!/bin/sh\nfor arg in \"$@\"; do last=\"$arg\"; done\nexec /bin/sh -c \"$last\"\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut ssh = Ssh::new(SshOptions {
            host: "fixture".into(),
            port: String::new(),
            key_file: String::new(),
            known_hosts_file: String::new(),
            strict_host_keys: true,
            root: root.display().to_string(),
            control_dir: root.display().to_string(),
        });
        if let Transport::Ssh { bin: target, .. } = &mut ssh.transport {
            *target = bin.display().to_string();
        }
        let opts = CreateOpts { name: "gespann-fixture".into(), purpose: super::super::Purpose::Project, labels: vec![], ttl_seconds: None };
        let key = format!("gsp-{}", hex::encode(rand::random::<[u8; 16]>()));
        let keyed = ssh.create_as(&key, opts.clone()).await.unwrap();
        let legacy = ssh.create(opts).await.unwrap();
        assert_eq!(ssh.find_create(&key).await.unwrap().as_deref(), Some(keyed.as_str()));
        assert!(ssh.exists(&legacy).await.unwrap());
        for id in [&keyed, &legacy] {
            ssh.remove(id).await.unwrap();
            assert!(!ssh.exists(id).await.unwrap());
        }
        assert_eq!(ssh.public(&format!("created sandbox {keyed}")), format!("created sandbox {key}"));
        let unrelated = root.join("gsp-not-a-sandbox");
        std::fs::create_dir(&unrelated).unwrap();
        assert!(ssh.remove(unrelated.to_str().unwrap()).await.is_err());
        assert!(unrelated.is_dir());
    }

    #[test]
    fn args_follow_options() {
        let o = SshOptions { host: "ci@h".into(), port: "2222".into(), key_file: "/k".into(), known_hosts_file: "/kh".into(), strict_host_keys: true, root: "~/r".into(), control_dir: "/tmp/gsp-x".into() };
        let a = Ssh::ssh_args(&o).join(" ");
        let s = Ssh::new(o);
        assert!(a.contains("ControlPath=/tmp/gsp-x/%C") && a.contains("StrictHostKeyChecking=yes") && a.contains("UserKnownHostsFile=/kh"), "{a}");
        assert!(a.ends_with("-i /k -o IdentitiesOnly=yes -p 2222 ci@h"), "{a}");
        assert_eq!(s.root_expr(), r#""$HOME"/'r'"#);
    }

    #[tokio::test]
    async fn local_provider_creates_execs_reads_writes_checks_and_removes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let local = Ssh::local(root.display().to_string());
        let local: &dyn Sandboxes = &local;
        assert_eq!(local.kind(), "local");
        assert_eq!(local.ssh_target(), None);
        let sample = format!("created sandbox {}/gespann-demo on host", root.display());
        assert_eq!(local.public(&sample), sample);
        local.check_connection().await.unwrap();

        let opts = CreateOpts { name: "gespann-local-test".into(), purpose: super::super::Purpose::Project, labels: vec![], ttl_seconds: None };
        let id = local.create(opts.clone()).await.unwrap();
        assert!(id.starts_with(&format!("{}/", root.display())), "{id}");
        assert_eq!(local.home(&id), id);
        assert!(local.exists(&id).await.unwrap());
        assert!(!local.exists(&format!("{}/missing", root.display())).await.unwrap());

        let key = format!("gsp-{}", hex::encode(rand::random::<[u8; 16]>()));
        let keyed = local.create_as(&key, opts).await.unwrap();
        assert_eq!(local.find_create(&key).await.unwrap().as_deref(), Some(keyed.as_str()));

        local.write_file(&id, "sub/hello.txt", b"hello local\n").await.unwrap();
        assert_eq!(local.read_file(&id, "sub/hello.txt").await.unwrap().as_deref(), Some("hello local\n"));
        assert_eq!(local.read_file(&id, "sub/absent.txt").await.unwrap(), None);

        let r = local.exec(&id, r#"printf '%s:%s' "$HOME" "$(cat sub/hello.txt)""#, 30).await.unwrap();
        assert_eq!(r.exit_code, Some(0));
        assert_eq!(r.stdout, format!("{id}:hello local"));

        // The orchestrator's own environment stays out: only the allowlist and what bash and the prelude set.
        let env = local.exec(&id, "env | cut -d= -f1", 30).await.unwrap();
        let shell = ["PWD", "OLDPWD", "SHLVL", "_", "CODEX_HOME", "NPM_CONFIG_PREFIX"];
        let leaked: Vec<&str> = env.stdout.lines().filter(|k| !LOCAL_ENV.contains(k) && !shell.contains(k)).collect();
        assert!(leaked.is_empty(), "{leaked:?}");
        assert!(env.stdout.lines().any(|k| k == "PATH"));

        // Exit code 255 is a normal command exit on local (ssh-only transport error does not apply).
        let r255 = local.exec(&id, "exit 255", 30).await.unwrap();
        assert_eq!(r255.exit_code, Some(255));

        for sandbox in [&id, &keyed] {
            local.remove(sandbox).await.unwrap();
            assert!(!local.exists(sandbox).await.unwrap());
        }
    }
}

/// `Ssh::public`: the host becomes "the sandbox host" where it stands as a whole name (`user@host`
/// always; the bare host only when it is an address or a domain, so an alias like `ci` never touches
/// `npm ci`), and every sandbox directory only its name (`gespann-…` or `gsp-…`), under any
/// `SANDBOX_ROOT` (`/home/ci/gespann-sandboxes/gespann-acme-shop-x1` → `gespann-acme-shop-x1`).
pub fn public_text(host: &str, text: &str) -> String {
    static DIR: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    // A path that starts a word (not the `//github.com/…` of a URL), up to its last sandbox name:
    // the sandbox (a root named `gespann-sandboxes` comes before it).
    let dir = DIR.get_or_init(|| regex::Regex::new(r#"(^|[\s'"(=:])~?(?:/[A-Za-z0-9._-]+)*/(gespann-[A-Za-z0-9._-]+|gsp-[A-Fa-f0-9]{32})"#).expect("regex"));
    // Directories first: a host name inside a path must not split it before it is shortened.
    let mut out = dir.replace_all(text, "${1}${2}").into_owned();
    let bare = host.rsplit_once('@').map_or(host, |(_, h)| h);
    let named = |h: &str| h.contains('.') || h.contains(':');
    if host.contains('@') || named(host) {
        out = replace_name(&out, host);
    }
    // Also with another user in front (`runner@ci.example.com`).
    if bare != host && named(bare) {
        out = replace_name(&out, bare);
    }
    out
}

/// Replaces every whole occurrence of the host name `h`: not inside a longer name (before it no
/// letter, digit, `.`, `_` or `-`; after it none of those, and a dot only as punctuation).
fn replace_name(text: &str, h: &str) -> String {
    let name = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    let mut out = String::new();
    let mut last = 0;
    for (i, _) in text.match_indices(h) {
        if i < last {
            continue;
        }
        let before = text[..i].chars().next_back();
        let mut after = text[i + h.len()..].chars();
        let next = after.next();
        let whole_before = before.is_none_or(|c| !name(c));
        let whole_after = match next {
            None => true,
            Some('.') => after.next().is_none_or(|c| !c.is_ascii_alphanumeric()),
            Some(c) => !name(c),
        };
        if whole_before && whole_after {
            out.push_str(&text[last..i]);
            out.push_str("the sandbox host");
            last = i + h.len();
        }
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(test)]
mod public_tests {
    use super::public_text;

    const HOST: &str = "ci@192.0.2.1";

    #[test]
    fn job_logs_name_neither_the_host_nor_its_directories() {
        let p = |t: &str| public_text(HOST, t);
        assert_eq!(p("ssh ci@192.0.2.1: Connection refused"), "ssh the sandbox host: Connection refused");
        assert_eq!(p("could not create the sandbox directory on ci@192.0.2.1: disk full"), "could not create the sandbox directory on the sandbox host: disk full");
        assert_eq!(p("created sandbox /home/ci/gespann-sandboxes/gespann-acme-shop-x1 (ssh)"), "created sandbox gespann-acme-shop-x1 (ssh)");
        assert_eq!(p("cd ~/gespann-sandboxes/gespann-acme-shop-x1/repo failed on 192.0.2.1."), "cd gespann-acme-shop-x1/repo failed on the sandbox host.");
        // SANDBOX_ROOT=~, and a root behind a symlink (the directory is the physical path).
        assert_eq!(p("created sandbox /home/ci/gespann-acme-shop-x1 (ssh)"), "created sandbox gespann-acme-shop-x1 (ssh)");
        assert_eq!(p("sandbox directory /mnt/disk2/sbx/gespann-login-7 is gone"), "sandbox directory gespann-login-7 is gone");
        assert_eq!(p("npm ci failed: exit 1"), "npm ci failed: exit 1");
    }

    #[test]
    fn other_text_stays_as_it_is() {
        let p = |t: &str| public_text(HOST, t);
        assert_eq!(p("fetch https://github.com/acme/gespann-core failed"), "fetch https://github.com/acme/gespann-core failed");
        assert_eq!(p("10.192.0.2.15 and 192.0.2.10 are other hosts"), "10.192.0.2.15 and 192.0.2.10 are other hosts");
        // A host alias without a domain: only `user@alias` is replaced, never the word on its own.
        assert_eq!(public_text("gespann@ci", "npm ci failed on gespann@ci"), "npm ci failed on the sandbox host");
        assert_eq!(public_text("ci", "npm ci failed: ssh ci timed out"), "npm ci failed: ssh ci timed out");
        // A domain inside a longer one is another host.
        let d = |t: &str| public_text("ci.example.com", t);
        assert_eq!(d("ssh ci.example.com: refused; mirror ci.example.com.au is up"), "ssh the sandbox host: refused; mirror ci.example.com.au is up");
        assert_eq!(d("runner@ci.example.com: Permission denied (publickey)"), "runner@the sandbox host: Permission denied (publickey)");
        assert_eq!(d("ci.example.com,ci.example.com"), "the sandbox host,the sandbox host");
        assert_eq!(d("sandbox directory /mnt/ci.example.com/sbx/gespann-login-7 is gone"), "sandbox directory gespann-login-7 is gone");
        assert_eq!(p("PATH=/usr/bin:/mnt/disk2/sbx/gespann-login-7/bin"), "PATH=/usr/bin:gespann-login-7/bin");
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::{checked_stop, tracked_exec};
    use std::{fs, process::Command, time::Duration};

    #[test]
    fn ssh_cleanup_terminates_a_service_group_and_checks_the_copy_port() {
        use super::{cleanup_script, SharedCleanup};
        use std::net::TcpListener;
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;

        let dir = tempfile::tempdir().unwrap();
        let canonical = dir.path().canonicalize().unwrap();
        let home = canonical.to_str().unwrap();
        let held = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let run = "123456789abc";
        let work = dir.path().join("gespann/runs").join(run).join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(work.join("state.json"), serde_json::json!({
            "url": format!("http://{}", held.local_addr().unwrap()),
        }).to_string()).unwrap();

        let mut service = Command::new("node")
            .args(["-e", r#"const fs = require('node:fs');
                const server = require('node:net').createServer();
                process.on('SIGTERM', () => {});
                server.listen(0, '127.0.0.1', () => fs.writeFileSync('service-port', String(server.address().port)));"#])
            .current_dir(home).env("HOME", home).process_group(0)
            .stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let ready = dir.path().join("service-port");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let port = loop {
            if let Some(port) = fs::read_to_string(&ready).ok().and_then(|s| s.parse::<u16>().ok()) {
                break Some(port);
            }
            if std::time::Instant::now() >= deadline {
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let cleanup = |phase| Command::new("bash").args(["-c", &cleanup_script(home, Some(run), phase)]).output().unwrap();
        let terminated = cleanup(SharedCleanup::Terminate);
        let stopped = service.try_wait().unwrap().is_some();
        if !stopped {
            service.kill().unwrap();
            service.wait().unwrap();
        }
        assert!(terminated.status.success(), "{}", String::from_utf8_lossy(&terminated.stderr));
        assert!(stopped, "the orphan ignored TERM and the cleanup stopped its process group");
        assert!(fs::read_to_string(dir.path().join(".gespann-cleanup-ports")).unwrap().contains(&format!("tcp:{}", port.unwrap())));
        let occupied = cleanup(SharedCleanup::Verify);
        assert!(!occupied.status.success());
        assert!(String::from_utf8_lossy(&occupied.stderr).contains("is not free"));
        drop(held);
        let released = cleanup(SharedCleanup::Verify);
        assert!(released.status.success(), "{}", String::from_utf8_lossy(&released.stderr));
    }

    #[test]
    fn ssh_stop_requires_confirmation_of_foreground_exit() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let run = |script: &str| Command::new("bash").env("HOME", home).args(["-c", script]).output().unwrap();
        assert_eq!(run(&tracked_exec("exit 42", 1, 30)).status.code(), Some(42));
        assert!(run(&checked_stop(home)).status.success());
        let marker = dir.path().join(".gespann-foreground/2");
        fs::write(&marker, "").unwrap();
        assert!(!run(&checked_stop(home)).status.success());
        assert!(marker.is_file(), "an unknown exit stays recorded for cleanup");
        fs::remove_file(marker).unwrap();
        assert!(run(&checked_stop(home)).status.success());
    }

    #[test]
    fn interrupted_ssh_exec_recovers_after_its_process_ends() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_str().unwrap();
        let run = |script: &str| Command::new("bash").env("HOME", home).args(["-c", script]).output().unwrap();
        let marker = dir.path().join(".gespann-foreground/7");
        let mut wrapper = Command::new("bash").env("HOME", home).args(["-c", &tracked_exec(
            r#"touch "$HOME/ready"; for i in {1..100}; do [ ! -e "$HOME/finish" ] || exit 0; sleep 0.05; done"#, 7, 30,
        )]).spawn().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !dir.path().join("ready").exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(dir.path().join("ready").exists());
        wrapper.kill().unwrap();
        wrapper.wait().unwrap();
        let while_running = run(&checked_stop(home));
        fs::write(dir.path().join("finish"), "").unwrap();
        assert!(!while_running.status.success());
        assert!(marker.is_file(), "the lost wrapper left its marker");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let stop = run(&checked_stop(home));
            if stop.status.success() {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "{}", String::from_utf8_lossy(&stop.stderr));
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!marker.exists());
        assert_eq!(run(&tracked_exec("exit 42", 8, 30)).status.code(), Some(42));
    }

}
