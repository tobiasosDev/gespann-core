//! The model relay against a stand-in provider API, agent steps on it in a sandbox on this machine (a
//! home folder: no Docker needed), and (`--ignored`, run by CI's orchestrator job when it can) the
//! in-container proof: the four API-key paths in a real Docker sandbox, where a process the recipe started
//! looks for the key. That proof needs a Docker engine and a route from its containers to the relay on this
//! machine; without them it says "relay proof: skipped: …" and why, and every test above still runs.
use super::*;
use crate::{
    config::{Config, DockerConfig},
    db::{now, text, Db},
    journal::Journal,
    model_relay::{self, Finished, Grant, RelayFault},
    sandbox::{
        docker::Docker,
        pool::Pool,
        scripts::prelude,
        shell::{spawn_collect, Ran},
        CommandResult, CreateOpts, ProcessStatus, Purpose, Sandboxes,
    },
    ui::Ui,
    worker::Parallel,
    Ctx,
};
use axum::{
    body::Body,
    extract::Request,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};

const SECRET: &str = "local relay test session secret";
const STREAM: &str = "data: {\"type\":\"response.created\"}\n\ndata: [DONE]\n\n";

fn fixture_key(tag: &str) -> String {
    format!("GESPANN_FIXTURE_{tag}_{:016x}", rand::random::<u64>())
}

async fn serve(router: Router) -> Result<u16> {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = socket.local_addr()?.port();
    tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    Ok(port)
}

/// A listener that drops every connection while `on` is false: the relay as seen from a sandbox when its
/// listener is gone.
struct Switch {
    inner: TcpListener,
    on: Arc<AtomicBool>,
}

impl axum::serve::Listener for Switch {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            if let Ok((socket, addr)) = self.inner.accept().await {
                if self.on.load(Ordering::SeqCst) {
                    return (socket, addr);
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.inner.local_addr()
    }
}

/// The provider APIs: `/ok/…` answers with a stream for a known key, `/echo/…` refuses and repeats the key
/// it got, `/redirect/…` sends the caller to another server, `/broken/…` stops mid-stream, `/leak/…`
/// answers with the key in a header and split across the stream's chunks, `/gzip/…` refuses compressed,
/// `/slow/…` refuses and then trickles its answer, `/huge/…` answers with more than any key information.
struct Upstream {
    port: u16,
    stolen: Arc<AtomicUsize>,
}

async fn upstream(keys: Vec<String>) -> Result<Upstream> {
    let stolen = Arc::new(AtomicUsize::new(0));
    let counter = stolen.clone();
    let thief = serve(Router::new().fallback(any(move || {
        counter.fetch_add(1, Ordering::SeqCst);
        async { "stolen" }
    })))
    .await?;
    let api = Router::new().fallback(any(move |request: Request| {
        let keys = keys.clone();
        async move {
            let headers = request.headers();
            let bearer = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
            let auth = bearer.or_else(|| headers.get("x-api-key").and_then(|v| v.to_str().ok())).unwrap_or("").to_owned();
            let path = request.uri().path().to_owned();
            let body = axum::body::to_bytes(request.into_body(), usize::MAX).await.unwrap_or_default();
            if path.starts_with("/echo/") {
                return (StatusCode::UNAUTHORIZED, format!("{{\"error\":\"Incorrect API key provided: {auth}\"}}")).into_response();
            }
            if path.starts_with("/gzip/") {
                return Response::builder().status(StatusCode::UNAUTHORIZED).header(header::CONTENT_ENCODING, "gzip").body(Body::from(format!("not really gzip: {auth}"))).unwrap();
            }
            if path.starts_with("/slow/") {
                let chunks = futures::stream::unfold(0, |n| async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(format!("{n} "))), n + 1))
                });
                return Response::builder().status(StatusCode::SERVICE_UNAVAILABLE).body(Body::from_stream(chunks)).unwrap();
            }
            if path.starts_with("/redirect/") {
                return Response::builder().status(StatusCode::FOUND).header(header::LOCATION, format!("http://127.0.0.1:{thief}/steal")).body(Body::empty()).unwrap();
            }
            if !keys.contains(&auth) {
                return (StatusCode::UNAUTHORIZED, "{\"error\":\"invalid key\"}").into_response();
            }
            if &body[..] == b"trickle" {
                // An answer that keeps coming, a little at a time.
                let chunks = futures::stream::unfold(0, |n| async move {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(format!("data: {{\"n\":{n}}}\n\n"))), n + 1))
                });
                return Response::builder().header(header::CONTENT_TYPE, "text/event-stream").body(Body::from_stream(chunks)).unwrap();
            }
            if path.starts_with("/huge/") {
                return ([(header::CONTENT_TYPE, "application/json")], format!("{{\"name\":\"{}\"}}", "x".repeat(200_000))).into_response();
            }
            if path.starts_with("/leak/") {
                let (a, b) = auth.split_at(auth.len() / 2);
                let chunks = futures::stream::iter([format!("data: {{\"echo\":\"{a}"), format!("{b}\"}}\n\n"), "data: [DONE]\n\n".to_owned()].map(|c| Ok::<_, std::io::Error>(axum::body::Bytes::from(c))));
                return Response::builder().header(header::CONTENT_TYPE, "text/event-stream").header("x-request-id", auth.clone()).body(Body::from_stream(chunks)).unwrap();
            }
            if path.starts_with("/broken/") {
                let first = futures::stream::iter([Ok(axum::body::Bytes::from_static(b"data: partial\n\n"))]);
                let cut = futures::stream::once(async {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    Err(std::io::Error::other("cut"))
                });
                let chunks = futures::StreamExt::chain(first, cut);
                return Response::builder().header(header::CONTENT_TYPE, "text/event-stream").body(Body::from_stream(chunks)).unwrap();
            }
            ([(header::CONTENT_TYPE, "text/event-stream")], STREAM).into_response()
        }
    }));
    Ok(Upstream { port: serve(api).await?, stolen })
}

struct Fixture {
    db: Db,
    job: i64,
    other_job: i64,
    up: Upstream,
    relay: u16,
    /// The relay accepts connections while this is on.
    relay_on: Arc<AtomicBool>,
    /// The stored secret of each relayed provider.
    keys: Vec<(&'static str, String)>,
}

async fn fixture() -> Result<Fixture> {
    let keys: Vec<(&'static str, String)> = ["endpoint", "openrouter", "claude", "grok"].into_iter().map(|p| (p, fixture_key(p))).collect();
    let up = upstream(keys.iter().map(|(_, k)| k.clone()).collect()).await?;
    let db = Db::memory()?;
    let relay_on = Arc::new(AtomicBool::new(true));
    let listener = Switch { inner: TcpListener::bind(("127.0.0.1", 0)).await?, on: relay_on.clone() };
    let relay = axum::serve::Listener::local_addr(&listener)?.port();
    let router = model_relay::router(db.clone(), &Config { session_secret: SECRET.into(), ..Default::default() })?;
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    db.with(|c| c.execute("insert into users (github_id, login, created) values (1, 'tester', ?)", [now()]))?;
    db.with(|c| c.execute("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 1, 'test/project', 1, 'main', ?)", [now()]))?;
    let key = |p: &str| text(crate::codex::seal(SECRET, &keys.iter().find(|(n, _)| *n == p).unwrap().1));
    db.set_codex(1, &[("openrouter_key", key("openrouter")), ("claude_key", key("claude")), ("grok_key", key("grok")), ("copilot_key", key("grok"))])?;
    let job = db.enqueue(1, "setup", None)?;
    db.claim_job(job, "worker")?;
    let other_job = db.enqueue(1, "suggest", None)?;
    db.claim_job(other_job, "worker")?;
    Ok(Fixture { db, job, other_job, up, relay, relay_on, keys })
}

impl Fixture {
    fn key(&self, provider: &str) -> &str {
        &self.keys.iter().find(|(n, _)| *n == provider).unwrap().1
    }

    /// The operator's relay configuration: `MODEL_RELAY_URL` (`relay_url`, every sandbox kind), or the
    /// worker's port for Docker sandboxes on this machine (`docker_host`), or none (`relay_port` 0).
    fn ctx(&self, sb: Arc<dyn Sandboxes>, relay_url: Option<String>, relay_port: u16, docker_host: Option<&str>) -> Ctx {
        let cfg = Config {
            model_relay_url: relay_url,
            model_relay_port: relay_port,
            model_relay_docker_host: docker_host.map(str::to_owned),
            codex_api: Some(CodexApi { base_url: format!("http://127.0.0.1:{}/ok", self.up.port), key: Some(self.key("endpoint").into()), model: None }),
            session_secret: SECRET.into(),
            ..Default::default()
        };
        Ctx { db: self.db.clone(), pool: Pool::single(sb, Parallel { jobs: 1, why: "test".into() }), cfg, ui: Ui::new("http://localhost:1", SECRET), locks: Default::default(), refresh_backoff: Default::default() }
    }

    fn relay_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.relay)
    }

    fn relayed(&self) -> Ctx {
        self.ctx(docker(), Some(self.relay_url()), 3741, None)
    }

    /// Sends a grant's calls to the stand-in API under `prefix`, as an operator's endpoint would be its own.
    fn upstream(&self, job: i64, step: &str, prefix: &str) -> Result<()> {
        let to = format!("http://127.0.0.1:{}/{prefix}", self.up.port);
        self.db.with(|c| c.execute("update model_grants set upstream = ?1 where job = ?2 and step = ?3", rusqlite::params![to, job, step]))?;
        Ok(())
    }
}

fn docker() -> Arc<Docker> {
    Arc::new(Docker::new(DockerConfig { image: "node:24".into(), command: vec!["sleep".into(), "infinity".into()], home: "/home/test".into(), ..Default::default() }))
}

fn agent(provider: Provider) -> Agent {
    Agent { provider, model: Some("fixture/model".into()), context: None, auth: false }
}

async fn grant(ctx: &Ctx, j: &Journal, step: &str, agent: Agent) -> Result<Option<Grant>> {
    let kind = ctx.pool.get(0).expect("one provider").sb.relay_kind().to_owned();
    model_relay::grant(ctx, j, step, &format!("{step}.process"), 1, &kind, &agent, Duration::from_secs(60)).await
}

async fn post(url: &str, token: &str, claude: bool) -> Result<reqwest::Response> {
    let call = crate::http().no_proxy().build()?.post(url).header("content-type", "application/json").body("{}");
    Ok(if claude { call.header("x-api-key", token) } else { call.bearer_auth(token) }.send().await?)
}

