//! The model relay against a stand-in provider API, and (`--ignored`, run by CI's orchestrator job) the
//! four API-key paths in a real Docker sandbox, where a process the recipe started looks for the key.
use super::*;
use crate::{
    config::{Config, DockerConfig},
    db::{now, text, Db},
    journal::Journal,
    model_relay::{self, Grant, RelayFault},
    sandbox::{docker::Docker, pool::Pool, CreateOpts, Purpose, Sandboxes},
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
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;

const SECRET: &str = "local relay test session secret";
const STREAM: &str = "data: {\"type\":\"response.created\"}\n\ndata: [DONE]\n\n";

fn fixture_key(tag: &str) -> String {
    format!("GESPANN_FIXTURE_{tag}_{:016x}", rand::random::<u64>())
}

async fn serve(router: Router) -> Result<u16> {
    let socket = TcpListener::bind(("0.0.0.0", 0)).await?;
    let port = socket.local_addr()?.port();
    tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    Ok(port)
}

/// The provider APIs: `/ok/…` answers with a stream for a known key, `/echo/…` refuses and repeats the key
/// it got, `/redirect/…` sends the caller to another server, `/broken/…` stops mid-stream.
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
            let _ = axum::body::to_bytes(request.into_body(), usize::MAX).await;
            if path.starts_with("/echo/") {
                return (StatusCode::UNAUTHORIZED, format!("{{\"error\":\"Incorrect API key provided: {auth}\"}}")).into_response();
            }
            if path.starts_with("/redirect/") {
                return Response::builder().status(StatusCode::FOUND).header(header::LOCATION, format!("http://127.0.0.1:{thief}/steal")).body(Body::empty()).unwrap();
            }
            if !keys.contains(&auth) {
                return (StatusCode::UNAUTHORIZED, "{\"error\":\"invalid key\"}").into_response();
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
    /// The stored secret of each relayed provider.
    keys: Vec<(&'static str, String)>,
}

async fn fixture() -> Result<Fixture> {
    let keys: Vec<(&'static str, String)> = ["endpoint", "openrouter", "claude", "grok"].into_iter().map(|p| (p, fixture_key(p))).collect();
    let up = upstream(keys.iter().map(|(_, k)| k.clone()).collect()).await?;
    let db = Db::memory()?;
    let relay = serve(model_relay::router(db.clone(), SECRET.into())?).await?;
    db.with(|c| c.execute("insert into users (github_id, login, created) values (1, 'tester', ?)", [now()]))?;
    db.with(|c| c.execute("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 1, 'test/project', 1, 'main', ?)", [now()]))?;
    let key = |p: &str| text(crate::codex::seal(SECRET, &keys.iter().find(|(n, _)| *n == p).unwrap().1));
    db.set_codex(1, &[("openrouter_key", key("openrouter")), ("claude_key", key("claude")), ("grok_key", key("grok")), ("copilot_key", key("grok"))])?;
    let job = db.enqueue(1, "setup", None)?;
    db.claim_job(job, "worker")?;
    let other_job = db.enqueue(1, "suggest", None)?;
    db.claim_job(other_job, "worker")?;
    Ok(Fixture { db, job, other_job, up, relay, keys })
}

impl Fixture {
    fn key(&self, provider: &str) -> &str {
        &self.keys.iter().find(|(n, _)| *n == provider).unwrap().1
    }

    /// The worker offers the relay as `MODEL_RELAY_URL` (`relay_url`) or on its own port (`relay_port`).
    fn ctx(&self, sb: Arc<dyn Sandboxes>, relay_url: Option<String>, relay_port: u16) -> Ctx {
        let cfg = Config {
            model_relay_url: relay_url,
            model_relay_port: relay_port,
            codex_api: Some(CodexApi { base_url: format!("http://127.0.0.1:{}/ok", self.up.port), key: Some(self.key("endpoint").into()), model: None }),
            session_secret: SECRET.into(),
            ..Default::default()
        };
        Ctx { db: self.db.clone(), pool: Pool::single(sb, Parallel { jobs: 1, why: "test".into() }), cfg, ui: Ui::new("http://localhost:1", SECRET), locks: Default::default(), refresh_backoff: Default::default() }
    }

    fn relayed(&self) -> Ctx {
        self.ctx(docker(), Some(format!("http://127.0.0.1:{}", self.relay)), 0)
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
    let sb = ctx.pool.get(0).expect("one provider").sb.clone();
    model_relay::grant(ctx, j, step, &format!("{step}.process"), 1, sb.as_ref(), "box", &agent, Duration::from_secs(60)).await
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
    assert_eq!(grant.finish()?, None);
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
    assert_eq!(claude.finish()?, None, "a provider's answer is no relay fault");

    // A redirect is not followed: nothing reaches the other host, and the step could not test.
    let grok = grant(&ctx, &j, "s.grok", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.grok", "redirect")?;
    assert_eq!(post(&format!("{}/chat/completions", grok.url), &grok.token, false).await?.status(), 502);
    assert_eq!(f.up.stolen.load(Ordering::SeqCst), 0);
    let fault = grok.finish()?.expect("a relay fault");
    assert!(fault.to_string().starts_with("Could not test: ") && fault.0.contains("redirect"), "{fault}");

    // A stream that breaks off: could not test, with the reason.
    let openrouter = grant(&ctx, &j, "s.or", agent(Provider::Openrouter)).await?.expect("relayed");
    f.upstream(f.job, "s.or", "broken")?;
    let r = post(&format!("{}/responses", openrouter.url), &openrouter.token, false).await?;
    assert_eq!(r.status(), 200, "the stream had started");
    assert!(r.text().await.is_err(), "the client sees the stream break off");
    let fault = openrouter.finish()?.expect("a relay fault");
    assert!(fault.0.contains("stopped before it was complete"), "{fault}");
    assert!(model_relay::is_fault(&anyhow::Error::from(fault).context("tester")));

    // Larger than any model call: refused before it reaches the provider.
    let big = grant(&ctx, &j, "s.big", agent(Provider::Grok)).await?.expect("relayed");
    f.upstream(f.job, "s.big", "ok")?;
    let chunks = futures::stream::iter((0..65).map(|_| Ok::<_, std::io::Error>(vec![0u8; 1024 * 1024])));
    if let Ok(r) = crate::http().build()?.post(format!("{}/responses", big.url)).bearer_auth(&big.token).body(reqwest::Body::wrap_stream(chunks)).send().await {
        assert_eq!(r.status(), 413);
    }
    assert_eq!(big.finish()?, None, "an oversized request is the caller's, no relay fault");
    Ok(())
}

#[tokio::test]
async fn credentials_without_a_relay_path_go_in_as_before() -> Result<()> {
    let f = fixture().await?;
    let on = f.relayed();
    let j = Journal::new(on.db.clone(), f.job);
    // A sign-in, a Copilot token, a Claude subscription token, Codex on ChatGPT: no base address for them.
    assert!(grant(&on, &j, "s1", Agent { auth: true, ..agent(Provider::Grok) }).await?.is_none());
    assert!(grant(&on, &j, "s2", agent(Provider::Copilot)).await?.is_none());
    on.db.set_codex(1, &[("claude_key", text(crate::codex::seal(SECRET, "sk-ant-oat01-GESPANN_FIXTURE_subscription")))])?;
    assert!(grant(&on, &j, "s3", agent(Provider::Claude)).await?.is_none());
    let mut chatgpt = f.relayed();
    chatgpt.cfg.codex_api = None;
    assert!(grant(&chatgpt, &j, "s4", agent(Provider::Codex)).await?.is_none());
    // No relay, or the configured one down when the step starts: as before.
    assert!(grant(&f.ctx(docker(), None, 0), &j, "s5", agent(Provider::Grok)).await?.is_none());
    let closed = TcpListener::bind(("127.0.0.1", 0)).await?.local_addr()?.port();
    let down = f.ctx(docker(), Some(format!("http://127.0.0.1:{closed}")), 0);
    assert!(grant(&down, &j, "s6", agent(Provider::Grok)).await?.is_none());
    // A step an older worker started with the key keeps it after a takeover.
    on.db.step_put(f.job, "s7.key", "true")?;
    assert!(grant(&on, &j, "s7", agent(Provider::Grok)).await?.is_none());
    // A step that started on the relay stops when the relay is gone later, rather than get the key.
    assert!(grant(&on, &j, "s8", agent(Provider::Grok)).await?.is_some());
    let err = grant(&down, &j, "s8", agent(Provider::Grok)).await.err().expect("refused");
    assert!(model_relay::is_fault(&err), "{err:#}");
    Ok(())
}

#[test]
fn relay_faults_read_as_could_not_test() {
    let fault = RelayFault("the relay could not connect to the model API at api.x.ai.".into());
    assert_eq!(fault.to_string(), "Could not test: the relay could not connect to the model API at api.x.ai.");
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

#[tokio::test]
#[ignore = "needs a Docker engine and the node:24 image"]
async fn docker_api_keys_stay_out_of_the_sandbox_on_the_relay() -> Result<()> {
    let sb = docker();
    let f = fixture().await?;
    let id = sb.create(CreateOpts { name: format!("gespann-relay-test-{:016x}", rand::random::<u64>()), purpose: Purpose::Project, labels: vec![], ttl_seconds: Some(600) }).await?;
    let check = async {
        let setup = sb.exec(&id, "mkdir -p ~/repo ~/gespann ~/.npm-global/bin && touch ~/gespann/env.sh ~/prompt", 30).await?;
        anyhow::ensure!(setup.exit_code == Some(0), "prepare the test sandbox: {}", setup.stderr);
        for name in ["codex", "gespann"] {
            sb.write_file(&id, &format!("/home/test/.npm-global/bin/{name}"), CLI.as_bytes()).await?;
        }
        sb.write_file(&id, "/home/test/scan.js", SCANNER.as_bytes()).await?;
        sb.exec(&id, "chmod 700 ~/.npm-global/bin/*", 10).await?;
        let job = f.db.job(f.job)?.expect("job");
        for (relay, port) in [(false, 0), (true, f.relay)] {
            let ctx = f.ctx(sb.clone(), None, port);
            let cx = Cx { ctx: &ctx, jr: Journal::new(ctx.db.clone(), job.id).with_poll(Duration::from_millis(50)), job: &job, sb: sb.clone(), interval: Default::default() };
            let b = sbx(&cx, Slot { sandbox_id: id.clone(), ..Default::default() });
            for (name, provider) in [("endpoint", Provider::Codex), ("openrouter", Provider::Openrouter), ("claude", Provider::Claude), ("grok", Provider::Grok)] {
                let (signin, launch) = (format!("{relay}.{name}.signin"), format!("{relay}.{name}.agent"));
                let reversed: String = f.key(name).chars().rev().collect();
                sb.write_file(&id, "/home/test/scan-source", reversed.as_bytes()).await?;
                sb.exec(&id, "rm -f ~/scan-stop ~/scan-result ~/relay-token", 10).await?;
                let scanner = sb.start(&id, "node ~/scan.js ~/scan-source ~/scan-stop ~/scan-result").await?;
                if relay {
                    // The grant the step will use, pointed at the local stand-in API (the operator's side).
                    model_relay::grant(&ctx, &cx.jr, &signin, &launch, 1, sb.as_ref(), &id, &agent(provider), Duration::from_secs(60)).await?.expect("relayed");
                    f.upstream(job.id, &signin, "ok")?;
                }
                let wait = Long { timeout: Duration::from_secs(60), cancelled: &|| false, on_tick: None, done: None };
                let r = agent_step(&cx, &b, 1, &agent(provider), &signin, &launch, ["/home/test/prompt", "/home/test/last", "/home/test/agent.log"], "medium", wait).await?;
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
                    let route = if name == "claude" { "v1/messages" } else { "responses" };
                    let url = format!("http://127.0.0.1:{}/model/{}/{name}/{signin}/{route}", f.relay, job.id);
                    anyhow::ensure!(post(&url, &token, name == "claude").await?.status() == 401, "{name}: the token outlived its step");
                } else {
                    // The same search finds the key when it goes into the sandbox: the search works.
                    anyhow::ensure!(!found.is_empty(), "{name}: the search missed the key delivered into the sandbox");
                }
            }
        }
        anyhow::Ok(())
    }
    .await;
    sb.remove(&id).await?;
    check
}
