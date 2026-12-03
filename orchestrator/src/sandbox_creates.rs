//! Durable caller keys bridge the gap between allocating a sandbox and receiving its provider ID.

use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use futures::{stream, StreamExt};
use sha2::{Digest, Sha256};

use crate::db::{SandboxCreate, Slot};
use crate::sandbox::{pool::Provider, CreateOpts, Platform, Sandboxes};
use crate::Ctx;

impl Ctx {
    /// The backend that owns these IDs. No connection credentials are stored in the database.
    fn sandbox_scope(&self, provider: &Provider) -> String {
        let mac = provider.platform == Platform::Macos;
        let ssh = if mac { &self.cfg.macos.ssh } else { &self.cfg.ssh };
        let remote = if mac { &self.cfg.macos.remote } else { &self.cfg.remote };
        let destination = match provider.spec.as_str() {
            "remote" => serde_json::json!(remote.url.trim_end_matches('/')),
            "ssh" => serde_json::json!([ssh.host, ssh.port, ssh.root]),
            "docker" => serde_json::json!([std::env::var_os("DOCKER_CONTEXT").map(|v| v.to_string_lossy().into_owned()),
                                          std::env::var_os("DOCKER_HOST").map(|v| v.to_string_lossy().into_owned())]),
            _ => serde_json::Value::Null,
        };
        format!("{}:{}", provider.key(), hex::encode(Sha256::digest(destination.to_string())))
    }

    pub(crate) fn sandbox_scope_of(&self, sb: &dyn Sandboxes) -> Result<String> {
        self.pool.provider_of(sb).map(|p| self.sandbox_scope(p)).ok_or_else(|| anyhow!("sandbox provider is not configured on this orchestrator"))
    }

    async fn allocate(&self, sb: &dyn Sandboxes, create: &SandboxCreate, mut opts: CreateOpts) -> Result<String> {
        if let Some(id) = &create.sandbox_id {
            return Ok(id.clone());
        }
        opts.labels.push(("gespann_create".into(), create.key.clone()));
        let id = sb.create_as(&create.key, opts).await.with_context(|| format!("could not confirm sandbox allocation {}", create.key))?;
        self.db.record_created(&create.key, &id)?;
        Ok(id)
    }

    pub(crate) async fn create_project_sandbox(&self, sb: &dyn Sandboxes, project: i64, job: i64, fork: bool, opts: CreateOpts) -> Result<Slot> {
        let provider = self.sandbox_scope_of(sb)?;
        let (mut create, fresh) = self.db.reserve_create(&provider, Some(job))?;
        if !fresh && create.sandbox_id.is_none() && !sb.recoverable_creates() {
            self.db.retire_create(&create.key)?;
            crate::log("warn", &format!("job {job}: {} did not confirm sandbox allocation {}; allocating a replacement", sb.kind(), create.key));
            (create, _) = self.db.reserve_create(&provider, Some(job))?;
        }
        self.allocate(sb, &create, opts).await?;
        self.db.attach_created(&create, project, job, fork)
    }

    pub(crate) async fn create_login_sandbox(&self, sb: &dyn Sandboxes, opts: CreateOpts) -> Result<String> {
        let provider = self.sandbox_scope_of(sb)?;
        let (create, _) = self.db.reserve_create(&provider, None)?;
        let result = self.allocate(sb, &create, opts).await;
        if result.is_err() {
            let _ = self.db.retire_create(&create.key);
        }
        result
    }

    pub(crate) async fn remove_login_sandbox(&self, sb: &dyn Sandboxes, id: &str) -> Result<()> {
        let provider = self.sandbox_scope_of(sb)?;
        let key = self.db.login_create(&provider, id)?;
        if let Err(error) = sb.remove(id).await {
            if let Some(key) = key {
                self.db.retire_create(&key)?;
            }
            return Err(error);
        }
        if let Some(key) = key {
            self.db.forget_create(&key)?;
        }
        Ok(())
    }

    pub(crate) async fn sweep_sandbox_creates(&self) {
        stream::iter(self.pool.providers()).for_each_concurrent(4, |provider| async {
            if let Err(error) = self.sweep_provider_creates(provider).await {
                crate::log("warn", &format!("sandbox allocation cleanup: {error:#}"));
            }
        }).await;
    }