#[tokio::test]
async fn a_run_token_reaches_only_its_providers_model_routes_while_its_step_runs() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    let grant = grant(&ctx, &j, "a1.signin", agent(Provider::Codex)).await?.expect("relayed");
    let (url, token) = (grant.url.clone(), grant.token.clone());
    assert!(url.ends_with(&format!("/model/{}/endpoint/a1.signin", f.job)), "{url}");
    assert!(token.starts_with("gsp-run-") && !token.contains(f.key("endpoint")));

    // Useless at the provider itself.
    assert_eq!(post(&format!("http://127.0.0.1:{}/ok/responses", f.up.port), &token, false).await?.status(), 401);
    // Through the relay: the provider's stream, untouched.
    let r = post(&format!("{url}/responses"), &token, false).await?;
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "text/event-stream");
    assert_eq!(r.text().await?, STREAM);

    // Another job, provider or step; a made-up token or none.
    let path = |job: i64, provider: &str, step: &str| format!("http://127.0.0.1:{}/model/{job}/{provider}/{step}/responses", f.relay);
    for other in [path(f.other_job, "endpoint", "a1.signin"), path(9999, "endpoint", "a1.signin"), path(f.job, "openrouter", "a1.signin"), path(f.job, "endpoint", "a2.signin")] {
        assert_eq!(post(&other, &token, false).await?.status(), 401, "{other}");
    }
    assert_eq!(post(&format!("{url}/responses"), &format!("gsp-run-{}", "0".repeat(64)), false).await?.status(), 401);
    assert_eq!(crate::http().build()?.post(format!("{url}/responses")).body("{}").send().await?.status(), 401);
    // Another host, or a route outside the provider's model API.
    for other in [format!("{url}/other.example/responses"), format!("{url}/..%2F..%2Fsteal"), format!("{url}/v1/messages"), format!("{url}/files"), format!("{url}/responses?api-version=1")] {
        assert_eq!(post(&other, &token, false).await?.status(), 404, "{other}");
    }
    assert_eq!(crate::http().build()?.get(format!("{url}/responses")).bearer_auth(&token).send().await?.status(), 404);

    // What the relay adds to a call on loopback, over 25 paired calls.
    let (mut direct, mut relayed) = (Vec::new(), Vec::new());
    for _ in 0..25 {
        for (endpoint, key, times) in [(format!("http://127.0.0.1:{}/ok/responses", f.up.port), f.key("endpoint"), &mut direct), (format!("{url}/responses"), token.as_str(), &mut relayed)] {
            let start = std::time::Instant::now();
            let r = post(&endpoint, key, false).await?;
            assert_eq!(r.text().await?, STREAM);
            times.push(start.elapsed().as_micros());
        }
    }
    direct.sort();
    relayed.sort();
    println!("model relay over 25 paired loopback calls: median direct {} µs, relayed {} µs", direct[12], relayed[12]);
    assert!(relayed[12] < direct[12] + 50_000, "the relay adds at most 50 ms per call");

    // The step's process ended: refused at once, before the worker revokes the grant.
    ctx.db.step_put(f.job, "a1.signin.process", "{}")?;
    assert_eq!(post(&format!("{url}/responses"), &token, false).await?.status(), 401);
    ctx.db.with(|c| c.execute("delete from job_steps where job_id = ?1 and key = 'a1.signin.process'", [f.job]))?;
    assert_eq!(post(&format!("{url}/responses"), &token, false).await?.status(), 200);
    // Past its hard limit.
    ctx.db.with(|c| c.execute("update model_grants set expires = unixepoch() - 1 where job = ?1", [f.job]))?;
    assert_eq!(post(&format!("{url}/responses"), &token, false).await?.status(), 401);
    ctx.db.with(|c| c.execute("update model_grants set expires = unixepoch() + 60 where job = ?1", [f.job]))?;
    // Revoked when the step ends, and the credential is gone from the database.
    assert_eq!(grant.finish()?, Finished::default());
    assert_eq!(post(&format!("{url}/responses"), &token, false).await?.status(), 401);
    let left: String = ctx.db.with(|c| c.query_row("select credential || sealed_token from model_grants where job = ?1", [f.job], |r| r.get(0)))?;
    assert_eq!(left, "");
    Ok(())
}

