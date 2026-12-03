//! `gespann-orchestrator`: reads the config, opens the database, starts the health endpoint and the
//! queue loop, and drains on SIGTERM or Ctrl-C.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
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

    let health_host = if cfg.production { "0.0.0.0" } else { "127.0.0.1" };
    let health = match TcpListener::bind((health_host, cfg.health_port)).await {
        Ok(l) => l,
        Err(e) => {
            log("error", &format!("health endpoint on port {}: {e}", cfg.health_port));
            return 1;
        }
    };
    let ready = Arc::new(AtomicBool::new(false));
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
    let pool = sandbox::pool::Pool::from_config(&cfg);
    if pool.is_empty() {
        log("warn", "no sandbox provider configured: jobs stay queued; only the health endpoint runs");
        shutdown.cancelled().await;
        return 0;
    }
    if !pool.serves(sandbox::Platform::Macos) {
        log("info", "no SANDBOX_PROVIDER_MACOS: jobs of macOS projects stay queued");
    }
    if pool.index_for(None, sandbox::Platform::Linux).is_none() {
        log("warn", "no default Linux sandbox provider: jobs from owners without an eligible Linux provider stay queued");
    }
    // The model relay listens only where sandboxes use it; without it, credentials go into sandboxes as before.
    let local_docker = cfg.sandbox_provider == "docker" || cfg.sandbox_provider_by_user.iter().any(|(_, provider)| provider == "docker");
    let mut cfg = cfg;
    if cfg.model_relay_port != 0 && (local_docker || cfg.model_relay_url.is_some()) {
        let port = cfg.model_relay_port;
        match (TcpListener::bind(("0.0.0.0", port)).await, gespann_orchestrator::model_relay::router(db.clone(), cfg.session_secret.clone())) {
            (Ok(listener), Ok(router)) => {
                log("info", &format!("model relay on port {port}"));
                tokio::spawn(async move {
                    if let Err(e) = axum::serve(listener, router).await {
                        log("error", &format!("model relay stopped: {e}"));
                    }
                });
            }
            (Err(e), _) => {
                log("error", &format!("could not start the model relay on port {port} ({e}); API keys go into sandboxes"));
                cfg.model_relay_port = 0;
            }
            (_, Err(e)) => {
                log("error", &format!("could not start the model relay ({e:#}); API keys go into sandboxes"));
                cfg.model_relay_port = 0;
            }
        }
    } else {
        cfg.model_relay_port = 0;
    }
    let ui = Ui::new(&cfg.ui_url, &cfg.session_secret);
    let ctx = Arc::new(Ctx { db, pool, ui, cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    log("info", &format!("orchestrator {instance} started"));
    match worker::run_with_readiness(ctx, instance, shutdown, ready).await {
        Ok(()) => 0,
        Err(e) => {
            log("error", &format!("orchestrator: {e:#}"));
            1
        }
    }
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

/// Liveness is independent of DB access and provider startup. Readiness requires a working queue.
async fn serve_health(l: TcpListener, ready: Arc<AtomicBool>) {
    loop {
        match l.accept().await {
            Ok((s, _)) => {
                let ready = ready.clone();
                tokio::spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(5), answer_health(s, &ready)).await;
                });
            }
            Err(e) => {
                log("warn", &format!("health endpoint: {e}"));
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn answer_health(mut s: TcpStream, ready: &AtomicBool) -> std::io::Result<()> {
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
    let mut request = line.split_ascii_whitespace();
    let method = request.next();
    let (status, body) = match method.zip(request.next()) {
        Some(("GET" | "HEAD", "/healthz")) => ("200 OK", "ok"),
        Some(("GET" | "HEAD", "/readyz")) if ready.load(Ordering::Relaxed) => ("200 OK", "ready"),
        Some(("GET" | "HEAD", "/readyz")) => ("503 Service Unavailable", "waiting for the queue and a sandbox provider"),
        _ => ("404 Not Found", "not found"),
    };
    let response_body = if method == Some("HEAD") { "" } else { body };
    let reply = format!("HTTP/1.1 {status}\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response_body}", body.len());
    s.write_all(reply.as_bytes()).await?;
    s.shutdown().await
}


#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn liveness_does_not_require_queue_readiness() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ready = Arc::new(AtomicBool::new(false));
        tokio::spawn(serve_health(listener, ready.clone()));
        for (path, status, available) in [("/healthz", "200", false), ("/readyz", "503", false), ("/readyz", "200", true)] {
            ready.store(available, Ordering::Relaxed);
            let mut socket = TcpStream::connect(addr).await.unwrap();
            socket.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).await.unwrap();
            assert!(response.starts_with(&format!("HTTP/1.1 {status}")), "{response}");
        }
    }
}
