//! The one way a tester credential goes into a sandbox.
//!
//! A long-lived credential (an API key, a token, a sign-in) is written into a sandbox only by `deliver`,
//! and only from a `Direct`. `decide` is the only place that makes a `Direct`, and only when this
//! installation's model relay does not carry that credential in that kind of sandbox; when it does, the
//! sandbox gets the step's relay token instead (model_relay.rs). `deliver` checks the relay
//! configuration once more against the sandbox it writes to. A `Direct` holds the credential as it was
//! read for the decision, so a key replaced in Settings meanwhile cannot slip in under a decision made
//! for another one. Every path runs through here: an agent step's first delivery (setup, tester, repair,
//! suggestion, release notes), a takeover or retry of it, a fork step's rewrite, and the Codex refresh
//! sandbox. `tests::every_credential_write_goes_through_deliver` keeps it that way.
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Result};

use crate::codex::{open, Agent, Provider};
use crate::config::Config;
use crate::journal::Journal;
use crate::model_relay::{self, Grant, RelayFault};
use crate::sandbox::scripts::q;
use crate::sandbox::Sandboxes;
use crate::Ctx;

/// A tester credential as the worker read it, once, for one decision and one write.
pub enum Secret {
    /// The owner's key for a CLI that reads it from a key file: an OpenRouter key, an Anthropic API key or
    /// Claude subscription token, a GitHub token for Copilot, an xAI API key.
    AgentKey(Provider, String),
    /// The instance's own Codex endpoint key (gespann lite), which Codex reads from env.sh.
    EndpointKey(String),
    /// A ChatGPT sign-in for Codex; `access_only`: a fork run's copy without its refresh token.
    CodexSignin { auth: String, access_only: bool },
    /// An xAI sign-in for the Grok CLI; `access_only` as for Codex.
    GrokSignin { auth: String, access_only: bool },
}

impl Secret {
    /// The relay's name for this credential when the relay can carry it: an API key whose client takes a
    /// base address. A sign-in, a Copilot token and a Claude subscription token cannot be carried.
    pub fn relay_name(&self) -> Option<&'static str> {
        match self {
            Secret::AgentKey(Provider::Openrouter, _) => Some("openrouter"),
            Secret::AgentKey(Provider::Claude, key) if !is_claude_subscription(key) => Some("claude"),
            Secret::AgentKey(Provider::Grok, _) => Some("grok"),
            Secret::AgentKey(Provider::Claude | Provider::Copilot | Provider::Codex, _) => None,
            Secret::EndpointKey(_) => Some("endpoint"),
            Secret::CodexSignin { .. } | Secret::GrokSignin { .. } => None,
        }
    }

    fn value(&self) -> &str {
        match self {
            Secret::AgentKey(_, v) | Secret::EndpointKey(v) | Secret::CodexSignin { auth: v, .. } | Secret::GrokSignin { auth: v, .. } => v,
        }
    }
}

/// A Claude subscription token (`claude setup-token`): only the unmodified client signs in with it.
pub fn is_claude_subscription(key: &str) -> bool {
    key.starts_with("sk-ant-oat")
}

/// Permission to write one long-lived credential into a sandbox of one kind. Only `decide` makes one, and
/// only when the relay does not carry that credential there.
pub struct Direct {
    secret: Secret,
    kind: String,
}

impl Direct {
    pub fn secret(&self) -> &Secret {
        &self.secret
    }
}