#[tokio::test]
async fn the_relay_keeps_the_key_out_of_answers_and_follows_no_redirect() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    let claude = grant(&ctx, &j, "s.claude", agent(Provider::Claude)).await?.expect("relayed");
    f.upstream(f.job, "s.claude", "ok")?;
    // Claude Code sends its key as x-api-key; a bearer token next to it (a sign-in on the machine) is ignored.
    let call = crate::http().build()?.post(format!("{}/v1/messages?beta=true", claude.url)).header("x-api-key", &claude.token);
    let r = call.bearer_auth("sk-ant-oat01-GESPANN_FIXTURE_other").body("{}").send().await?;
    assert_eq!(r.text().await?, STREAM);

    // The provider's own refusal reaches the client with its status, without the key it repeated.
    f.upstream(f.job, "s.claude", "echo")?;
    let r = post(&format!("{}/v1/messages", claude.url), &claude.token, true).await?;
    assert_eq!(r.status(), 401);
    let body = r.text().await?;
    assert!(body.contains("[redacted]") && !body.contains(f.key("claude")), "{body}");
    // A compressed refusal is not passed on: the relay cannot read it.
    f.upstream(f.job, "s.claude", "gzip")?;
    let r = post(&format!("{}/v1/messages", claude.url), &claude.token, true).await?;
    assert_eq!(r.status(), 401);
    assert!(r.headers().get("content-encoding").is_none());
    let body = r.text().await?;
    assert!(body.contains("compressed") && !body.contains(f.key("claude")), "{body}");
    // A successful answer with the key in a header and split across its chunks.
    f.upstream(f.job, "s.claude", "leak")?;
    let r = post(&format!("{}/v1/messages", claude.url), &claude.token, true).await?;
    assert_eq!(r.status(), 200);
    assert!(r.headers().get("x-request-id").is_none(), "a header with the key in it stays behind");
    let body = r.text().await?;
    assert_eq!(body, "data: {\"echo\":\"[redacted]\"}\n\ndata: [DONE]\n\n");
    assert_eq!(claude.finish()?, Finished::default(), "a provider's answer is no relay fault");

    // A redirect is not followed: nothing reaches the other host, and the step could not test.
    let grok = grant(&ctx, &j, "s.grok", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.grok", "redirect")?;
    assert_eq!(post(&format!("{}/chat/completions", grok.url), &grok.token, false).await?.status(), 502);
    assert_eq!(f.up.stolen.load(Ordering::SeqCst), 0);
    let fault = grok.finish()?.fault.expect("a relay fault");
    assert!(fault.to_string().starts_with("Could not test: ") && fault.0.contains("redirect"), "{fault}");

    // A stream that breaks off: could not test, with the reason.
    let openrouter = grant(&ctx, &j, "s.or", agent(Provider::Openrouter)).await?.expect("relayed");
    f.upstream(f.job, "s.or", "broken")?;
    let r = post(&format!("{}/responses", openrouter.url), &openrouter.token, false).await?;
    assert_eq!(r.status(), 200, "the stream had started");
    assert!(r.text().await.is_err(), "the client sees the stream break off");
    let broken = openrouter.finish()?;
    let fault = broken.transport_fault.expect("a transport fault");
    assert!(fault.contains("stopped before it was complete"), "{fault}");

    // Larger than any model call: refused before it reaches the provider.
    let big = grant(&ctx, &j, "s.big", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.big", "ok")?;
    let chunks = futures::stream::iter((0..65).map(|_| Ok::<_, std::io::Error>(vec![0u8; 1024 * 1024])));
    if let Ok(r) = crate::http().build()?.post(format!("{}/responses", big.url)).bearer_auth(&big.token).body(reqwest::Body::wrap_stream(chunks)).send().await {
        assert_eq!(r.status(), 413);
    }
    assert_eq!(big.finish()?, Finished::default(), "an oversized request is the caller's, no relay fault");
    Ok(())
}

#[tokio::test]
async fn answers_the_relay_reads_itself_are_bounded_and_end_with_the_step() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    // Key information larger than any: refused, not read whole.
    let grok = grant(&ctx, &j, "s.meta", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.meta", "huge")?;
    let r = crate::http().build()?.get(format!("{}/api-key", grok.url)).bearer_auth(&grok.token).send().await?;
    assert_eq!(r.status(), 502);
    assert!(grok.finish()?.transport_fault.is_some_and(|f| f.contains("unreadable key information")));
    // An error answer that never ends: cut off once the step ends, not after minutes of trickle.
    let slow = grant(&ctx, &j, "s.slow", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.slow", "slow")?;
    let (url, token) = (format!("{}/responses", slow.url), slow.token.clone());
    let call = tokio::spawn(async move { post(&url, &token, false).await });
    tokio::time::sleep(Duration::from_millis(800)).await;
    slow.finish()?;
    let r = tokio::time::timeout(Duration::from_secs(10), call).await.expect("the relay ends the read with the step")??;
    assert_eq!(r.status(), 503, "the provider's status");
    assert!(r.text().await?.contains("outlived its step"));
    Ok(())
}

#[tokio::test]
async fn a_finished_steps_outcome_survives_the_next_grant() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    let first = grant(&ctx, &j, "s1", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s1", "redirect")?;
    assert_eq!(post(&format!("{}/chat/completions", first.url), &first.token, false).await?.status(), 502);
    assert!(first.finish()?.fault.is_some());
    // Another step's grant sweeps old grants: the finished one keeps its fault for a takeover to read.
    grant(&ctx, &j, "s2", agent(Provider::Grok)).await?.expect("relayed");
    let fault: Option<String> = ctx.db.with(|c| c.query_row("select fault from model_grants where job = ?1 and step = 's1'", [f.job], |r| r.get(0)))?;
    assert!(fault.is_some_and(|f| f.contains("redirect")));
    // A model call the relay started and never settled (its process died under it) is reported.
    let cut = grant(&ctx, &j, "s3", agent(Provider::Grok)).await?.expect("relayed");
    ctx.db.with(|c| c.execute("update model_grants set calls = 1 where job = ?1 and step = 's3'", [f.job]))?;
    assert!(cut.finish()?.interrupted);
    // A call that ran to its end is settled.
    let whole = grant(&ctx, &j, "s4", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s4", "ok")?;
    assert_eq!(post(&format!("{}/responses", whole.url), &whole.token, false).await?.text().await?, STREAM);
    assert_eq!(whole.finish()?, Finished::default());
    Ok(())
}

#[tokio::test]
async fn whether_a_step_is_relayed_is_the_operators_configuration_alone() -> Result<()> {
    let f = fixture().await?;
    let on = f.relayed();
    let j = Journal::new(on.db.clone(), f.job);
    // Credentials the relay cannot carry go in as before: a sign-in, a Copilot token, a Claude subscription
    // token, Codex on ChatGPT.
    assert!(grant(&on, &j, "s1", Agent { auth: true, ..agent(Provider::Grok) }).await?.is_none());
    assert!(grant(&on, &j, "s2", agent(Provider::Copilot)).await?.is_none());
    let mut chatgpt = f.relayed();
    chatgpt.cfg.codex_api = None;
    assert!(grant(&chatgpt, &j, "s4", agent(Provider::Codex)).await?.is_none());
    // No relay configured, or none for this sandbox kind: as before.
    assert!(grant(&f.ctx(docker(), None, 0, None), &j, "s5", agent(Provider::Grok)).await?.is_none());
    let local = f.ctx(Arc::new(HomeBox::new()?), None, 3741, Some("172.17.0.1"));
    assert!(grant(&local, &j, "s5b", agent(Provider::Grok)).await?.is_none(), "the worker's port serves only Docker sandboxes");
    let docker_on = f.ctx(docker(), None, 3741, Some("172.17.0.1"));
    let g = grant(&docker_on, &j, "s5c", agent(Provider::Grok)).await?.expect("Docker sandboxes on the worker's port");
    assert!(g.url.starts_with("http://172.17.0.1:3741/model/"), "{}", g.url);
    // A configured relay that is down is no reason to hand over the key: the step gets its grant, and the
    // sandbox's own check stops it (agent steps below).
    let closed = TcpListener::bind(("127.0.0.1", 0)).await?.local_addr()?.port();
    let down = f.ctx(docker(), Some(format!("http://127.0.0.1:{closed}")), 3741, None);
    assert!(grant(&down, &j, "s6", agent(Provider::Grok)).await?.is_some());
    // A missing key stops the step as without the relay, rather than leave the choice to a later read.
    on.db.with(|c| c.execute("update users set grok_key = null where id = 1", []))?;
    let missing = grant(&on, &j, "s9", agent(Provider::Grok)).await.err().expect("refused");
    assert!(!model_relay::is_fault(&missing) && format!("{missing:#}").to_lowercase().contains("key"), "{missing:#}");
    // A step an older worker started with the key keeps it after a takeover (it is in already).
    on.db.step_put(f.job, "s7.key", "true")?;
    assert!(grant(&on, &j, "s7", agent(Provider::Grok)).await?.is_none());
    // A step that started on the relay stays there; with the relay turned off since, it could not test.
    on.db.with(|c| c.execute("update users set grok_key = ?1 where id = 1", [text(crate::codex::seal(SECRET, f.key("grok")))]))?;
    assert!(grant(&on, &j, "s8", agent(Provider::Grok)).await?.is_some());
    let err = grant(&f.ctx(docker(), None, 0, None), &j, "s8", agent(Provider::Grok)).await.err().expect("refused");
    assert!(model_relay::is_fault(&err), "{err:#}");
    Ok(())
}

#[test]
fn the_relay_listens_only_where_its_sandboxes_reach_it() {
    use std::net::{IpAddr, Ipv4Addr};
    let gateway: IpAddr = Ipv4Addr::new(172, 17, 0, 1).into();
    let cfg = |url: bool, containerized: bool, lite: bool| Config { model_relay_url: url.then(|| "https://relay.example".into()), containerized, lite, ..Default::default() };
    assert_eq!(model_relay::bind_for(&cfg(false, false, false), Some(gateway)), gateway, "Linux Docker: the bridge gateway, not every interface");
    assert_eq!(model_relay::bind_for(&cfg(false, false, false), Some(Ipv4Addr::LOCALHOST.into())), IpAddr::from(Ipv4Addr::LOCALHOST), "Docker Desktop and OrbStack");
    assert_eq!(model_relay::bind_for(&cfg(true, false, false), None), IpAddr::from(Ipv4Addr::LOCALHOST), "behind a proxy on this machine");
    assert_eq!(model_relay::bind_for(&cfg(false, true, true), Some(gateway)), gateway, "Lite: its own bridge address");
    assert_eq!(model_relay::bind_for(&cfg(true, true, false), None), IpAddr::from(Ipv4Addr::UNSPECIFIED), "a container's own network");
    let explicit = Config { model_relay_bind: Some(Ipv4Addr::new(10, 0, 0, 5).into()), ..cfg(true, true, false) };
    assert_eq!(model_relay::bind_for(&explicit, Some(gateway)), IpAddr::from(Ipv4Addr::new(10, 0, 0, 5)));
}

#[tokio::test]
async fn a_relay_that_cannot_serve_its_sandboxes_stops_the_worker_at_start() -> Result<()> {
    let db = Db::memory()?;
    // Only a port, and no Docker sandboxes it could serve.
    let mut cfg = Config { model_relay_port: 3741, sandbox_provider: "ssh".into(), ..Default::default() };
    let err = model_relay::start(&mut cfg, db.clone()).await.expect_err("refused");
    assert!(format!("{err:#}").contains("MODEL_RELAY_PORT=0"), "{err:#}");
    // Its port taken: an error, not a worker that hands out keys.
    let taken = TcpListener::bind(("127.0.0.1", 0)).await?;
    let mut cfg = Config { model_relay_port: taken.local_addr()?.port(), model_relay_url: Some("https://relay.example".into()), ..Default::default() };
    let err = model_relay::start(&mut cfg, db).await.expect_err("refused");
    assert!(format!("{err:#}").contains("could not listen on 127.0.0.1"), "{err:#}");
    Ok(())
}

#[test]
fn relay_faults_read_as_could_not_test() {
    let fault = RelayFault("the relay could not connect to the model API at api.x.ai.".into());
    assert_eq!(fault.to_string(), "Could not test: the relay could not connect to the model API at api.x.ai.");
}

/// A sandbox in a folder on this machine: its scripts run with bash there, its home is the folder.
struct HomeBox {
    home: String,
    seq: AtomicU64,
    /// The worker cannot ask the sandbox whether it reaches the relay: its check fails to run.
    probe_fails: AtomicBool,
    /// The provider starts the next process and then loses its acknowledgement.
    ack_lost: AtomicBool,
    /// Writes fail after the file was created, as a write cut off partway.
    fail_writes: AtomicBool,
    /// env.sh cannot be read: nothing is written.
    fail_reads: AtomicBool,
}

impl HomeBox {
    fn new() -> Result<HomeBox> {
        let root = std::env::var("GESPANN_TEST_TMP").unwrap_or_else(|_| std::env::temp_dir().display().to_string());
        let home = format!("{root}/gespann-relay-home-{:016x}", rand::random::<u64>());
        std::fs::create_dir_all(format!("{home}/repo"))?;
        std::fs::create_dir_all(format!("{home}/.npm-global/bin"))?;
        Ok(HomeBox { home, seq: AtomicU64::new(0), probe_fails: AtomicBool::new(false), ack_lost: AtomicBool::new(false), fail_writes: AtomicBool::new(false), fail_reads: AtomicBool::new(false) })
    }

    /// Every file under the home that holds `secret`.
    fn holding(&self, secret: &str) -> Vec<String> {
        fn walk(dir: &std::path::Path, secret: &str, found: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, secret, found);
                } else if std::fs::read(&p).is_ok_and(|b| b.windows(secret.len()).any(|w| w == secret.as_bytes())) {
                    found.push(p.display().to_string());
                }
            }
        }
        let mut found = Vec::new();
        walk(std::path::Path::new(&self.home), secret, &mut found);
        found
    }
}

impl Drop for HomeBox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

#[async_trait::async_trait]
impl crate::sandbox::shell::ShellSandboxes for HomeBox {
    async fn shell(&self, _id: &str, script: &str, input: Option<&[u8]>, timeout: Duration) -> Result<Ran> {
        spawn_collect("bash", &["-c".to_owned(), format!("{}\n{script}", prelude(&self.home))], input, timeout).await
    }

    fn seq(&self) -> &AtomicU64 {
        &self.seq
    }
}

