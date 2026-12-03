//! `gespann-orchestrator`: reads the config, opens the database, starts the health endpoint and the
//! queue loop, and drains on SIGTERM or Ctrl-C.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use gespann_orchestrator::config::Config;
use gespann_orchestrator::db::Db;
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::{log, sandbox, worker, Ctx, Locks};
use rand::RngCore;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

fn main() {
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            log("error", &format!("could not start the runtime: {e}"));
            std::process::exit(1);
        }
    };
    let code = rt.block_on(run());
    // Job tasks are gone and leases released; nothing left worth waiting for.
    rt.shutdown_timeout(Duration::from_secs(1));
    std::process::exit(code);
}

async fn run() -> i32 {
    let cfg = match Config::from_env() {
        Ok(cfg) => cfg,
        Err(e) => {
            log("error", &format!("{e:#}"));
            return 1;
        }
    };
    let mut id = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut id);
    let instance = hex::encode(id);
    let shutdown = CancellationToken::new();
    tokio::spawn(signals(shutdown.clone()));

    let health = match TcpListener::bind(("0.0.0.0", cfg.health_port)).await {
        Ok(l) => l,
        Err(e) => {
            log("error", &format!("health endpoint on port {}: {e}", cfg.health_port));
            return 1;
        }
    };
    let ready = Arc::new(OnceLock::new());
    tokio::spawn(serve_health(health, ready.clone()));

    // The UI creates the database; on a fresh instance the orchestrator may come up first.
    let db = loop {
        match Db::open(&cfg.db_path) {
            Ok(db) => break db,
            Err(e) => {
                log("warn", &format!("database {}: {e:#}; trying again in 5 s", cfg.db_path));
                tokio::select! {
                    _ = shutdown.cancelled() => return 0,
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
            }
        }
    };
    let pool = match sandbox::pool::Pool::from_config(&cfg).await {
        Ok(p) if p.is_empty() => {
            log("warn", "no sandbox provider (SANDBOX_PROVIDER, SANDBOX_PROVIDER_BY_USER and SANDBOX_PROVIDER_MACOS are empty): jobs stay queued; only the health endpoint runs");
            shutdown.cancelled().await;
            return 0;
        }
        Ok(p) => p,
        Err(e) => {
            log("error", &format!("sandboxes: {e:#}"));
            return 1;
        }
    };
    let named = pool.named();
    for p in pool.providers() {
        log("info", &format!("sandboxes: {} ({}), parallel jobs: {} ({})", p.sb.kind(), p.serves(named), p.parallel.jobs, p.parallel.why));
    }
    if !pool.serves(sandbox::Platform::Macos) {
        log("info", "no SANDBOX_PROVIDER_MACOS: jobs of macOS projects stay queued");
    }
    if !pool.providers().iter().any(|p| p.default && p.platform == sandbox::Platform::Linux) {
        log("warn", "no SANDBOX_PROVIDER: web projects get Linux sandboxes only for the users in SANDBOX_PROVIDER_BY_USER; the jobs of everyone else's web projects stay queued");
    }
    let ui = Ui::new(&cfg.ui_url, &cfg.session_secret);
    let ctx = Arc::new(Ctx { db, pool, ui, cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let _ = ready.set(ctx.clone());
    log("info", &format!("orchestrator {instance} started"));
    worker::run(ctx, instance, shutdown).await;
    0
}

/// SIGTERM (a deploy) or Ctrl-C: stop.
async fn signals(shutdown: CancellationToken) {
    #[cfg(unix)]
    {
        let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                log("error", &format!("cannot listen for SIGTERM: {e}"));
                let _ = tokio::signal::ctrl_c().await;
                shutdown.cancel();
                return;
            }
        };
        tokio::select! {
            _ = term.recv() => log("info", "SIGTERM: stopping"),
            _ = tokio::signal::ctrl_c() => log("info", "Ctrl-C: stopping"),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        log("info", "Ctrl-C: stopping");
    }
    shutdown.cancel();
}

/// Keep liveness independent of the DB and sandbox providers.
async fn serve_health(l: TcpListener, ready: Arc<OnceLock<Arc<Ctx>>>) {
    loop {
        match l.accept().await {
            Ok((s, _)) => {
                let ready = ready.clone();
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(6), answer_health(s, &ready)).await;
                });
            }
            Err(e) => {
                log("warn", &format!("health endpoint: {e}"));
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn answer_health(mut s: TcpStream, ready: &OnceLock<Arc<Ctx>>) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 8192 {
        let n = s.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let line = String::from_utf8_lossy(&buf);
    let (status, body) = if line.starts_with("GET /healthz ") || line.starts_with("HEAD /healthz ") {
        ("200 OK", "ok".to_string())
    } else if line.starts_with("GET /readyz ") || line.starts_with("HEAD /readyz ") {
        provider_readiness(ready.get().map(Arc::as_ref)).await
    } else {
        ("404 Not Found", "not found".to_string())
    };
    let payload = if line.starts_with("HEAD ") { "" } else { &body };
    let reply = format!("HTTP/1.1 {status}\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}", body.len());
    s.write_all(reply.as_bytes()).await?;
    s.shutdown().await
}

/// Read-only probes with a short deadline. Report provider names here and diagnostics in the log.
async fn provider_readiness(ctx: Option<&Ctx>) -> (&'static str, String) {
    let Some(ctx) = ctx else {
        return ("503 Service Unavailable", "Waiting for the database and sandbox providers. Check the orchestrator log.\n".into());
    };
    let checks = ctx.pool.providers().iter().map(|p| async move {
        let key = p.key();
        match tokio::time::timeout(Duration::from_secs(4), p.sb.probe()).await {
            Ok(Ok(())) => (true, format!("{key}: reachable")),
            Ok(Err(e)) => {
                log("warn", &format!("readiness {key}: {e:#}"));
                (false, format!("{key}: unreachable. Check the orchestrator log."))
            }
            Err(_) => (false, format!("{key}: timed out after 4 seconds")),
        }
    });
    let (mut ok, mut lines) = (true, Vec::new());
    for (reachable, line) in futures::future::join_all(checks).await {
        ok &= reachable;
        lines.push(line);
    }
    if !ctx.cfg.macos.provider.is_empty() && !ctx.pool.serves(sandbox::Platform::Macos) {
        ok = false;
        lines.push("macOS provider could not start. Check the orchestrator log.".into());
    }
    (if ok { "200 OK" } else { "503 Service Unavailable" }, lines.join("\n") + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use gespann_orchestrator::sandbox::docker::Docker;
    use gespann_orchestrator::sandbox::pool::Pool;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn readiness_checks_the_docker_image_even_with_a_fixed_job_limit() {
        assert_eq!(provider_readiness(None).await.0, "503 Service Unavailable");

        let dir = tempfile::tempdir().unwrap();
        let docker = dir.path().join("docker");
        let config = Config {
            max_parallel: Some(1),
            docker: gespann_orchestrator::config::DockerConfig { image: "gespann-test-sandbox".into(), args: vec![], command: vec![], user: "user".into(), home: "/home/user".into() },
            ..Config::default()
        };
        let fake = Docker::with_bin(config.docker.clone(), docker.to_str().unwrap());
        let ctx = Ctx {
            db: Db::memory().unwrap(),
            pool: Pool::single(Arc::new(fake), worker::Parallel { jobs: 1, why: "test limit".into() }),
            ui: Ui::new("http://127.0.0.1:0", "test"),
            cfg: config,
            locks: Locks::default(),
            refresh_backoff: Default::default(),
        };
        std::fs::write(&docker, "#!/bin/sh\ntest \"$1 $2 $6\" = 'image inspect gespann-test-sandbox'\n").unwrap();
        std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(provider_readiness(Some(&ctx)).await, ("200 OK", "linux:docker: reachable\n".into()));

        std::fs::write(&docker, "#!/bin/sh\necho 'No such image' >&2\nexit 1\n").unwrap();
        let (status, body) = provider_readiness(Some(&ctx)).await;
        assert_eq!(status, "503 Service Unavailable");
        assert!(body.contains("linux:docker: unreachable"));
    }
}