    async fn sweep_provider_creates(&self, provider: &Provider) -> Result<()> {
        let scope = self.sandbox_scope(provider);
        let sb = provider.sb.as_ref();
        for slot in self.db.idle_slots_on(&scope)? {
            let routed = if let Some(project) = self.db.project(slot.project_id)? {
                self.provider_for(project.owner_id, Platform::parse(&project.platform))?
            } else {
                None
            };
            if slot.fork || routed.is_some_and(|p| self.sandbox_scope(p) != scope) {
                self.db.retire_slot(&slot, &scope)?;
            }
        }
        let recoverable = sb.recoverable_creates();
        let expiry = chrono::Utc::now() - chrono::Duration::hours(1);
        let expired = |c: &SandboxCreate| chrono::DateTime::parse_from_rfc3339(&c.created).is_ok_and(|t| t < expiry);
        let orphans = self.db.orphan_creates(&scope)?;
        for create in orphans.into_iter().filter(|c| c.sandbox_id.is_some() || recoverable || expired(c)).take(16) {
            let cleanup = async {
                let id = match create.sandbox_id.as_deref() {
                    Some(id) => Some(id.to_owned()),
                    None if recoverable => sb.find_create(&create.key).await?,
                    None => None,
                };
                if let Some(id) = id {
                    sb.remove(&id).await?;
                    self.db.forget_create(&create.key)?;
                } else if expired(&create) {
                    // A delayed create can still appear within the first hour.
                    self.db.forget_create(&create.key)?;
                }
                Ok::<(), anyhow::Error>(())
            };
            match tokio::time::timeout(Duration::from_secs(30), cleanup).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => crate::log("warn", &format!("could not delete allocation {} on {}: {e:#}", create.key, create.provider)),
                Err(_) => crate::log("warn", &format!("cleanup timed out for allocation {} on {}", create.key, create.provider)),
            }
        }
        Ok(())
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::Config, db::Db, sandbox::{pool::Pool, remote::Remote, Purpose}, ui::Ui, worker::Parallel};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_legacy_remote_job_replaces_its_unconfirmed_create_and_expires_the_old_key() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (request_line, reply) in [
                ("GET /info ", r#"{"kind":"remote","home":"/home/user"}"#),
                ("POST /sandboxes ", r#"{"id":"replacement"}"#),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut reader = tokio::io::BufReader::new(&mut socket);
                use tokio::io::AsyncBufReadExt;
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                assert!(line.starts_with(request_line), "{line}");
                let mut len = 0;
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = n.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; len];
                reader.read_exact(&mut body).await.unwrap();
                let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
                socket.write_all(response.as_bytes()).await.unwrap();
                if len > 0 {
                    return serde_json::from_slice::<serde_json::Value>(&body).unwrap();
                }
            }
            panic!("no replacement create");
        });

        let db = Db::memory().unwrap();
        db.with(|c| c.execute_batch("
            insert into users (id, github_id, login, created) values (1, 1, 'owner', 'now');
            insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, created)
                values (1, 1, 1, 'owner/repo', 1, 'main', 'now');
            insert into jobs (id, project_id, kind, status, created) values (1, 1, 'run', 'running', 'now');
        ")).unwrap();
        let sb = Arc::new(Remote::connect(&url, "fixture-token").await.unwrap());
        let ctx = Ctx {
            db,
            pool: Pool::single(sb.clone(), Parallel { jobs: 2, why: "test".into() }),
            cfg: Config::default(),
            ui: Ui::new(&url, "fixture-secret"),
            locks: Default::default(),
            refresh_backoff: Default::default(),
        };
        let scope = ctx.sandbox_scope_of(sb.as_ref()).unwrap();
        // The previous worker reserved a key but stopped before saving the remote's receipt.
        let (previous, _) = ctx.db.reserve_create(&scope, Some(1)).unwrap();
        let opts = CreateOpts { name: "demo".into(), purpose: Purpose::Project, labels: vec![], ttl_seconds: None };
        let slot = ctx.create_project_sandbox(sb.as_ref(), 1, 1, false, opts).await.unwrap();
        assert_eq!(slot.sandbox_id, "replacement");
        let body = server.await.unwrap();
        let replacement = body["labels"]["gespann_create"].as_str().unwrap();
        assert!(replacement.starts_with("gsp-"));
        assert_ne!(replacement, previous.key);
        assert!(body.get("createKey").is_none());
        ctx.sweep_sandbox_creates().await;
        assert_eq!(ctx.db.orphan_creates(&scope).unwrap()[0].key, previous.key);
        ctx.db.with(|c| c.execute("update sandbox_creates set created = '2000-01-01T00:00:00Z' where key = ?", [&previous.key])).unwrap();
        ctx.sweep_sandbox_creates().await;
        assert!(ctx.db.orphan_creates(&scope).unwrap().is_empty());
    }
}