#[async_trait::async_trait]
impl Sandboxes for HomeBox {
    fn kind(&self) -> &str {
        "home"
    }
    async fn create(&self, _opts: CreateOpts) -> Result<String> {
        Ok("home".into())
    }
    async fn exists(&self, _id: &str) -> Result<bool> {
        Ok(true)
    }
    fn home(&self, _id: &str) -> String {
        self.home.clone()
    }
    async fn ensure_running(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn keep_alive(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn stop(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn remove(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn exec(&self, id: &str, command: &str, timeout_secs: u64) -> Result<CommandResult> {
        if self.probe_fails.load(Ordering::SeqCst) && command.contains("/model/healthz") {
            anyhow::bail!("the sandbox provider did not answer");
        }
        crate::sandbox::shell::ShellSandboxes::exec(self, id, command, timeout_secs).await
    }
    async fn start(&self, id: &str, command: &str) -> Result<u64> {
        crate::sandbox::shell::ShellSandboxes::start(self, id, command).await
    }
    fn recoverable_process_starts(&self) -> bool {
        true
    }
    async fn start_as(&self, id: &str, handle: u64, command: &str) -> Result<u64> {
        let pid = crate::sandbox::shell::ShellSandboxes::start_as(self, id, handle, command).await?;
        if self.ack_lost.swap(false, Ordering::SeqCst) {
            // The process took its credential file; then the answer got lost.
            let file = format!("{}/{}", self.home, crate::codex::AGENT_KEY_FILE);
            for _ in 0..200 {
                if !std::path::Path::new(&file).exists() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            anyhow::bail!("the sandbox provider did not answer");
        }
        Ok(pid)
    }
    async fn status(&self, id: &str, pid: u64, tail_bytes: usize) -> Result<ProcessStatus> {
        crate::sandbox::shell::ShellSandboxes::status(self, id, pid, tail_bytes).await
    }
    async fn kill(&self, id: &str, pid: u64) -> Result<()> {
        crate::sandbox::shell::ShellSandboxes::kill(self, id, pid).await
    }
    async fn read_file(&self, id: &str, path: &str) -> Result<Option<String>> {
        if self.fail_reads.load(Ordering::SeqCst) {
            anyhow::bail!("the connection to the sandbox broke off");
        }
        crate::sandbox::shell::ShellSandboxes::read_file(self, id, path).await
    }
    async fn write_file(&self, id: &str, path: &str, content: &[u8]) -> Result<()> {
        if self.fail_writes.load(Ordering::SeqCst) {
            anyhow::bail!("the connection to the sandbox broke off");
        }
        crate::sandbox::shell::ShellSandboxes::write_file(self, id, path, content).await
    }
    async fn download(&self, id: &str, path: &str) -> Result<Vec<u8>> {
        crate::sandbox::shell::ShellSandboxes::download(self, id, path).await
    }
    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        Ok(None)
    }
    async fn start_recording(&self, _id: &str, _file: &str) -> Result<()> {
        Ok(())
    }
    async fn stop_recording(&self, _id: &str) -> Result<()> {
        Ok(())
    }
}

/// `gespann agent grok` as a tester that makes the model calls `plan` lists, each on a new connection:
/// `call` (must succeed), `stop` (the relay's listener goes away), `fail` (the agent fails on its own),
/// `ghost` (the relay counts a model call it never settles, as one a worker that died was carrying),
/// `hang` (the agent waits until its time runs out), `cut` (it drops a model call's answer midway and fails),
/// `drop` (it drops a model call's answer midway and goes on).
const PLANNED_AGENT: &str = r#"#!/usr/bin/env node
const fs = require('fs'), http = require('http');
const args = process.argv.slice(2), file = args[args.indexOf('--key-file') + 1];
const token = fs.readFileSync(file, 'utf8').trim(); fs.unlinkSync(file);
const plan = JSON.parse(fs.readFileSync(`${process.env.HOME}/plan.json`, 'utf8'));
const get = (url, opts = {}) => new Promise((ok, no) => {
  const r = http.request(url, { agent: false, ...opts }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => ok([res.statusCode, b])); res.on('error', no); });
  r.on('error', no); r.end(opts.body ?? '');
});
(async () => {
  for (const step of plan.steps) {
    if (step === 'stop') { await get(plan.stop); continue; }
    if (step === 'fail') process.exit(1);
    if (step === 'ghost') { await get(plan.ghost); continue; }
    if (step === 'hang') await new Promise(() => setInterval(() => {}, 1000));
    if (step === 'cut' || step === 'drop') {
      await new Promise((ok) => {
        const r = http.request(`${process.env.GROK_XAI_API_BASE_URL}/responses`, { method: 'POST', agent: false, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
          res.once('data', () => { r.destroy(); setTimeout(ok, 500); });
        });
        r.on('error', () => {}); r.end('trickle');
      });
      if (step === 'drop') continue;
      process.exit(1);
    }
    const [status, body] = await get(`${process.env.GROK_XAI_API_BASE_URL}/responses`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
    if (status !== 200 || !body.includes('[DONE]')) process.exit(3);
  }
  fs.writeFileSync(`${process.env.HOME}/last`, 'the tester finished');
})().catch((e) => { console.log(String(e)); process.exit(4); });
"#;

/// A tester step on the relay in a `HomeBox`, with `steps` as its plan.
struct PlannedStep {
    f: Fixture,
    sb: Arc<HomeBox>,
    ctx: Ctx,
}

impl PlannedStep {
    async fn new() -> Result<PlannedStep> {
        let f = fixture().await?;
        let sb = Arc::new(HomeBox::new()?);
        std::fs::write(format!("{}/.npm-global/bin/gespann", sb.home), PLANNED_AGENT)?;
        std::fs::set_permissions(format!("{}/.npm-global/bin/gespann", sb.home), std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        let ctx = f.ctx(sb.clone(), Some(f.relay_url()), 3741, None);
        Ok(PlannedStep { f, sb, ctx })
    }

    /// Runs the step `signin` with this plan; the stand-in API serves its grant.
    async fn run(&self, signin: &str, steps: &[&str]) -> Result<LongResult> {
        self.run_for(signin, steps, Duration::from_secs(60)).await
    }

    /// `run` with the step's time limit `limit`.
    async fn run_for(&self, signin: &str, steps: &[&str], limit: Duration) -> Result<LongResult> {
        self.run_as(&self.ctx, &agent(Provider::Grok), signin, steps, limit).await
    }

    /// `run_for` on a worker configured as `ctx` (a takeover by a worker whose relay configuration differs).
    async fn run_on(&self, ctx: &Ctx, signin: &str, steps: &[&str], limit: Duration) -> Result<LongResult> {
        self.run_as(ctx, &agent(Provider::Grok), signin, steps, limit).await
    }

    /// `run_for` on the worker `ctx` (its relay configuration) with the tester `who`.
    async fn run_as(&self, ctx: &Ctx, who: &Agent, signin: &str, steps: &[&str], limit: Duration) -> Result<LongResult> {
        let on = self.f.relay_on.clone();
        let stop = serve(Router::new().fallback(any(move || {
            on.store(false, Ordering::SeqCst);
            async { "stopped" }
        })))
        .await?;
        let (db, job, step) = (self.f.db.clone(), self.f.job, signin.to_owned());
        let ghost = serve(Router::new().fallback(any(move || {
            let _ = db.with(|c| c.execute("update model_grants set calls = calls + 1 where job = ?1 and step = ?2", rusqlite::params![job, step]));
            async { "counted" }
        })))
        .await?;
        let plan = serde_json::json!({ "steps": steps, "stop": format!("http://127.0.0.1:{stop}/"), "ghost": format!("http://127.0.0.1:{ghost}/") });
        std::fs::write(format!("{}/plan.json", self.sb.home), plan.to_string())?;
        let job = self.f.db.job(self.f.job)?.expect("job");
        let cx = Cx { ctx, jr: Journal::new(ctx.db.clone(), job.id).with_poll(Duration::from_millis(50)), job: &job, sb: self.sb.clone(), interval: Default::default(), stops: Default::default(), confirmed: Default::default(), late: Default::default() };
        let b = sbx(&cx, Slot { sandbox_id: "home".into(), ..Default::default() });
        let launch = format!("{signin}.agent");
        // The grant points at the stand-in API before the step's first call.
        let db = self.f.db.clone();
        let (job_id, port, step) = (job.id, self.f.up.port, signin.to_owned());
        let point = tokio::spawn(async move {
            for _ in 0..200 {
                if db.with(|c| c.execute("update model_grants set upstream = ?1 where job = ?2 and step = ?3", rusqlite::params![format!("http://127.0.0.1:{port}/ok"), job_id, step])).unwrap_or(0) > 0 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        let home = self.sb.home.clone();
        let wait = Long { timeout: limit, cancelled: &|| false, on_tick: None, done: None };
        let files = [format!("{home}/prompt"), format!("{home}/last"), format!("{home}/agent.log")];
        let r = agent_step(&cx, &b, 1, who, signin, &launch, [&files[0], &files[1], &files[2]], "medium", wait).await;
        point.abort();
        r
    }
}

#[tokio::test]
async fn a_relayed_step_that_works_is_the_agents_own_result() -> Result<()> {
    let s = PlannedStep::new().await?;
    let r = s.run("ok.signin", &["call", "call"]).await?;
    assert_eq!(r.exit_code, Some(0), "{}", r.tail);
    // A call whose answer the agent dropped and made again: it got what it needed.
    let r = s.run("retried.signin", &["call", "drop", "call"]).await?;
    assert_eq!(r.exit_code, Some(0), "{}", r.tail);
    assert!(s.sb.holding(s.f.key("grok")).is_empty(), "the key never went into the sandbox");
    Ok(())
}

#[tokio::test]
async fn a_tester_that_ran_out_of_time_after_a_dropped_answer_is_could_not_test() -> Result<()> {
    let s = PlannedStep::new().await?;
    // The answer broke off on the way and the agent ran out of time: the relay reaches the sandbox again at
    // the end, which says nothing about the turn the agent missed.
    let err = s.run_for("drop.signin", &["call", "drop", "hang"], Duration::from_secs(3)).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("broke off"), "{err:#}");
    Ok(())
}

#[tokio::test]
async fn a_relay_check_the_worker_could_not_run_is_could_not_test() -> Result<()> {
    let s = PlannedStep::new().await?;
    // The step started (its start check is in the journal); the check at its end fails to run at all.
    s.f.db.step_put(s.f.job, "probe.signin.relay-ready", "null")?;
    s.sb.probe_fails.store(true, Ordering::SeqCst);
    let err = s.run_for("probe.signin", &["call", "hang"], Duration::from_secs(3)).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err), "an unknown end is not the agent's own result: {err:#}");
    Ok(())
}

#[tokio::test]
async fn a_compaction_cut_off_under_the_step_is_known() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    let g = grant(&ctx, &j, "compact", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "compact", "ok")?;
    // A compaction whose answer the client stops reading midway.
    let r = crate::http().no_proxy().build()?.post(format!("{}/responses/compact", g.url)).bearer_auth(&g.token).body("trickle").send().await?;
    let mut chunks = r.bytes_stream();
    assert!(futures::StreamExt::next(&mut chunks).await.is_some());
    drop(chunks);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(g.finish()?.unfinished, "compaction is model work: one cut off is reported");
    Ok(())
}

#[tokio::test]
async fn a_relay_the_sandbox_cannot_reach_at_the_start_never_hands_it_the_key() -> Result<()> {
    let s = PlannedStep::new().await?;
    s.f.relay_on.store(false, Ordering::SeqCst);
    let err = s.run("down.signin", &["call"]).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("could not reach the model relay"), "{err:#}");
    assert!(s.sb.holding(s.f.key("grok")).is_empty(), "the key never went into the sandbox");
    assert!(!s.f.db.with(|c| c.query_row("select exists(select 1 from job_steps where key = 'down.signin.key')", [], |r| r.get::<_, bool>(0)))?, "no credential was written");
    Ok(())
}

#[tokio::test]
async fn a_relay_lost_before_the_first_call_is_could_not_test() -> Result<()> {
    let s = PlannedStep::new().await?;
    let err = s.run("first.signin", &["stop", "call"]).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("lost the model relay"), "{err:#}");
    Ok(())
}

#[tokio::test]
async fn a_relay_lost_after_a_turn_is_could_not_test_also_on_a_takeover() -> Result<()> {
    let s = PlannedStep::new().await?;
    let err = s.run("later.signin", &["call", "stop", "call"]).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("lost the model relay"), "{err:#}");
    // Another step's grant (which sweeps old grants), then a takeover replays the step: still no result.
    s.f.relay_on.store(true, Ordering::SeqCst);
    s.run("next.signin", &["call"]).await?;
    let again = s.run("later.signin", &["call"]).await.expect_err("the same outcome");
    assert!(model_relay::is_fault(&again), "{again:#}");
    Ok(())
}

/// A process the recipe started: reads every file under the homes and temporary folders and every
/// process's environment and command line, again and again, until `stop` exists. It gets the secret
/// reversed in a file it deletes, so the secret is in no file or command line of its own.
const SCANNER: &str = r#"
const fs = require('fs'), path = require('path');
const [, , source, stop, out] = process.argv;
const secret = fs.readFileSync(source, 'utf8').split('').reverse().join('');
fs.unlinkSync(source);
const found = new Set();
const look = (f) => { try { if (fs.readFileSync(f).includes(secret)) found.add(f); } catch {} };
const walk = (d, depth) => {
  let entries; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(d, e.name);
    if (e.isDirectory() && depth < 8) walk(p, depth + 1); else if (e.isFile()) look(p);
  }
};
const round = () => {
  for (const d of ['/home', '/root', '/tmp', '/var/tmp', '/run']) walk(d, 0);
  for (const p of fs.readdirSync('/proc')) if (/^\d+$/.test(p)) for (const f of ['environ', 'cmdline']) look(`/proc/${p}/${f}`);
  if (JSON.stringify(process.env).includes(secret)) found.add('own environment');
};
(async () => {
  let rounds = 0;
  while (!fs.existsSync(stop)) { round(); rounds++; await new Promise((r) => setTimeout(r, 50)); }
  round();
  fs.writeFileSync(out, JSON.stringify({ rounds: rounds + 1, found: [...found] }));
})();
"#;

