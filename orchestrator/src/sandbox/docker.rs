//! One container per sandbox, from one image. The engine can be
//! local or a CI server (`DOCKER_HOST=ssh://ci@ci.example.com`). Stopping keeps the container's disk.

use std::sync::atomic::AtomicU64;
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use async_trait::async_trait;
use serde_json::Value;

use super::scripts::{lite_screen_script, prelude, q};
use super::shell::{head, sandbox_name, spawn_collect, Ran, ShellSandboxes};
use super::{CommandResult, CreateOpts, ProcessStatus, Sandboxes};
use crate::config::DockerConfig;

// Unknown options take the trusted-code path too. Docker accepts short aliases, attached
// values, and new options over time, so a denylist cannot preserve the isolation contract.
pub fn has_isolated_args(args: &[String]) -> bool {
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (flag, inline) = arg.split_once('=').map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
        match flag {
            "--cpus" | "--memory" | "-m" | "--memory-swap" | "--pids-limit" | "--shm-size" | "--env" | "-e" => {
                if inline.or_else(|| args.next().map(String::as_str)).is_none() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

const ISOLATED_PREFIX: &str = "gsp-isolated-v1-";
const RELAY_HOST_MAPPING: &str = "host.docker.internal:host-gateway";

pub struct Docker {
    o: DockerConfig,
    /// The docker binary; `DOCKER_HOST` and `DOCKER_CONTEXT` in the environment pick the engine.
    bin: String,
    seq: AtomicU64,
    isolated: bool,
    lite: bool,
}

impl Docker {
    pub fn new(o: DockerConfig) -> Docker {
        Docker::with_bin(o, "docker")
    }

    pub fn with_bin(o: DockerConfig, bin: &str) -> Docker {
        let isolated = has_isolated_args(&o.args);
        Docker { o, bin: bin.to_string(), seq: AtomicU64::new(0), isolated, lite: false }
    }

    pub(crate) fn trusted_code(mut self) -> Self {
        self.isolated = false;
        self
    }

    fn accepts(&self, id: &str) -> bool {
        !self.isolated || id.starts_with(ISOLATED_PREFIX)
    }

    async fn remove_network(&self, id: &str) -> Result<()> {
        let result = self.docker(&args(&["network", "rm", id]), None, Duration::from_secs(60)).await?;
        if result.code != Some(0) && !result.err().to_lowercase().contains("not found") {
            bail!("could not remove sandbox network: {}", head(result.err().trim(), 300));
        }
        Ok(())
    }

    pub(super) fn with_lite_checks(mut self, lite: bool) -> Self {
        self.lite = lite;
        self
    }

    async fn remove_container(&self, id: &str) -> Result<()> {
        let r = self.docker(&args(&["rm", "-f", "-v", id]), None, Duration::from_secs(120)).await?;
        if r.code != Some(0) && !r.err().to_lowercase().contains("no such container") {
            bail!("docker rm failed: {}", head(&r.err(), 300));
        }
        Ok(())
    }

    async fn docker(&self, args: &[String], input: Option<&[u8]>, timeout: Duration) -> Result<Ran> {
        spawn_collect(&self.bin, args, input, timeout).await
    }

    async fn must(&self, args: &[String], what: &str, timeout: Duration) -> Result<String> {
        let r = self.docker(args, None, timeout).await?;
        if r.code != Some(0) {
            let err = head(r.err().trim(), 500);
            bail!("docker {what} failed: {}", if err.is_empty() { head(&r.out(), 500) } else { err });
        }
        Ok(r.out().trim().to_string())
    }

    fn user(&self) -> Vec<String> {
        if self.o.user.is_empty() {
            vec![]
        } else {
            vec!["-u".into(), self.o.user.clone()]
        }
    }

    async fn state(&self, id: &str) -> Result<Option<String>> {
        let format = if self.lite {
            "{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}"
        } else {
            "{{.State.Status}}"
        };
        let r = self.docker(&args(&["inspect", "--type", "container", "-f", format, id]), None, Duration::from_secs(120)).await?;
        if r.code == Some(0) {
            return Ok(Some(r.out().trim().to_string()));
        }
        let err = r.err().to_lowercase();
        if err.contains("no such container") || err.contains("no such object") {
            return Ok(None);
        }
        bail!("docker inspect failed: {}", head(r.err().trim(), 300))
    }

    async fn wait_running(&self, id: &str, mut started: bool) -> Result<()> {
        if !self.accepts(id) {
            bail!("this container predates the Docker isolation policy; create a new sandbox");
        }
        let until = Instant::now() + Duration::from_secs(120);
        loop {
            let Some(s) = self.state(id).await? else { bail!("container {id} does not exist") };
            if s == "running" || s == "running healthy" {
                return Ok(());
            }
            if s == "running unhealthy" || (started && matches!(s.as_str(), "exited" | "dead" | "created")) || Instant::now() > until {
                let logs = self.docker(&args(&["logs", "--tail", "20", id]), None, Duration::from_secs(120)).await?;
                let mut detail = logs.out() + &logs.err();
                if s.starts_with("running ") {
                    let probe = "{{range .State.Health.Log}}{{.Output}}{{end}}";
                    if let Ok(output) = self.must(&args(&["inspect", "-f", probe, id]), "inspect health", Duration::from_secs(5)).await {
                        detail.push_str(&output);
                    }
                }
                let tail: Vec<char> = detail.chars().rev().take(500).collect();
                let tail: String = tail.into_iter().rev().collect();
                bail!("container {id} did not become ready ({s}); check its command and Docker logs: {tail}");
            }
            if s == "exited" || s == "created" {
                self.must(&args(&["start", id]), "start", Duration::from_secs(120)).await?;
                started = true;
            } else if s == "paused" {
                self.must(&args(&["unpause", id]), "unpause", Duration::from_secs(120)).await?;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    async fn inspect_allocation(&self, kind: &str, name: &str) -> Result<Option<Value>> {
        let r = self.docker(&args(&["inspect", "--type", kind, "--format", "{{json .}}", name]), None, Duration::from_secs(60)).await?;
        if r.code == Some(0) {
            return Ok(Some(serde_json::from_str(&r.out()).context("invalid Docker inspect response")?));
        }
        let err = r.err().to_lowercase();
        if err.contains("no such object") || err.contains("no such container") || err.contains("no such network") || (kind == "network" && err.trim_end().ends_with(&format!("network {} not found", name.to_ascii_lowercase()))) {
            return Ok(None);
        }
        bail!("docker inspect {kind} failed: {}", head(r.err().trim(), 300))
    }

    /// Either resource may survive an interrupted create. Check both before reuse or removal.
    async fn allocation(&self, name: &str, key: &str) -> Result<(Option<String>, Option<String>)> {
        let container = self.inspect_allocation("container", name).await?;
        let network = if name.starts_with(ISOLATED_PREFIX) {
            self.inspect_allocation("network", name).await?
        } else {
            None
        };
        let container_id = if let Some(c) = container.as_ref() {
            ensure!(c["Name"].as_str().and_then(|n| n.strip_prefix('/')) == Some(name)
                && c["Config"]["Labels"]["gespann"] == "1"
                && c["Config"]["Labels"]["gespann_create"] == key, "container {name} does not belong to this sandbox allocation");
            Some(inspected_id(c)?)
        } else {
            None
        };
        let network_id = if let Some(n) = network.as_ref() {
            ensure!(n["Name"] == name && n["Driver"] == "bridge" && n["Scope"] == "local"
                && n["Labels"]["gespann"] == "1" && n["Labels"]["gespann_create"] == key,
                "network {name} does not belong to this sandbox allocation");
            ensure!(n["Containers"].as_object().is_none_or(|members|
                members.keys().all(|id| Some(id) == container_id.as_ref())),
                "network {name} has unrelated containers attached");
            Some(inspected_id(n)?)
        } else {
            None
        };
        if let Some(c) = container.as_ref().filter(|_| name.starts_with(ISOLATED_PREFIX)) {
            let mode = c["HostConfig"]["NetworkMode"].as_str();
            let networks = c["NetworkSettings"]["Networks"].as_object();
            ensure!(network_id.is_some() && (mode == Some(name) || mode == network_id.as_deref())
                && networks.is_some_and(|nets| nets.len() == 1 && nets.get(name).is_some_and(|net|
                    net["NetworkID"].as_str().is_some_and(|id| id.is_empty() || Some(id) == network_id.as_deref())))
                && c["HostConfig"]["Privileged"] == false,
                "container {name} does not use its isolated sandbox network");
        }
        Ok((container_id, network_id))
    }

    fn allocation_name(&self, key: &str) -> String {
        if self.isolated { format!("{ISOLATED_PREFIX}{key}") } else { key.to_owned() }
    }

    async fn create_container(&self, name: &str, opts: CreateOpts, key: Option<&str>, network_id: Option<String>) -> Result<String> {
        let mut labels: Vec<(String, String)> = vec![("gespann".into(), "1".into())];
        for (k, v) in opts.labels {
            match labels.iter_mut().find(|(lk, _)| *lk == k) {
                Some(l) => l.1 = v,
                None => labels.push((k, v)),
            }
        }
        if let Some(key) = key {
            labels.retain(|(k, _)| k != "gespann" && k != "gespann_create");
            labels.extend([("gespann".into(), "1".into()), ("gespann_create".into(), key.into())]);
        }
        let mut a = args(&["run", "-d", "--init", "--name", name]);
        for (k, v) in labels {
            a.push("--label".into());
            a.push(format!("{k}={v}"));
        }
        if self.isolated {
            let network = match network_id {
                Some(id) => id,
                None => {
                    let mut create = args(&["network", "create", "--driver", "bridge", "--label", "gespann=1"]);
                    if let Some(key) = key {
                        create.extend(["--label".into(), format!("gespann_create={key}")]);
                    }
                    create.push(name.to_owned());
                    let id = self.must(&create, "network create", Duration::from_secs(60)).await?;
                    if key.is_some() { id } else { name.to_owned() }
                }
            };
            a.extend(args(&["--network", &network, "--memory", "8g", "--pids-limit", "1024"]));
        }
        // How the sandbox reaches the worker's model relay on Linux engines too (`relay_host`). Not with
        // an operator's own network mode, which may not take host mappings.
        let own_network = self.o.args.iter().any(|a| a == "--net" || a == "--network" || a.starts_with("--net=") || a.starts_with("--network="));
        if !self.lite && !own_network {
            a.extend(args(&["--add-host", RELAY_HOST_MAPPING]));
        }
        a.extend(self.o.args.iter().cloned());
        a.push(self.o.image.clone());
        a.extend(self.o.command.iter().cloned());
        // Images pull on first use, which can take minutes.
        if let Err(e) = self.must(&a, "run", Duration::from_secs(30 * 60)).await {
            // A keyed create can be resumed or swept even if Docker ran the command before it timed out.
            if self.isolated && key.is_none() {
                let _ = self.remove_network(name).await;
            }
            return Err(e);
        }
        if let Err(e) = self.setup(name).await {
            let _ = self.remove(name).await;
            return Err(e);
        }
        Ok(name.to_owned())
    }

    /// Gives the container's user the home directory.
    async fn setup(&self, name: &str) -> Result<()> {
        self.wait_running(name, true).await?;
        let mut a = vec!["exec".to_string()];
        a.extend(self.user());
        a.extend(args(&[name, "sh", "-c", "id -u; id -g"]));
        let ids = self.must(&a, "exec", Duration::from_secs(120)).await?;
        let mut it = ids.split('\n');
        let (uid, gid) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        let h = q(&self.o.home);
        let script = format!("mkdir -p {h} && chown {uid}:{gid} {h}");
        self.must(&args(&["exec", "-u", "0", name, "sh", "-c", &script]), "exec", Duration::from_secs(120)).await?;
        Ok(())
    }
}

fn inspected_id(value: &Value) -> Result<String> {
    value["Id"].as_str()
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .context("invalid Docker resource ID")
}

fn args(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

#[async_trait]
impl ShellSandboxes for Docker {
    async fn shell(&self, id: &str, script: &str, input: Option<&[u8]>, timeout: Duration) -> Result<Ran> {
        if !self.accepts(id) {
            bail!("this container predates the Docker isolation policy; create a new sandbox");
        }
        let mut a = vec!["exec".to_string(), "-i".into()];
        a.extend(self.user());
        a.extend(args(&["-w", &self.o.home, id, "bash", "-c", &format!("{}\n{script}", prelude(&self.o.home))]));
        let r = self.docker(&a, input, timeout).await?;
        // The engine's own failures (container gone or stopped, daemon unreachable) are errors, not exit codes.
        let err = r.err();
        let engine = err.lines().any(|l| ["Error response from daemon", "Cannot connect to the Docker daemon", "error during connect"].iter().any(|p| l.starts_with(p)));
        if r.code != Some(0) && engine {
            bail!("docker exec: {}", head(err.trim(), 300));
        }
        Ok(r)
    }

    fn seq(&self) -> &AtomicU64 {
        &self.seq
    }
}

#[async_trait]
impl Sandboxes for Docker {
    fn kind(&self) -> &str {
        "docker"
    }

    async fn create(&self, opts: CreateOpts) -> Result<String> {
        let name = if self.isolated {
            sandbox_name(&format!("{ISOLATED_PREFIX}{}", opts.name))
        } else {
            sandbox_name(&opts.name)
        };
        self.create_container(&name, opts, None, None).await
    }

    fn recoverable_creates(&self) -> bool {
        true
    }

    async fn create_as(&self, key: &str, opts: CreateOpts) -> Result<String> {
        super::check_create_key(key)?;
        let name = self.allocation_name(key);
        let (container, network) = self.allocation(&name, key).await?;
        if container.is_some() {
            self.setup(&name).await?;
            return Ok(name);
        }
        self.create_container(&name, opts, Some(key), network).await
    }

    async fn find_create(&self, key: &str) -> Result<Option<String>> {
        super::check_create_key(key)?;
        let name = self.allocation_name(key);
        let (container, network) = self.allocation(&name, key).await?;
        Ok((container.is_some() || network.is_some()).then_some(name))
    }

    async fn exists(&self, id: &str) -> Result<bool> {
        Ok(self.accepts(id) && self.state(id).await?.is_some())
    }

    fn home(&self, _id: &str) -> String {
        self.o.home.clone()
    }

    async fn relay_host(&self, id: &str) -> Result<Option<String>> {
        if self.lite {
            // Lite's worker and its sandboxes share Docker's default bridge: the worker's own address there.
            let sock = std::net::UdpSocket::bind("0.0.0.0:0")?;
            sock.connect("192.0.2.1:9")?;
            return Ok(Some(sock.local_addr()?.ip().to_string()));
        }
        // host.docker.internal is the worker's host only on an engine on this machine, and only in a
        // container created with that mapping (older ones get the credential as before).
        let endpoint = self.must(&args(&["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]), "context inspect", Duration::from_secs(30)).await?;
        if !(endpoint.starts_with("unix://") || endpoint.starts_with("npipe://")) {
            return Ok(None);
        }
        let Some(c) = self.inspect_allocation("container", id).await? else { return Ok(None) };
        let mapped = c["HostConfig"]["ExtraHosts"].as_array().is_some_and(|hosts| hosts.iter().any(|h| h == RELAY_HOST_MAPPING));
        Ok(mapped.then(|| "host.docker.internal".to_owned()))
    }

    async fn matches_image(&self, id: &str) -> Result<bool> {
        if !self.lite || !self.o.image.starts_with("sha256:") {
            return Ok(true);
        }
        let actual = self.must(&args(&["inspect", "--type", "container", "-f", "{{.Image}}", id]), "inspect image", Duration::from_secs(120)).await?;
        Ok(actual == self.o.image)
    }

    async fn ensure_running(&self, id: &str) -> Result<()> {
        self.wait_running(id, false).await?;
        if self.lite {
            let screen = self.shell(id, &lite_screen_script(&self.o.home), None, Duration::from_secs(15)).await?;
            if screen.code != Some(0) {
                bail!("could not configure the Lite display: {}", head(screen.err().trim(), 400));
            }
        }
        Ok(())
    }

    async fn keep_alive(&self, _id: &str) -> Result<()> {
        Ok(())
    }

    async fn stop(&self, id: &str) -> Result<()> {
        self.must(&args(&["stop", "-t", "10", id]), "stop", Duration::from_secs(120)).await?;
        Ok(())
    }

    async fn remove(&self, id: &str) -> Result<()> {
        let key = id.strip_prefix(ISOLATED_PREFIX).unwrap_or(id);
        if super::check_create_key(key).is_ok() {
            let (container, network) = self.allocation(id, key).await?;
            if let Some(container) = container {
                self.remove_container(&container).await?;
            }
            if let Some(network) = network {
                self.remove_network(&network).await?;
            }
            return Ok(());
        }
        self.remove_container(id).await?;
        if id.starts_with(ISOLATED_PREFIX) {
            self.remove_network(id).await?;
        }
        Ok(())
    }

    async fn exec(&self, id: &str, command: &str, timeout_secs: u64) -> Result<CommandResult> {
        ShellSandboxes::exec(self, id, command, timeout_secs).await
    }

    async fn start(&self, id: &str, command: &str) -> Result<u64> {
        ShellSandboxes::start(self, id, command).await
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
        self.must(&args(&["version", "--format", "{{.Server.Version}}"]), "version", Duration::from_secs(60)).await?;
        Ok(())
    }

    /// The engine's machine, which a remote `DOCKER_HOST` makes the CI server.
    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        let info = self.must(&args(&["info", "--format", "{{.NCPU}} {{.MemTotal}}"]), "info", Duration::from_secs(60)).await?;
        let mut it = info.split_whitespace();
        let cpus = it.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let bytes = it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        Ok(Some((cpus, bytes / 1024f64.powi(3))))
    }

    async fn start_recording(&self, id: &str, file: &str) -> Result<()> {
        ShellSandboxes::start_recording(self, id, file).await
    }

    async fn stop_recording(&self, id: &str) -> Result<()> {
        ShellSandboxes::stop_recording(self, id).await
    }
}

#[cfg(test)]
mod lite_screen_tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires Docker and a local image with bash, Xvfb, xdpyinfo and ffmpeg"]
    async fn lite_captures_the_large_desktop_and_restores_the_default() -> Result<()> {
        let image = std::env::var("GESPANN_X11_TEST_IMAGE").context("set GESPANN_X11_TEST_IMAGE to the viewport proof image")?;
        let docker = Docker::new(DockerConfig {
            image,
            args: args(&["--network", "none", "-e", "DISPLAY=:99"]),
            command: args(&["Xvfb", ":99", "-screen", "0", "1440x900x24", "-nolisten", "tcp"]),
            home: "/tmp".into(),
            ..Default::default()
        }).with_lite_checks(true);
        let sandbox: &dyn Sandboxes = &docker;
        let id = sandbox.create(CreateOpts {
            name: "gespann-vr-lite-screen".into(),
            purpose: crate::sandbox::Purpose::Project,
            labels: vec![],
            ttl_seconds: None,
        }).await?;
        let result = async {
            let ready = sandbox.exec(&id, "for i in {1..50}; do xdpyinfo >/dev/null 2>&1 && exit 0; sleep .05; done; exit 1", 5).await?;
            ensure!(ready.exit_code == Some(0), "Xvfb did not start: {:?}", ready);
            let capture = r#"ffmpeg -nostdin -v error -f x11grab -i "$DISPLAY" -frames:v 1 -threads 1 -y /tmp/proof.png && ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of 'csv=p=0:s=x' /tmp/proof.png"#;
            let size = crate::verify::screen_for(&crate::verify::viewports_of("desktop-l")).unwrap();
            let mirror = crate::verify::screen_for(&crate::verify::viewports_of("phone-s,desktop-l")).unwrap();
            let runs = [
                (None, "1440x900"),
                (Some(size.as_str()), "1940x1200"),
                (Some(size.as_str()), "1940x1200"),
                (Some(mirror.as_str()), "2363x1352"),
                (None, "1440x900"),
            ];
            for (requested, expected) in runs {
                if let Some(requested) = requested {
                    sandbox.write_file(&id, "/tmp/.gespann-screen", format!("{requested}\n").as_bytes()).await?;
                } else {
                    sandbox.exec(&id, "rm -f /tmp/.gespann-screen", 5).await?;
                }
                let start = Instant::now();
                sandbox.ensure_running(&id).await?;
                let elapsed = start.elapsed();
                let frame = sandbox.exec(&id, capture, 10).await?;
                ensure!(frame.exit_code == Some(0), "capture failed: {:?}", frame);
                let actual = frame.stdout.trim();
                eprintln!("requested {requested:?}, captured {actual}, display ready in {} ms", elapsed.as_millis());
                ensure!(actual == expected, "expected captured frame {expected}, got {actual}");
            }
            Ok(())
        }.await;
        let removed = sandbox.remove(&id).await;
        result.and(removed)
    }
}