/// What `decide` made of a credential.
pub enum Decision {
    /// The relay carries it: it stays with the worker, sealed into the step's grant.
    Relay { provider: &'static str, secret: Secret },
    /// It goes into the sandbox itself.
    Direct(Direct),
}

/// Whether `secret` may go into a sandbox of `kind` under this installation's relay configuration.
pub fn decide(cfg: &Config, kind: &str, secret: Secret) -> Decision {
    match (model_relay::address(cfg, kind), secret.relay_name()) {
        (Some(_), Some(provider)) => Decision::Relay { provider, secret },
        _ => Decision::Direct(Direct { secret, kind: kind.to_owned() }),
    }
}

/// What a sandbox gets for a step: the credential itself, or the step's relay token in its place.
pub enum Delivery<'a> {
    Direct(&'a Direct),
    Token { grant: &'a Grant, provider: Provider },
}

/// Where a credential lies in the sandbox while its step runs.
enum Place {
    /// A file in the home that the step's command reads and deletes.
    KeyFile(&'static str),
    /// `export GESPANN_CODEX_KEY=…` in env.sh.
    EnvSh,
    /// A sign-in file in the home (`~/.codex/auth.json`, `~/.grok/auth.json`).
    Auth(&'static str, &'static str),
}

fn key_place(provider: Provider) -> Result<Place> {
    provider.key_file().map(Place::KeyFile).ok_or_else(|| anyhow!("{} has no key file", provider.agent_name()))
}

/// Writes what `what` stands for into the sandbox `id` of `sb`. The relay configuration `cfg` is read
/// again here, against this sandbox's kind: a credential it carries never goes in, whatever made the
/// `Direct` (a configuration changed since, a decision for another sandbox).
pub async fn deliver(cfg: &Config, sb: &dyn Sandboxes, id: &str, what: Delivery<'_>) -> Result<()> {
    let (place, value) = match what {
        Delivery::Direct(d) => {
            ensure!(d.kind == sb.kind(), "a credential decided for {} sandboxes cannot go into a {} sandbox", d.kind, sb.kind());
            if let (Some(_), Some(provider)) = (model_relay::address(cfg, sb.kind()), d.secret.relay_name()) {
                return Err(RelayFault(format!("the model relay carries the {provider} credential on this installation, so it does not go into the sandbox. Retry the run.")).into());
            }
            let place = match &d.secret {
                Secret::AgentKey(provider, _) => key_place(*provider)?,
                Secret::EndpointKey(_) => Place::EnvSh,
                Secret::CodexSignin { .. } => Place::Auth(".codex", crate::codex::AUTH_FILE),
                Secret::GrokSignin { .. } => Place::Auth(".grok", crate::agent_auth::GROK_AUTH_FILE),
            };
            (place, d.secret.value())
        }
        Delivery::Token { grant, provider } => {
            let place = if grant.provider == "endpoint" { Place::EnvSh } else { key_place(provider)? };
            (place, grant.token.as_str())
        }
    };
    match place {
        Place::KeyFile(name) => write_private(sb, id, "", &format!("{}/{name}", sb.home(id)), value).await,
        Place::Auth(dir, name) => write_private(sb, id, &format!("mkdir -p ~/{dir} && "), &format!("{}/{name}", sb.home(id)), value).await,
        Place::EnvSh => set_endpoint_key(sb, id, Some(value)).await,
    }
}

/// An empty file only the sandbox user reads, then `value` in it.
async fn write_private(sb: &dyn Sandboxes, id: &str, before: &str, file: &str, value: &str) -> Result<()> {
    let made = sb.exec(id, &format!("{before}umask 077 && : > {}", q(file)), 30).await?;
    if made.exit_code != Some(0) {
        bail!("could not prepare {file}: {}", made.stderr.trim());
    }
    sb.write_file(id, file, value.as_bytes()).await
}

/// The sandbox's env.sh, which `with_env` sources before every Codex and recipe command.
fn env_file(sb: &dyn Sandboxes, id: &str) -> String {
    format!("{}/gespann/env.sh", sb.home(id))
}

/// Takes the endpoint's key out of env.sh again.
pub async fn remove_endpoint_key(sb: &dyn Sandboxes, id: &str) -> Result<()> {
    set_endpoint_key(sb, id, None).await
}

/// Puts the endpoint's key (or the step's relay token) into env.sh, or takes it out again, written through
/// stdin so it never shows on a command line, in a file only the sandbox user reads.
async fn set_endpoint_key(sb: &dyn Sandboxes, id: &str, key: Option<&str>) -> Result<()> {
    let file = env_file(sb, id);
    let now = sb.read_file(id, &file).await?.unwrap_or_default();
    let next = crate::codex::env_with_key(&now, key);
    if next == now {
        return Ok(());
    }
    let r = sb.exec(id, &format!("mkdir -p \"$(dirname {f})\" && umask 077 && touch {f} && chmod 600 {f}", f = q(&file)), 30).await?;
    if r.exit_code != Some(0) {
        bail!("could not prepare {file}: {}", r.stderr.trim());
    }
    sb.write_file(id, &file, next.as_bytes()).await
}

/// How an agent step's credential reaches its sandbox (`route`).
pub enum Route {
    /// Through the relay: the sandbox gets the grant's token.
    Relay(Grant),
    /// The credential itself, as read once for this decision.
    Direct(Direct),
    /// The step's credential went in before (a takeover or a retry of the step, perhaps by an older
    /// worker): that write stands, and nothing more goes in.
    Written,
    /// A ChatGPT or xAI sign-in: refreshed and written by its own step (`codex::with_agent_for`), which
    /// asks `decide` for the copy it writes.
    SignIn,
    /// The instance's own endpoint without a key: nothing goes in.
    Nothing,
}

/// How the credential of the agent step `step` (its sign-in journal key), whose process runs under
/// `launch` for at most `limit`, reaches a sandbox of `kind`. A step that started on the relay stays there;
/// one whose credential went in already keeps only that write. Otherwise the job's credential is read
/// once and `decide`d. Never direct because the relay is down: that is a `RelayFault` later.
#[allow(clippy::too_many_arguments)]
pub async fn route(ctx: &Ctx, j: &Journal, step: &str, launch: &str, owner: i64, kind: &str, agent: &Agent, limit: Duration) -> Result<Route> {
    if agent.provider == Provider::Codex {
        crate::codex::check_fork_endpoint(ctx, j.fork)?;
    }
    if let Some(grant) = model_relay::resume(ctx, j, step, kind)? {
        return Ok(Route::Relay(grant));
    }
    let endpoint = (agent.provider == Provider::Codex).then_some(ctx.cfg.codex_api.as_ref()).flatten();
    if agent.auth || (agent.provider == Provider::Codex && endpoint.is_none()) {
        return Ok(Route::SignIn);
    }
    if ["done", "key", "auth"].into_iter().map(|s| j.step_done(&format!("{step}.{s}"))).collect::<Result<Vec<_>>>()?.into_iter().any(|d| d) {
        return Ok(Route::Written);
    }
    let secret = match endpoint {
        Some(api) => match api.key.as_deref() {
            Some(key) => Secret::EndpointKey(key.to_owned()),
            None => return Ok(Route::Nothing),
        },
        None => {
            if agent.provider == Provider::Openrouter && agent.model.as_deref().unwrap_or("").is_empty() {
                bail!("Choose an OpenRouter model in Settings first: the agent runs on your OpenRouter key.");
            }
            // The key of the provider this job decided on. Missing: the step cannot start, with or without the relay.
            let sealed = ctx.db.agent_key(owner, agent.provider)?.ok_or_else(|| anyhow!("{}", agent.provider.missing_key()))?;
            Secret::AgentKey(agent.provider, open(&ctx.cfg.session_secret, &sealed)?)
        }
    };
    Ok(match decide(&ctx.cfg, kind, secret) {
        Decision::Direct(d) => Route::Direct(d),
        Decision::Relay { provider, secret } => {
            let upstream = match &endpoint {
                Some(api) => api.base_url.clone(),
                None => model_relay::upstream(provider).ok_or_else(|| anyhow!("no upstream for {provider}"))?.to_owned(),
            };
            Route::Relay(model_relay::issue(ctx, j, step, launch, kind, provider, &upstream, secret.value(), limit)?)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(url: bool, port: u16, docker_host: bool) -> Config {
        Config {
            model_relay_url: url.then(|| "https://relay.example".into()),
            model_relay_port: port,
            model_relay_docker_host: docker_host.then(|| "172.17.0.1".into()),
            ..Default::default()
        }
    }

    /// Every kind of tester credential, with whether the relay can carry it. A new `Secret` variant does not
    /// compile here until it is listed.
    fn every_credential() -> Vec<(Secret, bool)> {
        let mut all = Vec::new();
        for provider in [Provider::Codex, Provider::Openrouter, Provider::Claude, Provider::Copilot, Provider::Grok] {
            let carried = match provider {
                Provider::Openrouter | Provider::Claude | Provider::Grok => true,
                Provider::Codex | Provider::Copilot => false,
            };
            all.push((Secret::AgentKey(provider, "sk-fixture-key".into()), carried));
        }
        all.push((Secret::AgentKey(Provider::Claude, "sk-ant-oat01-fixture".into()), false));
        all.push((Secret::EndpointKey("sk-endpoint".into()), true));
        for access_only in [false, true] {
            all.push((Secret::CodexSignin { auth: "{}".into(), access_only }, false));
            all.push((Secret::GrokSignin { auth: "{}".into(), access_only }, false));
        }
        for (secret, _) in &all {
            match secret {
                Secret::AgentKey(..) | Secret::EndpointKey(_) | Secret::CodexSignin { .. } | Secret::GrokSignin { .. } => {}
            }
        }
        all
    }

    #[test]
    fn a_credential_the_relay_carries_is_never_direct() {
        for (relay, configured_for) in [(cfg(true, 3741, false), ["docker", "ssh", "remote", "home"].as_slice()), (cfg(false, 3741, true), ["docker"].as_slice()), (cfg(false, 0, false), [].as_slice())] {
            for kind in ["docker", "ssh", "remote", "home"] {
                for (secret, carried) in every_credential() {
                    let relayed = configured_for.contains(&kind) && carried;
                    match decide(&relay, kind, secret) {
                        Decision::Relay { .. } => assert!(relayed, "{kind}: relayed although the relay does not carry it"),
                        Decision::Direct(_) => assert!(!relayed, "{kind}: a credential the relay carries was let into the sandbox"),
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn deliver_refuses_a_direct_credential_the_relay_now_carries() {
        let sb = crate::sandbox::docker::Docker::new(Default::default());
        let Decision::Direct(d) = decide(&cfg(false, 0, false), "docker", Secret::AgentKey(Provider::Grok, "xai-fixture".into())) else { panic!("direct without a relay") };
        // The relay was configured after the decision: deliver reads it again and writes nothing.
        let err = deliver(&cfg(true, 3741, false), &sb, "never-created", Delivery::Direct(&d)).await.expect_err("refused");
        assert!(model_relay::is_fault(&err), "{err:#}");
        // A decision for another kind of sandbox does not hold for this one.
        let Decision::Direct(d) = decide(&cfg(false, 3741, true), "ssh", Secret::AgentKey(Provider::Grok, "xai-fixture".into())) else { panic!("ssh is not relayed") };
        assert!(deliver(&cfg(false, 3741, true), &sb, "never-created", Delivery::Direct(&d)).await.is_err());
    }

    /// Lines of the orchestrator's own code (tests excluded) that match `pattern`, as `file: line`.
    fn sites(pattern: &str) -> Vec<String> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).expect("src").flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&root, &mut files);
        files.sort();
        let re = regex::Regex::new(pattern).expect("pattern");
        let mut found = Vec::new();
        for f in files {
            let name = f.strip_prefix(&root).expect("under src").display().to_string();
            if name.ends_with("tests.rs") || name.starts_with("sandbox/") {
                continue;
            }
            let text = std::fs::read_to_string(&f).expect("readable");
            // Unit tests sit at the end of a file.
            let code = text.split("\n#[cfg(test)]").next().unwrap_or("");
            for line in code.lines().filter(|l| re.is_match(l) && !l.trim_start().starts_with("//")) {
                found.push(format!("{name}: {}", line.trim()));
            }
        }
        found
    }

    #[test]
    fn every_credential_write_goes_through_deliver() {
        // Writes into a sandbox outside this module: none of them carries a tester credential. A new one
        // fails here until it is listed, and it is listed only when it carries none.
        let writes = sites(r"\.write_file\(");
        let allowed = [
            "jobs/boxes.rs: sb.write_file(&b.id, &dest, &data).await?;",
            "jobs/boxes.rs: sb.write_file(&b.id, &format!(\"{tgz}.b64\"), base64::engine::general_purpose::STANDARD.encode(data).as_bytes()).await?;",
            "jobs/boxes.rs: sb.write_file(&b.id, &input_file, input.to_string().as_bytes()).await?;",
            "jobs/run.rs: cx.sb().write_file(&b.id, &format!(\"{to}/verdict.json\"), format!(\"{:#}\\n\", judged[\"verdict\"]).as_bytes()).await.context(\"could not write the combined verdict.json\")",
            "jobs/run.rs: match sb.write_file(&b.id, &format!(\"{dir}/work/settled.json\"), format!(\"{:#}\\n\", s.verdict).as_bytes()).await {",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{to}/verdict.json\"), format!(\"{verdict:#}\\n\").as_bytes()).await.context(\"could not write the combined verdict.json\")?;",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/progress-observed.json\"), plan.as_bytes()).await?;",
            "jobs/run.rs: let put = async { sb.write_file(&b.id, &intro, REPLAY_INTRO).await?; sb.write_file(&b.id, &outro, REPLAY_OUTRO).await };",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/pr.md\"), pr.pr_text.as_bytes()).await?;",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/issues.md\"), pr.issues_md.as_bytes()).await?;",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/issues.json\"), format!(\"{}\\n\", Value::Array(refs)).as_bytes()).await?;",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/references/{}\", r.file), &bytes).await?;",
            "jobs/run.rs: sb.write_file(&b.id, &format!(\"{dir}/work/references.json\"), format!(\"{}\\n\", Value::Array(given)).as_bytes()).await?;",
            "jobs/run.rs: Some(screen) => sb.write_file(&b.id, &file, format!(\"{screen}\\n\").as_bytes()).await?,",
            // The project's keys for its outside services (docs/access.md), not a tester credential.
            "jobs/run.rs: sb.write_file(&b.id, keys_file, Value::Object(keys).to_string().as_bytes()).await?;",
        ];
        let unknown: Vec<&String> = writes.iter().filter(|w| !w.starts_with("delivery.rs: ") && !allowed.contains(&w.as_str())).collect();
        assert!(unknown.is_empty(), "sandbox writes outside delivery.rs that are not known to carry no credential: {unknown:#?}");
        // Where a stored tester credential is read: to decide (route), to refresh or keep a sign-in, or to
        // let a step's own sign-in code decide its copy. Never next to a write of its own.
        let reads = sites(r"\.(agent_key|codex_auth|grok_auth)\(|fresh_grok_auth\(|codex_api\b.*\.key\b");
        let readers: std::collections::BTreeSet<&str> = reads.iter().map(|r| r.split(':').next().unwrap_or("")).collect();
        assert_eq!(readers, ["agent_auth.rs", "codex.rs", "delivery.rs", "model_relay.rs"].into_iter().collect(), "{reads:#?}");
        // Every credential path ends in `deliver`: first delivery, takeover, retry and the relay token
        // (`codex::with_secret`), a Codex sign-in also on a fork step's rewrite (`codex::with_codex_signin`),
        // an xAI sign-in also on a rewrite (`agent_auth::with_grok_auth`), the Codex refresh sandbox.
        let delivers = sites(r"delivery::deliver\(");
        let callers: Vec<&str> = delivers.iter().map(|d| d.split(':').next().unwrap_or("")).collect();
        assert_eq!(callers, ["agent_auth.rs", "codex.rs", "codex.rs", "codex.rs", "codex.rs"], "{delivers:#?}");
    }
}