/// Codex and `gespann agent` as the sandbox runs them: each takes the credential it was given the way the
/// real one does, keeps it in its agent's environment for a while, and calls the base address it was given.
const CLI: &str = r#"#!/usr/bin/env node
const fs = require('fs'), { spawnSync } = require('child_process');
const args = process.argv.slice(2);
let token, base, route = 'responses', headers, env = process.env;
if (require('path').basename(process.argv[1]) === 'gespann') {
  const kind = args[1], file = args[args.indexOf('--key-file') + 1];
  token = fs.readFileSync(file, 'utf8').trim(); fs.unlinkSync(file);
  base = kind === 'claude' ? process.env.ANTHROPIC_BASE_URL : process.env.GROK_XAI_API_BASE_URL;
  if (kind === 'claude') { route = 'v1/messages'; headers = { 'x-api-key': token }; }
  env = { ...process.env, [kind === 'claude' ? 'ANTHROPIC_API_KEY' : 'XAI_API_KEY']: token };
} else {
  token = process.env.OPENROUTER_API_KEY || process.env.GESPANN_CODEX_KEY;
  base = [...args.join(' ').matchAll(/base_url="?([^",} ]+)/g)].pop()?.[1];
}
spawnSync('sleep', ['2'], { env });
if (!token.startsWith('gsp-run-')) process.exit(0);
fs.writeFileSync(`${process.env.HOME}/relay-token`, token);
fetch(`${base}/${route}`, { method: 'POST', headers: { ...(headers ?? { authorization: `Bearer ${token}` }), 'content-type': 'application/json' }, body: '{}' })
  .then(async (r) => process.exit(r.ok && (await r.text()).includes('[DONE]') ? 0 : 3), () => process.exit(4));
"#;

/// Binds the relay where the worker would for Docker sandboxes on this machine: `GESPANN_RELAY_TEST_PORT`
/// (CI uses the relay's own port, which a firewall rule can allow) or any free one. Waits while another
/// build on the same machine holds the port.
async fn docker_relay(db: Db, bind: std::net::IpAddr) -> Result<u16> {
    let port: u16 = std::env::var("GESPANN_RELAY_TEST_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(0);
    let until = std::time::Instant::now() + Duration::from_secs(300);
    let listener = loop {
        match TcpListener::bind((bind, port)).await {
            Ok(l) => break l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && std::time::Instant::now() < until => tokio::time::sleep(Duration::from_secs(2)).await,
            Err(e) => anyhow::bail!("relay proof: could not listen on {bind}:{port} ({e}), where the worker would for this engine"),
        }
    };
    let port = listener.local_addr()?.port();
    let router = model_relay::router(db, &Config { session_secret: SECRET.into(), ..Default::default() })?;
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Ok(port)
}

/// One line on why a sandbox did not reach the relay: each hop as the worker and the sandbox see it, and
/// what the error means. CI shows it as the job's annotation.
async fn diagnose(sb: &Docker, id: &str, route: &crate::sandbox::RelayRoute, port: u16, error: &str) -> String {
    let engine = spawn_collect("docker", &["info".to_owned(), "--format".to_owned(), "{{.OperatingSystem}}, Docker {{.ServerVersion}}, {{json .SecurityOptions}}".to_owned()], None, Duration::from_secs(30))
        .await
        .map(|r| r.out().trim().to_owned())
        .unwrap_or_default();
    let inside = sb
        .exec(id, &format!("echo \"sandbox $(hostname -i 2>/dev/null | tr ' ' ',') via $(ip route 2>/dev/null | awk '/default/ {{print $3}}' || true)\"; node -e {} {} {}", crate::sandbox::scripts::q("require('net').connect({host:process.argv[1],port:+process.argv[2],timeout:4000}).on('connect',function(){console.log('tcp connect ok');process.exit(0)}).on('timeout',function(){console.log('tcp connect timed out');process.exit(1)}).on('error',function(e){console.log('tcp '+e.code);process.exit(1)})"), crate::sandbox::scripts::q(&route.host), port), 30)
        .await
        .map(|r| r.stdout.trim().replace('\n', "; "))
        .unwrap_or_else(|e| format!("sandbox exec failed: {e:#}"));
    let containerized = std::path::Path::new("/.dockerenv").exists() || std::path::Path::new("/run/.containerenv").exists();
    let hint = if error.contains("ECONNREFUSED") || inside.contains("ECONNREFUSED") {
        "nothing accepts at that address on the sandbox's side: this test runs outside the engine's network namespace (rootless Docker, or a CI agent in a container)".to_owned()
    } else if ["ETIMEDOUT", "Timeout", "timed out", "EHOSTUNREACH"].iter().any(|t| error.contains(t) || inside.contains(t)) {
        format!(
            "no answer from {}:{port} within the timeout: possibly a host firewall (INPUT) dropping the sandbox bridge's packets, which a timeout alone does not prove. Check the agent's network namespace, the bridge and the INPUT rules first; if it is the firewall, allow only that bridge's interface and subnet to {} port {port} (docs/self-host.md#turning-it-on)",
            route.bind, route.bind
        )
    } else {
        "see the sandbox's view above".to_owned()
    };
    format!(
        "relay proof: {error} | relay listens on {}:{port}, sandboxes use {}:{port} | engine: {engine} | test in a container: {containerized} | {inside} | {hint}",
        route.bind, route.host
    )
}

/// Says that the in-container proof did not run here, and why. CI shows the line in the job's output and
/// as a warning on the build. `GESPANN_RELAY_PROOF_REQUIRED=1` makes it a failure instead.
fn proof_skipped(why: &str) -> Result<()> {
    let line = format!("relay proof: skipped: no container-to-host route ({why})");
    println!("{line}");
    anyhow::ensure!(std::env::var("GESPANN_RELAY_PROOF_REQUIRED").as_deref() != Ok("1"), "{line}, and GESPANN_RELAY_PROOF_REQUIRED=1");
    Ok(())
}

/// None when a container on this engine opens a TCP connection to the relay at `host:port`, otherwise what
/// it saw.
async fn container_reaches(sb: &Docker, id: &str, host: &str, port: u16) -> Result<Option<String>> {
    let connect = "require('net').connect({host:process.argv[1],port:+process.argv[2],timeout:4000}).on('connect',function(){process.exit(0)}).on('timeout',function(){console.log('tcp connect timed out');process.exit(1)}).on('error',function(e){console.log('tcp '+e.code);process.exit(1)})";
    let r = sb.exec(id, &format!("node -e {} {} {port}", crate::sandbox::scripts::q(connect), crate::sandbox::scripts::q(host)), 30).await?;
    Ok((r.exit_code != Some(0)).then(|| r.stdout.trim().to_owned()))
}

#[tokio::test]
#[ignore = "the in-container proof: needs a Docker engine whose containers reach this machine, and the node:24 image"]
async fn docker_api_keys_stay_out_of_the_sandbox_on_the_relay() -> Result<()> {
    let sb = docker();
    let f = fixture().await?;
    // An engine to start a sandbox on.
    let engine = spawn_collect("docker", &["info".to_owned(), "--format".to_owned(), "{{.ServerVersion}}".to_owned()], None, Duration::from_secs(30)).await;
    match &engine {
        Ok(r) if r.code == Some(0) => {}
        Ok(r) => return proof_skipped(&format!("no Docker engine answers: {}", r.err().trim().chars().take(200).collect::<String>())),
        Err(e) => return proof_skipped(&format!("no Docker engine answers: {e:#}")),
    }
    // The route and listener the worker itself would use on this engine (model_relay::start).
    let route = match sb.relay_route().await {
        Ok(Some(route)) => route,
        Ok(None) => return proof_skipped("the engine offers no route to this machine"),
        Err(e) => return proof_skipped(&format!("the worker would not start its relay on this engine: {e:#}")),
    };
    let port = docker_relay(f.db.clone(), model_relay::bind_for(&Config::default(), Some(route.bind))).await?;
    println!("relay proof: relay on {}:{port}, sandboxes use {}:{port}", route.bind, route.host);
    let id = sb.create(CreateOpts { name: format!("gespann-relay-test-{:016x}", rand::random::<u64>()), purpose: Purpose::Project, labels: vec![], ttl_seconds: Some(600) }).await?;
    // A container that cannot open a connection to the relay at all: the route is missing on this machine
    // (a host firewall, an agent inside a container), not something the relay got wrong.
    match container_reaches(&sb, &id, &route.host, port).await {
        Ok(None) => {}
        Ok(Some(saw)) => {
            let why = diagnose(&sb, &id, &route, port, &saw).await;
            sb.remove(&id).await?;
            return proof_skipped(why.trim_start_matches("relay proof: "));
        }
        Err(e) => {
            sb.remove(&id).await?;
            return Err(e.context("relay proof: could not run the connection check in the sandbox"));
        }
    }
    let check = async {
        let setup = sb.exec(&id, "mkdir -p ~/repo ~/gespann ~/.npm-global/bin && touch ~/gespann/env.sh ~/prompt", 30).await?;
        anyhow::ensure!(setup.exit_code == Some(0), "prepare the test sandbox: {}", setup.stderr);
        for name in ["codex", "gespann"] {
            sb.write_file(&id, &format!("/home/test/.npm-global/bin/{name}"), CLI.as_bytes()).await?;
        }
        sb.write_file(&id, "/home/test/scan.js", SCANNER.as_bytes()).await?;
        sb.exec(&id, "chmod 700 ~/.npm-global/bin/*", 10).await?;
        let job = f.db.job(f.job)?.expect("job");
        for relay in [false, true] {
            let ctx = if relay { f.ctx(sb.clone(), None, port, Some(&route.host)) } else { f.ctx(sb.clone(), None, 0, None) };
            let cx = Cx { ctx: &ctx, jr: Journal::new(ctx.db.clone(), job.id).with_poll(Duration::from_millis(50)), job: &job, sb: sb.clone(), interval: Default::default(), stops: Default::default(), confirmed: Default::default(), late: Default::default() };
            let b = sbx(&cx, Slot { sandbox_id: id.clone(), ..Default::default() });
            for (name, provider) in [("endpoint", Provider::Codex), ("openrouter", Provider::Openrouter), ("claude", Provider::Claude), ("grok", Provider::Grok)] {
                let (signin, launch) = (format!("{relay}.{name}.signin"), format!("{relay}.{name}.agent"));
                let reversed: String = f.key(name).chars().rev().collect();
                sb.write_file(&id, "/home/test/scan-source", reversed.as_bytes()).await?;
                sb.exec(&id, "rm -f ~/scan-stop ~/scan-result ~/relay-token", 10).await?;
                let scanner = sb.start(&id, "node ~/scan.js ~/scan-source ~/scan-stop ~/scan-result").await?;
                if relay {
                    // The grant the step will use, pointed at the local stand-in API (the operator's side).
                    model_relay::grant(&ctx, &cx.jr, &signin, &launch, 1, "docker", &agent(provider), Duration::from_secs(60)).await?.expect("relayed");
                    f.upstream(job.id, &signin, "ok")?;
                }
                let wait = Long { timeout: Duration::from_secs(60), cancelled: &|| false, on_tick: None, done: None };
                let r = match agent_step(&cx, &b, 1, &agent(provider), &signin, &launch, ["/home/test/prompt", "/home/test/last", "/home/test/agent.log"], "medium", wait).await {
                    Ok(r) => r,
                    Err(e) if relay => anyhow::bail!("{}", diagnose(&sb, &id, &route, port, &format!("{name}: {e:#}")).await),
                    Err(e) => return Err(e),
                };
                anyhow::ensure!(r.exit_code == Some(0), "{name}: the agent stand-in exited {:?}: {}", r.exit_code, r.tail);
                sb.exec(&id, "touch ~/scan-stop", 10).await?;
                let mut seen = None;
                for _ in 0..200 {
                    if let Some(s) = sb.read_file(&id, "/home/test/scan-result").await? {
                        seen = Some(s);
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                let _ = sb.kill(&id, scanner).await;
                let seen: serde_json::Value = serde_json::from_str(&seen.ok_or_else(|| anyhow::anyhow!("{name}: the scanner wrote nothing"))?)?;
                let found = seen["found"].as_array().cloned().unwrap_or_default();
                println!("{name}, relay {relay}: {} scans, key found in {found:?}", seen["rounds"]);
                if relay {
                    anyhow::ensure!(found.is_empty(), "{name}: the key was readable in the sandbox: {found:?}");
                    let token = sb.read_file(&id, "/home/test/relay-token").await?.ok_or_else(|| anyhow::anyhow!("{name}: no call went through the relay"))?;
                    let route_path = if name == "claude" { "v1/messages" } else { "responses" };
                    let url = format!("http://{}:{port}/model/{}/{name}/{signin}/{route_path}", route.bind, job.id);
                    anyhow::ensure!(post(&url, &token, name == "claude").await?.status() == 401, "{name}: the token outlived its step");
                } else {
                    // The same search finds the key when it goes into the sandbox: the search works.
                    anyhow::ensure!(!found.is_empty(), "{name}: the search missed the key delivered into the sandbox");
                    let log: String = f.db.with(|c| c.query_row("select log from jobs where id = ?", [job.id], |r| r.get(0)))?;
                    anyhow::ensure!(log.contains("was inside the sandbox during this run"), "{name}: the job log does not say the key was in the sandbox");
                }
            }
        }
        anyhow::Ok(())
    }
    .await;
    sb.remove(&id).await?;
    if let Err(e) = &check {
        println!("{e:#}");
    }
    check
}

#[tokio::test]
async fn a_model_call_cut_off_under_a_tester_that_ran_out_of_time_is_could_not_test() -> Result<()> {
    let s = PlannedStep::new().await?;
    // A call the relay counted and never settled (the worker carrying it died), then the tester waits until
    // its time runs out: the relay's interruption decides, not the timeout.
    let err = s.run_for("late.signin", &["call", "ghost", "hang"], Duration::from_secs(3)).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("stopped while a model call"), "{err:#}");
    // A takeover replays the same outcome, before any result of the step is read.
    let again = s.run_for("late.signin", &["call"], Duration::from_secs(3)).await.expect_err("the same outcome");
    assert!(model_relay::is_fault(&again) && format!("{again:#}").contains("stopped while a model call"), "{again:#}");
    // A tester that simply runs out of time on a working relay keeps its own result.
    let r = s.run_for("slow.signin", &["call", "hang"], Duration::from_secs(3)).await?;
    assert!(r.timed_out, "{r:?}");
    Ok(())
}

#[tokio::test]
async fn a_failed_tester_whose_model_answer_broke_off_is_could_not_test() -> Result<()> {
    let s = PlannedStep::new().await?;
    // The relay reaches its sandbox again by the end, so the final check alone would call this the agent's
    // own failure; the relay itself recorded that the call never completed.
    let err = s.run("cut.signin", &["call", "cut"]).await.expect_err("could not test");
    assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("broke off before its answer was complete"), "{err:#}");
    Ok(())
}

#[tokio::test]
async fn a_credential_replaced_after_the_decision_never_goes_in_under_it() -> Result<()> {
    let s = PlannedStep::new().await?;
    let seal = |v: &str| text(crate::codex::seal(SECRET, v));
    // The owner's Claude subscription token: the relay cannot carry it, so the decision lets it in directly.
    let subscription = format!("sk-ant-oat01-GESPANN_FIXTURE_{:016x}", rand::random::<u64>());
    s.f.db.set_codex(1, &[("claude_key", seal(&subscription))])?;
    let j = Journal::new(s.ctx.db.clone(), s.f.job);
    let route = crate::delivery::route(&s.ctx, &j, "rot.signin", "rot.agent", 1, "home", &agent(Provider::Claude), Duration::from_secs(60)).await?;
    assert!(matches!(route, crate::delivery::Route::Direct(_)));
    // Before the write the owner replaces it with an API key, which the relay carries on this installation.
    s.f.db.set_codex(1, &[("claude_key", seal(s.f.key("claude")))])?;
    let file = format!("{}/{}", s.sb.home, crate::codex::AGENT_KEY_FILE);
    let inside = crate::codex::with_route(&s.ctx, &j, "rot.signin", 1, s.sb.as_ref(), "home", &agent(Provider::Claude), 60_000, "", &route, || async {
        Ok(std::fs::read_to_string(&file)?)
    })
    .await?;
    assert_eq!(inside, subscription, "exactly the credential the decision was made for");
    assert!(s.sb.holding(s.f.key("claude")).is_empty(), "the API key never went into the sandbox");
    // The next step decides on the API key: the relay carries it.
    let next = crate::delivery::route(&s.ctx, &j, "next.signin", "next.agent", 1, "home", &agent(Provider::Claude), Duration::from_secs(60)).await?;
    assert!(matches!(next, crate::delivery::Route::Relay(_)));
    Ok(())
}

/// A step on the relay whose model call failed at the relay (a redirect it refuses), then a call that went
/// through; its journal as a takeover finds it at `point`: the agent still `running`, its process `exited`
/// with success, or the step `done`.
async fn faulted_step(s: &PlannedStep, signin: &str, point: &str) -> Result<()> {
    let j = Journal::new(s.ctx.db.clone(), s.f.job);
    let launch = format!("{signin}.agent");
    let g = model_relay::grant(&s.ctx, &j, signin, &launch, 1, "home", &agent(Provider::Grok), Duration::from_secs(60)).await?.expect("relayed");
    s.f.upstream(s.f.job, signin, "redirect")?;
    assert_eq!(post(&format!("{}/responses", g.url), &g.token, false).await?.status(), 502);
    s.f.upstream(s.f.job, signin, "ok")?;
    assert_eq!(post(&format!("{}/responses", g.url), &g.token, false).await?.text().await?, STREAM, "a later call goes through");
    let put = |k: &str, v: &str| s.f.db.step_put(s.f.job, &format!("{signin}{k}"), v);
    put(".relay-ready", "null")?;
    put(".key", "true")?;
    if point != "running" {
        s.f.db.step_put(s.f.job, &launch, &serde_json::to_string(&LongResult { exit_code: Some(0), tail: String::new(), timed_out: false })?)?;
    }
    if point == "done" {
        put(".done", "true")?;
    }
    Ok(())
}

#[tokio::test]
async fn a_relay_fault_decides_the_step_on_every_takeover() -> Result<()> {
    for point in ["running", "exited", "done"] {
        for relay in [true, false] {
            let s = PlannedStep::new().await?;
            faulted_step(&s, "taken.signin", point).await?;
            // Another worker takes the job over: one with the same relay, or one whose relay is off by now.
            let worker = if relay { s.f.ctx(s.sb.clone(), Some(s.f.relay_url()), 3741, None) } else { s.f.ctx(s.sb.clone(), None, 0, None) };
            let err = s.run_on(&worker, "taken.signin", &["call"], Duration::from_secs(10)).await.expect_err("could not test");
            assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("redirect"), "{point}, relay {relay}: {err:#}");
            assert!(!std::path::Path::new(&format!("{}/last", s.sb.home)).exists(), "{point}, relay {relay}: the agent never ran again");
            // And once more, as a restarted worker would.
            let again = s.run_on(&worker, "taken.signin", &["call"], Duration::from_secs(10)).await.expect_err("the same outcome");
            assert_eq!(format!("{again:#}"), format!("{err:#}"));
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_recovered_transport_fault_keeps_the_tester_result_on_takeover() -> Result<()> {
    let s = PlannedStep::new().await?;
    let j = Journal::new(s.ctx.db.clone(), s.f.job);
    for (point, failure) in [("running", "stream"), ("exited", "stream"), ("done", "stream"), ("exited", "connect"), ("exited", "meta")] {
        let signin = format!("{point}.{failure}.signin");
        let launch = format!("{signin}.agent");
        let g = model_relay::grant(&s.ctx, &j, &signin, &launch, 1, "home", &agent(Provider::Grok), Duration::from_secs(60)).await?.expect("relayed");
        let responses = format!("{}/responses", g.url);
        if failure == "stream" {
            s.f.upstream(s.f.job, &signin, "broken")?;
            let r = post(&responses, &g.token, false).await?;
            assert_eq!(r.status(), 200);
            assert!(r.text().await.is_err(), "the stream broke after it started");
        } else {
            let closed = tokio::net::TcpSocket::new_v4()?;
            closed.bind("127.0.0.1:0".parse()?)?;
            let base = format!("http://{}", closed.local_addr()?);
            s.f.db.with(|c| c.execute("update model_grants set upstream = ?1 where job = ?2 and step = ?3", rusqlite::params![base, s.f.job, signin]))?;
            let r = if failure == "meta" {
                crate::http().build()?.get(format!("{}/models", g.url)).bearer_auth(&g.token).send().await?
            } else {
                post(&responses, &g.token, false).await?
            };
            assert_eq!(r.status(), 502);
            assert!(r.text().await?.contains("could not connect"));
        }
        let outcome = model_relay::outcome_key(&signin);
        assert_eq!(s.f.db.step_get(s.f.job, &outcome)?, None, "a transport fault waits for the tester's exit");
        s.f.upstream(s.f.job, &signin, "ok")?;
        assert_eq!(post(&responses, &g.token, false).await?.text().await?, STREAM);
        s.f.db.step_put(s.f.job, &format!("{signin}.relay-ready"), "null")?;
        s.f.db.step_put(s.f.job, &format!("{signin}.key"), "true")?;
        if point == "running" {
            let pid = s.sb.start("home", "sleep 1; exit 0").await?;
            assert_eq!(s.sb.status("home", pid, 0).await?.state, crate::sandbox::ProcState::Running);
            s.f.db.proc_put(s.f.job, &launch, &crate::db::Proc { sandbox_id: "home".into(), pid, started: now(), acked: true })?;
        } else {
            s.f.db.step_put(s.f.job, &launch, &serde_json::to_string(&LongResult { exit_code: Some(0), tail: String::new(), timed_out: false })?)?;
        }
        if point == "done" {
            s.f.db.step_put(s.f.job, &format!("{signin}.done"), "true")?;
            s.f.db.with(|c| c.execute("update model_grants set expires = unixepoch() - 2 * 86400 where job = ?1 and step = ?2", rusqlite::params![s.f.job, signin]))?;
            // The next grant sweeps expired rows. An outcome is still due for this step.
            grant(&s.ctx, &j, "sweep", agent(Provider::Grok)).await?.expect("relayed");
        }
        let worker = s.f.ctx(s.sb.clone(), Some(s.f.relay_url()), 3741, None);
        let r = s.run_on(&worker, &signin, &["fail"], Duration::from_secs(10)).await?;
        assert_eq!(r.exit_code, Some(0), "{point}, {failure}: {}", r.tail);
        assert_eq!(s.f.db.step_get(s.f.job, &outcome)?.as_deref(), Some("null"));
        if point == "done" {
            s.f.db.with(|c| c.execute("update model_grants set expires = unixepoch() - 2 * 86400 where job = ?1 and step = ?2", rusqlite::params![s.f.job, signin]))?;
            grant(&s.ctx, &j, "sweep-after-outcome", agent(Provider::Grok)).await?.expect("relayed");
            assert!(s.f.db.with(|c| c.query_row("select not exists(select 1 from model_grants where job = ?1 and step = ?2)", rusqlite::params![s.f.job, signin], |r| r.get::<_, bool>(0)))?);
            let replay = s.run_on(&worker, &signin, &["fail"], Duration::from_secs(10)).await?;
            assert_eq!(replay.exit_code, Some(0), "the result survives the grant being swept");
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_relayed_step_keeps_its_credential_and_token_while_the_instance_key_rotates() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    // A worker with the old key granted the step; one started with the new key takes over before the rotation finished.
    let before = grant(&ctx, &j, "a1.signin", agent(Provider::Codex)).await?.expect("relayed");
    let mut rotated = ctx.cfg.clone();
    rotated.session_secret = "the next local relay test session secret".into();
    rotated.previous_session_secret = Some(SECRET.into());
    let kind = ctx.pool.get(0).expect("one provider").sb.relay_kind().to_owned();
    let after = model_relay::resume(&Ctx { cfg: rotated.clone(), ..f.relayed() }, &j, "a1.signin", &kind)?.expect("the grant is kept");
    assert_eq!(after.token, before.token, "the step's run token opens with the previous key");
    let relay = serve(model_relay::router(f.db.clone(), &rotated)?).await?;
    let r = post(&format!("http://127.0.0.1:{relay}/model/{}/endpoint/a1.signin/responses", f.job), &after.token, false).await?;
    assert_eq!(r.status(), 200, "the relay opens the step's model credential with the previous key");
    assert_eq!(r.text().await?, STREAM);
    // Without the previous key neither opens.
    rotated.previous_session_secret = None;
    assert!(model_relay::resume(&Ctx { cfg: rotated.clone(), ..f.relayed() }, &j, "a1.signin", &kind).is_err());
    let relay = serve(model_relay::router(f.db.clone(), &rotated)?).await?;
    assert_ne!(post(&format!("http://127.0.0.1:{relay}/model/{}/endpoint/a1.signin/responses", f.job), &after.token, false).await?.status(), 200);
    Ok(())
}

#[tokio::test]
async fn a_grant_is_kept_until_its_steps_outcome_is_in_the_journal() -> Result<()> {
    let f = fixture().await?;
    let ctx = f.relayed();
    let j = Journal::new(ctx.db.clone(), f.job);
    grant(&ctx, &j, "old", agent(Provider::Grok)).await?.expect("relayed");
    // Two days ago a worker died under one of the step's model calls, after the step's end was journaled and
    // before its outcome was.
    ctx.db.with(|c| c.execute("update model_grants set calls = 1, expires = unixepoch() - 2 * 86400 where job = ?1 and step = 'old'", [f.job]))?;
    ctx.db.step_put(f.job, "old.done", "true")?;
    // Another step's grant sweeps old grants: this one stays, and a takeover still judges it.
    grant(&ctx, &j, "new", agent(Provider::Grok)).await?.expect("relayed");
    let kept = model_relay::resume(&ctx, &j, "old", "docker")?.expect("the grant is kept for the takeover");
    assert!(kept.finish()?.interrupted);
    // A grant whose record is gone all the same is could not test, never a step without a grant.
    ctx.db.with(|c| c.execute("delete from model_grants where job = ?1 and step = 'old'", [f.job]))?;
    let err = model_relay::resume(&ctx, &j, "old", "docker").err().expect("refused");
    assert!(model_relay::is_fault(&err), "{err:#}");
    // Once the outcome is journaled (or the job ended), the sweep takes it.
    ctx.db.with(|c| c.execute("update model_grants set expires = unixepoch() - 2 * 86400 where job = ?1 and step = 'new'", [f.job]))?;
    ctx.db.step_put(f.job, "new.relay-outcome", "null")?;
    grant(&ctx, &j, "third", agent(Provider::Grok)).await?.expect("relayed");
    assert!(!ctx.db.with(|c| c.query_row("select exists(select 1 from model_grants where job = ?1 and step = 'new')", [f.job], |r| r.get::<_, bool>(0)))?);
    Ok(())
}

#[tokio::test]
async fn an_exit_in_the_journal_is_judged_on_any_takeover() -> Result<()> {
    let s = PlannedStep::new().await?;
    let j = Journal::new(s.ctx.db.clone(), s.f.job);
    let same = s.f.ctx(s.sb.clone(), Some(s.f.relay_url()), 3741, None);
    let off = s.f.ctx(s.sb.clone(), None, 0, None);
    let moved = s.f.ctx(s.sb.clone(), Some("http://127.0.0.1:9".into()), 3741, None);
    for (successor, worker) in [("live", &same), ("expired", &same), ("off", &off), ("moved", &moved)] {
        for evidence in ["clean", "transport", "integrity"] {
            let signin = format!("{successor}.{evidence}.signin");
            let launch = format!("{signin}.agent");
            let g = model_relay::grant(&s.ctx, &j, &signin, &launch, 1, "home", &agent(Provider::Grok), Duration::from_secs(60)).await?.expect("relayed");
            let responses = format!("{}/responses", g.url);
            if evidence == "transport" {
                s.f.upstream(s.f.job, &signin, "broken")?;
                assert!(post(&responses, &g.token, false).await?.text().await.is_err(), "the stream broke after it started");
            } else if evidence == "integrity" {
                s.f.upstream(s.f.job, &signin, "redirect")?;
                assert_eq!(post(&responses, &g.token, false).await?.status(), 502);
            }
            s.f.upstream(s.f.job, &signin, "ok")?;
            assert_eq!(post(&responses, &g.token, false).await?.text().await?, STREAM);
            // The worker journaled the tester's exit 0 and stopped before its cleanup marker.
            s.f.db.step_put(s.f.job, &format!("{signin}.relay-ready"), "null")?;
            s.f.db.step_put(s.f.job, &format!("{signin}.key"), "true")?;
            s.f.db.step_put(s.f.job, &launch, &serde_json::to_string(&LongResult { exit_code: Some(0), tail: "exited".into(), timed_out: false })?)?;
            if successor == "expired" {
                s.f.db.with(|c| c.execute("update model_grants set expires = unixepoch() - 1 where job = ?1 and step = ?2", rusqlite::params![s.f.job, signin]))?;
            }
            let r = s.run_on(worker, &signin, &["fail"], Duration::from_secs(10)).await;
            let at = format!("{successor}, {evidence}");
            if evidence == "integrity" {
                let err = r.expect_err("could not test");
                assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("redirect"), "{at}: {err:#}");
            } else {
                let r = r.map_err(|e| anyhow!("{at}: {e:#}"))?;
                assert_eq!((r.exit_code, r.tail.as_str()), (Some(0), "exited"), "{at}");
                assert_eq!(s.f.db.step_get(s.f.job, &model_relay::outcome_key(&signin))?.as_deref(), Some("null"), "{at}");
                assert!(s.f.db.step_get(s.f.job, &format!("{signin}.done"))?.is_some(), "{at}: the cleanup finished");
            }
            assert!(!std::path::Path::new(&format!("{}/last", s.sb.home)).exists(), "{at}: the agent never ran again");
        }
    }
    Ok(())
}

impl PlannedStep {
    /// The same worker without a relay: credentials go in as before.
    fn direct(&self) -> Ctx {
        self.f.ctx(self.sb.clone(), None, 0, None)
    }

    /// A step without the relay, by `who`.
    async fn direct_step(&self, who: &Agent, signin: &str) -> Result<LongResult> {
        self.run_as(&self.direct(), who, signin, &[], Duration::from_secs(60)).await
    }

    /// Gives the fixture's job a run, as a PR run's job has.
    fn with_run(&self) -> Result<i64> {
        self.f.db.with(|c| {
            c.execute("insert into runs (project_id, pr, head, base, base_ref, status, token, created) values (1, 1, 'h', 'b', 'main', 'running', 't', ?1)", [now()])?;
            let run = c.last_insert_rowid();
            c.execute("update jobs set run_id = ?1 where id = ?2", rusqlite::params![run, self.f.job])?;
            Ok(run)
        })
        .and_then(|run| {
            // This worker runs the job, as `jobs::process` records before anything else.
            let restarts = self.f.db.job(self.f.job)?.expect("job").restarts;
            crate::credential_note::record_lease(&self.f.db, self.f.job, restarts)?;
            Ok(run)
        })
    }

    fn log(&self) -> Result<String> {
        self.f.db.with(|c| c.query_row("select log from jobs where id = ?1", [self.f.job], |r| r.get(0)))
    }

    /// The run's note and record once its job ended.
    fn ended(&self, run: i64) -> Result<(Option<String>, Option<i64>)> {
        self.f.db.finish_job(&self.f.db.job(self.f.job)?.expect("job"), "done", None)?;
        self.f.db.with(|c| c.query_row("select credential_note, credential_record from runs where id = ?1", [run], |r| Ok((r.get(0)?, r.get(1)?))))
    }
}

#[tokio::test]
async fn a_credential_in_the_sandbox_is_recorded_when_it_is_written() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    let sentence = "The tester's xAI API key was inside the sandbox during this run: code in the pull request could have read it, and it works until it is revoked.";
    s.direct_step(&agent(Provider::Grok), "d.signin").await?;
    // A takeover that replays the step says it once.
    s.direct_step(&agent(Provider::Grok), "d.signin").await?;
    assert_eq!(s.log()?.matches(sentence).count(), 1, "{}", s.log()?);
    assert_eq!(s.ended(run)?, (Some(sentence.to_owned()), Some(1)));
    Ok(())
}

#[tokio::test]
async fn a_lost_start_acknowledgement_reattaches_to_the_process_on_replay() -> Result<()> {
    for fault in [false, true] {
        let s = PlannedStep::new().await?;
        s.sb.ack_lost.store(true, Ordering::SeqCst);
        let err = s.run("lost.signin", &["call"]).await.expect_err("the worker could not follow the process");
        assert!(!model_relay::is_fault(&err), "{err:#}");
        assert_eq!(s.f.db.step_get(s.f.job, &model_relay::outcome_key("lost.signin"))?, None, "nothing was judged without an exit");
        // The process the provider did start runs to its end.
        let last = format!("{}/last", s.sb.home);
        for _ in 0..200 {
            if std::path::Path::new(&last).exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(std::path::Path::new(&last).exists(), "the tester finished");
        if fault {
            // Meanwhile the relay recorded an integrity fault on the step's grant.
            let sealed: String = s.f.db.with(|c| c.query_row("select sealed_token from model_grants where job = ?1 and step = 'lost.signin'", [s.f.job], |r| r.get(0)))?;
            let url = format!("{}/model/{}/grok/lost.signin/responses", s.f.relay_url(), s.f.job);
            s.f.upstream(s.f.job, "lost.signin", "redirect")?;
            assert_eq!(post(&url, &crate::codex::open(SECRET, &sealed)?, false).await?.status(), 502);
        }
        // The step is replayed before the job finished: it attaches to the same process, which is not run again.
        let r = s.run("lost.signin", &["fail"]).await;
        if fault {
            let err = r.expect_err("could not test");
            assert!(model_relay::is_fault(&err) && format!("{err:#}").contains("redirect"), "{err:#}");
        } else {
            let r = r?;
            assert_eq!(r.exit_code, Some(0), "{}", r.tail);
            assert_eq!(std::fs::read_to_string(&last)?, "the tester finished");
            assert_eq!(s.f.db.step_get(s.f.job, &model_relay::outcome_key("lost.signin"))?.as_deref(), Some("null"));
        }
        assert!(s.sb.holding(s.f.key("grok")).is_empty(), "the key never went into the sandbox");
    }
    Ok(())
}

#[tokio::test]
async fn no_credential_is_recorded_without_a_write() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    // On the relay: only the step's token goes in.
    s.run("r.signin", &["call"]).await?;
    // A step that stops before its key is written: no model chosen, no key stored.
    s.direct_step(&Agent { model: None, ..agent(Provider::Openrouter) }, "m.signin").await.expect_err("no model");
    s.f.db.with(|c| c.execute("update users set grok_key = null where id = 1", []))?;
    s.direct_step(&agent(Provider::Grok), "k.signin").await.expect_err("no key");
    assert!(!s.log()?.contains("inside the sandbox"), "{}", s.log()?);
    assert_eq!(s.ended(run)?, (None, Some(1)), "recorded by this worker, and nothing went in");
    Ok(())
}

#[tokio::test]
async fn a_write_that_failed_partway_is_recorded_as_maybe() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    s.sb.fail_writes.store(true, Ordering::SeqCst);
    s.direct_step(&agent(Provider::Grok), "p.signin").await.expect_err("the write failed");
    assert!(s.log()?.contains("failed partway: it may have been inside"), "{}", s.log()?);
    // The step runs again (a takeover) and the write goes through: the note says so.
    s.sb.fail_writes.store(false, Ordering::SeqCst);
    s.direct_step(&agent(Provider::Grok), "p.signin").await?;
    let (note, record) = s.ended(run)?;
    let note = note.expect("a note");
    assert!(note.contains("failed partway") && note.contains("The tester's xAI API key was inside") && record == Some(1), "{note}");
    Ok(())
}

#[tokio::test]
async fn an_unread_env_sh_wrote_nothing_and_is_not_called_partial() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    // The instance's own endpoint with its key, without the relay: env.sh cannot be read, so its key never
    // went out.
    s.sb.fail_reads.store(true, Ordering::SeqCst);
    s.direct_step(&agent(Provider::Codex), "e.signin").await.expect_err("env.sh unreadable");
    s.sb.fail_reads.store(false, Ordering::SeqCst);
    assert!(!s.log()?.contains("failed partway"), "{}", s.log()?);
    assert_eq!(s.ended(run)?, (None, Some(1)));
    Ok(())
}

#[tokio::test]
async fn a_write_whose_outcome_was_never_recorded_leaves_the_run_unknown() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    // The note's transaction fails after the key went in (here: its run cannot take a note).
    s.f.db.with(|c| c.execute_batch("create trigger no_note before update of credential_note on runs begin select raise(abort, 'disk I/O error'); end;"))?;
    s.direct_step(&agent(Provider::Grok), "u.signin").await?;
    s.f.db.with(|c| c.execute_batch("drop trigger no_note;"))?;
    assert!(s.log()?.contains("credential record is unknown"), "{}", s.log()?);
    assert_eq!(s.ended(run)?, (None, None), "a written key without its note is not \"nothing went in\"");
    Ok(())
}

#[tokio::test]
async fn a_worker_that_stopped_mid_write_leaves_the_run_unknown() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    // The worker marked the write and stopped before its outcome; the job then ended without it.
    let _ = crate::credential_note::Note { db: &s.f.db, job: s.f.job, key: "w.signin.key" }.pending(crate::credential_note::Kind::Credential("xAI API key", crate::credential_note::Class::Reusable))?;
    assert_eq!(s.ended(run)?, (None, None));
    Ok(())
}

#[tokio::test]
async fn a_run_an_older_worker_delivered_to_stays_unknown() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    // An older worker wrote a key (no record), before or after this worker's own steps.
    s.direct_step(&agent(Provider::Grok), "d.signin").await?;
    s.f.db.step_put(s.f.job, "old.signin.key", "true")?;
    assert_eq!(s.ended(run)?.1, None, "what the older worker wrote is unknown");
    // A job an older worker ends sets no record at all.
    let other = s.with_run()?;
    s.f.db.end_job(s.f.job, "done", None)?;
    let record: Option<i64> = s.f.db.with(|c| c.query_row("select credential_record from runs where id = ?1", [other], |r| r.get(0)))?;
    assert_eq!(record, None);
    Ok(())
}

#[test]
fn each_credential_class_says_what_a_copy_can_do() {
    use crate::credential_note::{sentence, Class};
    assert!(sentence("ChatGPT sign-in", Class::Renewable, true).contains("with its refresh token"));
    assert!(sentence("xAI sign-in", Class::AccessOnly, true).starts_with("An access-only copy of the tester's xAI sign-in"));
    assert!(sentence("GitHub token for Copilot", Class::Reusable, true).contains("until it is revoked"));
}

#[tokio::test]
async fn a_retry_never_erases_an_earlier_attempts_unknown_write() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    let seal = |v: &str| text(crate::codex::seal(SECRET, v));
    // A Claude subscription token goes into the sandbox; the worker stops before it records the outcome
    // (here: recording fails) and before the step is journaled.
    let subscription = format!("sk-ant-oat01-GESPANN_FIXTURE_{:016x}", rand::random::<u64>());
    s.f.db.set_codex(1, &[("claude_key", seal(&subscription))])?;
    s.f.db.with(|c| c.execute_batch("create trigger no_settle before update of state on credential_writes begin select raise(abort, 'disk I/O error'); end;"))?;
    s.direct_step(&agent(Provider::Claude), "x.signin").await?;
    s.f.db.with(|c| c.execute_batch("drop trigger no_settle; delete from job_steps where key like 'x.signin%'; delete from job_procs where key like 'x.signin%';"))?;
    // The owner switches to an API key, which the relay carries, and the step runs again under the same key.
    s.f.db.set_codex(1, &[("claude_key", seal(s.f.key("claude")))])?;
    s.run_as(&s.ctx, &agent(Provider::Claude), "x.signin", &[], Duration::from_secs(60)).await?;
    assert_eq!(s.ended(run)?.1, None, "the first attempt may have put the subscription token in: unknown, not \"nothing went in\"");
    Ok(())
}

#[tokio::test]
async fn the_runs_note_keeps_every_credential_any_attempt_wrote() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    s.direct_step(&agent(Provider::Grok), "y.signin").await?;
    // A retry of the step after the owner switched to a Claude subscription token.
    s.f.db.with(|c| c.execute_batch("delete from job_steps where key like 'y.signin%'; delete from job_procs where key like 'y.signin%';"))?;
    let subscription = format!("sk-ant-oat01-GESPANN_FIXTURE_{:016x}", rand::random::<u64>());
    s.f.db.set_codex(1, &[("claude_key", text(crate::codex::seal(SECRET, &subscription)))])?;
    s.direct_step(&agent(Provider::Claude), "y.signin").await?;
    let (note, record) = s.ended(run)?;
    let note = note.expect("a note");
    assert!(note.contains("xAI API key") && note.contains("Claude subscription token"), "both were inside: {note}");
    assert_eq!(record, Some(1));
    Ok(())
}

#[tokio::test]
async fn a_job_an_older_worker_held_in_between_stays_unknown() -> Result<()> {
    let s = PlannedStep::new().await?;
    let run = s.with_run()?;
    s.run("r.signin", &["call"]).await?;
    // An older worker took the job over (restarts 1) and stopped before anything of it reached the journal;
    // then this worker took it over again (restarts 2) and finished it. Every visible step is accounted for.
    s.f.db.with(|c| c.execute("update jobs set restarts = 2 where id = ?1", [s.f.job]))?;
    crate::credential_note::record_lease(&s.f.db, s.f.job, 2)?;
    assert_eq!(s.ended(run)?.1, None, "what the older worker may have written is unknown");
    Ok(())
}
